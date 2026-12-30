// Automatic decision filing adapter (pi-decisions.filing.v1 -> pi-decisions.receipt.v1),
// immutable answer-section enforcement, pin tracking, and safe backlog reconciliation.

import { isUtf8 } from "node:buffer";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { assertOutsideSeal, listCanonicalProjects, splitFrontmatter } from "./charter.mjs";
import { DECISION_ID_RE, DECISION_KIND, DECISION_PRODUCER, filedPinPath } from "./filed-kinds.mjs";
import { pathsOverlap, resolveGitCommonRoot, resolveWithExistingRealpath, sha256, sha256File } from "./io.mjs";
import {
  fileRecordCanonical,
  pendingFilingReplacement,
  resolveFiledPin,
  validateMarkdownFile,
} from "./markdown-filing.mjs";
import { errorFromKey } from "./messages.mjs";
import { mutationIdentity } from "./ops.mjs";
import { resolveFilingTarget } from "./routing.mjs";

export const DECISION_FILING_SCHEMA = "pi-decisions.filing.v1";
export const DECISION_RECEIPT_SCHEMA = "pi-decisions.receipt.v1";
export const DECISION_RECORD_SCHEMA = "pi-decisions.record.v1";
export const ANSWER_HEADING = "## Owner's answer (verbatim, captured)";
export const INTERPRETATION_HEADING = "## Interpretation (agent-written, not the owner's words)";

/**
 * @typedef {{
 *   schema: string,
 *   op: "write" | "interpret",
 *   id: string,
 *   fileName: string,
 *   markdown: string,
 *   bytes: number,
 *   sha256: string,
 *   front: Record<string, unknown>,
 * }} DecisionFilingEnvelope
 *
 * @typedef {import("./markdown-filing.mjs").FiledReceipt} DecisionReceipt
 */

/**
 * Parses the YAML/JSON frontmatter of a decision Markdown record.
 * @param {string} markdown
 * @returns {Record<string, unknown>}
 */
function parseDecisionFrontmatter(markdown) {
  const split = splitFrontmatter(markdown);
  if (!split) return {};
  try {
    const js = parseDocument(split.yamlText).toJS();
    if (js && typeof js === "object" && !Array.isArray(js)) {
      return /** @type {Record<string, unknown>} */ (js);
    }
  } catch {
    return {};
  }
  return {};
}

/**
 * Exact structural extraction of the owner's verbatim answer section matching the decision record wire layout.
 * Returns null if the record has zero or more than one answer section.
 * @param {string} markdown
 * @returns {string | null}
 */
function answerSection(markdown) {
  const lines = markdown.split("\n");
  if (lines[0] !== "---") return null;
  const frontEnd = lines.indexOf("---", 1);
  if (frontEnd < 0) return null;
  let i = frontEnd + 1;
  const skipBlank = () => {
    while (lines[i] === "") i += 1;
  };
  skipBlank();
  if (!lines[i]?.startsWith("# ")) return null;
  i += 1;
  skipBlank();
  if (lines[i] !== "## Question") return null;
  /** @type {string[]} */
  const found = [];
  for (let k = i + 1; k < lines.length; k += 1) {
    if (lines[k] !== ANSWER_HEADING || lines[k + 1] !== "") continue;
    let m = k + 2;
    while (m < lines.length && lines[m]?.startsWith(">")) m += 1;
    if (m === k + 2 || lines[m] !== "" || !lines[m + 1]?.startsWith("Note: ")) continue;
    let n = m + 2;
    while (n < lines.length && lines[n]?.startsWith("  ")) n += 1;
    const after = lines.slice(n).find((line) => line !== "");
    if (after === undefined || after === INTERPRETATION_HEADING) {
      found.push(lines.slice(k, n).join("\n"));
    }
  }
  return found.length === 1 ? /** @type {string} */ (found[0]) : null;
}

/**
 * Verifies `next` keeps `previous` byte-for-byte up to final line breaks, preserves the unique
 * owner answer section verbatim, and appends only an interpretation section.
 * @param {string} previous
 * @param {string} next
 * @returns {boolean}
 */
export function onlyAddsInterpretation(previous, next) {
  const kept = answerSection(previous);
  return (
    kept !== null &&
    next.startsWith(`${previous.replace(/\n+$/, "")}\n\n${INTERPRETATION_HEADING}\n`) &&
    answerSection(next) === kept
  );
}

/**
 * Normalizes an optional metadata field to trimmed non-empty string or null.
 * @param {unknown} v
 * @returns {string | null}
 */
function normField(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return String(v);
  const t = v.trim();
  return t || null;
}

/**
 * Validates an incoming `pi-decisions.filing.v1` envelope and cross-checks its embedded frontmatter.
 * @param {unknown} raw
 * @returns {Omit<DecisionFilingEnvelope, "front"> & { front: { project: string | null, vault: string | null, work: string | null } }}
 */
export function validateDecisionEnvelope(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw errorFromKey("decision_invalid_envelope", { detail: "body must be a JSON object" }, 2);
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.schema !== DECISION_FILING_SCHEMA) {
    throw errorFromKey("decision_invalid_envelope", { detail: `expected schema ${DECISION_FILING_SCHEMA}` }, 2);
  }
  if (obj.op !== "write" && obj.op !== "interpret") {
    throw errorFromKey("decision_invalid_envelope", { detail: `invalid op ${String(obj.op)}` }, 2);
  }
  if (typeof obj.id !== "string" || !DECISION_ID_RE.test(obj.id)) {
    throw errorFromKey("decision_invalid_envelope", { detail: `invalid decision id ${String(obj.id)}` }, 2);
  }
  const file = validateMarkdownFile(obj, (detail) => errorFromKey("decision_invalid_envelope", { detail }, 2));

  const front =
    obj.front && typeof obj.front === "object" && !Array.isArray(obj.front)
      ? /** @type {Record<string, unknown>} */ (obj.front)
      : {};
  const embedded = parseDecisionFrontmatter(file.markdown);
  if (normField(embedded.decision_id) !== obj.id) {
    throw errorFromKey(
      "decision_invalid_envelope",
      { detail: `embedded decision_id ${String(embedded.decision_id)} does not match envelope id ${obj.id}` },
      2,
    );
  }
  for (const field of ["project", "vault", "work"]) {
    if (Object.hasOwn(front, field)) {
      if (normField(embedded[field]) !== normField(front[field])) {
        throw errorFromKey(
          "decision_invalid_envelope",
          { detail: `embedded frontmatter ${field} does not match envelope front.${field}` },
          2,
        );
      }
    }
  }

  return {
    schema: DECISION_FILING_SCHEMA,
    op: obj.op,
    id: obj.id,
    ...file,
    front: {
      project: normField(front.project ?? embedded.project),
      vault: normField(front.vault ?? embedded.vault),
      work: normField(front.work ?? embedded.work),
    },
  };
}

/**
 * Files a validated decision envelope on the canonical host. Returns live canonical readback receipt + routing metadata.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   envelope: DecisionFilingEnvelope,
 *   attestedCwd?: string | null,
 *   attestedCwdGitRoot?: string | null,
 *   originFolderMap?: import("./settings.mjs").FolderMapEntry[] | null,
 * }} req
 * @param {import("./ops.mjs").MutationInput} [request]
 */
export async function fileDecisionCanonical(settings, req, request = {}) {
  const env = validateDecisionEnvelope(req.envelope);
  const identity = mutationIdentity("decision.file", req, request);
  const explicitProject = normField(env.front.project);
  const explicitVault = normField(env.front.vault);
  const attestedCwd = normField(req.attestedCwd);

  /** @param {Buffer | null} current */
  const assertAmends = (current) => {
    if (!current) throw errorFromKey("decision_missing_for_interpret", { id: env.id }, 1);
    if (sha256(current) !== env.sha256 && !onlyAddsInterpretation(current.toString("utf8"), env.markdown)) {
      throw errorFromKey("decision_invalid_interpret", { id: env.id }, 2);
    }
  };

  return fileRecordCanonical(
    settings,
    DECISION_KIND,
    {
      key: { producer: DECISION_PRODUCER, id: env.id },
      fileName: env.fileName,
      markdown: env.markdown,
      bytes: env.bytes,
      sha256: env.sha256,
      receiptSchema: DECISION_RECEIPT_SCHEMA,
      explicitVault,
      route: (projects) =>
        resolveFilingTarget({
          kind: "decision",
          op: env.op,
          explicitVault,
          explicitProject,
          attestedCwd,
          attestedSession: null,
          attestedCwdGitRoot: normField(req.attestedCwdGitRoot),
          attestedSessionGitRoot: null,
          originFolderMap: req.originFolderMap ?? null,
          settings,
          projects,
        }),
      intentFields: { decisionId: env.id, decisionOp: env.op },
      rowFields: {
        original_project: explicitProject,
        original_vault: explicitVault,
        origin_cwd: attestedCwd,
        origin_session_folder: null,
      },
      ...(env.op === "interpret" ? { assertAmends } : {}),
    },
    identity,
  );
}

/** @typedef {{ dev: number, ino: number }} DecisionSourceIdentity */
/** @typedef {{ path: string, identity: DecisionSourceIdentity, above: DecisionSourceDirectory | null }} DecisionSourceDirectory */
/** @typedef {{ path: string, parent: DecisionSourceDirectory, identity: DecisionSourceIdentity }} DecisionSourceCandidate */
/** @typedef {{ path: string, error: string }} DecisionSourceProblem */

/** @param {string} path */
function decisionSourceDrift(path) {
  return errorFromKey("decision_source_drifted", { path }, 1);
}

/** Maps filesystem drift errors on source operations only; never wrap filing or canonical readback calls.
 * @param {string} path @param {unknown} error
 */
function normalizeSourceError(path, error) {
  const code = /** @type {NodeJS.ErrnoException | null} */ (error)?.code;
  return code && ["ENOENT", "ENOTDIR", "ELOOP"].includes(code) ? decisionSourceDrift(path) : error;
}

/** @param {string} path @param {unknown} error @returns {DecisionSourceProblem} */
function reportDecisionSourceProblem(path, error) {
  const cause = normalizeSourceError(path, error);
  return { path, error: cause instanceof Error ? cause.message : String(cause) };
}

/** @template T @param {string} path @param {() => T} fn @returns {T} */
function runSourceStep(path, fn) {
  try {
    return fn();
  } catch (error) {
    throw normalizeSourceError(path, error);
  }
}

/** @param {DecisionSourceDirectory} parent @param {string} path */
function assertDecisionSourceDirectory(parent, path) {
  if (resolveWithExistingRealpath(parent.path) !== parent.path) throw decisionSourceDrift(path);
  /** @type {DecisionSourceDirectory | null} */
  let dir = parent;
  while (dir) {
    const live = lstatSync(dir.path, { throwIfNoEntry: false });
    if (!live?.isDirectory() || live.dev !== dir.identity.dev || live.ino !== dir.identity.ino) {
      throw decisionSourceDrift(path);
    }
    dir = dir.above;
  }
}

/** Snapshots candidate paths, directory chain identities, and leaf identities before any preview or write.
 * @param {string} root
 */
function enumerateDecisionPaths(root) {
  /** @type {(DecisionSourceCandidate | DecisionSourceProblem)[]} */
  const candidates = [];
  if (existsSync(root)) visit(root, null);
  return candidates;

  /** @param {string} path @param {DecisionSourceDirectory | null} above */
  function visit(path, above) {
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isDirectory()) throw decisionSourceDrift(path);
      const dir = { path, identity: { dev: stat.dev, ino: stat.ino }, above };
      assertDecisionSourceDirectory(dir, path);
      /** @type {import("node:fs").Dirent[] | null} */
      let typedEntries = null;
      /** @type {string | null} */
      let failedChildName = null;
      try {
        typedEntries = readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch (err) {
        const failedPath =
          typeof (/** @type {NodeJS.ErrnoException | null} */ (err)?.path) === "string"
            ? String(/** @type {NodeJS.ErrnoException} */ (err).path)
            : null;
        if (failedPath && dirname(failedPath) === path) {
          const failedName = basename(failedPath);
          if (!failedName.startsWith(".")) {
            failedChildName = failedName;
            candidates.push(reportDecisionSourceProblem(failedPath, err));
          }
        }
      }
      const list = typedEntries
        ? typedEntries.map((entry) => ({ name: entry.name, entry }))
        : readdirSync(path)
            .sort((a, b) => a.localeCompare(b))
            .map((name) => ({ name, entry: null }));
      for (const { name, entry } of list) {
        if (name.startsWith(".") || name === failedChildName) continue;
        const child = join(path, name);
        if (entry) {
          if (entry.isSymbolicLink()) continue;
          if (
            !entry.isDirectory() &&
            !(entry.isFile() && name.endsWith(".md")) &&
            (entry.isFile() || entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice())
          ) {
            continue;
          }
        }
        try {
          const childStat = lstatSync(child, { throwIfNoEntry: false });
          if (!childStat) {
            if (entry?.isDirectory() || name.endsWith(".md")) {
              candidates.push(reportDecisionSourceProblem(child, decisionSourceDrift(child)));
            }
            continue;
          }
          if (childStat.isSymbolicLink()) continue;
          if (childStat.isDirectory()) {
            visit(child, dir);
          } else if (childStat.isFile() && name.endsWith(".md")) {
            candidates.push({ path: child, parent: dir, identity: { dev: childStat.dev, ino: childStat.ino } });
          }
        } catch (error) {
          candidates.push(reportDecisionSourceProblem(child, error));
        }
      }
    } catch (error) {
      candidates.push(reportDecisionSourceProblem(path, error));
    }
  }
}

/** @param {string} path @param {DecisionSourceIdentity} identity */
function isScannedDecisionFile(path, identity) {
  const live = lstatSync(path, { throwIfNoEntry: false });
  return live?.isFile() && live.dev === identity.dev && live.ino === identity.ino;
}

/** @param {string} path */
function openDecisionSource(path) {
  return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

/** Reads an open regular leaf and verifies it matches the enumerated identity.
 * @param {string} path @param {number} fd @param {DecisionSourceIdentity} expected
 */
function readDecisionSource(path, fd, expected) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.dev !== expected.dev || stat.ino !== expected.ino) return null;
  const bytes = readFileSync(fd);
  return isScannedDecisionFile(path, expected) ? { bytes, identity: expected } : null;
}

/**
 * Revalidates one candidate against its upfront directory and file identities, keeping its descriptor
 * open until the caller moves to the next candidate.
 * @param {string} sourceDir
 * @returns {Generator<{ path: string, parent: DecisionSourceDirectory, identity: DecisionSourceIdentity, envelope: DecisionFilingEnvelope } | DecisionSourceProblem>}
 */
function* scanDecisionSourceDir(sourceDir) {
  for (const candidate of enumerateDecisionPaths(sourceDir)) {
    if ("error" in candidate) {
      yield candidate;
      continue;
    }
    const { path, parent, identity } = candidate;
    let fd;
    try {
      assertDecisionSourceDirectory(parent, path);
      fd = openDecisionSource(path);
      const snapshot = readDecisionSource(path, fd, identity);
      if (!snapshot) throw decisionSourceDrift(path);
      assertDecisionSourceDirectory(parent, path);
      const raw = snapshot.bytes.toString("utf8");
      const fm = parseDecisionFrontmatter(raw);
      if (fm.schema !== DECISION_RECORD_SCHEMA) continue;
      const id = normField(fm.decision_id);
      if (!id || !DECISION_ID_RE.test(id)) continue;
      // Filing sends text, so other bytes would be changed on the way.
      if (!isUtf8(snapshot.bytes)) throw errorFromKey("decision_source_not_utf8", { path }, 2);
      const buf = Buffer.from(raw, "utf8");
      const name = basename(path);
      const fileName = /^[a-z0-9]+(-[a-z0-9]+)*\.md$/.test(name) ? name : `reconciled-${id}.md`;
      yield {
        path,
        parent,
        identity,
        envelope: {
          schema: DECISION_FILING_SCHEMA,
          op: "write",
          id,
          fileName,
          markdown: raw,
          bytes: buf.length,
          sha256: sha256(buf),
          front: {
            project: normField(fm.project),
            vault: normField(fm.vault),
            work: normField(fm.work),
          },
        },
      };
    } catch (error) {
      yield reportDecisionSourceProblem(path, error);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

/**
 * Read-only canonical route & pin preview matching `fileDecisionCanonical` exactly (for SSH dry-run reconciliation).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   id: string,
 *   op?: "write" | "interpret",
 *   explicitVault?: string | null,
 *   explicitProject?: string | null,
 *   attestedCwd?: string | null,
 *   attestedCwdGitRoot?: string | null,
 *   originFolderMap?: import("./settings.mjs").FolderMapEntry[] | null,
 * }} req
 */
export function previewDecisionRouteCanonical(settings, req) {
  const key = { producer: DECISION_PRODUCER, id: req.id };
  filedPinPath(settings.stateDir, DECISION_KIND, key);
  const activeProjects = listCanonicalProjects(settings, { includeArchived: false });
  const explicitVault = normField(req.explicitVault);
  const explicitProject = normField(req.explicitProject);
  const op = req.op === "interpret" ? "interpret" : "write";
  const route = resolveFilingTarget({
    kind: "decision",
    op,
    explicitVault,
    explicitProject,
    attestedCwd: normField(req.attestedCwd),
    attestedSession: null,
    attestedCwdGitRoot: normField(req.attestedCwdGitRoot),
    attestedSessionGitRoot: null,
    originFolderMap: req.originFolderMap ?? null,
    settings,
    projects: activeProjects,
  });
  if (route.bucketType === "reject-sealed") {
    return {
      bucketType: "reject-sealed",
      vault: route.vault,
      project: route.project?.slug ?? null,
      unassignedBucket: null,
      reason: route.reason,
    };
  }
  const replacement = pendingFilingReplacement(settings.stateDir, DECISION_KIND, key);
  const kept = resolveFiledPin(
    settings,
    listCanonicalProjects(settings, { includeArchived: true }),
    DECISION_KIND,
    key,
    explicitVault,
  );
  if (op === "write" && kept?.archived) {
    return {
      bucketType: kept.bucketType,
      vault: kept.vault,
      project: kept.project,
      unassignedBucket: null,
      reason: "pinned",
    };
  }
  const plannedPin = /** @type {Record<string, unknown> | undefined} */ (replacement?.pin);
  const pinned = resolveFiledPin(settings, activeProjects, DECISION_KIND, key, explicitVault, plannedPin);
  if (pinned?.sealed && op === "interpret") {
    return {
      bucketType: "reject-sealed",
      vault: pinned.vault,
      project: pinned.project,
      unassignedBucket: null,
      reason: "sealed-project",
    };
  }
  if (pinned && !pinned.sealed) {
    return {
      bucketType: pinned.bucketType,
      vault: pinned.vault,
      project: pinned.project,
      unassignedBucket: pinned.unassignedBucket,
      reason: "pinned",
    };
  }
  return {
    bucketType: route.bucketType,
    vault: route.vault,
    project: route.project?.slug ?? null,
    unassignedBucket: route.unassignedBucket,
    reason: route.reason,
  };
}

/**
 * Reconciles unfiled decision records from `sourceDir` into canonical vaults or unassigned inbox.
 * Never uses the operator's `process.cwd()`; uses embedded frontmatter + explicit `--origin-cwd` only.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   sourceDir: string,
 *   dryRun: boolean,
 *   deleteSource: boolean,
 *   originCwd?: string | null,
 *   fileFn: (payload: { envelope: DecisionFilingEnvelope, attestedCwd: string | null, attestedCwdGitRoot: string | null, originFolderMap: import("./settings.mjs").FolderMapEntry[] }) => Promise<{ receipt: DecisionReceipt, bucketType: string, unassignedBucket: string | null, reason: string }>,
 *   previewFn?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>,
 * }} opts
 */
export async function reconcileDecisions(settings, opts) {
  const realSourceDir = resolveWithExistingRealpath(opts.sourceDir);
  if (opts.deleteSource) {
    if (pathsOverlap(realSourceDir, settings.unassignedRoot)) {
      throw errorFromKey("run_overlap", { source: realSourceDir, dest: settings.unassignedRoot }, 2);
    }
    for (const v of Object.values(settings.vaults)) {
      if (pathsOverlap(realSourceDir, v.root)) {
        throw errorFromKey("run_overlap", { source: realSourceDir, dest: v.root }, 2);
      }
    }
  }

  const originCwd = normField(opts.originCwd) ? resolveWithExistingRealpath(String(opts.originCwd)) : null;
  const originCwdGitRoot = originCwd ? resolveGitCommonRoot(originCwd) : null;
  // Enumerate all candidate paths and identities upfront (safe even if copy-only scans canonical storage),
  // then revalidate each candidate immediately before previewing, filing, or deleting it.
  const items = scanDecisionSourceDir(realSourceDir);
  let scanned = 0;
  /** @type {Record<string, unknown>[]} */
  const conflicts = [];

  if (opts.dryRun) {
    /** @type {Record<string, unknown>[]} */
    const planned = [];
    for (const item of items) {
      scanned++;
      if ("error" in item) {
        conflicts.push({ id: null, sourcePath: item.path, error: item.error });
        continue;
      }
      const req = {
        id: item.envelope.id,
        op: /** @type {const} */ ("write"),
        explicitVault: normField(item.envelope.front.vault),
        explicitProject: normField(item.envelope.front.project),
        attestedCwd: originCwd,
        attestedCwdGitRoot: originCwdGitRoot,
        originFolderMap: settings.folderMap,
      };
      const route = opts.previewFn ? await opts.previewFn(req) : previewDecisionRouteCanonical(settings, req);
      planned.push({
        id: item.envelope.id,
        sourcePath: item.path,
        bucketType: route.bucketType,
        vault: route.vault ?? null,
        project: route.project ?? null,
        unassignedBucket: route.unassignedBucket ?? null,
        reason: route.reason,
      });
    }
    return { dryRun: true, scanned, planned, filed: [], conflicts, deleted: [] };
  }

  /** @type {Record<string, unknown>[]} */
  const filed = [];
  /** @type {string[]} */
  const deleted = [];

  for (const item of items) {
    scanned++;
    if ("error" in item) {
      conflicts.push({ id: null, sourcePath: item.path, error: item.error });
      continue;
    }
    try {
      const drift = () => decisionSourceDrift(item.path);
      if (opts.deleteSource) {
        runSourceStep(item.path, () => {
          assertDecisionSourceDirectory(item.parent, item.path);
          assertOutsideSeal(item.parent.path);
          if (!isScannedDecisionFile(item.path, item.identity)) throw drift();
        });
      }
      const res = await opts.fileFn({
        envelope: item.envelope,
        attestedCwd: originCwd,
        attestedCwdGitRoot: originCwdGitRoot,
        originFolderMap: settings.folderMap,
      });
      if (res.receipt.sha256 !== item.envelope.sha256 || res.receipt.bytes !== item.envelope.bytes) {
        conflicts.push({ id: item.envelope.id, sourcePath: item.path, error: "receipt mismatch" });
        continue;
      }
      filed.push({
        id: item.envelope.id,
        sourcePath: item.path,
        location: res.receipt.location,
        bucketType: res.bucketType,
        unassignedBucket: res.unassignedBucket,
        reason: res.reason,
        sha256: res.receipt.sha256,
      });

      if (opts.deleteSource) {
        runSourceStep(item.path, () => {
          assertDecisionSourceDirectory(item.parent, item.path);
        });
        // Check overlap outside source-error mapping so canonical destination lookup errors keep their cause.
        if (pathsOverlap(item.path, res.receipt.location)) {
          throw errorFromKey("run_overlap", { source: item.path, dest: res.receipt.location }, 2);
        }
        runSourceStep(item.path, () => {
          // Re-verify source file SHA-256 right before deletion (no drift).
          assertOutsideSeal(item.parent.path);
          if (!isScannedDecisionFile(item.path, item.identity)) throw drift();
          const liveFd = openDecisionSource(item.path);
          try {
            const live = readDecisionSource(item.path, liveFd, item.identity);
            if (!live || sha256(live.bytes) !== item.envelope.sha256) throw drift();
          } finally {
            closeSync(liveFd);
          }
        });
        // Confirm canonical live SHA-256 outside source-error mapping so destination errors keep their cause.
        if (settings.transport.mode === "local") {
          const liveDestSha = sha256File(res.receipt.location);
          if (liveDestSha !== item.envelope.sha256) {
            conflicts.push({ id: item.envelope.id, sourcePath: item.path, error: "canonical live readback drifted" });
            continue;
          }
        }
        runSourceStep(item.path, () => {
          assertDecisionSourceDirectory(item.parent, item.path);
          if (!isScannedDecisionFile(item.path, item.identity)) throw drift();
          assertOutsideSeal(item.parent.path);
          unlinkSync(item.path);
        });
        deleted.push(item.path);
      }
    } catch (err) {
      conflicts.push({
        id: item.envelope.id,
        sourcePath: item.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    dryRun: false,
    scanned,
    filed,
    conflicts,
    deleted,
  };
}
