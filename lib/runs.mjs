// Delegated run filing adapter (delegated-run.v1), host-owned origin attestation,
// canonical commit with bucket-specific re-validation under lock, dual-gated quarantine-planned
// cleanup, recover-runs, and reconcile-runs.
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { findProject, hasSealMarker, listCanonicalProjects, sealedAncestor } from "./charter.mjs";
import {
  assertPathInside,
  assertRealPathInside,
  copyFileUnsynced,
  fsyncDir,
  fsyncTree,
  isPathInside,
  mkdirDurable,
  newOpId,
  nowIsoUtc,
  pathsOverlap,
  payloadDigest,
  resolveGitCommonRoot,
  resolveWithExistingRealpath,
  safeRmInside,
  sha256,
  sha256File,
  statIdentity,
  syncPublishedFile,
  writeFileAtomic,
  writeJsonAtomic,
} from "./io.mjs";
import { indexLockName, runLockName, withLock } from "./lock.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import {
  assertCanonicalRunIdentity,
  assertReplayProjectUnsealed,
  checkOpId,
  findPromotedRunIntentView,
  finishPendingFileReplacement,
  finishPendingRunFileOp,
  mutationIdentity,
  OP_INTENT_SCHEMA,
  operationProjectOwner,
  readOpIntent,
  replaceFileWithIntent,
  runStageRetainedByIntent,
  validateMutationOpId,
  validateOpId,
  verifyRunIntent,
  writeOpIntent,
} from "./ops.mjs";
import { ensureRunDenyAcl } from "./reserved-dir.mjs";
import { resolveFilingTarget, UNASSIGNED_INDEX_SCHEMA, unassignedBucketPaths } from "./routing.mjs";
import {
  buildRunManifest,
  MANIFEST_FILENAME,
  normalizeRunDirName,
  planRunsIndexRebuild,
  RUN_INDEX_SCHEMA,
  storedRunFileMode,
  validateRunManifest,
  verifyCommittedRunTree,
} from "./run-verify.mjs";
import { readSessionProject, sessionProjectRoute } from "./session-project.mjs";
import { requireVault } from "./settings.mjs";
import { assertVaultPathCompliant } from "./vault-guard.mjs";

export const DELEGATED_RUN_SCHEMA = "delegated-run.v1";
export const RUN_JOURNAL_SCHEMA = "projects.run-journal.v1";

/**
 * @typedef {{
 *   state: string,
 *   startedAt: string | null,
 *   endedAt: string | null,
 *   explicitVault: string | null,
 *   explicitProject: string | null,
 *   attestedCwd: string | null,
 *   attestedSession: string | null,
 *   attestedCwdGitRoot: string | null,
 *   attestedSessionGitRoot: string | null,
 *   originFolderMap: import("./settings.mjs").FolderMapEntry[],
 * }} PersistedRunRoutingRequest
 *
 * @typedef {{
 *   schema: string,
 *   opId: string,
 *   producer: string,
 *   id: string,
 *   sourcePath: string,
 *   sourceDevIno: { dev: number, ino: number },
 *   manifestSha256: string,
 *   manifest: import("./run-verify.mjs").RunManifest,
 *   routingRequest?: PersistedRunRoutingRequest,
 *   bucketType: "assigned" | "unassigned" | null,
 *   vault?: string | null,
 *   projectSlug?: string | null,
 *   destDir: string | null,
 *   runsIndexPath: string | null,
 *   unassignedIndexPath: string | null,
 *   unassignedBucket: string | null,
 *   reason: string | null,
 *   deleteAuthorized: boolean,
 *   state: "manifested" | "copied_and_indexed" | "committed_and_indexed" | "quarantine_planned" | "quarantined" | "quarantine_unlink_planned" | "cleaned",
 *   quarantinePath: string | null,
 *   updatedAt: string,
 *   cleanedAt?: string,
 * }} RunJournal
 */

/**
 * Normalizes optional string to trimmed non-empty string or null.
 * @param {unknown} v
 * @returns {string | null}
 */
function strOrNull(v) {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t || null;
}

/**
 * The names a run's journal can have in `<stateDir>/runs/`: the present one, and the earlier one without a hash, which
 * two runs could share.
 * @param {string} stateDir
 * @param {string} producer
 * @param {string} id
 */
function runJournalNames(stateDir, producer, id) {
  const safe = (/** @type {string} */ s) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  const stem = `${safe(producer)}-${safe(id)}`;
  const hash = sha256(JSON.stringify([producer, id])).slice(0, 12);
  const current = join(stateDir, "runs", `${stem}-${hash}.json`);
  const former = join(stateDir, "runs", `${stem}.json`);
  assertRealPathInside(stateDir, current);
  assertRealPathInside(stateDir, former);
  return { current, former };
}

/**
 * Whether a journal with the earlier name can belong to this run. One that cannot be read counts as this run's, so that
 * the caller reports it.
 * @param {string} path
 * @param {string} producer
 * @param {string} id
 */
function isFormerJournalOf(path, producer, id) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isFile()) return true;
  try {
    const journal = JSON.parse(readFileSync(path, "utf8"));
    if (typeof journal?.producer !== "string" || typeof journal.id !== "string") return true;
    return journal.producer === producer && journal.id === id;
  } catch {
    return true;
  }
}

/**
 * Returns the path of a run's journal, `<stateDir>/runs/<producer>-<id>-<hash>.json`, or the path of the journal it
 * already has under the earlier name.
 * @param {string} stateDir
 * @param {string} producer
 * @param {string} id
 */
export function runJournalPath(stateDir, producer, id) {
  const { current, former } = runJournalNames(stateDir, producer, id);
  if (!lstatSync(current, { throwIfNoEntry: false }) && isFormerJournalOf(former, producer, id)) return former;
  return current;
}

/**
 * Reads a regular journal without following links and binds its inventory to its path and canonical digest.
 * @param {string} stateDir
 * @param {string} path
 * @param {{ producer: string, id: string }} [expected]
 * @returns {RunJournal | null}
 */
function readRunJournal(stateDir, path, expected) {
  const confinedPath = assertRealPathInside(stateDir, path);
  const invalid = (/** @type {string} */ detail) =>
    errorFromKey("invalid_argument", { name: "run journal", detail }, 2);
  const st = lstatSync(confinedPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw invalid(`not a regular file: ${path}`);

  const fd = openSync(confinedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let journal;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) {
      throw invalid(`file changed while opening: ${path}`);
    }
    journal = JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
  if (
    journal?.schema !== RUN_JOURNAL_SCHEMA ||
    typeof journal.producer !== "string" ||
    !journal.producer.trim() ||
    typeof journal.id !== "string" ||
    !journal.id.trim() ||
    !Object.values(runJournalNames(stateDir, journal.producer, journal.id)).includes(path) ||
    (expected && (journal.producer !== expected.producer || journal.id !== expected.id)) ||
    typeof journal.sourcePath !== "string" ||
    !isAbsolute(journal.sourcePath) ||
    !Number.isInteger(journal.sourceDevIno?.dev) ||
    !Number.isInteger(journal.sourceDevIno?.ino) ||
    typeof journal.manifestSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(journal.manifestSha256)
  ) {
    throw invalid(`invalid identity or filename: ${path}`);
  }
  validateOpId(journal.opId);
  validateRunManifest(journal.manifest, {
    producer: journal.producer,
    id: journal.id,
    manifestSha256: journal.manifestSha256,
  });
  return journal;
}

/**
 * Reads and validates `run.json` inside a completed delegated-run folder.
 * @param {string} runFolder
 * @returns {Record<string, unknown>}
 */
function readRunJson(runFolder) {
  const full = join(runFolder, "run.json");
  if (!existsSync(full)) {
    throw errorFromKey("run_invalid_invocation", { detail: `missing run.json in ${runFolder}` }, 2);
  }
  const st = lstatSync(full);
  if (!st.isFile()) {
    throw errorFromKey("run_invalid_invocation", { detail: `run.json is not a regular file in ${runFolder}` }, 2);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(full, "utf8"));
  } catch (err) {
    throw errorFromKey(
      "run_invalid_invocation",
      { detail: `invalid run.json: ${err instanceof Error ? err.message : String(err)}` },
      2,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw errorFromKey("run_invalid_invocation", { detail: "run.json must be a JSON object" }, 2);
  }
  if (parsed.schema !== DELEGATED_RUN_SCHEMA) {
    throw errorFromKey("run_invalid_invocation", { detail: `unexpected run.json schema ${String(parsed.schema)}` }, 2);
  }
  if (typeof parsed.id !== "string" || !parsed.id.trim()) {
    throw errorFromKey("run_invalid_invocation", { detail: "run.json missing id" }, 2);
  }
  if (typeof parsed.producer !== "string" || !parsed.producer.trim()) {
    throw errorFromKey("run_invalid_invocation", { detail: "run.json missing producer" }, 2);
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Checks whether a process-run.v1 or recovery JSON record explicitly references `targetRunFolder`.
 * @param {Record<string, unknown>} rec
 * @param {string} realRunFolder
 * @param {boolean} required
 * @returns {boolean}
 */
function recordNamesRunFolder(rec, realRunFolder, required) {
  const paths = [rec.path, rec.folder, rec.runFolder, rec.run_folder];
  if (rec.links && typeof rec.links === "object") {
    paths.push(/** @type {Record<string, unknown>} */ (rec.links).folder);
  }
  /** @type {unknown[]} */
  const candidates = paths.filter((path) => path !== null && path !== undefined);

  if (Array.isArray(rec.facts)) {
    for (const f of rec.facts) {
      if (f && typeof f === "object") {
        const fact = /** @type {Record<string, unknown>} */ (f);
        if (fact.label === "Run folder") candidates.push(fact.value);
      }
    }
  }

  return (
    (!required || candidates.length > 0) &&
    candidates.every((candidate) => {
      const path = strOrNull(candidate);
      if (!path || !isAbsolute(path)) return false;
      try {
        return resolveWithExistingRealpath(path) === realRunFolder;
      } catch {
        return false;
      }
    })
  );
}

/**
 * Checks whether a host process ID is currently alive on this computer.
 * @param {unknown} pid
 * @returns {boolean}
 */
function isProcessAlive(pid) {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && processExists(pid);
}

/** @param {number} pid */
function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err)?.code === "EPERM";
  }
}

/**
 * Reads the files in the recovery roots at most once, for all the runs of one command.
 * @param {string[]} roots
 */
function openHostRecords(roots) {
  /** @type {{ name: string, full: string }[] | null} */
  let files = null;
  /** @type {Map<string, any>} */
  const records = new Map();
  return {
    list() {
      files ??= (Array.isArray(roots) ? roots : []).flatMap((root) => {
        try {
          return readdirSync(root)
            .sort()
            .map((name) => ({ name, full: join(root, name) }));
        } catch {
          return [];
        }
      });
      return files;
    },
    /** Returns the parsed JSON object, or null for anything else. @param {string} full */
    read(full) {
      if (!records.has(full)) {
        let record = null;
        try {
          if (lstatSync(full).isFile()) record = JSON.parse(readFileSync(full, "utf8"));
        } catch {
          // An unreadable file attests nothing.
        }
        records.set(full, record && typeof record === "object" && !Array.isArray(record) ? record : null);
      }
      return records.get(full);
    },
  };
}

/** @typedef {ReturnType<typeof openHostRecords>} HostRecords */

/**
 * Searches configured `hostRecoveryRoots` for an independent host-owned record explicitly keyed
 * to this specific `run.id` (and folder path for process-run.v1). Returns per-path attested values
 * and any live parent `hostPid` recorded by a matching host recovery entry.
 * @param {string} runFolder
 * @param {Record<string, unknown>} runJson
 * @param {string[]} hostRecoveryRoots
 * @param {HostRecords} [records] The records this command has already opened.
 * @returns {{ attestedCwd: string | null, attestedSession: string | null, activeHostPid: number | null }}
 */
export function findHostOwnedRunAttestation(
  runFolder,
  runJson,
  hostRecoveryRoots,
  records = openHostRecords(hostRecoveryRoots),
) {
  const realRunFolder = resolveWithExistingRealpath(runFolder);
  const runId = String(runJson.id);
  const linksObj =
    runJson.links && typeof runJson.links === "object" ? /** @type {Record<string, unknown>} */ (runJson.links) : null;
  const linkedRecordId = strOrNull(linksObj?.record);
  const linkedTaskId = strOrNull(linksObj?.taskId);
  const linkedReviewId = strOrNull(linksObj?.reviewId);
  const runJsonCwd = strOrNull(runJson.cwd);
  const runJsonSession =
    runJson.session && typeof runJson.session === "object"
      ? strOrNull(/** @type {Record<string, unknown>} */ (runJson.session).folder)
      : null;

  /** @type {string | null} */
  let attestedCwd = null;
  /** @type {string | null} */
  let attestedSession = null;
  /** @type {number | null} */
  let activeHostPid = null;

  for (const { name, full } of records.list()) {
    // Any .json file, or this run's <id>.claim.<pid>.
    if (!name.endsWith(".json") && !name.startsWith(`${runId}.claim.`)) continue;
    const rec = records.read(full);
    if (!rec) continue;
    try {
      // Skip files inside the run folder itself (must be host-owned outside runFolder!).
      if (pathsOverlap(full, realRunFolder)) continue;

      const isProcessRun = rec.schema === "process-run.v1";
      if (isProcessRun) {
        const recId = strOrNull(rec.id);
        const idMatches =
          recId !== null &&
          (recId === runId ||
            recId === linkedRecordId ||
            recId === linkedTaskId ||
            recId === linkedReviewId ||
            (recId.length >= 8 &&
              (linkedRecordId?.startsWith(`${recId}-`) || linkedReviewId?.startsWith(`${recId}-`))));
        if (!idMatches || !recordNamesRunFolder(rec, realRunFolder, true)) continue;
        const recCwd = strOrNull(rec.cwd);
        if (recCwd && (!runJsonCwd || resolve(recCwd) === resolve(runJsonCwd))) {
          attestedCwd = attestedCwd ?? recCwd;
        }
        const recSess =
          rec.session && typeof rec.session === "object"
            ? strOrNull(/** @type {Record<string, unknown>} */ (rec.session).folder)
            : null;
        if (recSess && (!runJsonSession || resolve(recSess) === resolve(runJsonSession))) {
          attestedSession = attestedSession ?? recSess;
        }
      } else {
        // Host-owned recovery entry (must match exact run.id and folder path if present).
        // Supports both flat `{ cwd, session: { folder } }` and nested `{ origin: { cwd, session: { folder } } }` layouts.
        if (strOrNull(rec.id) !== runId || !recordNamesRunFolder(rec, realRunFolder, false)) continue;
        if (activeHostPid === null && isProcessAlive(rec.hostPid)) {
          activeHostPid = /** @type {number} */ (rec.hostPid);
        }
        const originObj =
          rec.origin && typeof rec.origin === "object" ? /** @type {Record<string, unknown>} */ (rec.origin) : null;
        const recCwd = strOrNull(originObj?.cwd) ?? strOrNull(rec.cwd);
        if (recCwd && (!runJsonCwd || resolve(recCwd) === resolve(runJsonCwd))) {
          attestedCwd = attestedCwd ?? recCwd;
        }
        const sessObj =
          originObj?.session && typeof originObj.session === "object"
            ? /** @type {Record<string, unknown>} */ (originObj.session)
            : rec.session && typeof rec.session === "object"
              ? /** @type {Record<string, unknown>} */ (rec.session)
              : null;
        const recSess = strOrNull(sessObj?.folder);
        if (recSess && (!runJsonSession || resolve(recSess) === resolve(runJsonSession))) {
          attestedSession = attestedSession ?? recSess;
        }
      }
    } catch {
      // Ignore unreadable/corrupt unrelated entries.
    }
  }

  return { attestedCwd, attestedSession, activeHostPid };
}

/** @param {string} realFolder @param {string} id */
function assertRunFolderName(realFolder, id) {
  const base = basename(realFolder);
  if (base !== id && !base.endsWith(`-${id}`)) {
    throw errorFromKey(
      "run_invalid_invocation",
      { detail: `folder basename ${base} does not match run.json id ${id}` },
      2,
    );
  }
}

/** @param {NodeJS.ProcessEnv} env @param {string} runFolder @param {string} realFolder */
function assertCallbackFolder(env, runFolder, realFolder) {
  const envFolder = strOrNull(env.PI_DELEGATED_RUN_FOLDER);
  if (envFolder && resolve(envFolder) !== resolve(runFolder) && resolveWithExistingRealpath(envFolder) !== realFolder) {
    throw errorFromKey(
      "run_invalid_invocation",
      { detail: `PI_DELEGATED_RUN_FOLDER (${envFolder}) does not match positional arg (${runFolder})` },
      2,
    );
  }
}

/** What `run.json` says about the run itself. @param {Record<string, unknown>} runJson */
function describeRun(runJson) {
  return {
    state: strOrNull(runJson.state) ?? "unknown",
    startedAt: strOrNull(runJson.startedAt) ?? strOrNull(runJson.started_at),
    endedAt: strOrNull(runJson.endedAt) ?? strOrNull(runJson.ended_at),
  };
}

/**
 * Validates callback environment variables against `run.json` and computes per-path attested origin inputs.
 * NEVER uses child-writable `run.json.project`.
 * @param {string} runFolder
 * @param {Record<string, unknown>} runJson
 * @param {NodeJS.ProcessEnv} env
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ mode: "callback" | "reconcile-copy" | "reconcile-delete", originCwd?: string | null, explicitProject?: string | null, explicitVault?: string | null, hostRecords?: HostRecords }} opts
 */
function attestRunOrigin(runFolder, runJson, env, settings, opts) {
  const realFolder = resolveWithExistingRealpath(runFolder);
  const id = String(runJson.id);
  const producer = String(runJson.producer);
  const { state, startedAt, endedAt } = describeRun(runJson);
  if (state === "running") {
    throw errorFromKey("run_still_running", { path: runFolder }, 2);
  }

  assertRunFolderName(realFolder, id);

  if (opts.mode === "callback") {
    assertCallbackFolder(env, runFolder, realFolder);
    const envProd = strOrNull(env.PI_DELEGATED_RUN_PRODUCER);
    if (envProd && envProd !== producer) {
      throw errorFromKey(
        "run_invalid_invocation",
        { detail: `PI_DELEGATED_RUN_PRODUCER (${envProd}) disagrees with run.json producer (${producer})` },
        2,
      );
    }
    const envId = strOrNull(env.PI_DELEGATED_RUN_ID);
    if (envId && envId !== id) {
      throw errorFromKey(
        "run_invalid_invocation",
        { detail: `PI_DELEGATED_RUN_ID (${envId}) disagrees with run.json id (${id})` },
        2,
      );
    }
    const envState = strOrNull(env.PI_DELEGATED_RUN_STATE);
    if (envState && envState !== state) {
      throw errorFromKey(
        "run_invalid_invocation",
        { detail: `PI_DELEGATED_RUN_STATE (${envState}) disagrees with run.json state (${state})` },
        2,
      );
    }
    const envCwd = strOrNull(env.PI_DELEGATED_RUN_CWD);
    const jsonCwd = strOrNull(runJson.cwd);
    if (envCwd && jsonCwd && resolve(envCwd) !== resolve(jsonCwd)) {
      throw errorFromKey(
        "run_invalid_invocation",
        { detail: `PI_DELEGATED_RUN_CWD (${envCwd}) disagrees with run.json cwd (${jsonCwd})` },
        2,
      );
    }
    const envSess = strOrNull(env.PI_DELEGATED_RUN_SESSION_FOLDER);
    const jsonSess =
      runJson.session && typeof runJson.session === "object"
        ? strOrNull(/** @type {Record<string, unknown>} */ (runJson.session).folder)
        : null;
    if (envSess && jsonSess && resolve(envSess) !== resolve(jsonSess)) {
      throw errorFromKey(
        "run_invalid_invocation",
        { detail: `PI_DELEGATED_RUN_SESSION_FOLDER (${envSess}) disagrees with run.json session.folder (${jsonSess})` },
        2,
      );
    }
  }

  let explicitProject =
    opts.mode === "callback" ? strOrNull(env.PI_DELEGATED_RUN_PROJECT) : strOrNull(opts.explicitProject);
  let explicitVault = opts.mode === "callback" ? strOrNull(env.PI_DELEGATED_RUN_VAULT) : strOrNull(opts.explicitVault);

  // Always require host-owned attestation from hostRecoveryRoots keyed to this run.id
  // (never trust child-writable run.json producer fields alone), or explicit operator --origin-cwd in reconcile-runs.
  const hostAtt = findHostOwnedRunAttestation(realFolder, runJson, settings.hostRecoveryRoots, opts.hostRecords);
  let attestedCwd = hostAtt.attestedCwd;
  let attestedSession = hostAtt.attestedSession;
  if (opts.mode !== "callback" && strOrNull(opts.originCwd)) {
    attestedCwd = resolveWithExistingRealpath(String(opts.originCwd));
    attestedSession = null;
  }

  // A run with an attested folder and no explicit project takes the project its session opened, unless its working
  // folder names another project or its explicit vault differs.
  if (opts.mode === "callback") {
    const sessionRoute = sessionProjectRoute({
      explicitProject,
      explicitVault,
      attestedCwd,
      attestedSession,
      sessionProject: readSessionProject(settings.stateDir, strOrNull(env.PI_DELEGATED_RUN_SESSION_ID)),
      settings,
    });
    if (sessionRoute) ({ explicitProject, explicitVault } = sessionRoute);
  }

  return {
    producer,
    id,
    state,
    startedAt,
    endedAt,
    explicitProject,
    explicitVault,
    attestedCwd,
    attestedSession,
    attestedCwdGitRoot: attestedCwd ? resolveGitCommonRoot(attestedCwd) : null,
    attestedSessionGitRoot: attestedSession ? resolveGitCommonRoot(attestedSession) : null,
  };
}

/**
 * Resolves destination paths for a canonical run commit and validates bucket-specific constraints.
 * Must be called under `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   explicitVault: string | null,
 *   explicitProject: string | null,
 *   attestedCwd: string | null,
 *   attestedSession: string | null,
 *   attestedCwdGitRoot?: string | null,
 *   attestedSessionGitRoot?: string | null,
 *   originFolderMap?: import("./settings.mjs").FolderMapEntry[] | null,
 *   normalizedDirName: string,
 *   manifest: import("./run-verify.mjs").RunManifest,
 *   manifestSha256: string,
 *   producer: string,
 *   id: string,
 *   state: string,
 *   startedAt: string | null,
 *   endedAt: string | null,
 * }} params
 */
export function prepareCanonicalRunTarget(settings, params) {
  const activeProjects = listCanonicalProjects(settings, { includeArchived: false });
  const route = resolveFilingTarget({
    kind: "run",
    explicitVault: params.explicitVault,
    explicitProject: params.explicitProject,
    attestedCwd: params.attestedCwd,
    attestedSession: params.attestedSession,
    attestedCwdGitRoot: params.attestedCwdGitRoot ?? null,
    attestedSessionGitRoot: params.attestedSessionGitRoot ?? null,
    originFolderMap: params.originFolderMap ?? null,
    settings,
    projects: activeProjects,
  });

  /** @type {"assigned" | "unassigned"} */
  const bucketType = route.bucketType === "assigned" && route.project ? "assigned" : "unassigned";
  let destParent;
  let runsIndexPath;
  /** @type {string | null} */
  let unassignedIndexPath = null;
  /** @type {string | null} */
  let unassignedBucket = null;
  /** @type {import("./settings.mjs").VaultConfig | null} */
  let assignedVaultCfg = null;

  if (bucketType === "assigned" && route.project) {
    const vaultCfg = settings.vaults[route.project.vault];
    if (!vaultCfg) {
      throw errorFromKey(
        "invalid_settings",
        { path: settings.configPath, detail: `vault ${route.project.vault} missing` },
        2,
      );
    }
    if (route.project.sealed) {
      throw errorFromKey("project_sealed", { slug: route.project.slug }, 3);
    }
    assignedVaultCfg = vaultCfg;
    destParent = join(route.project.dir, "work");
    runsIndexPath = join(destParent, "runs-index.jsonl");
    assertRealPathInside(vaultCfg.root, runsIndexPath);
  } else {
    unassignedBucket = route.unassignedBucket ?? "unknown";
    const paths = unassignedBucketPaths(settings.unassignedRoot, unassignedBucket);
    destParent = paths.runsDir;
    runsIndexPath = paths.runsIndexPath;
    unassignedIndexPath = paths.unassignedIndexPath;
    assertRealPathInside(settings.unassignedRoot, runsIndexPath);
    assertRealPathInside(settings.unassignedRoot, unassignedIndexPath);
  }

  validateRunManifest(params.manifest, {
    producer: params.producer,
    id: params.id,
    manifestSha256: params.manifestSha256,
  });
  let dirName = params.manifest.normalized_dirname;
  let destDir = join(destParent, dirName);
  const root = assignedVaultCfg?.root ?? settings.unassignedRoot;
  assertRealPathInside(root, destDir);
  if (existsSync(destDir)) {
    const check = verifyCommittedRunTree(destDir, {
      expectedManifestSha256: params.manifestSha256,
      expectedProducer: params.producer,
      expectedId: params.id,
    });
    if (!check.ok) {
      // Name collision with a different run: append deterministic short suffix.
      dirName = normalizeRunDirName(
        params.normalizedDirName,
        `${params.producer}:${params.id}:${params.manifestSha256}`,
      );
      destDir = join(destParent, dirName);
      assertRealPathInside(root, destDir);
    }
  }
  assertCanonicalRunIdentity(settings.stateDir, {
    ...params,
    destDir,
    runsIndexPath,
    unassignedIndexPath,
  });

  if (assignedVaultCfg) {
    // Check every stored path against the vault's naming and folder rules, under the lock.
    assertVaultPathCompliant(assignedVaultCfg, join(destDir, MANIFEST_FILENAME), { prospective: true });
    for (const entry of params.manifest.entries) {
      if (entry.type === "file") {
        assertVaultPathCompliant(assignedVaultCfg, join(destDir, ...entry.stored_relpath.split("/")), {
          prospective: true,
        });
      } else if (entry.type === "dir" && entry.stored_relpath !== null) {
        assertVaultPathCompliant(assignedVaultCfg, join(destDir, ...entry.stored_relpath.split("/"), "probe.md"), {
          prospective: true,
        });
      }
    }
  } else {
    assertPathInside(settings.unassignedRoot, destDir);
    assertPathInside(destDir, join(destDir, MANIFEST_FILENAME));
    for (const entry of params.manifest.entries) {
      if (entry.stored_relpath !== null) {
        assertPathInside(destDir, join(destDir, ...entry.stored_relpath.split("/")));
      }
    }
  }

  const filedAt = nowIsoUtc();
  const runsIndexEntry = {
    schema: RUN_INDEX_SCHEMA,
    producer: params.producer,
    id: params.id,
    state: params.state,
    normalized_dirname: dirName,
    stored_dir: destDir,
    manifest_sha256: params.manifestSha256,
    entries_count: params.manifest.entries.length,
    started_at: params.startedAt,
    ended_at: params.endedAt,
    filed_at: filedAt,
  };

  const unassignedIndexEntry =
    bucketType === "unassigned"
      ? {
          schema: UNASSIGNED_INDEX_SCHEMA,
          producer: params.producer,
          id: params.id,
          kind: "run",
          bucket: unassignedBucket,
          reason: route.reason,
          manifest_sha256: params.manifestSha256,
          original_project: params.explicitProject,
          original_vault: params.explicitVault,
          origin_cwd: params.attestedCwd,
          origin_session_folder: params.attestedSession,
          stored_path: destDir,
          filed_at: filedAt,
        }
      : null;

  return {
    bucketType,
    vault: route.vault,
    projectSlug: route.project?.slug ?? null,
    projectDirIdentity: bucketType === "assigned" && route.project ? statIdentity(route.project.dir) : null,
    unassignedBucket,
    reason: route.reason,
    destParent,
    destDir,
    runsIndexPath,
    runsIndexEntry,
    unassignedIndexPath,
    unassignedIndexEntry,
  };
}

/**
 * Computes the deterministic op-id payload digest for a `run.file` request, binding identity, manifest,
 * and ALL destination-determining routing inputs.
 * @param {{
 *   producer: string,
 *   id: string,
 *   manifestSha256: string,
 *   state?: string | null,
 *   startedAt?: string | null,
 *   endedAt?: string | null,
 *   explicitVault?: string | null,
 *   explicitProject?: string | null,
 *   attestedCwd?: string | null,
 *   attestedSession?: string | null,
 *   attestedCwdGitRoot?: string | null,
 *   attestedSessionGitRoot?: string | null,
 *   originFolderMap?: import("./settings.mjs").FolderMapEntry[] | null,
 * }} params
 * @returns {string}
 */
export function runFilePayloadDigest(params) {
  return payloadDigest({
    op: "run.file",
    producer: params.producer,
    id: params.id,
    manifestSha256: params.manifestSha256,
    state: params.state ?? "unknown",
    startedAt: params.startedAt ?? null,
    endedAt: params.endedAt ?? null,
    explicitVault: params.explicitVault ?? null,
    explicitProject: params.explicitProject ?? null,
    attestedCwd: params.attestedCwd ?? null,
    attestedSession: params.attestedSession ?? null,
    attestedCwdGitRoot: params.attestedCwdGitRoot ?? null,
    attestedSessionGitRoot: params.attestedSessionGitRoot ?? null,
    originFolderMap: params.originFolderMap ?? null,
  });
}

/**
 * Read-only canonical route preview for a delegated run (used by SSH `reconcile-runs --dry-run`).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   explicitVault?: string | null,
 *   explicitProject?: string | null,
 *   attestedCwd?: string | null,
 *   attestedSession?: string | null,
 *   attestedCwdGitRoot?: string | null,
 *   attestedSessionGitRoot?: string | null,
 *   originFolderMap?: import("./settings.mjs").FolderMapEntry[] | null,
 * }} params
 */
export function previewRunRouteCanonical(settings, params) {
  const activeProjects = listCanonicalProjects(settings, { includeArchived: false });
  const route = resolveFilingTarget({
    kind: "run",
    explicitVault: params.explicitVault ?? null,
    explicitProject: params.explicitProject ?? null,
    attestedCwd: params.attestedCwd ?? null,
    attestedSession: params.attestedSession ?? null,
    attestedCwdGitRoot: params.attestedCwdGitRoot ?? null,
    attestedSessionGitRoot: params.attestedSessionGitRoot ?? null,
    originFolderMap: params.originFolderMap ?? null,
    settings,
    projects: activeProjects,
  });
  return {
    bucketType: route.bucketType,
    vault: route.vault,
    project: route.project?.slug ?? null,
    unassignedBucket: route.unassignedBucket,
    reason: route.reason,
  };
}

/**
 * One request to file a run, with every input that routes it.
 * @typedef {{
 *   opId: string,
 *   producer: string,
 *   id: string,
 *   manifest: import("./run-verify.mjs").RunManifest,
 *   manifestSha256: string,
 *   state: string,
 *   startedAt: string | null,
 *   endedAt: string | null,
 *   explicitVault: string | null,
 *   explicitProject: string | null,
 *   attestedCwd: string | null,
 *   attestedSession: string | null,
 *   attestedCwdGitRoot: string | null,
 *   attestedSessionGitRoot: string | null,
 *   originFolderMap: import("./settings.mjs").FolderMapEntry[] | null,
 *   sourcePath?: string,
 * }} RunFilingRequest
 *
 * A request with its private copy in the state folder. `bucketType` is the kind of place the copy's permissions fit.
 * @typedef {RunFilingRequest & {
 *   stagingDir: string,
 *   bucketType: "assigned" | "unassigned",
 *   ledgerOwnsStage: boolean,
 * }} StagedRun
 */

/**
 * Picks the request fields out of local or wire parameters, with the defaults the payload digest uses.
 * @param {any} params
 * @returns {RunFilingRequest}
 */
export function runFilingRequest(params) {
  return {
    opId: params.opId,
    producer: params.producer,
    id: params.id,
    manifest: params.manifest,
    manifestSha256: params.manifestSha256,
    state: String(params.state ?? "unknown"),
    startedAt: params.startedAt ?? null,
    endedAt: params.endedAt ?? null,
    explicitVault: params.explicitVault ?? null,
    explicitProject: params.explicitProject ?? null,
    attestedCwd: params.attestedCwd ?? null,
    attestedSession: params.attestedSession ?? null,
    attestedCwdGitRoot: params.attestedCwdGitRoot ?? null,
    attestedSessionGitRoot: params.attestedSessionGitRoot ?? null,
    originFolderMap: params.originFolderMap ?? null,
  };
}

/**
 * Answers a request the ledger already has, or plans where a new one goes. Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {RunFilingRequest} request
 */
async function replayOrPlanRun(settings, request) {
  const existing = checkOpId(settings.stateDir, {
    opId: request.opId,
    op: "run.file",
    payloadDigest: runFilePayloadDigest(request),
  });
  if (existing?.status === "pending") {
    const recovered = await finishPendingRunFileOp(settings, existing);
    return {
      replay: {
        .../** @type {Record<string, unknown>} */ (recovered.result),
        unassignedBucket: existing.unassignedBucket ?? null,
        reason: existing.reason ?? "recovered",
      },
    };
  }
  if (existing) return { replay: verifyRunIntent(settings, existing) };
  validateMutationOpId(request.opId);
  const plan = prepareCanonicalRunTarget(settings, {
    ...request,
    normalizedDirName: request.manifest.normalized_dirname,
  });
  if (request.sourcePath !== undefined && pathsOverlap(request.sourcePath, plan.destDir)) {
    throw errorFromKey("run_overlap", { source: request.sourcePath, dest: plan.destDir }, 2);
  }
  return { plan };
}

/** Names of the staging folders this process is filling. @type {Set<string>} */
const openStages = new Set();

/** `.staging-<operation ID>-<process ID>`. The staging folders of other operations have other names. */
const STAGE_NAME_RE = /^\.staging-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})-(\d+)$/;

/**
 * Removes the copies that killed filings left in `staging/`. Caller holds vault-write.
 *
 * A filing fills its folder without the lock, so the folder's name holds the ID of the process that fills it. A folder
 * stays while that process runs, or while the operation is pending, because recovery publishes from it. A process that
 * is gone cannot record an intent any more, and recording one takes the lock the caller holds. When the system gives
 * the ID to a new process, the folder stays until that one ends too, so a doubtful folder is kept and never removed.
 * @param {string} stateDir
 */
function removeAbandonedStages(stateDir) {
  const root = join(stateDir, "staging");
  for (const name of readdirSync(root)) {
    const [, opId, pid] = STAGE_NAME_RE.exec(name) ?? [];
    if (!opId) continue;
    if (Number(pid) === process.pid ? openStages.has(name) : processExists(Number(pid))) continue;
    try {
      if (readOpIntent(stateDir, opId)?.status !== "pending") safeRmInside(join(root, name), root);
    } catch {
      // An intent that cannot be read may still need the folder. The next filing tries again.
    }
  }
}

/**
 * Starts filing a run: answers a repeated request, or creates an empty private folder for the copy. The caller fills the
 * folder without a lock, then calls `completeRunStage`, `publishStagedRun`, and always `closeRunStage`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {RunFilingRequest} request
 * @returns {Promise<{ replay: Record<string, unknown>, run?: undefined } | { run: StagedRun, replay?: undefined }>}
 */
export async function openRunStage(settings, request) {
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const { replay, plan } = await replayOrPlanRun(settings, request);
    if (replay) return { replay };
    const stagingRoot = join(settings.stateDir, "staging");
    const name = `.staging-${request.opId}-${process.pid}`;
    const stagingDir = join(stagingRoot, name);
    assertRealPathInside(settings.stateDir, stagingDir);
    mkdirDurable(stagingRoot, 0o700, settings.stateDir);
    removeAbandonedStages(settings.stateDir);
    /** @type {StagedRun} */
    const run = { ...request, stagingDir, bucketType: plan.bucketType, ledgerOwnsStage: false };
    openStages.add(name);
    try {
      mkdirDurable(stagingDir, plan.bucketType === "unassigned" ? 0o700 : 0o755, settings.stateDir);
    } catch (err) {
      closeRunStage(settings, run);
      throw err;
    }
    return { run };
  });
}

/**
 * Ends a filing. The copy goes, unless it was published or an intent names it.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {StagedRun} run
 */
export function closeRunStage(settings, run) {
  if (!run.ledgerOwnsStage && existsSync(run.stagingDir)) {
    try {
      safeRmInside(run.stagingDir, join(settings.stateDir, "staging"));
    } catch {
      // The next filing removes it.
    }
  }
  openStages.delete(basename(run.stagingDir));
}

/** Gives a staged copy the permissions of the place it goes to. @param {StagedRun} run */
function setStagedModes(run) {
  const isPrivate = run.bucketType === "unassigned";
  const open = 0o777 & ~process.umask();
  chmodSync(run.stagingDir, isPrivate ? 0o700 : 0o755 & open);
  chmodSync(join(run.stagingDir, MANIFEST_FILENAME), isPrivate ? 0o600 : 0o644 & open);
  for (const entry of run.manifest.entries) {
    if (entry.type !== "file") continue;
    chmodSync(join(run.stagingDir, ...entry.stored_relpath.split("/")), storedRunFileMode(entry.mode, run.bucketType));
  }
}

/**
 * Adds the folders and the manifest to a stage that holds every file, syncs the whole tree once, and checks it.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {StagedRun} run
 * @returns {number} The number of entries checked.
 */
export function completeRunStage(settings, run) {
  for (const entry of run.manifest.entries) {
    if (entry.type === "dir" && entry.stored_relpath !== null) {
      mkdirSync(join(run.stagingDir, ...entry.stored_relpath.split("/")), { recursive: true });
    }
  }
  writeFileAtomic(join(run.stagingDir, MANIFEST_FILENAME), `${JSON.stringify(run.manifest, null, 2)}\n`, {
    mode: 0o600,
    syncRoot: settings.stateDir,
  });
  setStagedModes(run);
  if (run.bucketType === "assigned") ensureRunDenyAcl(run.stagingDir, settings);
  fsyncTree(run.stagingDir);
  const check = verifyCommittedRunTree(run.stagingDir, {
    bucketType: run.bucketType,
    expectedManifestSha256: run.manifestSha256,
    expectedProducer: run.producer,
    expectedId: run.id,
  });
  if (!check.ok) {
    throw errorFromKey("run_verify_failed", { id: run.id, detail: `stage verify failed: ${check.error}` }, 1);
  }
  return check.entriesVerified;
}

/**
 * Publishes a completed stage. The ledger, the projects, and the route can all have changed while the copy was made, so
 * the request is looked up and planned again under the lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {StagedRun} run
 * @returns {Promise<Record<string, unknown>>}
 */
export async function publishStagedRun(settings, run) {
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const { replay, plan } = await replayOrPlanRun(settings, run);
    if (replay) return replay;
    if (plan.bucketType !== run.bucketType) {
      run.bucketType = plan.bucketType;
      setStagedModes(run);
      fsyncTree(run.stagingDir);
    }
    const intent = {
      schema: OP_INTENT_SCHEMA,
      opId: run.opId,
      op: "run.file",
      payloadDigest: runFilePayloadDigest(run),
      status: "pending",
      phase: "renaming",
      bucketType: plan.bucketType,
      vault: plan.vault,
      projectSlug: plan.projectSlug,
      projectDirIdentity: plan.projectDirIdentity,
      unassignedBucket: plan.unassignedBucket,
      reason: plan.reason,
      stagingDir: run.stagingDir,
      destDir: plan.destDir,
      runsIndexPath: plan.runsIndexPath,
      runsIndexEntry: plan.runsIndexEntry,
      unassignedIndexPath: plan.unassignedIndexPath,
      unassignedIndexEntry: plan.unassignedIndexEntry,
      manifestSha256: run.manifestSha256,
      producer: run.producer,
      id: run.id,
      createdAt: nowIsoUtc(),
    };
    try {
      writeOpIntent(settings.stateDir, intent);
      run.ledgerOwnsStage = true;
    } catch (err) {
      run.ledgerOwnsStage = runStageRetainedByIntent(settings.stateDir, intent);
      throw err;
    }
    const committed = await finishPendingRunFileOp(settings, intent, { firstAttempt: true });
    return {
      .../** @type {Record<string, unknown>} */ (committed.result),
      unassignedBucket: plan.unassignedBucket,
      reason: plan.reason,
    };
  });
}

/**
 * Commits a run folder directly on the canonical host from a local source directory. Copies outside every project and
 * without the vault-write lock, which it takes only to plan and to publish.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {any} params
 * @returns {Promise<Record<string, unknown>>}
 */
export async function commitRunLocalCanonical(settings, params) {
  validateOpId(params.opId);
  validateRunManifest(params.manifest, {
    producer: params.producer,
    id: params.id,
    manifestSha256: params.manifestSha256,
  });
  const { replay, run } = await openRunStage(settings, {
    ...runFilingRequest(params),
    sourcePath: params.sourcePath,
  });
  if (replay) return replay;
  try {
    for (const entry of run.manifest.entries) {
      if (entry.type !== "file") continue;
      const dst = join(run.stagingDir, ...entry.stored_relpath.split("/"));
      assertPathInside(run.stagingDir, dst);
      copyFileUnsynced(join(params.sourcePath, ...entry.original_relpath.split("/")), dst, { mode: 0o600 });
    }
    completeRunStage(settings, run);
    return await publishStagedRun(settings, run);
  } finally {
    closeRunStage(settings, run);
  }
}

/**
 * Live canonical run verification (`run.verify`): repairs any pending `ops` intent for this opId first,
 * then executes complete no-follow final-tree + all-required-indexes verification on disk.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   opId?: string | null,
 *   bucketType: "assigned" | "unassigned",
 *   destDir: string,
 *   runsIndexPath: string,
 *   unassignedIndexPath?: string | null,
 *   producer: string,
 *   id: string,
 *   manifestSha256: string,
 * }} params
 */
export async function verifyRunCanonical(settings, params) {
  try {
    const opId = validateOpId(params.opId);
    return await withLock(settings.stateDir, "vault", "vault-write", async () => {
      let intent = readOpIntent(settings.stateDir, opId);
      if (
        intent?.op !== "run.file" ||
        intent.producer !== params.producer ||
        intent.id !== params.id ||
        intent.manifestSha256 !== params.manifestSha256
      ) {
        return { ok: false, error: "run verification request does not match its canonical operation" };
      }
      const promotedView = findPromotedRunIntentView(settings.stateDir, intent);
      if (promotedView) {
        const matchesAssigned =
          params.bucketType === "assigned" &&
          params.destDir === promotedView.destDir &&
          params.runsIndexPath === promotedView.runsIndexPath &&
          (params.unassignedIndexPath ?? null) === null;
        const matchesOriginal =
          params.bucketType === intent.bucketType &&
          params.destDir === intent.destDir &&
          params.runsIndexPath === intent.runsIndexPath &&
          (params.unassignedIndexPath ?? null) === (intent.unassignedIndexPath ?? null);
        if (!matchesAssigned && !matchesOriginal) {
          return { ok: false, error: "run verification request does not match its canonical operation" };
        }
        return { ok: true, ...verifyRunIntent(settings, promotedView) };
      }
      if (
        intent.bucketType !== params.bucketType ||
        intent.destDir !== params.destDir ||
        intent.runsIndexPath !== params.runsIndexPath ||
        (intent.unassignedIndexPath ?? null) !== (params.unassignedIndexPath ?? null)
      ) {
        return { ok: false, error: "run verification request does not match its canonical operation" };
      }
      if (intent.status === "pending") intent = await finishPendingRunFileOp(settings, intent);
      return { ok: true, ...verifyRunIntent(settings, intent) };
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Rebuilds `runs-index.jsonl` for a canonical project's `work/` directory under `index-<hash>` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {import("./ops.mjs").MutationInput & { vault?: string | null }} [opts]
 */
export async function rebuildProjectRunIndex(settings, slugOrId, opts = {}) {
  const identity = mutationIdentity("run.rebuild_index", { slug: slugOrId, vault: opts.vault ?? null }, opts);
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing) {
      if (existing.status === "committed") assertReplayProjectUnsealed(settings, existing);
      const complete =
        existing.status === "committed"
          ? existing
          : await withLock(settings.stateDir, "index", indexLockName(dirname(String(existing.targetPath))), async () =>
              finishPendingFileReplacement(settings, existing),
            );
      return /** @type {{ indexPath: string, count: number, skipped: string[] }} */ (complete.result);
    }
    const match = findProject(settings, slugOrId, { vault: opts.vault ?? null, includeArchived: true });
    if (match.sealed) {
      throw errorFromKey("project_sealed", { slug: match.slug }, 3);
    }
    if (match.archived) {
      throw errorFromKey("project_archived", { slug: match.slug }, 3);
    }
    const workDir = join(match.dir, "work");
    const indexPath = join(workDir, "runs-index.jsonl");
    assertRealPathInside(requireVault(settings, match.vault).root, indexPath);
    return withLock(settings.stateDir, "index", indexLockName(workDir), async () => {
      const st = lstatSync(indexPath, { throwIfNoEntry: false });
      if (st && !st.isFile()) throw errorFromKey("path_escape", { path: indexPath }, 2);
      const raw = st ? readFileSync(indexPath) : null;
      const { rendered, result } = planRunsIndexRebuild(workDir);
      return replaceFileWithIntent(settings, identity, {
        owner: operationProjectOwner(match),
        targetPath: indexPath,
        raw,
        rendered,
        result,
      });
    });
  });
}

/**
 * Verifies an intact source directory (or partially cleaned quarantine directory) against the manifest
 * without following symlinks.
 * @param {string} dirPath
 * @param {import("./run-verify.mjs").RunManifest} manifest
 * @param {{ allowPartiallyCleaned?: boolean, allowOpenedRoot?: boolean }} [opts] `allowPartiallyCleaned` accepts missing
 *   entries, and folders that cleanup made writable. `allowOpenedRoot` accepts only the folder itself made writable.
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
function verifyOriginDirAgainstManifest(dirPath, manifest, opts = {}) {
  if (!existsSync(dirPath)) return { ok: false, error: `directory missing: ${dirPath}` };
  const rootSt = lstatSync(dirPath);
  const rootMode = rootSt.mode & 0o777;
  const isFolderMode = (/** @type {number} */ mode, /** @type {number} */ recorded) =>
    mode === recorded || (opts.allowPartiallyCleaned === true && mode === (recorded | 0o700));
  if (
    !rootSt.isDirectory() ||
    (rootSt.mode & 0o7000) !== 0 ||
    (manifest.root_mode !== undefined &&
      !isFolderMode(rootMode, manifest.root_mode) &&
      !(opts.allowOpenedRoot === true && rootMode === (manifest.root_mode | 0o700)))
  ) {
    return { ok: false, error: `unexpected source directory or permission bits: ${dirPath}` };
  }

  /** @type {Map<string, import("./run-verify.mjs").ManifestEntry>} */
  const expected = new Map();
  for (const e of manifest.entries) expected.set(e.original_relpath, e);

  /** @type {Set<string>} */
  const observed = new Set();
  /** @type {string | null} */
  let errMsg = null;

  const walk = (/** @type {string} */ absDir, /** @type {string} */ relPrefix) => {
    if (errMsg) return;
    for (const name of readdirSync(absDir)) {
      if (errMsg) return;
      const full = join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const exp = expected.get(rel);
      if (!exp) {
        errMsg = `unexpected entry appeared in source/quarantine: ${rel}`;
        return;
      }
      observed.add(rel);
      const st = lstatSync(full);
      if (exp.type === "symlink") {
        if (!st.isSymbolicLink() || readlinkSync(full) !== exp.target) {
          errMsg = `symlink drifted at ${rel}`;
          return;
        }
      } else if (exp.type === "dir") {
        if (!st.isDirectory() || !isFolderMode(st.mode & 0o7777, exp.mode)) {
          errMsg = `directory drifted at ${rel}`;
          return;
        }
        walk(full, rel);
      } else if (exp.type === "file") {
        if (
          !st.isFile() ||
          (st.mode & 0o7777) !== exp.mode ||
          st.size !== exp.size ||
          sha256File(full) !== exp.sha256
        ) {
          errMsg = `file drifted at ${rel}`;
          return;
        }
      }
    }
  };
  walk(dirPath, "");
  if (errMsg) return { ok: false, error: errMsg };
  if (!opts.allowPartiallyCleaned && observed.size !== expected.size) {
    return { ok: false, error: `source entry count drifted: expected ${expected.size}, got ${observed.size}` };
  }
  return { ok: true };
}

/** @param {RunJournal} journal */
function requireJournalRouting(journal) {
  if (!journal.routingRequest) {
    throw errorFromKey(
      "invalid_argument",
      { name: "run journal", detail: `saved routing is missing for ${journal.id}` },
      2,
    );
  }
  return journal.routingRequest;
}

/**
 * The error for a source that no longer matches its journal. Cleanup may have renamed it already, so it names the folder.
 * @param {RunJournal} journal
 */
function sourceDrifted(journal) {
  const hidden = journal.quarantinePath;
  const path = hidden !== null && existsSync(hidden) ? hidden : journal.sourcePath;
  return errorFromKey("run_source_drifted", { id: journal.id, path }, 1);
}

/**
 * Checks that the disk agrees with the journal's state. A device number can change when the computer restarts, so only
 * the inode is compared, and every caller that goes on to change something checks the folder's whole content first.
 * @param {RunJournal} journal
 */
function inspectJournalLocation(journal) {
  const opId = validateOpId(journal.opId);
  if (!journal.id || journal.id.includes("/") || journal.id.includes("\\") || journal.id.includes("\0")) {
    throw sourceDrifted(journal);
  }
  const quarantinePath = join(dirname(journal.sourcePath), `.projects-cleanup-${journal.id}-${opId}`);
  const source = lstatSync(journal.sourcePath, { throwIfNoEntry: false });
  const quarantine = lstatSync(quarantinePath, { throwIfNoEntry: false });
  const drift = () => sourceDrifted(journal);
  if (journal.quarantinePath !== null && journal.quarantinePath !== quarantinePath) throw drift();
  if (source && quarantine) throw drift();
  const here = source ?? quarantine;
  if (here && (!here.isDirectory() || here.ino !== journal.sourceDevIno.ino)) throw drift();
  switch (journal.state) {
    case "manifested":
    case "copied_and_indexed":
    case "committed_and_indexed":
      if (!source || quarantine) throw drift();
      break;
    case "quarantine_planned":
      if ((!source && !quarantine) || journal.quarantinePath !== quarantinePath) throw drift();
      break;
    case "quarantined":
      if (source || !quarantine || journal.quarantinePath !== quarantinePath) throw drift();
      break;
    case "quarantine_unlink_planned":
      if (source || journal.quarantinePath !== quarantinePath) throw drift();
      break;
    case "cleaned":
      if (here) throw drift();
      break;
    default:
      throw drift();
  }
  return { quarantinePath, hasSource: Boolean(source), hasQuarantine: Boolean(quarantine) };
}

/**
 * A pending rename must still have the complete inventory, on either side of the rename. Cleanup makes the folder itself
 * writable before it renames it.
 * @param {RunJournal} journal
 * @param {ReturnType<typeof inspectJournalLocation>} location
 */
function requireIntactJournalTree(journal, location) {
  const path = location.hasSource ? journal.sourcePath : location.quarantinePath;
  if (!verifyOriginDirAgainstManifest(path, journal.manifest, { allowOpenedRoot: true }).ok) {
    throw sourceDrifted(journal);
  }
}

/** @param {RunJournal} journal */
function requireCleanupRootMode(journal) {
  if (journal.manifest.root_mode === undefined) {
    throw sourceDrifted(journal);
  }
}

/** Finds seals anywhere in a tree that cleanup would move or remove, without following descendant links. @param {string} path */
function sealedCleanupTree(path) {
  const inherited = sealedAncestor(path);
  if (inherited) return inherited;
  /** @param {string} dir @returns {string | null} */
  function nested(dir) {
    if (hasSealMarker(dir)) return dir;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = join(dir, entry.name);
      if (!lstatSync(child, { throwIfNoEntry: false })?.isDirectory()) continue;
      const sealed = nested(child);
      if (sealed) return sealed;
    }
    return null;
  }
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? nested(path) : null;
}

/** @param {import("./settings.mjs").ResolvedSettings} settings @param {...string} paths */
function assertCleanupOutsideCanonicalStorage(settings, ...paths) {
  const protectedRoots = [
    settings.unassignedRoot,
    ...Object.values(settings.vaults).flatMap((vault) =>
      [vault.projectsDir, vault.archiveDir, vault.recordsDir].map((zone) => join(vault.root, zone)),
    ),
  ];
  for (const path of paths) {
    const sealed = sealedCleanupTree(path);
    if (sealed) throw errorFromKey("project_sealed", { slug: basename(sealed) }, 3);
    for (const dest of protectedRoots) {
      if (pathsOverlap(path, dest)) throw errorFromKey("run_overlap", { source: path, dest }, 2);
    }
  }
}

/**
 * Returns an updated journal when a successful live canonical verification reports a promoted
 * destination (for example, after `unassigned.assign` on a remote host or via `ops.recover`).
 * Caller holds the rank-1 run lock.
 * @param {RunJournal} journal
 * @param {Record<string, unknown>} vRes
 * @returns {{ journal: RunJournal, changed: boolean }}
 */
function syncJournalFromVerifyResult(journal, vRes) {
  if (
    (vRes.bucketType !== "assigned" && vRes.bucketType !== "unassigned") ||
    typeof vRes.destDir !== "string" ||
    typeof vRes.runsIndexPath !== "string"
  ) {
    return { journal, changed: false };
  }
  const nextVault = typeof vRes.vault === "string" ? vRes.vault : null;
  const nextProjectSlug = typeof vRes.projectSlug === "string" ? vRes.projectSlug : null;
  const nextUnassignedIndexPath = typeof vRes.unassignedIndexPath === "string" ? vRes.unassignedIndexPath : null;
  const nextUnassignedBucket = typeof vRes.unassignedBucket === "string" ? vRes.unassignedBucket : null;
  const nextReason = typeof vRes.reason === "string" ? vRes.reason : journal.reason;
  const changed =
    journal.bucketType !== vRes.bucketType ||
    (journal.vault ?? null) !== nextVault ||
    (journal.projectSlug ?? null) !== nextProjectSlug ||
    journal.destDir !== vRes.destDir ||
    journal.runsIndexPath !== vRes.runsIndexPath ||
    (journal.unassignedIndexPath ?? null) !== nextUnassignedIndexPath ||
    (journal.unassignedBucket ?? null) !== nextUnassignedBucket ||
    (journal.reason ?? null) !== (nextReason ?? null);
  if (!changed) return { journal, changed: false };
  return {
    changed: true,
    journal: {
      ...journal,
      bucketType: vRes.bucketType,
      vault: nextVault,
      projectSlug: nextProjectSlug,
      destDir: vRes.destDir,
      runsIndexPath: vRes.runsIndexPath,
      unassignedIndexPath: nextUnassignedIndexPath,
      unassignedBucket: nextUnassignedBucket,
      reason: nextReason,
      updatedAt: nowIsoUtc(),
    },
  };
}

/** Gives the owner full access to a folder. @param {string} path */
function letOwnerIn(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isDirectory() && (st.mode & 0o700) !== 0o700) chmodSync(path, (st.mode & 0o7777) | 0o700);
}

/**
 * Lets the owner delete what the inventoried folders hold. A folder without write permission keeps its entries.
 * @param {string} root
 * @param {import("./run-verify.mjs").RunManifest} manifest
 */
function makeFoldersWritable(root, manifest) {
  const folders = manifest.entries.flatMap((e) => (e.type === "dir" ? [e.original_relpath] : []));
  // Parents first, so that every folder can be reached.
  for (const rel of ["", ...folders.sort()]) {
    letOwnerIn(join(root, ...rel.split("/")));
  }
}

/**
 * Executes quarantine-planned source-last cleanup strictly when BOTH `journal.deleteAuthorized === true`
 * AND `invokeDelete === true`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {RunJournal} journal
 * @param {string} jPath
 * @param {(j: RunJournal) => Promise<{ ok: boolean, error?: string, [key: string]: unknown }>} verifyCanonicalFn
 * @param {{ firstAttempt?: boolean }} [opts] Set right after this process filed the run. The source is then checked once
 *   just before the rename and once after it, without the repeats that a resumed cleanup needs.
 * @returns {Promise<RunJournal>}
 */
async function executeVerifiedCleanup(settings, journal, jPath, verifyCanonicalFn, opts = {}) {
  if (journal.deleteAuthorized !== true) {
    throw new Error(`Refused cleanup for ${journal.id}: deleteAuthorized is not true`);
  }
  requireCleanupRootMode(journal);
  // Always run live canonical run.verify FIRST before touching source or quarantine!
  const vRes = await verifyCanonicalFn(journal);
  if (!vRes.ok) {
    throw errorFromKey(
      "run_verify_failed",
      { id: journal.id, detail: vRes.error ?? "canonical verification failed" },
      1,
    );
  }

  const synced = syncJournalFromVerifyResult(journal, vRes);
  let cur = { ...synced.journal };
  if (synced.changed) {
    writeJsonAtomic(jPath, cur, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
  }
  const sourceParent = dirname(cur.sourcePath);
  const location = inspectJournalLocation(cur);
  const { quarantinePath, hasSource } = location;
  assertCleanupOutsideCanonicalStorage(settings, cur.sourcePath, quarantinePath);
  syncPublishedFile(jPath);

  // Persist the rename plan before moving the intact source.
  if (cur.state === "committed_and_indexed" || cur.state === "quarantine_planned") {
    if (!opts.firstAttempt || !hasSource) requireIntactJournalTree(cur, location);
    if (hasSource) {
      cur = {
        ...cur,
        state: "quarantine_planned",
        quarantinePath,
        updatedAt: nowIsoUtc(),
      };
      writeJsonAtomic(jPath, cur, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
      const beforeRename = inspectJournalLocation(cur);
      assertCleanupOutsideCanonicalStorage(settings, cur.sourcePath, quarantinePath);
      requireIntactJournalTree(cur, beforeRename);
      if (beforeRename.hasSource) {
        letOwnerIn(cur.sourcePath); // macOS 15 renames only a folder its owner may write to.
        renameSync(cur.sourcePath, quarantinePath);
      }
    }
    fsyncDir(sourceParent);
    const relocated = inspectJournalLocation(cur);
    if (!relocated.hasQuarantine) throw sourceDrifted(cur);
    requireIntactJournalTree(cur, relocated);
    cur = {
      ...cur,
      state: "quarantined",
      quarantinePath,
      updatedAt: nowIsoUtc(),
    };
    writeJsonAtomic(jPath, cur, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
  }

  // Step 2: Re-verify quarantine identity + remaining inventoried entries, unlink ONLY inventoried entries.
  if (cur.state === "quarantined") {
    const { quarantinePath: qPath } = inspectJournalLocation(cur);
    {
      if (
        !opts.firstAttempt &&
        !verifyOriginDirAgainstManifest(qPath, cur.manifest, { allowPartiallyCleaned: true }).ok
      ) {
        throw sourceDrifted(cur);
      }
      assertCleanupOutsideCanonicalStorage(settings, cur.sourcePath, qPath);

      const realQPath = resolveWithExistingRealpath(qPath);
      const lstatExists = (/** @type {string} */ target) => Boolean(lstatSync(target, { throwIfNoEntry: false }));
      const safeQuarantineChild = (/** @type {string} */ relPosix) => {
        const candidate = resolve(realQPath, ...relPosix.split("/"));
        assertPathInside(realQPath, dirname(candidate));
        if (candidate === realQPath || !isPathInside(realQPath, candidate)) {
          throw errorFromKey("path_escape", { path: relPosix }, 2);
        }
        return candidate;
      };
      makeFoldersWritable(realQPath, cur.manifest);
      // Unlink inventoried symlinks FIRST (without following them), then regular files.
      for (const entry of cur.manifest.entries) {
        if (entry.type !== "symlink") continue;
        const p = safeQuarantineChild(entry.original_relpath);
        if (lstatExists(p)) unlinkSync(p);
      }
      for (const entry of cur.manifest.entries) {
        if (entry.type !== "file") continue;
        const p = safeQuarantineChild(entry.original_relpath);
        if (lstatExists(p)) unlinkSync(p);
      }
      // Remove inventoried directories deepest-first.
      const dirs = cur.manifest.entries
        .filter((e) => e.type === "dir")
        .sort((a, b) => b.original_relpath.split("/").length - a.original_relpath.split("/").length);
      for (const d of dirs) {
        const p = safeQuarantineChild(d.original_relpath);
        if (lstatExists(p)) rmdirSync(p);
      }
      fsyncDir(qPath);
    }
    cur = { ...cur, state: "quarantine_unlink_planned", updatedAt: nowIsoUtc() };
    writeJsonAtomic(jPath, cur, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
  }

  if (cur.state === "quarantine_unlink_planned") {
    const { hasQuarantine } = inspectJournalLocation(cur);
    if (hasQuarantine) {
      const qCheck = verifyOriginDirAgainstManifest(quarantinePath, cur.manifest, { allowPartiallyCleaned: true });
      if (!qCheck.ok) throw sourceDrifted(cur);
      assertCleanupOutsideCanonicalStorage(settings, cur.sourcePath, quarantinePath);
      rmdirSync(quarantinePath);
    }
    fsyncDir(sourceParent);
    cur = {
      ...cur,
      state: "cleaned",
      updatedAt: nowIsoUtc(),
      cleanedAt: nowIsoUtc(),
    };
    writeJsonAtomic(jPath, cur, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
  }

  return cur;
}

/**
 * Takes the inventory of a source folder under a new operation ID.
 * @param {string} sourcePath
 * @param {{ producer: string, id: string, routingRequest: PersistedRunRoutingRequest, deleteAuthorized: boolean }} run
 * @returns {RunJournal}
 */
function inventoryRun(sourcePath, run) {
  const originalBasename = basename(sourcePath);
  const { manifest, manifestSha256 } = buildRunManifest(sourcePath, {
    producer: run.producer,
    id: run.id,
    originalBasename,
    normalizedDirName: normalizeRunDirName(originalBasename),
  });
  return {
    schema: RUN_JOURNAL_SCHEMA,
    opId: newOpId(),
    producer: run.producer,
    id: run.id,
    sourcePath,
    sourceDevIno: statIdentity(sourcePath),
    manifestSha256,
    manifest,
    routingRequest: run.routingRequest,
    bucketType: null,
    destDir: null,
    runsIndexPath: null,
    unassignedIndexPath: null,
    unassignedBucket: null,
    reason: null,
    deleteAuthorized: run.deleteAuthorized,
    state: "manifested",
    quarantinePath: null,
    updatedAt: nowIsoUtc(),
  };
}

/**
 * Asks the canonical host for the intent of an operation. Returns null when the host never recorded one.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} opId
 * @param {((opId: string) => Promise<Record<string, unknown> | null>) | undefined} lookupOpFn
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function lookupRunOperation(settings, opId, lookupOpFn) {
  if (lookupOpFn) return lookupOpFn(opId);
  if (settings.transport.mode !== "ssh") return readOpIntent(settings.stateDir, opId);
  const { callSshRpc } = await import("./rpc.mjs");
  return callSshRpc(settings, "op.status", { opId });
}

/**
 * Returns the journal a retry commits. While the source is as inventoried, that is the saved one. When the source
 * changed and the host never recorded the operation, nothing was filed, so the run gets a new inventory and a new
 * operation ID and keeps its saved routing. Caller holds the rank-1 run lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {RunJournal} journal
 * @param {string} jPath
 * @param {((opId: string) => Promise<Record<string, unknown> | null>) | undefined} lookupOpFn
 */
async function refreshManifestedJournal(settings, journal, jPath, lookupOpFn) {
  if (verifyOriginDirAgainstManifest(journal.sourcePath, journal.manifest).ok) return journal;
  const routing = requireJournalRouting(journal);
  if (await lookupRunOperation(settings, journal.opId, lookupOpFn)) throw sourceDrifted(journal);
  const runJson = readRunJson(journal.sourcePath);
  if (runJson.producer !== journal.producer || runJson.id !== journal.id) throw sourceDrifted(journal);
  const described = describeRun(runJson);
  if (described.state === "running") throw errorFromKey("run_still_running", { path: journal.sourcePath }, 2);
  const next = inventoryRun(journal.sourcePath, { ...journal, routingRequest: { ...routing, ...described } });
  writeJsonAtomic(jPath, next, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
  return next;
}

/**
 * Commits the inventory of a `manifested` journal, records where the host put it, and cleans up the source when both
 * the journal and this command allow that. Caller holds the rank-1 run lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {RunJournal} journal
 * @param {string} jPath
 * @param {{
 *   cleanup: boolean,
 *   firstAttempt?: boolean,
 *   commitFn: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   verifyCanonical: (j: RunJournal) => Promise<{ ok: boolean, error?: string, [key: string]: unknown }>,
 * }} opts
 * @returns {Promise<RunJournal>}
 */
async function commitManifestedRun(settings, journal, jPath, opts) {
  const receipt = await opts.commitFn({
    opId: journal.opId,
    sourcePath: journal.sourcePath,
    manifest: journal.manifest,
    manifestBytes: Buffer.from(`${JSON.stringify(journal.manifest, null, 2)}\n`, "utf8"),
    manifestSha256: journal.manifestSha256,
    producer: journal.producer,
    id: journal.id,
    ...requireJournalRouting(journal),
  });
  const cleanup = opts.cleanup && journal.deleteAuthorized;
  /** @type {RunJournal} */
  const committed = {
    ...journal,
    bucketType: /** @type {"assigned" | "unassigned"} */ (receipt.bucketType),
    vault: typeof receipt.vault === "string" ? receipt.vault : null,
    projectSlug: typeof receipt.projectSlug === "string" ? receipt.projectSlug : null,
    destDir: String(receipt.destDir),
    runsIndexPath: String(receipt.runsIndexPath),
    unassignedIndexPath: typeof receipt.unassignedIndexPath === "string" ? receipt.unassignedIndexPath : null,
    unassignedBucket: typeof receipt.unassignedBucket === "string" ? receipt.unassignedBucket : null,
    reason: typeof receipt.reason === "string" ? receipt.reason : null,
    state: cleanup ? "committed_and_indexed" : "copied_and_indexed",
    updatedAt: nowIsoUtc(),
  };
  writeJsonAtomic(jPath, committed, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
  if (!cleanup) return committed;
  return executeVerifiedCleanup(settings, committed, jPath, opts.verifyCanonical, { firstAttempt: opts.firstAttempt });
}

/** What a filing reports about a run. @param {RunJournal} journal @param {boolean} deleted */
function filingResult(journal, deleted) {
  return {
    status: journal.state,
    producer: journal.producer,
    id: journal.id,
    destDir: journal.destDir,
    bucketType: journal.bucketType,
    unassignedBucket: journal.unassignedBucket,
    reason: journal.reason,
    deleted,
  };
}

/**
 * Origin-side delegated-run filing workflow supporting live callbacks, copy-only reconcile,
 * delete-authorized reconcile, and crash recovery under strict lock order `(1) run -> (2) vault -> (4) index`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   runFolder: string,
 *   mode: "callback" | "reconcile-copy" | "reconcile-delete",
 *   env?: NodeJS.ProcessEnv,
 *   originCwd?: string | null,
 *   explicitProject?: string | null,
 *   explicitVault?: string | null,
 *   commitFn: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   verifyFn: (req: Record<string, unknown>) => Promise<{ ok: boolean, error?: string, [key: string]: unknown }>,
 *   lookupOpFn?: (opId: string) => Promise<Record<string, unknown> | null>,
 *   hostRecords?: HostRecords,
 * }} opts
 */
export async function fileRunOrigin(settings, opts) {
  const env = opts.env ?? process.env;
  const requestCleanup = opts.mode === "callback" || opts.mode === "reconcile-delete";
  const absFolder = resolve(opts.runFolder);
  const resolvedFolder = resolveWithExistingRealpath(absFolder);
  const hostRecords = opts.hostRecords ?? openHostRecords(settings.hostRecoveryRoots);

  // Determine producer & id for lock acquisition: try run.json first, fallback to env vars if crashed post-quarantine!
  /** @type {Record<string, unknown> | null} */
  let runJson = null;
  if (existsSync(join(absFolder, "run.json"))) {
    runJson = readRunJson(absFolder);
  }
  const producer = strOrNull(runJson?.producer) ?? strOrNull(env.PI_DELEGATED_RUN_PRODUCER);
  const id = strOrNull(runJson?.id) ?? strOrNull(env.PI_DELEGATED_RUN_ID);
  if (!producer || !id) {
    throw errorFromKey("run_invalid_invocation", { detail: `cannot determine run producer/id for ${absFolder}` }, 2);
  }

  // Validate callback environment BEFORE any journal replay!
  if (opts.mode === "callback") {
    if (runJson) {
      attestRunOrigin(resolvedFolder, runJson, env, settings, { mode: "callback", hostRecords });
    } else {
      assertCallbackFolder(env, absFolder, resolvedFolder);
      assertRunFolderName(resolvedFolder, id);
    }
  }

  return withLock(settings.stateDir, "run", runLockName(producer, id), async () => {
    const jPath = runJournalPath(settings.stateDir, producer, id);
    const journal = readRunJournal(settings.stateDir, jPath, { producer, id });

    // Enforce exact producer, id, and sourcePath binding on ANY existing journal!
    if (journal) {
      const sameSource =
        resolve(journal.sourcePath) === absFolder ||
        resolve(journal.sourcePath) === resolvedFolder ||
        resolveWithExistingRealpath(journal.sourcePath) === resolvedFolder;
      if (journal.producer !== producer || journal.id !== id || !sameSource) {
        throw errorFromKey("run_journal_conflict", { producer, id, existingPath: journal.sourcePath }, 2);
      }
      inspectJournalLocation(journal);
      syncPublishedFile(jPath);
    }

    // 1. Journal-first recovery: check cleaned state after validating callback + sourcePath binding.
    if (journal?.state === "cleaned") {
      return filingResult(journal, false);
    }
    const cleanupPaths = [
      journal?.sourcePath ?? resolvedFolder,
      ...(journal?.quarantinePath ? [journal.quarantinePath] : []),
    ];
    const sealedSource = opts.mode === "callback" && requestCleanup && cleanupPaths.some(sealedCleanupTree);
    const activeHostPid =
      opts.mode === "callback" && requestCleanup
        ? findHostOwnedRunAttestation(
            journal?.sourcePath ?? resolvedFolder,
            runJson ?? { id },
            settings.hostRecoveryRoots,
            hostRecords,
          ).activeHostPid
        : null;
    const activeHostSource = opts.mode === "callback" && requestCleanup && activeHostPid !== null;
    const invokeDelete = requestCleanup && !sealedSource && !activeHostSource;
    if (invokeDelete) {
      assertCleanupOutsideCanonicalStorage(settings, ...cleanupPaths);
      if (journal) requireCleanupRootMode(journal);
    }

    /** @param {RunJournal} j */
    const verifyCanonical = async (j) => {
      return opts.verifyFn({
        opId: j.opId,
        bucketType: j.bucketType,
        destDir: j.destDir,
        runsIndexPath: j.runsIndexPath,
        unassignedIndexPath: j.unassignedIndexPath,
        producer: j.producer,
        id: j.id,
        manifestSha256: j.manifestSha256,
      });
    };

    // 2. Handle existing journal states strictly honoring source identity & dual deletion gate!
    if (journal) {
      if (!invokeDelete) {
        // Copy-only mode (reconcile-runs --apply): ZERO deletions in EVERY journal state!
        if (
          journal.state === "copied_and_indexed" ||
          journal.state === "committed_and_indexed" ||
          journal.state === "quarantine_planned" ||
          journal.state === "quarantined" ||
          journal.state === "quarantine_unlink_planned"
        ) {
          if (
            journal.state === "copied_and_indexed" ||
            journal.state === "committed_and_indexed" ||
            journal.state === "quarantine_planned"
          ) {
            requireIntactJournalTree(journal, inspectJournalLocation(journal));
          }
          const v = await verifyCanonical(journal);
          if (!v.ok) {
            throw errorFromKey("run_verify_failed", { id, detail: v.error ?? "verification failed" }, 1);
          }
          const synced = syncJournalFromVerifyResult(journal, v);
          const activeJournal = synced.journal;
          if (synced.changed) {
            writeJsonAtomic(jPath, activeJournal, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
          }
          return filingResult(activeJournal, false);
        }
      } else {
        if (journal.state === "copied_and_indexed") {
          // Explicit promotion from copy-only -> delete-authorized after live canonical verify + exact dev/ino & intact source re-check!
          const v = await verifyCanonical(journal);
          if (!v.ok) {
            throw errorFromKey("run_verify_failed", { id, detail: v.error ?? "canonical verification failed" }, 1);
          }
          requireIntactJournalTree(journal, inspectJournalLocation(journal));
          const synced = syncJournalFromVerifyResult(journal, v);
          const promoted = {
            ...synced.journal,
            deleteAuthorized: true,
            state: /** @type {const} */ ("committed_and_indexed"),
            updatedAt: nowIsoUtc(),
          };
          writeJsonAtomic(jPath, promoted, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
          const cleaned = await executeVerifiedCleanup(settings, promoted, jPath, verifyCanonical);
          return filingResult(cleaned, true);
        }
        if (
          (journal.state === "committed_and_indexed" ||
            journal.state === "quarantine_planned" ||
            journal.state === "quarantined" ||
            journal.state === "quarantine_unlink_planned") &&
          journal.deleteAuthorized === true
        ) {
          const cleaned = await executeVerifiedCleanup(settings, journal, jPath, verifyCanonical);
          return filingResult(cleaned, true);
        }
      }

      // 2b. Manifested retry with the saved inventory, routing, and operation ID.
      if (journal.state === "manifested") {
        const ready = await refreshManifestedJournal(settings, journal, jPath, opts.lookupOpFn);
        const deleteAuthorized =
          !sealedSource &&
          !activeHostSource &&
          (journal.deleteAuthorized || (opts.mode === "reconcile-delete" && invokeDelete));
        const filed = await commitManifestedRun(settings, { ...ready, deleteAuthorized }, jPath, {
          cleanup: invokeDelete,
          commitFn: opts.commitFn,
          verifyCanonical,
        });
        return filingResult(filed, filed.state === "cleaned");
      }
    }

    // 3. Fresh run: require intact run folder + run.json.
    if (!runJson) {
      runJson = readRunJson(absFolder);
    }
    const attested = attestRunOrigin(resolvedFolder, runJson, env, settings, {
      mode: opts.mode,
      originCwd: opts.originCwd,
      explicitProject: opts.explicitProject,
      explicitVault: opts.explicitVault,
      hostRecords,
    });
    const manifested = inventoryRun(resolvedFolder, {
      producer: attested.producer,
      id: attested.id,
      routingRequest: {
        state: attested.state,
        startedAt: attested.startedAt,
        endedAt: attested.endedAt,
        explicitVault: attested.explicitVault,
        explicitProject: attested.explicitProject,
        attestedCwd: attested.attestedCwd,
        attestedSession: attested.attestedSession,
        attestedCwdGitRoot: attested.attestedCwdGitRoot,
        attestedSessionGitRoot: attested.attestedSessionGitRoot,
        originFolderMap: settings.folderMap,
      },
      deleteAuthorized: invokeDelete,
    });
    writeJsonAtomic(jPath, manifested, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
    const filed = await commitManifestedRun(settings, manifested, jPath, {
      cleanup: invokeDelete,
      firstAttempt: true,
      commitFn: opts.commitFn,
      verifyCanonical,
    });
    return filingResult(filed, filed.state === "cleaned");
  });
}

/**
 * Origin-side recovery command (`project recover-runs`): scans `<stateDir>/runs/*.json`.
 * NEVER upgrades `deleteAuthorized` and NEVER touches `copied_and_indexed` or `deleteAuthorized !== true` journals.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   commitFn: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   verifyFn: (req: Record<string, unknown>) => Promise<{ ok: boolean, error?: string }>,
 *   lookupOpFn?: (opId: string) => Promise<Record<string, unknown> | null>,
 * }} opts
 */
export async function recoverRunsOrigin(settings, opts) {
  const dir = join(settings.stateDir, "runs");
  /** @type {Record<string, unknown>[]} */
  const recovered = [];
  /** @type {Record<string, unknown>[]} */
  const skipped = [];
  /** @type {Record<string, unknown>[]} */
  const failed = [];

  /** @type {string[]} */
  let names;
  try {
    const confined = assertRealPathInside(settings.stateDir, dir);
    const st = lstatSync(confined, { throwIfNoEntry: false });
    if (!st) return { recovered, skipped, failed };
    if (!st.isDirectory()) throw errorFromKey("path_escape", { path: dir }, 2);
    names = readdirSync(confined).sort();
  } catch (err) {
    failed.push({ path: dir, error: err instanceof Error ? err.message : String(err) });
    return { recovered, skipped, failed };
  }

  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const jPath = join(dir, name);
    /** @type {RunJournal | null} */
    let initial = null;
    try {
      initial = readRunJournal(settings.stateDir, jPath);
      if (!initial || initial.state === "cleaned") continue;
      if (initial.state === "copied_and_indexed" || initial.deleteAuthorized !== true) {
        skipped.push({
          producer: initial.producer,
          id: initial.id,
          state: initial.state,
          reason: "copy-only or delete not authorized",
        });
        continue;
      }
      const { producer, id } = initial;
      await withLock(settings.stateDir, "run", runLockName(producer, id), async () => {
        const j = readRunJournal(settings.stateDir, jPath, { producer, id });
        if (!j || j.state === "cleaned" || j.state === "copied_and_indexed" || j.deleteAuthorized !== true) {
          return;
        }
        assertCleanupOutsideCanonicalStorage(settings, j.sourcePath, ...(j.quarantinePath ? [j.quarantinePath] : []));
        const verifyCanonical = async (/** @type {RunJournal} */ item) =>
          opts.verifyFn({
            opId: item.opId,
            bucketType: item.bucketType,
            destDir: item.destDir,
            runsIndexPath: item.runsIndexPath,
            unassignedIndexPath: item.unassignedIndexPath,
            producer: item.producer,
            id: item.id,
            manifestSha256: item.manifestSha256,
          });

        let done;
        if (j.state === "manifested") {
          inspectJournalLocation(j);
          syncPublishedFile(jPath);
          const ready = await refreshManifestedJournal(settings, j, jPath, opts.lookupOpFn);
          done = await commitManifestedRun(settings, ready, jPath, {
            cleanup: true,
            commitFn: opts.commitFn,
            verifyCanonical,
          });
        } else {
          done = await executeVerifiedCleanup(settings, j, jPath, verifyCanonical);
        }
        recovered.push({ producer: j.producer, id: j.id, state: done.state, destDir: done.destDir });
      });
    } catch (err) {
      failed.push({
        path: jPath,
        producer: initial?.producer,
        id: initial?.id,
        state: initial?.state,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { recovered, skipped, failed };
}

/**
 * Scans `sourceDir` for completed `delegated-run.v1` run folders (skipping `state === "running"` and non-runs).
 * Folders that cannot be read, or whose `run.json` cannot, are listed in `failed`.
 * @param {string} sourceDir
 */
function scanRunSourceDir(sourceDir) {
  /** @type {{ folder: string, runJson: Record<string, unknown> }[]} */
  const runs = [];
  /** @type {Record<string, unknown>[]} */
  const failed = [];
  if (!existsSync(sourceDir)) return { runs, failed };

  const checkDir = (/** @type {string} */ dir) => {
    try {
      const rjPath = join(dir, "run.json");
      if (lstatSync(rjPath, { throwIfNoEntry: false })?.isFile()) {
        const parsed = JSON.parse(readFileSync(rjPath, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.schema === DELEGATED_RUN_SCHEMA) {
          if (parsed.state !== "running") runs.push({ folder: dir, runJson: parsed });
          return; // Do not recurse inside a run folder.
        }
      }
      for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.isDirectory() && !ent.name.startsWith(".")) checkDir(join(dir, ent.name));
      }
    } catch (err) {
      failed.push({ sourcePath: dir, error: err instanceof Error ? err.message : String(err) });
    }
  };
  checkDir(resolveWithExistingRealpath(sourceDir));
  return { runs, failed };
}

/**
 * Reconciles unfiled delegated-run folders in `--dry-run`, `--apply` (copy-only), or `--apply --delete-source`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   sourceDir: string,
 *   dryRun: boolean,
 *   deleteSource: boolean,
 *   originCwd?: string | null,
 *   explicitProject?: string | null,
 *   explicitVault?: string | null,
 *   commitFn: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   verifyFn: (req: Record<string, unknown>) => Promise<{ ok: boolean, error?: string }>,
 *   previewFn?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
 *   lookupOpFn?: (opId: string) => Promise<Record<string, unknown> | null>,
 * }} opts
 */
export async function reconcileRuns(settings, opts) {
  const realSource = resolveWithExistingRealpath(opts.sourceDir);
  if (opts.deleteSource) {
    if (pathsOverlap(realSource, settings.unassignedRoot)) {
      throw errorFromKey("run_overlap", { source: realSource, dest: settings.unassignedRoot }, 2);
    }
    for (const v of Object.values(settings.vaults)) {
      if (pathsOverlap(realSource, v.root)) {
        throw errorFromKey("run_overlap", { source: realSource, dest: v.root }, 2);
      }
    }
  }

  if (!existsSync(realSource)) {
    process.stderr.write(`${msg("notices", "run_source_dir_missing", { path: opts.sourceDir })}\n`);
  }
  const { runs: items, failed } = scanRunSourceDir(realSource);
  const scanned = items.length + failed.length;
  const hostRecords = openHostRecords(settings.hostRecoveryRoots);
  if (opts.dryRun) {
    /** @type {Record<string, unknown>[]} */
    const planned = [];
    for (const item of items) {
      try {
        const att = attestRunOrigin(item.folder, item.runJson, {}, settings, {
          mode: "reconcile-copy",
          originCwd: opts.originCwd,
          explicitProject: opts.explicitProject,
          explicitVault: opts.explicitVault,
          hostRecords,
        });
        const req = {
          explicitVault: att.explicitVault,
          explicitProject: att.explicitProject,
          attestedCwd: att.attestedCwd,
          attestedSession: att.attestedSession,
          attestedCwdGitRoot: att.attestedCwdGitRoot,
          attestedSessionGitRoot: att.attestedSessionGitRoot,
          originFolderMap: settings.folderMap,
        };
        const journal = readRunJournal(settings.stateDir, runJournalPath(settings.stateDir, att.producer, att.id), att);
        if (journal) {
          if (
            journal.producer !== att.producer ||
            journal.id !== att.id ||
            resolveWithExistingRealpath(journal.sourcePath) !== resolveWithExistingRealpath(item.folder)
          ) {
            throw errorFromKey(
              "run_journal_conflict",
              {
                producer: att.producer,
                id: att.id,
                existingPath: journal.sourcePath,
              },
              2,
            );
          }
          inspectJournalLocation(journal);
        }
        const intact = !journal || verifyOriginDirAgainstManifest(item.folder, journal.manifest).ok;
        if (journal && journal.state !== "manifested" && !intact) throw sourceDrifted(journal);
        let routeRequest = req;
        let saved = journal && journal.state !== "manifested" ? /** @type {Record<string, unknown>} */ (journal) : null;
        if (journal?.state === "manifested") {
          const routing = requireJournalRouting(journal);
          routeRequest = routing;
          const intent = await lookupRunOperation(settings, journal.opId, opts.lookupOpFn);
          if (intent) {
            if (!intact) throw sourceDrifted(journal);
            const digest = runFilePayloadDigest({
              producer: journal.producer,
              id: journal.id,
              manifestSha256: journal.manifestSha256,
              ...routing,
            });
            if (
              intent.opId !== journal.opId ||
              intent.op !== "run.file" ||
              intent.payloadDigest !== digest ||
              intent.producer !== journal.producer ||
              intent.id !== journal.id ||
              intent.manifestSha256 !== journal.manifestSha256 ||
              (intent.status !== "pending" && intent.status !== "committed") ||
              typeof intent.destDir !== "string"
            ) {
              throw errorFromKey("op_id_conflict", { opId: journal.opId }, 4);
            }
            saved = intent;
          }
        }
        const route = saved
          ? {
              bucketType: saved.bucketType,
              vault: saved.vault ?? saved.unassignedBucket,
              project: saved.projectSlug ?? null,
              unassignedBucket: saved.unassignedBucket,
              reason: saved.reason,
              destDir: saved.destDir,
            }
          : opts.previewFn
            ? await opts.previewFn(routeRequest)
            : previewRunRouteCanonical(settings, routeRequest);
        planned.push({
          producer: att.producer,
          id: att.id,
          sourcePath: item.folder,
          ...route,
        });
      } catch (error) {
        failed.push({
          producer: item.runJson.producer,
          id: item.runJson.id,
          sourcePath: item.folder,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { dryRun: true, scanned, planned, filed: [], failed };
  }

  /** @type {Record<string, unknown>[]} */
  const filed = [];
  const mode = opts.deleteSource ? "reconcile-delete" : "reconcile-copy";

  for (const item of items) {
    try {
      const res = await fileRunOrigin(settings, {
        runFolder: item.folder,
        mode,
        env: {},
        originCwd: opts.originCwd,
        explicitProject: opts.explicitProject,
        explicitVault: opts.explicitVault,
        commitFn: opts.commitFn,
        verifyFn: opts.verifyFn,
        lookupOpFn: opts.lookupOpFn,
        hostRecords,
      });
      filed.push(res);
    } catch (err) {
      failed.push({
        sourcePath: item.folder,
        id: String(item.runJson.id ?? ""),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { dryRun: false, scanned, filed, failed };
}
