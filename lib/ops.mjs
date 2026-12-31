// Durable intent-before-write operation ledger (<state>/ops/<op_id>.json + <op_id>.payload)
// and canonical crash recovery (ops.recover) honoring strict lock order (2) vault-write -> (4) index.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { hasSealMarker, listCanonicalProjects, readProjectDir } from "./charter.mjs";
import { appendDecisionChanges, moveDecisionChanges } from "./decision-changes.mjs";
import { FILED_KINDS, filedKindForOp, movePinsWithProject } from "./filed-kinds.mjs";
import { concernsRun, openFinishedOps, runKey, summarizeOp } from "./finished-ops.mjs";
import {
  assertOwnedPath,
  assertRealPathInside,
  commitTime,
  fsyncDir,
  fsyncDirAncestors,
  fsyncFile,
  fsyncTree,
  hasSavedIdentity,
  isPathInside,
  mkdirDurable,
  moveDirDurable,
  newOpId,
  nowIsoUtc,
  payloadDigest,
  readJsonl,
  readJsonOr,
  resolveWithExistingRealpath,
  safeRmInside,
  sha256,
  sha256File,
  statIdentity,
  syncPublishedFile,
  toPosixRel,
  upsertJsonlAtomic,
  writeFileAtomic,
  writeJsonAtomic,
} from "./io.mjs";
import { indexLockName, withLock } from "./lock.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import { ensurePrivateReservedDir, ensureRunDenyAcl } from "./reserved-dir.mjs";
import { unassignedBucketPaths } from "./routing.mjs";
import { verifyCommittedRunTree, verifyPlannedRunIndex, verifyRequiredRunIndexes } from "./run-verify.mjs";
import { requireVault } from "./settings.mjs";
import { scanTicketInventoryForProjects } from "./ticket-inventory.mjs";
import { assertVaultPathCompliant, SLUG_RE } from "./vault-guard.mjs";

export const OP_INTENT_SCHEMA = "projects.op.v1";
const OP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Validates that an operation ID is a single safe path segment without traversal or separators.
 * @param {unknown} opId
 * @returns {string}
 */
export function validateOpId(opId) {
  const s = typeof opId === "string" ? opId : "";
  if (!s || !OP_ID_RE.test(s) || s.includes("..")) {
    throw errorFromKey("invalid_argument", { name: "opId", detail: "must be a safe single-segment identifier" }, 2);
  }
  return s;
}

/** Validates the ID of a new mutating request. @param {unknown} opId */
export function validateMutationOpId(opId) {
  const id = validateOpId(opId);
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id)) {
    throw errorFromKey("invalid_argument", { name: "opId", detail: "must be a lowercase UUIDv4" }, 2);
  }
  return id;
}

/** @typedef {{ opId?: string | null, requestDigest?: string }} MutationInput */
/** @typedef {{ opId: string, op: string, payloadDigest: string }} OperationIdentity */

/** @param {string} op @param {object} params @param {MutationInput} [input] @returns {OperationIdentity} */
export function mutationIdentity(op, params, input = {}) {
  return {
    op,
    opId: input.opId == null ? newOpId() : validateMutationOpId(input.opId),
    payloadDigest: input.requestDigest ?? payloadDigest({ op, params }),
  };
}

/**
 * @param {string} stateDir
 * @returns {string}
 */
function opsDir(stateDir) {
  return join(stateDir, "ops");
}

/**
 * @param {string} stateDir
 * @param {string} opId
 * @returns {string}
 */
export function opJsonPath(stateDir, opId) {
  const safeId = validateOpId(opId);
  const dir = opsDir(stateDir);
  const full = join(dir, `${safeId}.json`);
  assertRealPathInside(stateDir, full);
  return full;
}

/**
 * @param {string} stateDir
 * @param {string} opId
 * @returns {string}
 */
export function opPayloadPath(stateDir, opId) {
  const safeId = validateOpId(opId);
  const dir = opsDir(stateDir);
  const full = join(dir, `${safeId}.payload`);
  assertRealPathInside(stateDir, full);
  return full;
}

/**
 * Reads an existing op intent record or returns null.
 * @param {string} stateDir
 * @param {string} opId
 * @returns {Record<string, unknown> | null}
 */
export function readOpIntent(stateDir, opId) {
  const path = opJsonPath(stateDir, opId);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw errorFromKey("path_escape", { path }, 2);
  let record;
  try {
    record = readJsonOr(path, null);
  } catch (error) {
    if (error instanceof SyntaxError) throw errorFromKey("op_unreadable", { path }, 1);
    throw error;
  }
  if (record?.schema !== OP_INTENT_SCHEMA || record.opId !== opId) {
    throw errorFromKey("op_id_conflict", { opId }, 4);
  }
  return record;
}

/**
 * Atomically writes an op intent record with mode 0600 inside 0700 ops directory.
 * @param {string} stateDir
 * @param {Record<string, unknown>} record
 */
export function writeOpIntent(stateDir, record) {
  const opId = String(record.opId);
  writeJsonAtomic(opJsonPath(stateDir, opId), record, { mode: 0o600, dirMode: 0o700, syncRoot: stateDir });
}

/**
 * A visible intent may have survived a failed directory sync. Persist it before acting on it.
 * Caller holds vault-write.
 * @param {string} stateDir
 * @param {Record<string, unknown>} intent
 */
export function syncPendingOpIntent(stateDir, intent) {
  const opId = validateOpId(intent.opId);
  const visible = readOpIntent(stateDir, opId);
  if (
    intent.status !== "pending" ||
    visible?.status !== "pending" ||
    payloadDigest(visible) !== payloadDigest(JSON.parse(JSON.stringify(intent)))
  ) {
    throw errorFromKey("op_id_conflict", { opId }, 4);
  }
  syncPublishedFile(opJsonPath(stateDir, opId));
}

/**
 * Checks stage ownership after an intent write threw, including a failure after rename.
 * A ledger that cannot be read is not evidence that the stage is disposable.
 * @param {string} stateDir
 * @param {{ opId: string, payloadDigest: string, stagingDir: string }} attempted
 */
export function runStageRetainedByIntent(stateDir, attempted) {
  try {
    const visible = readOpIntent(stateDir, attempted.opId);
    return (
      visible?.op === "run.file" &&
      visible.payloadDigest === attempted.payloadDigest &&
      visible.stagingDir === attempted.stagingDir
    );
  } catch {
    return true;
  }
}

/**
 * Atomically writes durable payload bytes for an op before publishing target files.
 * @param {string} stateDir
 * @param {string} opId
 * @param {Buffer | string} content
 * @returns {{ payloadFile: string, contentSha256: string }}
 */
export function writeOpPayload(stateDir, opId, content) {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const payloadFile = opPayloadPath(stateDir, opId);
  writeFileAtomic(payloadFile, buf, { mode: 0o600, dirMode: 0o700, syncRoot: stateDir });
  return { payloadFile, contentSha256: sha256(buf) };
}

/**
 * Removes a temporary payload. A replacement must durably remove its predecessor's payload before it can commit.
 * @param {string} stateDir
 * @param {string} opId
 * @param {{ durable?: boolean }} [opts]
 */
export function removeOpPayload(stateDir, opId, opts = {}) {
  const p = opPayloadPath(stateDir, opId);
  try {
    unlinkSync(p);
  } catch (error) {
    if (opts.durable && /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
  }
  if (opts.durable) fsyncDir(dirname(p));
}

/**
 * Verifies that an existing op_id (if present) matches the exact op name and payloadDigest.
 * Throws exit 4 (`op_id_conflict`) on mismatch.
 * @param {string} stateDir
 * @param {{ opId: string, op: string, payloadDigest: string }} req
 * @returns {Record<string, unknown> | null}
 */
export function lookupOpId(stateDir, req) {
  const existing = readOpIntent(stateDir, req.opId);
  if (!existing) return null;
  if (existing.op !== req.op || existing.payloadDigest !== req.payloadDigest) {
    throw errorFromKey("op_id_conflict", { opId: req.opId }, 4);
  }
  return existing;
}

/**
 * Checks for replay under vault-write. A terminal result holds only after its ledger entry is durable.
 * @param {string} stateDir
 * @param {{ opId: string, op: string, payloadDigest: string }} req
 */
export function checkOpId(stateDir, req) {
  const existing = lookupOpId(stateDir, req);
  if (existing?.status === "committed") syncPublishedFile(opJsonPath(stateDir, req.opId));
  return existing;
}

/**
 * Lists operation intent records in `<stateDir>/ops/`, oldest first. With `run`, lists only the operations that can
 * say where that run is. A finished operation that the filter leaves out is not read once the list of finished
 * operations names it.
 * @param {string} stateDir
 * @param {{ status?: string, run?: { producer: unknown, id: unknown } }} [filter]
 * @returns {Record<string, unknown>[]}
 */
export function listOps(stateDir, filter = {}) {
  const dir = opsDir(stateDir);
  assertRealPathInside(stateDir, dir);
  if (!existsSync(dir)) return [];
  /** @type {Record<string, unknown>[]} */
  const out = [];
  const opIds = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => name.slice(0, -".json".length));
  const finished = openFinishedOps(stateDir, dir, new Set(opIds));
  const run = filter.run ? runKey(filter.run.producer, filter.run.id) : null;
  for (const opId of opIds) {
    const listed = finished.get(opId);
    if (listed && ((filter.status && filter.status !== "committed") || (run && !concernsRun(listed, run)))) continue;
    const rec = readOpIntent(stateDir, opId);
    if (!rec) continue;
    const summary = listed ?? summarizeOp(rec);
    if (!listed && rec.status === "committed") finished.add(summary);
    if (filter.status && rec.status !== filter.status) continue;
    if (run && !concernsRun(summary, run)) continue;
    out.push(rec);
  }
  finished.save();
  out.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
  return out;
}

/**
 * Returns every pending ticket ID reserved by interrupted `ticket.new` intents.
 * @param {string} stateDir
 * @returns {string[]}
 */
export function listPendingReservedTicketIds(stateDir) {
  return listOps(stateDir, { status: "pending" })
    .filter((o) => o.op === "ticket.new" && typeof o.ticketId === "string")
    .map((o) => String(o.ticketId));
}

/**
 * Rejects a replacement project even when it has the original slug and charter.
 * @param {string} path
 * @param {unknown} expected
 */
export function assertDirectoryIdentity(path, expected) {
  if (!hasSavedIdentity(statIdentity(path), expected)) {
    throw errorFromKey("target_conflict", { path }, 4);
  }
}

/**
 * Validates that an active unsealed owning project (or configured records dir) still owns `targetPath`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {string} targetPath
 */
function revalidatePublishTarget(settings, intent, targetPath) {
  const op = String(intent.op ?? "");
  if (
    op === "ticket.new" ||
    op === "ticket.close" ||
    op === "ticket.claim" ||
    op === "charter.set" ||
    op === "run.rebuild_index"
  ) {
    const vault = typeof intent.vault === "string" ? intent.vault : null;
    const projectSlug = typeof intent.projectSlug === "string" ? intent.projectSlug : null;
    const expectedProjDir = typeof intent.projectDir === "string" ? intent.projectDir : null;
    if (vault && projectSlug) {
      const vaultCfg = requireVault(settings, vault);
      const active = listCanonicalProjects(settings, { vault, includeArchived: false });
      const proj = active.find((p) => p.slug === projectSlug);
      if (!proj) {
        throw errorFromKey("project_not_found", { slug: `${vault}/${projectSlug}` }, 1);
      }
      if (proj.sealed) {
        throw errorFromKey("project_sealed", { slug: proj.slug }, 3);
      }
      if (proj.dir !== expectedProjDir) {
        throw errorFromKey("target_conflict", { path: targetPath }, 4);
      }
      assertDirectoryIdentity(proj.dir, intent.projectDirIdentity);
      if (op === "charter.set") {
        if (targetPath !== proj.charterPath) throw errorFromKey("target_conflict", { path: targetPath }, 4);
        assertOwnedPath(vaultCfg.root, proj.dir, targetPath);
        const next = /** @type {Partial<import("./charter.mjs").ProjectRecord>} */ (intent.result);
        const others = listCanonicalProjects(settings, { includeArchived: true }).filter((p) => p.dir !== proj.dir);
        const keyOwner = next?.key && others.find((p) => p.key?.toLowerCase() === next.key?.toLowerCase());
        if (keyOwner)
          throw errorFromKey("key_in_use", { key: next.key, owner: `${keyOwner.vault}/${keyOwner.slug}` }, 4);
        const idOwner =
          next?.projectId && others.find((p) => p.projectId?.toLowerCase() === next.projectId?.toLowerCase());
        if (idOwner)
          throw errorFromKey(
            "project_id_in_use",
            { projectId: next.projectId, owner: `${idOwner.vault}/${idOwner.slug}` },
            4,
          );
      } else if (op === "run.rebuild_index") {
        if (targetPath !== join(proj.dir, "work", "runs-index.jsonl")) {
          throw errorFromKey("target_conflict", { path: targetPath }, 4);
        }
        assertOwnedPath(vaultCfg.root, join(proj.dir, "work"), targetPath);
      } else {
        assertOwnedPath(vaultCfg.root, join(proj.dir, "tickets"), targetPath);
      }
      return;
    }
    throw errorFromKey("target_conflict", { path: targetPath }, 4);
  }
  if (op === "record.error" || op === "record.carry" || op === "record.resolve") {
    if (settings.recordsVault === null || intent.vault !== settings.recordsVault) {
      throw errorFromKey("target_conflict", { path: targetPath }, 4);
    }
    const vaultCfg = settings.vaults[settings.recordsVault];
    if (!vaultCfg) {
      throw errorFromKey(
        "invalid_settings",
        { path: settings.configPath, detail: `recordsVault ${settings.recordsVault} is not configured` },
        2,
      );
    }
    const kind = op === "record.resolve" ? intent.recordKind : op === "record.error" ? "error" : "carry";
    if (kind !== "error" && kind !== "carry") throw errorFromKey("target_conflict", { path: targetPath }, 4);
    const base = join(vaultCfg.root, vaultCfg.recordsDir, kind === "error" ? "errors" : "carries");
    assertOwnedPath(vaultCfg.root, base, targetPath);
    return;
  }
  throw errorFromKey("target_conflict", { path: targetPath }, 4);
}

/**
 * A committed replay is read-only, but must still report a seal on its recorded owner.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 */
export function assertReplayProjectUnsealed(settings, intent) {
  const slug = intent.newSlug ?? intent.projectSlug ?? intent.slug;
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || typeof intent.vault !== "string") return;
  const vault = requireVault(settings, intent.vault);
  const identity = intent.op === "project.new" ? intent.stageIdentity : intent.projectDirIdentity;
  for (const zone of [vault.projectsDir, vault.archiveDir]) {
    const path = join(vault.root, zone, slug);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory() && hasSavedIdentity(stat, identity) && hasSealMarker(path)) {
      throw errorFromKey("project_sealed", { slug }, 3);
    }
  }
}

const LEGACY_PROJECT_DIRS = [
  "artifacts",
  "decisions",
  "evidence",
  "handoffs",
  "plans",
  "specs",
  "tickets",
  "tickets/build",
  "tickets/done",
  "work",
];

const PROJECT_DIRS = [
  "artifacts",
  "decisions",
  "design",
  "evidence",
  "evidence/reviews",
  "handoffs",
  "maps",
  "plans",
  "specs",
  "tickets",
  "tickets/build",
  "tickets/done",
  "work",
];

/** @param {boolean} [includeDoneDir] @returns {string[]} */
export function projectDirsForCreation(includeDoneDir = true) {
  return includeDoneDir === false ? PROJECT_DIRS.filter((d) => d !== "tickets/done") : [...PROJECT_DIRS];
}

/** @param {Record<string, unknown>} intent @returns {string[]} */
function projectDirsForIntent(intent) {
  if (Array.isArray(intent.projectDirs) && intent.projectDirs.every((d) => typeof d === "string")) {
    return intent.projectDirs;
  }
  return intent.includeDoneDir === false
    ? LEGACY_PROJECT_DIRS.filter((d) => d !== "tickets/done")
    : LEGACY_PROJECT_DIRS;
}

/** @param {string} root @param {unknown} charterDigest @param {boolean} partial @param {string[]} [dirs] */
function verifyNewProjectTree(root, charterDigest, partial, dirs = PROJECT_DIRS) {
  const remaining = new Set([...dirs, "PROJECT.md"]);
  /** @param {string} dir @param {string} prefix */
  function walk(dir, prefix) {
    for (const name of readdirSync(dir)) {
      const rel = `${prefix}${name}`;
      const path = join(dir, name);
      const st = lstatSync(path);
      if (!remaining.delete(rel)) throw errorFromKey("target_conflict", { path }, 4);
      if (rel === "PROJECT.md") {
        if (!st.isFile() || st.nlink !== 1 || (!partial && sha256File(path) !== charterDigest)) {
          throw errorFromKey("target_conflict", { path }, 4);
        }
      } else {
        if (!st.isDirectory()) throw errorFromKey("target_conflict", { path }, 4);
        walk(path, `${rel}/`);
      }
    }
  }
  walk(root, "");
  if (!partial && remaining.size > 0) throw errorFromKey("target_conflict", { path: root }, 4);
}

/**
 * Returns the configured root (`vault.root`, `stateDir`, or `unassignedRoot`) that owns `targetPath`,
 * used to bound `fsyncDirAncestors` and `mkdirDurable` to the operation's own root.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} targetPath
 * @returns {string | null}
 */
export function operationSyncRoot(settings, targetPath) {
  const resolvedTarget = resolveWithExistingRealpath(targetPath);
  for (const vault of Object.values(settings.vaults)) {
    if (!vault?.root) continue;
    const root = resolveWithExistingRealpath(vault.root);
    if (resolvedTarget === root || isPathInside(root, resolvedTarget)) return root;
  }
  const stateRoot = resolveWithExistingRealpath(settings.stateDir);
  if (resolvedTarget === stateRoot || isPathInside(stateRoot, resolvedTarget)) return stateRoot;
  const unassignedRoot = resolveWithExistingRealpath(settings.unassignedRoot);
  if (resolvedTarget === unassignedRoot || isPathInside(unassignedRoot, resolvedTarget)) return unassignedRoot;
  return null;
}

/** @param {import("./settings.mjs").ResolvedSettings} settings @param {Record<string, unknown>} intent @param {string} target @returns {Record<string, unknown>} */
function commitProjectNewIntent(settings, intent, target) {
  fsyncDir(target);
  fsyncDirAncestors(dirname(target), operationSyncRoot(settings, target));
  const committed = { ...intent, status: "committed", committedAt: commitTime() };
  writeOpIntent(settings.stateDir, committed);
  removeOpPayload(settings.stateDir, String(intent.opId));
  return committed;
}

/**
 * Publishes a new project from a durable plan. Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, unknown>}
 */
export function finishPendingProjectNew(settings, intent) {
  syncPendingOpIntent(settings.stateDir, intent);
  const opId = validateMutationOpId(intent.opId);
  const slug = String(intent.projectSlug);
  const vault = String(intent.vault);
  const cfg = requireVault(settings, vault);
  const parent = join(cfg.root, cfg.projectsDir);
  const target = join(parent, slug);
  const charter = join(target, "PROJECT.md");
  if (
    !SLUG_RE.test(slug) ||
    target !== intent.projectDir ||
    !["staging", "publishing"].includes(String(intent.phase))
  ) {
    throw errorFromKey("target_conflict", { path: target }, 4);
  }
  assertOwnedPath(cfg.root, parent, charter);
  assertVaultPathCompliant(cfg, charter, { prospective: true });
  const targetExists = lstatSync(target, { throwIfNoEntry: false });
  if (targetExists) {
    if (!targetExists.isDirectory() || intent.phase !== "publishing") {
      throw errorFromKey("target_conflict", { path: target }, 4);
    }
    assertDirectoryIdentity(target, intent.stageIdentity);
    if (hasSealMarker(target)) throw errorFromKey("project_sealed", { slug }, 3);
    if (!lstatSync(charter, { throwIfNoEntry: false })?.isFile()) {
      throw errorFromKey("target_conflict", { path: charter }, 4);
    }
    // The durable stage inode proves publication. Later work need not match the initial empty tree.
    const planned = /** @type {import("./charter.mjs").ProjectRecord} */ (intent.result);
    const live = readProjectDir(vault, slug, target, false, settings.charterSchemas);
    if (!planned?.projectId || live?.projectId !== planned.projectId) {
      throw errorFromKey("target_conflict", { path: charter }, 4);
    }
    fsyncFile(charter);
    return commitProjectNewIntent(settings, intent, target);
  }

  const bytes = readFileSync(opPayloadPath(settings.stateDir, opId));
  if (sha256(bytes) !== intent.contentSha256) throw errorFromKey("target_conflict", { path: charter }, 4);
  const proposed = readProjectDir(vault, slug, target, false, settings.charterSchemas, bytes.toString("utf8"));
  if (!proposed) throw errorFromKey("target_conflict", { path: charter }, 4);
  for (const project of listCanonicalProjects(settings, { includeArchived: true })) {
    if (project.dir === target) continue;
    const owner = `${project.vault}/${project.slug}`;
    if (proposed.key && project.key?.toLowerCase() === proposed.key.toLowerCase()) {
      throw errorFromKey("key_in_use", { key: proposed.key, owner }, 4);
    }
    if (proposed.projectId && project.projectId?.toLowerCase() === proposed.projectId.toLowerCase()) {
      throw errorFromKey("project_id_in_use", { projectId: proposed.projectId, owner }, 4);
    }
  }

  const dirs = projectDirsForIntent(intent);
  const prefix = `.creating-${opId}-`;
  let stage = typeof intent.stageDir === "string" ? intent.stageDir : null;
  if (stage !== null) {
    if (dirname(stage) !== parent || !basename(stage).startsWith(prefix)) {
      throw errorFromKey("target_conflict", { path: stage }, 4);
    }
    assertOwnedPath(cfg.root, parent, stage);
    if (lstatSync(stage, { throwIfNoEntry: false })) {
      assertDirectoryIdentity(stage, intent.stageIdentity);
      if (intent.phase === "staging") {
        verifyNewProjectTree(stage, intent.contentSha256, true, dirs);
        safeRmInside(stage, parent);
      }
    }
  }
  if (intent.phase === "staging") {
    mkdirDurable(parent, 0o755, operationSyncRoot(settings, parent));
    stage = mkdtempSync(join(parent, prefix));
    intent = { ...intent, stageDir: stage, stageIdentity: statIdentity(stage) };
    writeOpIntent(settings.stateDir, intent);
    for (const dir of dirs) {
      if (dir === "work" && settings.reservedDirDenyUsers.length > 0) {
        ensurePrivateReservedDir(join(stage, dir), settings);
      } else {
        mkdirSync(join(stage, dir));
      }
    }
    writeFileSync(join(stage, "PROJECT.md"), bytes, { flag: "wx" });
    chmodSync(stage, 0o777 & ~process.umask());
    verifyNewProjectTree(stage, intent.contentSha256, false, dirs);
    fsyncTree(stage);
    fsyncDir(parent);
    intent = { ...intent, phase: "publishing" };
    writeOpIntent(settings.stateDir, intent);
  }
  if (!stage) throw errorFromKey("target_conflict", { path: target }, 4);
  assertDirectoryIdentity(stage, intent.stageIdentity);
  verifyNewProjectTree(stage, intent.contentSha256, false, dirs);
  if (lstatSync(target, { throwIfNoEntry: false })) throw errorFromKey("target_conflict", { path: target }, 4);
  renameSync(stage, target);
  assertDirectoryIdentity(target, intent.stageIdentity);
  verifyNewProjectTree(target, intent.contentSha256, false, dirs);
  return commitProjectNewIntent(settings, intent, target);
}

/**
 * Completes a single pending file-publish op (`ticket.new`, `record.error`, `record.carry`).
 * Caller must hold `vault-write` lock. Revalidates owning project/seal/confinement and refuses to overwrite conflicting files.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {ReturnType<typeof scanTicketInventoryForProjects>} [inventory] Every ticket, when the caller just read them.
 * @returns {Record<string, unknown>}
 */
export function finishPendingFilePublishOp(settings, intent, inventory) {
  syncPendingOpIntent(settings.stateDir, intent);
  const stateDir = settings.stateDir;
  const opId = String(intent.opId);
  const targetPath = String(intent.targetPath);
  const expectedSha = String(intent.contentSha256);
  const payloadFile = opPayloadPath(stateDir, opId);

  revalidatePublishTarget(settings, intent, targetPath);

  if (intent.op === "ticket.new") {
    const { tickets, malformed } =
      inventory ?? scanTicketInventoryForProjects(listCanonicalProjects(settings, { includeArchived: true }));
    const elsewhere =
      tickets.find((ticket) => ticket.id === intent.ticketId && ticket.path !== targetPath) ??
      malformed.find((item) => item.id === intent.ticketId && item.path !== targetPath);
    if (elsewhere) throw errorFromKey("target_conflict", { path: elsewhere.path }, 4);
  }

  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw errorFromKey("path_escape", { path: targetPath }, 2);
    if (sha256File(targetPath) !== expectedSha) throw errorFromKey("target_conflict", { path: targetPath }, 4);
  } else {
    if (!existsSync(payloadFile)) {
      throw errorFromKey("op_payload_missing", { opId, path: payloadFile }, 1);
    }
    const bytes = readFileSync(payloadFile);
    if (sha256(bytes) !== expectedSha) throw errorFromKey("op_payload_mismatch", { opId }, 1);
    writeFileAtomic(targetPath, bytes, { syncRoot: operationSyncRoot(settings, targetPath) });
    if (sha256File(targetPath) !== expectedSha) throw errorFromKey("op_readback_mismatch", { path: targetPath }, 1);
  }
  fsyncFile(targetPath);
  fsyncDirAncestors(dirname(targetPath), operationSyncRoot(settings, targetPath));
  const committed = { ...intent, status: "committed", committedAt: commitTime() };
  writeOpIntent(stateDir, committed);
  removeOpPayload(stateDir, opId);
  return committed;
}

/** @param {import("./charter.mjs").ProjectRecord} project */
export function operationProjectOwner(project) {
  return {
    vault: project.vault,
    projectSlug: project.slug,
    projectDir: project.dir,
    projectDirIdentity: statIdentity(project.dir),
  };
}

/**
 * Publishes a journaled edit only over its recorded before-image, or accepts the verified after-image.
 * Caller holds vault-write and additionally the index lock for a rebuild.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, unknown>}
 */
export function finishPendingFileReplacement(settings, intent) {
  syncPendingOpIntent(settings.stateDir, intent);
  const opId = validateOpId(intent.opId);
  const targetPath = String(intent.targetPath);
  revalidatePublishTarget(settings, intent, targetPath);
  const before = intent.beforeSha256;
  const after = intent.contentSha256;
  if (
    (before !== null && (typeof before !== "string" || !/^[a-f0-9]{64}$/.test(before))) ||
    typeof after !== "string" ||
    !/^[a-f0-9]{64}$/.test(after)
  ) {
    throw errorFromKey("target_conflict", { path: targetPath }, 4);
  }
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw errorFromKey("path_escape", { path: targetPath }, 2);
  const actual = existing ? sha256File(targetPath) : null;
  if (actual !== after && actual !== before) throw errorFromKey("target_conflict", { path: targetPath }, 4);
  if (actual !== after || intent.op === "run.rebuild_index") {
    const bytes = readFileSync(actual === after ? targetPath : opPayloadPath(settings.stateDir, opId));
    if (sha256(bytes) !== after) throw errorFromKey("target_conflict", { path: targetPath }, 4);
    if (intent.op === "run.rebuild_index") {
      verifyPlannedRunIndex(dirname(targetPath), bytes);
      if (settings.reservedDirDenyUsers.length > 0) {
        ensurePrivateReservedDir(dirname(targetPath), settings);
      }
    }
    if (actual !== after) {
      writeFileAtomic(targetPath, bytes, {
        mode: existing ? existing.mode & 0o777 : undefined,
        syncRoot: operationSyncRoot(settings, targetPath),
      });
    }
  }
  if (sha256File(targetPath) !== after) throw errorFromKey("target_conflict", { path: targetPath }, 4);
  fsyncFile(targetPath);
  fsyncDirAncestors(dirname(targetPath), operationSyncRoot(settings, targetPath));
  const committed = { ...intent, status: "committed", committedAt: commitTime() };
  writeOpIntent(settings.stateDir, committed);
  removeOpPayload(settings.stateDir, opId);
  return committed;
}

/**
 * Records the exact bytes to publish before modifying the target.
 * @template T
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {OperationIdentity} identity
 * @param {{owner: object, targetPath: string, raw: string | Buffer | null, rendered: string | Buffer, result: T}} plan
 * @returns {T}
 */
export function replaceFileWithIntent(settings, identity, plan) {
  const { stateDir } = settings;
  const { payloadFile, contentSha256 } = writeOpPayload(stateDir, identity.opId, plan.rendered);
  const intent = {
    schema: OP_INTENT_SCHEMA,
    ...identity,
    ...plan.owner,
    targetPath: plan.targetPath,
    beforeSha256: plan.raw === null ? null : sha256(plan.raw),
    contentSha256,
    payloadFile,
    result: plan.result,
    status: "pending",
    createdAt: nowIsoUtc(),
  };
  writeOpIntent(stateDir, intent);
  finishPendingFileReplacement(settings, intent);
  return plan.result;
}

/**
 * Completes a single pending `ticket.close` op (durable write + source unlink + single-copy verify).
 * Caller must hold `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, unknown>}
 */
export function finishPendingTicketCloseOp(settings, intent) {
  syncPendingOpIntent(settings.stateDir, intent);
  const stateDir = settings.stateDir;
  const opId = String(intent.opId);
  const srcPath = String(intent.srcPath);
  const targetPath = String(intent.targetPath);
  const expectedSha = String(intent.contentSha256);
  const payloadFile = opPayloadPath(stateDir, opId);

  revalidatePublishTarget(settings, intent, targetPath);
  revalidatePublishTarget(settings, intent, srcPath);

  const sourceSha = intent.sourceSha256;
  if (typeof sourceSha !== "string" || !/^[a-f0-9]{64}$/.test(sourceSha)) {
    throw errorFromKey("target_conflict", { path: srcPath }, 4);
  }
  const digestAt = (/** @type {string} */ path) => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return null;
    if (!st.isFile()) throw errorFromKey("path_escape", { path }, 2);
    return sha256File(path);
  };
  const move = targetPath !== srcPath;
  const source = digestAt(srcPath);
  const target = move ? digestAt(targetPath) : source;
  const published = target === expectedSha;
  const validSource = source === sourceSha || (published && (move ? source === null : source === expectedSha));
  if (!validSource) throw errorFromKey("target_conflict", { path: srcPath }, 4);
  if (move && target !== null && !published) {
    throw errorFromKey("target_conflict", { path: targetPath }, 4);
  }
  if (!published) {
    if (!existsSync(payloadFile)) throw errorFromKey("op_payload_missing", { opId, path: payloadFile }, 1);
    const bytes = readFileSync(payloadFile);
    if (sha256(bytes) !== expectedSha) throw errorFromKey("op_payload_mismatch", { opId }, 1);
    writeFileAtomic(targetPath, bytes, {
      mode: lstatSync(srcPath).mode & 0o777,
      syncRoot: operationSyncRoot(settings, targetPath),
    });
  }
  if (digestAt(targetPath) !== expectedSha) {
    throw errorFromKey("op_readback_mismatch", { path: targetPath }, 1);
  }
  fsyncFile(targetPath);
  fsyncDirAncestors(dirname(targetPath), operationSyncRoot(settings, targetPath));
  if (move) {
    const beforeUnlink = digestAt(srcPath);
    if (beforeUnlink !== null) {
      if (beforeUnlink !== sourceSha) throw errorFromKey("target_conflict", { path: srcPath }, 4);
      unlinkSync(srcPath);
    }
    fsyncDir(dirname(srcPath));
    if (digestAt(srcPath) !== null) {
      throw errorFromKey("target_conflict", { path: srcPath }, 4);
    }
  }

  const committed = { ...intent, status: "committed", committedAt: commitTime() };
  writeOpIntent(stateDir, committed);
  removeOpPayload(stateDir, opId);
  return committed;
}

/** What the person says about replaced decisions. */
const DECIDE_OPS = new Set(["decision.review_confirm", "decision.review_decline", "decision.review_undo"]);

/**
 * Writes the lines of one `project decision review confirm`, `decline` or `undo`. Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, any>}
 */
export function finishPendingDecideOp(settings, intent) {
  syncPendingOpIntent(settings.stateDir, intent);
  const writes = /** @type {{ vault: string, lines: import("./decision-changes.mjs").Line[] }[]} */ (intent.writes);
  const result = /** @type {{ results: { id: string }[] }} */ (intent.result);
  let { results } = result;
  for (const { vault, lines } of writes) {
    const leftOut = appendDecisionChanges(settings, vault, lines);
    results = results.map((one) =>
      leftOut.includes(one.id)
        ? { id: one.id, ok: false, vault, message: msg("errors", "decision_review_not_there", { id: one.id, vault }) }
        : one,
    );
  }
  const committed = { ...intent, result: { ...result, results }, status: "committed", committedAt: commitTime() };
  writeOpIntent(settings.stateDir, committed);
  return committed;
}

/** What a finished answer about replaced decisions could not mark, one sentence each. @param {Record<string, any> | null} intent */
const unmarked = (intent) =>
  /** @type {{ ok: boolean, message: string }[]} */ (intent?.result.results ?? []).flatMap(({ ok, message }) =>
    ok ? [] : [message],
  );

/**
 * Finishes interrupted confirmations, so that a later one, or a move of their decisions, comes after them.
 * Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 */
export function finishPendingDecisions(settings) {
  for (const intent of listOps(settings.stateDir, { status: "pending" })) {
    if (!DECIDE_OPS.has(String(intent.op))) continue;
    try {
      finishPendingDecideOp(settings, intent);
    } catch {
      // It stays pending, for example when its vault is no longer in the settings, and must not stop another write.
    }
  }
}

/**
 * Keeps the marks of moved decisions on them. Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vault
 * @param {string} from The old place of a decision, or of the folder that holds it
 * @param {string} to
 */
export function moveMarksWithDecisions(settings, vault, from, to) {
  const { root } = requireVault(settings, vault);
  const [old, next] = [toPosixRel(root, from), toPosixRel(root, to)];
  moveDecisionChanges(settings, vault, (path) =>
    path === old || path.startsWith(`${old}/`) ? next + path.slice(old.length) : path,
  );
}

/**
 * Completes a single pending `project.archive` op. Caller must hold `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, unknown>}
 */
export function finishPendingArchiveOp(settings, intent) {
  syncPendingOpIntent(settings.stateDir, intent);
  // An interrupted answer names the decisions at their place before this move.
  finishPendingDecisions(settings);
  const stateDir = settings.stateDir;
  const srcPath = String(intent.srcPath);
  const archivePath = String(intent.archivePath);
  const vaultName = typeof intent.vault === "string" ? intent.vault : null;
  const vaultCfg = vaultName ? settings.vaults[vaultName] : null;
  if (!vaultCfg) throw errorFromKey("target_conflict", { path: archivePath }, 4);
  const slug = String(intent.slug ?? "");
  const projectsDir = join(vaultCfg.root, vaultCfg.projectsDir);
  const archivesDir = join(vaultCfg.root, vaultCfg.archiveDir);
  if (
    !slug ||
    basename(slug) !== slug ||
    srcPath !== join(projectsDir, slug) ||
    archivePath !== join(archivesDir, slug)
  ) {
    throw errorFromKey("target_conflict", { path: archivePath }, 4);
  }
  assertOwnedPath(vaultCfg.root, projectsDir, srcPath);
  assertOwnedPath(vaultCfg.root, archivesDir, archivePath);

  const srcExists = existsSync(srcPath);
  const archiveExists = existsSync(archivePath);
  if (srcExists === archiveExists || (srcExists && intent.phase !== "moving")) {
    throw errorFromKey("target_conflict", { path: archivePath }, 4);
  }
  const beforeDir = srcExists ? srcPath : archivePath;
  assertDirectoryIdentity(beforeDir, intent.projectDirIdentity);
  if (hasSealMarker(beforeDir)) throw errorFromKey("project_sealed", { slug }, 3);
  const beforePath = assertOwnedPath(vaultCfg.root, beforeDir, join(beforeDir, "PROJECT.md"));
  const beforeSha = sha256File(beforePath);
  const alreadyPatched = !srcExists && beforeSha === intent.contentSha256;
  if (!alreadyPatched && beforeSha !== intent.sourceSha256) {
    throw errorFromKey("target_conflict", { path: beforePath }, 4);
  }
  const opId = String(intent.opId);
  const payload = alreadyPatched ? null : readFileSync(opPayloadPath(stateDir, opId));
  if (payload && sha256(payload) !== intent.contentSha256) {
    throw errorFromKey("target_conflict", { path: beforePath }, 4);
  }

  let cur = { ...intent };
  if (cur.phase === "moving") {
    if (srcExists) {
      if (settings.reservedDirDenyUsers.length > 0) {
        ensurePrivateReservedDir(join(srcPath, "work"), settings);
      }
      mkdirDurable(dirname(archivePath), 0o755, operationSyncRoot(settings, archivePath));
      renameSync(srcPath, archivePath);
    }
    fsyncDir(dirname(srcPath));
    fsyncDir(dirname(archivePath));
    cur = { ...cur, phase: "updating_charter", updatedAt: nowIsoUtc() };
    writeOpIntent(stateDir, cur);
  }

  if (cur.phase === "updating_charter") {
    if (hasSealMarker(archivePath)) throw errorFromKey("project_sealed", { slug }, 3);
    assertDirectoryIdentity(archivePath, cur.projectDirIdentity);
    if (settings.reservedDirDenyUsers.length > 0) {
      ensurePrivateReservedDir(join(archivePath, "work"), settings);
    }
    const charterPath = assertOwnedPath(vaultCfg.root, archivePath, join(archivePath, "PROJECT.md"));
    if (sha256File(charterPath) !== beforeSha) throw errorFromKey("target_conflict", { path: charterPath }, 4);
    if (payload) {
      writeFileAtomic(charterPath, payload, {
        mode: lstatSync(charterPath).mode & 0o777,
        syncRoot: operationSyncRoot(settings, charterPath),
      });
    }
    if (sha256File(charterPath) !== cur.contentSha256) {
      throw errorFromKey("target_conflict", { path: charterPath }, 4);
    }
    fsyncFile(charterPath);
    fsyncDirAncestors(archivePath, operationSyncRoot(settings, archivePath));
    const move = {
      vault: String(cur.vault),
      oldSlug: slug,
      newSlug: slug,
      srcPath,
      destPath: archivePath,
      srcPathReal: join(resolveWithExistingRealpath(projectsDir), slug),
      destPathReal: join(resolveWithExistingRealpath(archivesDir), slug),
    };
    for (const kind of FILED_KINDS) movePinsWithProject(stateDir, kind, move);
    moveMarksWithDecisions(settings, move.vault, srcPath, archivePath);
    cur = {
      ...cur,
      status: "committed",
      phase: "committed",
      committedAt: commitTime(),
      result: {
        slug: cur.slug,
        vault: cur.vault,
        archivePath,
        reason: cur.reason ?? null,
        status: "archived",
      },
    };
    writeOpIntent(stateDir, cur);
    removeOpPayload(stateDir, opId);
  }

  return cur;
}

/**
 * Resolves a run intent against its current canonical owner and reserved index filenames.
 * Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {{ bucketType: "assigned" | "unassigned", destDir: string, runsIndexPath: string, unassignedIndexPath: string | null, unassignedBucket: string | null }}
 */
function canonicalRunIntentPaths(settings, intent) {
  const { bucketType, destDir, runsIndexPath } = intent;
  const conflict = () => errorFromKey("target_conflict", { path: String(destDir) }, 4);
  if (typeof destDir !== "string" || typeof runsIndexPath !== "string") throw conflict();
  let root;
  let parent;
  let unassignedIndexPath = null;
  let unassignedBucket = null;
  if (bucketType === "assigned") {
    const { vault, projectSlug } = intent;
    if (typeof vault !== "string" || typeof projectSlug !== "string") throw conflict();
    const cfg = requireVault(settings, vault);
    const project = listCanonicalProjects(settings, { vault }).find((p) => p.slug === projectSlug);
    if (!project) throw errorFromKey("project_not_found", { slug: `${vault}/${projectSlug}` }, 1);
    if (project.sealed) throw errorFromKey("project_sealed", { slug: project.slug }, 3);
    assertDirectoryIdentity(project.dir, intent.projectDirIdentity);
    root = cfg.root;
    parent = join(project.dir, "work");
  } else if (bucketType === "unassigned") {
    const bucket = intent.unassignedBucket;
    if (typeof bucket !== "string" || (bucket !== "unknown" && !Object.hasOwn(settings.vaults, bucket))) {
      throw conflict();
    }
    const paths = unassignedBucketPaths(settings.unassignedRoot, bucket);
    unassignedBucket = bucket;
    root = settings.unassignedRoot;
    parent = paths.runsDir;
    unassignedIndexPath = paths.unassignedIndexPath;
  } else {
    throw conflict();
  }
  if (
    dirname(destDir) !== parent ||
    runsIndexPath !== join(parent, "runs-index.jsonl") ||
    (intent.unassignedIndexPath ?? null) !== unassignedIndexPath
  ) {
    throw conflict();
  }
  assertOwnedPath(root, parent, destDir);
  for (const index of [runsIndexPath, unassignedIndexPath]) {
    if (index === null) continue;
    assertRealPathInside(root, index);
    const st = lstatSync(index, { throwIfNoEntry: false });
    if (st && !st.isFile()) throw errorFromKey("path_escape", { path: index }, 2);
  }
  return { bucketType, destDir, runsIndexPath, unassignedIndexPath, unassignedBucket };
}

/**
 * Returns an updated assigned-run intent view when a committed `run.file` intent was later promoted
 * by a committed `unassigned.assign` operation and/or moved by one or more committed `project.rename` or
 * `project.move` operations; otherwise returns `null`.
 * Caller holds `vault-write`.
 * @param {string} stateDir
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, unknown> | null}
 */
export function findPromotedRunIntentView(stateDir, intent) {
  if (intent.op !== "run.file" || intent.status !== "committed") {
    return null;
  }
  const ops = listOps(stateDir, { run: { producer: intent.producer, id: intent.id } });
  /** @type {Record<string, unknown>} */
  let cur = intent;
  let changed = false;

  if (cur.bucketType === "unassigned") {
    const promoted = ops.find(
      (op) =>
        op.op === "unassigned.assign" &&
        op.status === "committed" &&
        op.itemKind === "run" &&
        op.producer === cur.producer &&
        op.itemId === cur.id &&
        op.manifestSha256 === cur.manifestSha256 &&
        typeof op.sourceDir === "string" &&
        typeof cur.destDir === "string" &&
        resolveWithExistingRealpath(op.sourceDir) === resolveWithExistingRealpath(cur.destDir),
    );
    if (promoted) {
      cur = {
        ...cur,
        bucketType: "assigned",
        vault: promoted.vault,
        projectSlug: promoted.projectSlug,
        projectDir: promoted.projectDir,
        projectDirIdentity: promoted.projectDirIdentity,
        unassignedBucket: null,
        reason: "unassigned-assign",
        destDir: promoted.destDir,
        runsIndexPath: promoted.destRunsIndexPath,
        unassignedIndexPath: null,
        committedAt: promoted.committedAt ?? promoted.createdAt ?? cur.committedAt,
      };
      changed = true;
    }
  }

  if (cur.bucketType === "assigned") {
    let curTime = String(cur.committedAt ?? cur.createdAt ?? "");
    const renames = ops
      .filter(
        (op) =>
          op.status === "committed" &&
          (op.op === "project.rename" ||
            (op.op === "project.move" && op.producer === cur.producer && op.itemId === cur.id)),
      )
      .sort((a, b) =>
        String(a.committedAt ?? a.createdAt ?? "").localeCompare(String(b.committedAt ?? b.createdAt ?? "")),
      );

    // Older operations have times in whole seconds, so a step can sort before the one it follows. Look again after each match.
    /** @type {Set<unknown>} */
    const followed = new Set();
    for (let i = 0; i < renames.length; i += 1) {
      const op = renames[i];
      if (!op || followed.has(op)) continue;
      const opTime = String(op.committedAt ?? op.createdAt ?? "");
      if (curTime && opTime && opTime < curTime) continue;
      const curId = /** @type {{ ino: number } | null | undefined} */ (cur.projectDirIdentity);
      const curDest = typeof cur.destDir === "string" ? cur.destDir : "";
      const curDestReal = curDest ? resolveWithExistingRealpath(curDest) : "";
      const isMove = op.op === "project.move";
      if (op.vault !== cur.vault || (isMove ? op.fromSlug : op.oldSlug) !== cur.projectSlug) continue;
      if (typeof op.srcPath !== "string" || typeof op.destPath !== "string") continue;
      if (isMove) {
        if (curDestReal !== resolveWithExistingRealpath(op.srcPath)) continue;
        cur = {
          ...cur,
          projectSlug: op.projectSlug,
          projectDir: op.projectDir,
          projectDirIdentity: op.projectDirIdentity,
          destDir: op.destPath,
          runsIndexPath: join(dirname(op.destPath), "runs-index.jsonl"),
        };
        if (opTime) curTime = opTime;
        changed = true;
        followed.add(op);
        i = -1;
        continue;
      }
      if (curId && op.projectDirIdentity && !hasSavedIdentity(curId, op.projectDirIdentity)) continue;
      const srcReal = resolveWithExistingRealpath(op.srcPath);
      if (!curDest.startsWith(`${op.srcPath}${sep}`) && !curDestReal.startsWith(`${srcReal}${sep}`)) continue;

      const srcPath = op.srcPath;
      const destPath = op.destPath;
      const rel = curDest.startsWith(`${srcPath}${sep}`)
        ? curDest.slice(srcPath.length + sep.length)
        : curDestReal.slice(srcReal.length + sep.length);
      cur = {
        ...cur,
        projectSlug: op.newSlug,
        projectDir: destPath,
        projectDirIdentity: op.projectDirIdentity ?? cur.projectDirIdentity,
        destDir: join(destPath, rel),
        runsIndexPath: join(destPath, "work", "runs-index.jsonl"),
      };
      if (opTime) curTime = opTime;
      changed = true;
      followed.add(op);
      i = -1;
    }
  }

  return changed ? cur : null;
}

/**
 * Live readback for a committed run, using the ledger rather than caller-supplied paths.
 * When a committed unassigned run was later promoted by a committed `unassigned.assign`,
 * verifies the live promoted copy and its project index. Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 */
export function verifyRunIntent(settings, intent) {
  const effectiveIntent = findPromotedRunIntentView(settings.stateDir, intent) ?? intent;
  const paths = canonicalRunIntentPaths(settings, effectiveIntent);
  const id = String(intent.id);
  if (intent.status !== "committed") {
    throw errorFromKey("run_verify_failed", { id, detail: "operation is not committed" }, 1);
  }
  syncPublishedFile(opJsonPath(settings.stateDir, String(intent.opId)));
  const manifestSha256 = String(intent.manifestSha256);
  const producer = String(intent.producer);
  const tree = verifyCommittedRunTree(paths.destDir, {
    bucketType: paths.bucketType,
    expectedId: id,
    expectedProducer: producer,
    expectedManifestSha256: manifestSha256,
  });
  if (!tree.ok) throw errorFromKey("run_verify_failed", { id, detail: tree.error }, 1);
  const indexes = verifyRequiredRunIndexes({ ...paths, id, producer, manifestSha256 });
  if (!indexes.ok) throw errorFromKey("run_verify_failed", { id, detail: indexes.error }, 1);
  return {
    status: "committed_and_indexed",
    ...paths,
    vault: effectiveIntent.vault ?? null,
    projectSlug: effectiveIntent.projectSlug ?? null,
    unassignedBucket: effectiveIntent.unassignedBucket ?? null,
    reason: effectiveIntent.reason ?? null,
    manifestSha256,
    entriesVerified: tree.entriesVerified,
    indexesVerified: true,
  };
}

/**
 * Reserves one canonical destination and digest per producer/run ID. Caller holds vault-write.
 * The ledger covers different buckets and projects; destination indexes also cover rebuilt rows.
 * @param {string} stateDir
 * @param {{ producer: string, id: string, manifestSha256: string, destDir: string, runsIndexPath: string, unassignedIndexPath: string | null }} candidate
 */
export function assertCanonicalRunIdentity(stateDir, candidate) {
  const sameIdentity = (/** @type {Record<string, unknown>} */ record) =>
    record.producer === candidate.producer && record.id === candidate.id;
  const ops = listOps(stateDir, { run: { producer: candidate.producer, id: candidate.id } });
  /** @type {Set<string>} */
  const promotedSources = new Set();
  for (const op of ops) {
    if (
      op.op === "unassigned.assign" &&
      op.itemKind === "run" &&
      op.producer === candidate.producer &&
      op.itemId === candidate.id
    ) {
      if (op.manifestSha256 !== candidate.manifestSha256 || op.destDir !== candidate.destDir) {
        throw errorFromKey("target_conflict", { path: String(op.destDir ?? candidate.destDir) }, 4);
      }
      if (typeof op.sourceDir === "string") promotedSources.add(resolveWithExistingRealpath(op.sourceDir));
    }
  }
  for (const op of ops) {
    if (op.op !== "run.file" || !sameIdentity(op)) continue;
    const effectiveOp = findPromotedRunIntentView(stateDir, op) ?? op;
    if (
      typeof effectiveOp.destDir === "string" &&
      promotedSources.has(resolveWithExistingRealpath(effectiveOp.destDir)) &&
      effectiveOp.manifestSha256 === candidate.manifestSha256
    ) {
      continue;
    }
    if (effectiveOp.manifestSha256 !== candidate.manifestSha256 || effectiveOp.destDir !== candidate.destDir) {
      throw errorFromKey("target_conflict", { path: String(effectiveOp.destDir ?? candidate.destDir) }, 4);
    }
  }
  const indexes = [
    { path: candidate.runsIndexPath, field: "stored_dir", unassigned: false },
    { path: candidate.unassignedIndexPath, field: "stored_path", unassigned: true },
  ];
  for (const { path, field, unassigned } of indexes) {
    if (!path) continue;
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isFile()) throw errorFromKey("path_escape", { path }, 2);
    const rows = readJsonl(path).filter((row) => sameIdentity(row) && (!unassigned || row.kind === "run"));
    if (
      rows.length > 1 ||
      rows.some((row) => row[field] !== candidate.destDir || row.manifest_sha256 !== candidate.manifestSha256)
    ) {
      throw errorFromKey("target_conflict", { path }, 4);
    }
  }
}

/**
 * Renames a folder whose whole content is already on disk, and syncs both parents.
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {{ dirMode: number, syncRoot: string | null }} opts
 * @returns {boolean} False when the two places are on different volumes, and nothing was moved.
 */
function renameSyncedDir(srcDir, dstDir, opts) {
  mkdirDurable(dirname(dstDir), opts.dirMode, opts.syncRoot);
  try {
    renameSync(srcDir, dstDir);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === "EXDEV") return false;
    throw err;
  }
  fsyncDir(dirname(dstDir));
  fsyncDir(dirname(srcDir));
  return true;
}

/**
 * Completes a single pending `run.file` op (renaming -> indexing -> complete no-follow verify -> committed).
 * Caller must hold `vault-write` lock (rank 2); acquires `index-<hash>` lock (rank 4) internally.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {{ firstAttempt?: boolean }} [opts] Set when this process has just synced and checked the staged copy. The
 *   published copy then gets one full check. A recovery repeats every sync and check.
 * @returns {Promise<Record<string, unknown>>}
 */
export async function finishPendingRunFileOp(settings, intent, opts = {}) {
  syncPendingOpIntent(settings.stateDir, intent);
  const stateDir = settings.stateDir;
  const paths = canonicalRunIntentPaths(settings, intent);
  const { destDir, bucketType, runsIndexPath, unassignedIndexPath } = paths;
  const destParent = dirname(destDir);
  return withLock(stateDir, "index", indexLockName(destParent), async () => {
    let cur = { ...intent };
    const stagingDir = typeof cur.stagingDir === "string" ? cur.stagingDir : null;
    const manifestSha256 = String(cur.manifestSha256);
    const producer = String(cur.producer);
    const id = String(cur.id);
    assertCanonicalRunIdentity(stateDir, { ...paths, producer, id, manifestSha256 });
    if (cur.phase !== "renaming" && cur.phase !== "indexing") {
      throw errorFromKey("target_conflict", { path: destDir }, 4);
    }

    if (cur.phase === "renaming") {
      if (stagingDir) {
        const root = join(stateDir, "staging");
        if (dirname(stagingDir) !== root || !basename(stagingDir).startsWith(`.staging-${validateOpId(cur.opId)}-`)) {
          throw errorFromKey("path_escape", { path: stagingDir }, 2);
        }
        assertOwnedPath(stateDir, root, stagingDir);
      }
      if (stagingDir && existsSync(stagingDir) && !existsSync(destDir)) {
        if (!opts.firstAttempt) {
          const stage = verifyCommittedRunTree(stagingDir, {
            bucketType,
            expectedManifestSha256: manifestSha256,
            expectedProducer: producer,
            expectedId: id,
          });
          if (!stage.ok) throw errorFromKey("run_verify_failed", { id, detail: stage.error }, 1);
        }
        let synced = opts.firstAttempt === true;
        if (bucketType === "assigned") {
          ensurePrivateReservedDir(destParent, settings);
          // A stage from an older version, or from before the deny list was set, has no entries yet.
          if (ensureRunDenyAcl(stagingDir, settings)) synced = false;
        }
        const move = {
          dirMode: bucketType === "unassigned" ? 0o700 : 0o755,
          syncRoot: operationSyncRoot(settings, destDir),
        };
        if (!synced || !renameSyncedDir(stagingDir, destDir, move)) {
          moveDirDurable(stagingDir, destDir, destParent, move);
        }
      } else if (existsSync(destDir)) {
        if (bucketType === "assigned" && settings.reservedDirDenyUsers.length > 0) {
          ensurePrivateReservedDir(destParent, settings);
        }
        const check = verifyCommittedRunTree(destDir, {
          bucketType,
          expectedManifestSha256: manifestSha256,
          expectedProducer: producer,
          expectedId: id,
        });
        if (!check.ok) {
          throw errorFromKey("run_verify_failed", { id, detail: check.error }, 1);
        }
        fsyncDir(destParent);
        if (stagingDir) {
          const stagingParent = dirname(stagingDir);
          if (existsSync(stagingDir)) safeRmInside(stagingDir, stagingParent);
          if (existsSync(stagingParent)) fsyncDir(stagingParent);
        }
      } else {
        throw errorFromKey("run_recovery_missing_copy", { id }, 1);
      }
      cur = { ...cur, phase: "indexing", updatedAt: nowIsoUtc() };
      writeOpIntent(stateDir, cur);
    }

    if (cur.phase === "indexing") {
      const destination = verifyCommittedRunTree(destDir, {
        bucketType,
        expectedManifestSha256: manifestSha256,
        expectedProducer: producer,
        expectedId: id,
      });
      if (!destination.ok) throw errorFromKey("run_verify_failed", { id, detail: destination.error }, 1);
      const runsIndexEntry = /** @type {Record<string, unknown> | undefined} */ (cur.runsIndexEntry);
      if (
        !runsIndexEntry ||
        runsIndexEntry.stored_dir !== destDir ||
        runsIndexEntry.id !== id ||
        runsIndexEntry.producer !== producer ||
        runsIndexEntry.manifest_sha256 !== manifestSha256
      ) {
        throw errorFromKey("target_conflict", { path: runsIndexPath }, 4);
      }
      upsertJsonlAtomic(runsIndexPath, runsIndexEntry, (r) => JSON.stringify([r.producer, r.id]), {
        syncRoot: operationSyncRoot(settings, runsIndexPath),
      });
      const unassignedIndexEntry =
        cur.unassignedIndexEntry && typeof cur.unassignedIndexEntry === "object"
          ? /** @type {Record<string, unknown>} */ (cur.unassignedIndexEntry)
          : null;
      if (bucketType === "unassigned") {
        if (
          !unassignedIndexPath ||
          !unassignedIndexEntry ||
          unassignedIndexEntry.stored_path !== destDir ||
          unassignedIndexEntry.kind !== "run" ||
          unassignedIndexEntry.id !== id ||
          unassignedIndexEntry.producer !== producer ||
          unassignedIndexEntry.manifest_sha256 !== manifestSha256
        ) {
          throw errorFromKey("run_recovery_invalid_index", { id }, 1);
        }
        upsertJsonlAtomic(
          unassignedIndexPath,
          unassignedIndexEntry,
          (r) => JSON.stringify([r.kind, r.producer, r.id]),
          { mode: 0o600, dirMode: 0o700, syncRoot: settings.unassignedRoot },
        );
      }

      const treeCheck = opts.firstAttempt
        ? destination
        : verifyCommittedRunTree(destDir, {
            bucketType,
            expectedManifestSha256: manifestSha256,
            expectedProducer: producer,
            expectedId: id,
          });
      if (!treeCheck.ok) {
        throw errorFromKey("run_verify_failed", { id, detail: treeCheck.error }, 1);
      }
      const idxCheck = verifyRequiredRunIndexes({
        ...paths,
        producer,
        id,
        manifestSha256,
      });
      if (!idxCheck.ok) {
        throw errorFromKey("run_verify_failed", { id, detail: idxCheck.error }, 1);
      }

      cur = {
        ...cur,
        status: "committed",
        phase: "committed",
        committedAt: commitTime(),
        result: {
          status: "committed_and_indexed",
          bucketType,
          vault: cur.vault ?? null,
          projectSlug: cur.projectSlug ?? null,
          destDir,
          runsIndexPath,
          unassignedIndexPath,
          manifestSha256,
          entriesVerified: treeCheck.entriesVerified,
          indexesVerified: true,
        },
      };
      writeOpIntent(stateDir, cur);
    }

    return cur;
  });
}

/** @typedef {OperationIdentity[]} RecoveryTargets */
/** @typedef {{ recovered: { opId: string, op: string, notices?: string[] }[], failed: { opId: string, op: string, error: string }[] }} RecoveryResult */

/**
 * Dispatches one pending intent while the caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {Set<string>} parents
 */
async function finishPendingIntent(settings, intent, parents) {
  const op = intent.op;
  if (op === "project.new") {
    finishPendingProjectNew(settings, intent);
  } else if (op === "record.carry" && typeof intent.dedupKey === "string") {
    const { recoverDedupCarryOp } = await import("./records.mjs");
    recoverDedupCarryOp(settings, intent);
  } else if (op === "ticket.new" || op === "record.error" || op === "record.carry") {
    finishPendingFilePublishOp(settings, intent);
  } else if (op === "ticket.close" || op === "ticket.claim" || op === "record.resolve" || op === "charter.set") {
    try {
      if (op === "ticket.close") finishPendingTicketCloseOp(settings, intent);
      else finishPendingFileReplacement(settings, intent);
    } catch (error) {
      if (!settleFromLaterEdit(settings, intent)) throw error;
    }
  } else if (DECIDE_OPS.has(String(op))) {
    finishPendingDecideOp(settings, intent);
  } else if (op === "run.rebuild_index") {
    await withLock(settings.stateDir, "index", indexLockName(dirname(String(intent.targetPath))), async () => {
      finishPendingFileReplacement(settings, intent);
    });
  } else if (op === "project.archive") {
    finishPendingArchiveOp(settings, intent);
  } else if (op === "project.rename") {
    const { finishPendingRenameOp } = await import("./rename.mjs");
    await finishPendingRenameOp(settings, intent);
  } else if (op === "project.move") {
    const { finishPendingMoveOp } = await import("./move.mjs");
    await finishPendingMoveOp(settings, intent);
  } else if (filedKindForOp(op)) {
    const { recoverFiling } = await import("./markdown-filing.mjs");
    await recoverFiling(settings, intent);
  } else if (op === "run.file") {
    await finishPendingRunFileOp(settings, intent);
  } else if (op === "unassigned.assign") {
    const { recoverUnassignedAssign } = await import("./unassigned.mjs");
    await recoverUnassignedAssign(settings, intent);
  } else if (op === "ops.recover") {
    await finishRecoveryRequest(settings, intent, parents);
  } else {
    throw errorFromKey("op_unsupported_type", { op: String(op) }, 1);
  }
}

/** The edits inside a project that `project archive` finishes first, beside the filings. */
const PROJECT_EDIT_OPS = new Set(["ticket.new", "ticket.claim", "ticket.close", "charter.set", "run.rebuild_index"]);

const EDIT_OPS = new Set(["ticket.claim", "ticket.close", "charter.set", "record.resolve"]);

/**
 * Settles an interrupted edit that can no longer be written, when a later committed edit of the same file proves what
 * happened to it. The later edit started either from the same bytes, so this one was never written, or from the bytes
 * this one planned, so it was written and only its commit was lost. Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {boolean} Whether the edit is settled.
 */
function settleFromLaterEdit(settings, intent) {
  const { stateDir } = settings;
  /** @param {Record<string, unknown>} op */
  const edits = (op) => String(op.op === "ticket.close" ? op.srcPath : op.targetPath);
  /** @param {Record<string, unknown>} op */
  const startedFrom = (op) => op.beforeSha256 ?? op.sourceSha256;
  const closeMoves = intent.op === "ticket.close" && intent.srcPath !== intent.targetPath;
  /** @param {string} path */
  const digestAt = (path) => (lstatSync(path, { throwIfNoEntry: false })?.isFile() ? sha256File(path) : null);
  for (const later of listOps(stateDir, { status: "committed" })) {
    if (
      !EDIT_OPS.has(String(later.op)) ||
      !(Date.parse(String(later.createdAt)) >= Date.parse(String(intent.createdAt)))
    ) {
      continue;
    }
    let status = null;
    if (edits(later) === edits(intent) && startedFrom(later) === startedFrom(intent)) {
      // A close that left its closed copy behind still has a file to remove.
      if (closeMoves && digestAt(String(intent.targetPath)) === intent.contentSha256) return false;
      status = "superseded";
    } else if (edits(later) === String(intent.targetPath) && startedFrom(later) === intent.contentSha256) {
      if (closeMoves && lstatSync(String(intent.srcPath), { throwIfNoEntry: false })) return false;
      status = "committed";
    }
    if (status === null) continue;
    writeOpIntent(
      stateDir,
      status === "committed"
        ? { ...intent, status, committedAt: commitTime() }
        : { ...intent, status, supersededBy: later.opId },
    );
    removeOpPayload(stateDir, String(intent.opId));
    return true;
  }
  return false;
}

/**
 * Finishes interrupted writes before a new edit of the same file, so they do not stay behind it.
 * One that cannot finish stays pending, where `project check` and `project recover-ops` report it.
 * Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {(intent: Record<string, unknown>) => boolean} matches
 */
export async function finishEarlierWrites(settings, matches) {
  for (const intent of listOps(settings.stateDir, { status: "pending" })) {
    if (!matches(intent)) continue;
    try {
      await finishPendingIntent(settings, intent, new Set());
    } catch {
      // The new edit makes its own checks and does not depend on this one.
    }
  }
}

/**
 * Finishes interrupted filings, assignments and edits in a project that is about to move, and moves of an item into or
 * out of it, while their planned place exists, and then an interrupted rename of the project. The rename can move the folder, so `project` is brought up to
 * date in place. One that cannot finish stays pending, where `project check` and `project recover-ops` report it.
 * Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {import("./charter.mjs").ProjectRecord} project
 */
export async function finishFilingsInto(settings, project) {
  const pending = listOps(settings.stateDir, { status: "pending" });
  const into = pending.filter((intent) =>
    intent.op === "run.file"
      ? intent.bucketType === "assigned" && isPathInside(project.dir, String(intent.destDir))
      : intent.op === "project.move"
        ? [intent.fromProjectDir, intent.projectDir].includes(project.dir)
        : (filedKindForOp(intent.op) || intent.op === "unassigned.assign" || PROJECT_EDIT_OPS.has(String(intent.op))) &&
          intent.projectDir === project.dir,
  );
  const rename = pending.find(
    ({ op, srcPath, destPath }) => op === "project.rename" && [srcPath, destPath].includes(project.dir),
  );
  for (const intent of rename ? [...into, rename] : into) {
    try {
      await finishPendingIntent(settings, intent, new Set());
    } catch {
      // The move does not depend on this write.
    }
  }
  if (rename) {
    const dir = existsSync(project.dir) ? project.dir : String(rename.destPath);
    Object.assign(project, readProjectDir(project.vault, basename(dir), dir, false, settings.charterSchemas));
  }
}

/**
 * Replays only the original target snapshot, recording each outcome before advancing.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {Set<string>} parents
 * @returns {Promise<RecoveryResult>}
 */
async function finishRecoveryRequest(settings, intent, parents) {
  const { stateDir } = settings;
  const requestId = validateMutationOpId(intent.opId);
  if (parents.has(requestId)) throw errorFromKey("op_id_conflict", { opId: requestId }, 4);
  const ancestors = new Set(parents).add(requestId);
  const result = /** @type {RecoveryResult} */ (intent.result);
  const targets = /** @type {RecoveryTargets} */ (intent.targets);
  const cursor = Number(intent.cursor);
  if (
    !Array.isArray(targets) ||
    !Array.isArray(result?.recovered) ||
    !Array.isArray(result?.failed) ||
    !Number.isInteger(cursor) ||
    cursor < 0 ||
    cursor > targets.length ||
    cursor !== result.recovered.length + result.failed.length
  ) {
    throw errorFromKey("op_id_conflict", { opId: requestId }, 4);
  }
  if (intent.status === "committed" && cursor === targets.length) return result;
  if (intent.status !== "pending") throw errorFromKey("op_id_conflict", { opId: requestId }, 4);
  syncPendingOpIntent(stateDir, intent);
  for (let i = cursor; i < targets.length; i += 1) {
    const target = targets[i];
    if (!target) throw errorFromKey("op_id_conflict", { opId: requestId }, 4);
    const { opId, op } = target;
    try {
      if (ancestors.has(opId)) throw errorFromKey("op_id_conflict", { opId }, 4);
      const child = checkOpId(stateDir, target);
      if (child?.status === "pending" || (child?.status === "superseded" && filedKindForOp(child.op))) {
        await finishPendingIntent(settings, child, ancestors);
      } else if (child?.status !== "committed" && child?.status !== "superseded") {
        throw errorFromKey("op_id_conflict", { opId }, 4);
      }
      const notices = DECIDE_OPS.has(op) ? unmarked(readOpIntent(stateDir, opId)) : [];
      result.recovered.push({ opId, op, ...(notices.length > 0 ? { notices } : {}) });
    } catch (err) {
      result.failed.push({ opId, op, error: err instanceof Error ? err.message : String(err) });
    }
    intent = { ...intent, cursor: i + 1, result };
    writeOpIntent(stateDir, intent);
  }
  writeOpIntent(stateDir, { ...intent, status: "committed", committedAt: commitTime() });
  return result;
}

/**
 * A write that stops between its payload and its intent leaves a payload that belongs to no operation.
 * Every payload is written under vault-write, so under that lock none is still waiting for its intent.
 * @param {string} stateDir
 */
function removeOrphanPayloads(stateDir) {
  if (!existsSync(opsDir(stateDir))) return;
  for (const name of readdirSync(opsDir(stateDir))) {
    const opId = /^(.+)\.payload$/.exec(name)?.[1];
    if (opId && OP_ID_RE.test(opId) && !existsSync(opJsonPath(stateDir, opId))) removeOpPayload(stateDir, opId);
  }
}

/**
 * Recovers the interrupted writes selected by a single client request under vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ opId?: string }} [opts] Operation ID to recover, not the request's own ID.
 * @param {MutationInput} [request]
 */
export async function recoverOps(settings, opts = {}, request = {}) {
  const targetOpId = opts.opId == null ? null : validateOpId(opts.opId);
  const identity = mutationIdentity("ops.recover", { targetOpId }, request);
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing) return finishRecoveryRequest(settings, existing, new Set());
    removeOrphanPayloads(settings.stateDir);
    const pending = targetOpId
      ? [readOpIntent(settings.stateDir, targetOpId)]
      : listOps(settings.stateDir, { status: "pending" });
    const targets = pending.flatMap((target) =>
      target?.status === "pending" || (target?.status === "superseded" && filedKindForOp(target.op))
        ? [
            {
              opId: String(target.opId),
              op: String(target.op),
              payloadDigest: String(target.payloadDigest),
            },
          ]
        : [],
    );
    const intent = {
      schema: OP_INTENT_SCHEMA,
      ...identity,
      status: "pending",
      createdAt: nowIsoUtc(),
      targets,
      cursor: 0,
      result: { recovered: [], failed: [] },
    };
    writeOpIntent(settings.stateDir, intent);
    return finishRecoveryRequest(settings, intent, new Set());
  });
}
