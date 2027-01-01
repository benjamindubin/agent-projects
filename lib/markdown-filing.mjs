// Publishes one Markdown record of any filed kind on the canonical host: durable intent, readback, inbox row, pin,
// replay, and recovery. The kinds are in filed-kinds.mjs. What a record may hold and where it routes is the caller's.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { listCanonicalProjects } from "./charter.mjs";
import { filedKeyOf, filedKindForOp, filedPinPath, listFiledPins, sameFiledKey } from "./filed-kinds.mjs";
import {
  assertOwnedPath,
  assertPathInside,
  assertRealPathInside,
  commitTime,
  fsyncDirAncestors,
  fsyncFile,
  isPathInside,
  nowIsoUtc,
  payloadDigest,
  readJsonl,
  readJsonOr,
  sha256,
  syncPublishedFile,
  upsertJsonlAtomic,
  writeFileAtomic,
} from "./io.mjs";
import { withLock } from "./lock.mjs";
import { errorFromKey } from "./messages.mjs";
import {
  assertDirectoryIdentity,
  checkOpId,
  listOps,
  OP_INTENT_SCHEMA,
  operationProjectOwner,
  operationSyncRoot,
  opJsonPath,
  opPayloadPath,
  readOpIntent,
  removeOpPayload,
  syncPendingOpIntent,
  validateMutationOpId,
  writeOpIntent,
  writeOpPayload,
} from "./ops.mjs";
import { UNASSIGNED_INDEX_SCHEMA, unassignedBucketPaths } from "./routing.mjs";
import { requireVault } from "./settings.mjs";
import { assertValidFileName, assertVaultPathCompliant } from "./vault-guard.mjs";

/** @typedef {import("./filed-kinds.mjs").FiledKind} FiledKind */
/** @typedef {import("./filed-kinds.mjs").FiledKey} FiledKey */

/** @typedef {{ schema: string, id: string, location: string, bytes: number, sha256: string }} FiledReceipt */
/** @typedef {{ receipt: FiledReceipt, bucketType: "assigned" | "unassigned", unassignedBucket: string | null, reason: string }} FiledResult */

/**
 * @typedef {{
 *   key: FiledKey,
 *   fileName: string,
 *   markdown: string,
 *   bytes: number,
 *   sha256: string,
 *   receiptSchema: string,
 *   explicitVault: string | null,
 *   route: (projects: import("./charter.mjs").ProjectRecord[]) => import("./routing.mjs").RoutingDecision,
 *   intentFields: Record<string, unknown>,
 *   rowFields: Record<string, unknown>,
 *   assertAmends?: (current: Buffer | null) => void,
 * }} FilingItem
 * `intentFields` identifies the record in the ledger. `rowFields` describes its origin in the unassigned index.
 * `assertAmends` is set only for a request that changes a filed record, and throws unless the change is allowed.
 */

/**
 * Validates the file a filing request carries: its name, its Markdown, and the declared size and SHA-256.
 * @param {Record<string, unknown>} obj
 * @param {(detail: string) => Error} invalid
 */
export function validateMarkdownFile(obj, invalid) {
  if (typeof obj.fileName !== "string") throw invalid("missing fileName");
  assertValidFileName(obj.fileName, { requireMarkdown: true });
  if (typeof obj.markdown !== "string" || obj.markdown.length === 0) {
    throw invalid("markdown must be a non-empty string");
  }
  const buf = Buffer.from(obj.markdown, "utf8");
  if (typeof obj.bytes !== "number" || obj.bytes !== buf.length) {
    throw invalid(`bytes mismatch: declared ${String(obj.bytes)}, actual ${buf.length}`);
  }
  const actualSha = sha256(buf);
  if (typeof obj.sha256 !== "string" || obj.sha256 !== actualSha) {
    throw invalid("sha256 mismatch with markdown bytes");
  }
  return { fileName: obj.fileName, markdown: obj.markdown, bytes: buf.length, sha256: actualSha };
}

/** @param {Record<string, unknown>} row */
function unassignedRowKey(row) {
  return JSON.stringify([row.kind, row.producer, row.id]);
}

/** @param {string} path @param {FiledKind} kind @param {FiledKey} filed */
function filedIndexRows(path, kind, filed) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw errorFromKey("path_escape", { path }, 2);
  const key = unassignedRowKey({ kind: kind.kind, ...filed });
  try {
    return readJsonl(path).filter((row) => unassignedRowKey(row) === key);
  } catch {
    throw errorFromKey("target_conflict", { path }, 4);
  }
}

/**
 * Finds an existing record file for `id` inside `dir` (matching exact `fileName`, or `*-<id>.md` for a kind whose
 * file names carry the ID).
 * @param {FiledKind} kind
 * @param {string} dir
 * @param {string} id
 * @param {string} fileName
 * @returns {string | null}
 */
export function findFiledRecord(kind, dir, id, fileName) {
  if (!existsSync(dir)) return null;
  const exact = join(dir, fileName);
  if (existsSync(exact)) return exact;
  if (kind.filesOnce) return null;
  const suffix = `-${id}.md`;
  for (const name of readdirSync(dir)) {
    if (name.endsWith(suffix) || name === `${id}.md`) {
      return join(dir, name);
    }
  }
  return null;
}

/**
 * Whether another record of a kind that files once already has this path, filed or still pending.
 * Caller holds vault-write.
 * @param {string} stateDir
 * @param {FiledKind} kind
 * @param {FiledKey} key
 * @param {string} path
 */
export function filedByAnother(stateDir, kind, key, path) {
  if (!kind.filesOnce) return false;
  const pending = listOps(stateDir, { status: "pending" }).some((entry) =>
    entry.op === kind.op
      ? entry.targetPath === path && !sameFiledKey(filedKeyOf(kind, entry), key)
      : entry.op === "unassigned.assign" &&
        entry.itemKind === kind.kind &&
        entry.destPath === path &&
        !sameFiledKey({ producer: String(entry.producer), id: String(entry.itemId) }, key),
  );
  if (pending) return true;
  if (!existsSync(path)) return false;
  const own = filedPinPath(stateDir, kind, key);
  return listFiledPins(stateDir, kind).some(({ pinFile, pin }) => pinFile !== own && pin.path === path);
}

/**
 * Resolves a pin in its original trust domain for both filing and previews.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {import("./charter.mjs").ProjectRecord[]} projects
 * @param {FiledKind} kind
 * @param {FiledKey} key
 * @param {string | null} explicitVault
 * @param {Record<string, unknown>} [plannedPin]
 */
export function resolveFiledPin(settings, projects, kind, key, explicitVault, plannedPin) {
  const pin = plannedPin ?? readJsonOr(filedPinPath(settings.stateDir, kind, key), null);
  if (
    !pin ||
    pin.id !== key.id ||
    typeof pin.path !== "string" ||
    // A vault name that no setting knows can contradict nothing.
    (explicitVault !== null &&
      Object.hasOwn(settings.vaults, explicitVault) &&
      pin.vault !== explicitVault &&
      pin.unassignedBucket !== explicitVault)
  )
    return null;
  try {
    if (pin.bucketType === "assigned" && typeof pin.projectSlug === "string") {
      const path = pin.path;
      const proj = projects.find(
        (p) => p.slug === pin.projectSlug && p.vault === pin.vault && isPathInside(p.dir, path),
      );
      if (!proj) return null;
      const vaultCfg = requireVault(settings, proj.vault);
      const targetPath = assertOwnedPath(vaultCfg.root, join(proj.dir, kind.projectFolder), pin.path);
      if (!lstatSync(targetPath).isFile()) return null;
      assertVaultPathCompliant(vaultCfg, targetPath, { prospective: false });
      return {
        targetPath,
        sealed: proj.sealed,
        bucketType: /** @type {const} */ ("assigned"),
        vault: proj.vault,
        project: proj.slug,
        archived: proj.archived,
        unassignedBucket: null,
      };
    }
    if (pin.bucketType === "unassigned" && typeof pin.unassignedBucket === "string") {
      const bucket = pin.unassignedBucket;
      if (bucket !== "unknown" && !Object.hasOwn(settings.vaults, bucket)) return null;
      const paths = unassignedBucketPaths(settings.unassignedRoot, bucket);
      const bucketDir = assertRealPathInside(settings.unassignedRoot, paths[kind.bucketFolder]);
      const targetPath = assertRealPathInside(settings.unassignedRoot, pin.path);
      assertOwnedPath(settings.unassignedRoot, bucketDir, targetPath);
      if (!plannedPin && !lstatSync(targetPath).isFile()) return null;
      return {
        targetPath,
        sealed: false,
        archived: false,
        bucketType: /** @type {const} */ ("unassigned"),
        vault: bucket === "unknown" ? null : bucket,
        project: null,
        unassignedBucket: bucket,
      };
    }
  } catch {
    // An unavailable pin is never reused.
  }
  return null;
}

/** @param {string} path */
function readOptionalRegularFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw errorFromKey("path_escape", { path }, 2);
  return readFileSync(path);
}

/** @param {Record<string, unknown>} intent */
function filingKind(intent) {
  const kind = filedKindForOp(intent.op);
  if (!kind) throw errorFromKey("op_unsupported_type", { op: String(intent.op) }, 1);
  return kind;
}

/**
 * Checks the frozen route, then completes or verifies a filing without routing it again.
 * Caller holds vault-write and the per-record lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {boolean} [amends] Whether the validated request changes a filed record, for older intents.
 * @returns {FiledResult}
 */
function finishFiling(settings, intent, amends = intent.decisionOp === "interpret") {
  const opId = validateMutationOpId(intent.opId);
  const kind = filingKind(intent);
  const key = filedKeyOf(kind, intent);
  const { id } = key;
  const pinFile = filedPinPath(settings.stateDir, kind, key);
  const targetPath = String(intent.targetPath);
  const conflict = (/** @type {string} */ path) => errorFromKey("target_conflict", { path }, 4);
  const result = /** @type {FiledResult} */ (intent.result);
  if (
    result?.receipt?.id !== id ||
    result.receipt.location !== targetPath ||
    result.receipt.sha256 !== intent.contentSha256 ||
    !["committed", "pending", "superseded"].includes(String(intent.status))
  ) {
    throw conflict(targetPath);
  }
  let indexPath = null;
  if (result.bucketType === "assigned") {
    const vault = String(intent.vault);
    const cfg = requireVault(settings, vault);
    const project = listCanonicalProjects(settings, { vault, includeArchived: false }).find(
      (p) => p.slug === intent.projectSlug,
    );
    if (!project || project.dir !== intent.projectDir) throw conflict(targetPath);
    if (project.sealed && (intent.status !== "committed" || amends)) {
      throw errorFromKey("project_sealed", { slug: project.slug }, 3);
    }
    assertDirectoryIdentity(project.dir, intent.projectDirIdentity);
    assertOwnedPath(cfg.root, join(project.dir, kind.projectFolder), targetPath);
    assertVaultPathCompliant(cfg, targetPath, { prospective: !existsSync(targetPath) });
  } else if (result.bucketType === "unassigned") {
    const bucket = result.unassignedBucket;
    if (!bucket || (bucket !== "unknown" && !Object.hasOwn(settings.vaults, bucket))) throw conflict(targetPath);
    const paths = unassignedBucketPaths(settings.unassignedRoot, bucket);
    const bucketDir = assertRealPathInside(settings.unassignedRoot, paths[kind.bucketFolder]);
    assertOwnedPath(settings.unassignedRoot, bucketDir, targetPath);
    indexPath = assertRealPathInside(settings.unassignedRoot, paths.unassignedIndexPath);
  } else {
    throw conflict(targetPath);
  }
  if (indexPath !== intent.indexPath || intent.status === "superseded") throw conflict(targetPath);
  const { bytes, sha256: expectedSha } = result.receipt;
  const matches = (/** @type {Buffer | null} */ data) =>
    data !== null && data.length === bytes && sha256(data) === expectedSha;
  const pin = /** @type {Record<string, unknown>} */ (intent.pin);
  const ownership = {
    id,
    path: targetPath,
    bucketType: result.bucketType,
    vault: indexPath ? (result.unassignedBucket === "unknown" ? null : result.unassignedBucket) : intent.vault,
    ...(indexPath === null ? { projectSlug: intent.projectSlug } : {}),
    unassignedBucket: result.unassignedBucket,
  };
  const matchesPin = (/** @type {Record<string, unknown> | null} */ candidate) =>
    candidate !== null &&
    typeof candidate === "object" &&
    Object.entries(ownership).every(([field, value]) => candidate[field] === value);
  if (!matchesPin(pin)) throw conflict(pinFile);
  const row = /** @type {Record<string, unknown>} */ (intent.indexEntry);
  const rowKey = unassignedRowKey({ kind: kind.kind, ...key });
  const matchesRow = (/** @type {Record<string, unknown> | null} */ candidate) =>
    candidate &&
    unassignedRowKey(candidate) === rowKey &&
    candidate.schema === UNASSIGNED_INDEX_SCHEMA &&
    candidate.bucket === result.unassignedBucket &&
    candidate.stored_path === targetPath &&
    candidate.manifest_sha256 === expectedSha;
  const verifyReadback = () => {
    if (!matches(readOptionalRegularFile(targetPath))) throw conflict(targetPath);
    const livePin = readOptionalRegularFile(pinFile);
    let parsedPin = null;
    try {
      if (livePin !== null) parsedPin = JSON.parse(livePin.toString("utf8"));
    } catch {
      throw conflict(pinFile);
    }
    if (!matchesPin(parsedPin)) throw conflict(pinFile);
    if (indexPath) {
      const rows = filedIndexRows(indexPath, kind, key);
      if (rows.length !== 1 || !matchesRow(rows[0] ?? null)) throw conflict(indexPath);
    }
  };
  if (intent.status === "committed") {
    verifyReadback();
    return result;
  }

  syncPendingOpIntent(settings.stateDir, intent);
  const predecessors = filingPredecessors(settings.stateDir, intent);
  const pinBytes = `${JSON.stringify(pin, null, 2)}\n`;
  const pinAfter = sha256(pinBytes);
  const oldPin = readOptionalRegularFile(pinFile);
  const currentPin = oldPin === null ? null : sha256(oldPin);
  if (currentPin !== intent.beforePinSha256 && currentPin !== pinAfter) throw conflict(pinFile);
  let writeIndex = false;
  if (indexPath) {
    if (!matchesRow(row)) throw conflict(indexPath);
    const rows = filedIndexRows(indexPath, kind, key);
    if (rows.length > 1) throw conflict(indexPath);
    const liveDigest = rows[0] ? payloadDigest(rows[0]) : null;
    const afterDigest = payloadDigest(row);
    if (liveDigest !== afterDigest && liveDigest !== (intent.beforeIndexDigest ?? null)) throw conflict(indexPath);
    writeIndex = liveDigest !== afterDigest;
  }

  const before = readOptionalRegularFile(targetPath);
  if (!matches(before)) {
    if ((before === null ? null : sha256(before)) !== intent.beforeSha256) throw conflict(targetPath);
    const payload = readOptionalRegularFile(opPayloadPath(settings.stateDir, opId));
    if (!payload || !matches(payload)) throw conflict(targetPath);
    writeFileAtomic(targetPath, payload, {
      ...(indexPath ? { mode: 0o600, dirMode: 0o700 } : { mode: 0o644, dirMode: 0o755 }),
      syncRoot: operationSyncRoot(settings, targetPath),
    });
  }
  fsyncFile(targetPath);
  fsyncDirAncestors(dirname(targetPath), operationSyncRoot(settings, targetPath));
  if (!matches(readOptionalRegularFile(targetPath))) throw conflict(targetPath);
  if (indexPath) {
    if (writeIndex) {
      upsertJsonlAtomic(indexPath, row, unassignedRowKey, {
        mode: 0o600,
        dirMode: 0o700,
        syncRoot: operationSyncRoot(settings, indexPath),
      });
    }
    fsyncFile(indexPath);
    fsyncDirAncestors(dirname(indexPath), operationSyncRoot(settings, indexPath));
  }
  if (currentPin !== pinAfter) {
    writeFileAtomic(pinFile, pinBytes, { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir });
  }
  fsyncFile(pinFile);
  fsyncDirAncestors(dirname(pinFile), settings.stateDir);
  verifyReadback();
  for (const old of predecessors) {
    const oldId = validateMutationOpId(old.opId);
    if (old.status === "pending") {
      writeOpIntent(settings.stateDir, { ...old, status: "superseded", supersededBy: opId });
    } else {
      syncPublishedFile(opJsonPath(settings.stateDir, oldId));
    }
    removeOpPayload(settings.stateDir, oldId, { durable: true });
  }
  writeOpIntent(settings.stateDir, { ...intent, status: "committed", committedAt: commitTime() });
  removeOpPayload(settings.stateDir, opId);
  return result;
}

/**
 * Validates a replacement's dependency edges before it writes any output.
 * @param {string} stateDir
 * @param {Record<string, unknown>} replacement
 */
function filingPredecessors(stateDir, replacement) {
  if (replacement.supersedes === undefined) return [];
  const ids = replacement.supersedes;
  const conflict = () => errorFromKey("target_conflict", { path: String(replacement.targetPath) }, 4);
  if (
    !Array.isArray(ids) ||
    new Set(ids).size !== ids.length ||
    /** @type {FiledResult | undefined} */ (replacement.result)?.bucketType !== "unassigned"
  )
    throw conflict();
  const kind = filingKind(replacement);
  return ids.map((id) => {
    const old = readOpIntent(stateDir, validateMutationOpId(id));
    if (
      old?.op !== kind.op ||
      old.opId === replacement.opId ||
      /** @type {FiledResult | undefined} */ (old.result)?.bucketType !== "assigned" ||
      !sameFiledKey(filedKeyOf(kind, old), filedKeyOf(kind, replacement)) ||
      old.contentSha256 !== replacement.contentSha256 ||
      old.targetPath === replacement.targetPath ||
      (old.status !== "pending" && (old.status !== "superseded" || old.supersededBy !== replacement.opId))
    )
      throw conflict();
    return old;
  });
}

/**
 * Reads the pending replacement that filing would settle, without publishing or syncing it.
 * @param {string} stateDir @param {FiledKind} kind @param {FiledKey} key @param {string} [predecessor]
 */
export function pendingFilingReplacement(stateDir, kind, key, predecessor) {
  const candidates = listOps(stateDir, { status: "pending" }).filter(
    (entry) =>
      entry.op === kind.op &&
      sameFiledKey(filedKeyOf(kind, entry), key) &&
      Array.isArray(entry.supersedes) &&
      entry.supersedes.length > 0 &&
      (predecessor === undefined || entry.supersedes.includes(predecessor)),
  );
  const replacement = candidates[0];
  if (!replacement) return null;
  if (candidates.length !== 1) throw errorFromKey("target_conflict", { path: String(replacement.targetPath) }, 4);
  filingPredecessors(stateDir, replacement);
  return replacement;
}

/**
 * Finishes an existing replacement from the ledger, regardless of what the live route now says.
 * Caller holds vault-write and the per-record lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 */
function settleReplacement(settings, intent) {
  if (intent.status !== "pending" && intent.status !== "superseded") return null;
  if (/** @type {FiledResult | undefined} */ (intent.result)?.bucketType !== "assigned") return null;
  const stateDir = settings.stateDir;
  const kind = filingKind(intent);
  const opId = validateMutationOpId(intent.opId);
  const reject = () => errorFromKey("target_conflict", { path: String(intent.targetPath) }, 4);
  const replacement =
    intent.status === "superseded"
      ? readOpIntent(stateDir, validateMutationOpId(intent.supersededBy))
      : pendingFilingReplacement(stateDir, kind, filedKeyOf(kind, intent), opId);
  if (!replacement && intent.status === "pending") return null;
  if (replacement?.op !== kind.op || !filingPredecessors(stateDir, replacement).some((old) => old.opId === opId))
    throw reject();
  if (replacement.status === "pending") {
    finishFiling(settings, replacement);
  } else if (replacement.status === "committed" && intent.status === "superseded") {
    syncPublishedFile(opJsonPath(stateDir, validateMutationOpId(replacement.opId)));
    syncPublishedFile(opJsonPath(stateDir, opId));
    removeOpPayload(stateDir, opId, { durable: true });
  } else {
    throw reject();
  }
  const retired = readOpIntent(stateDir, opId);
  if (retired?.status !== "superseded" || retired.supersededBy !== replacement.opId) throw reject();
  return retired;
}

/**
 * Resumes publication during ledger recovery. Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 */
export async function recoverFiling(settings, intent) {
  const kind = filingKind(intent);
  return withLock(settings.stateDir, kind.lockCategory, kind.lockName(filedKeyOf(kind, intent).id), async () => {
    if (!settleReplacement(settings, intent)) finishFiling(settings, intent);
  });
}

/**
 * Reads back a record that is filed for good, wherever its project went, without writing anything.
 * Returns null when it is not filed, or when its inbox row is missing and filing must restore it.
 * Caller holds vault-write and the per-record lock, and no filing or move of the record is pending.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {FiledKind} kind
 * @param {FilingItem} item
 * @returns {FiledResult | null}
 */
function readFiledOnce(settings, kind, item) {
  const { key, bytes, sha256: expectedSha } = item;
  const projects = listCanonicalProjects(settings, { includeArchived: true });
  const pinned = resolveFiledPin(settings, projects, kind, key, null);
  if (!pinned) return null;
  const { targetPath, bucketType, unassignedBucket } = pinned;
  const data = readOptionalRegularFile(targetPath);
  if (!data || sha256(data) !== expectedSha) throw kind.conflict(targetPath);
  if (unassignedBucket !== null) {
    const { unassignedIndexPath } = unassignedBucketPaths(settings.unassignedRoot, unassignedBucket);
    if (filedIndexRows(unassignedIndexPath, kind, key).length === 0) return null;
  }
  return {
    receipt: { schema: item.receiptSchema, id: key.id, location: targetPath, bytes, sha256: expectedSha },
    bucketType,
    unassignedBucket,
    reason: "pinned",
  };
}

/**
 * Files one validated record on the canonical host under strict lock order:
 *   (2) vault-write.lock.sqlite -> (3) the per-record lock
 * Returns live canonical readback receipt + routing metadata.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {FiledKind} kind
 * @param {FilingItem} item
 * @param {import("./ops.mjs").OperationIdentity} identity
 * @returns {Promise<FiledResult>}
 */
export async function fileRecordCanonical(settings, kind, item, identity) {
  const { key, explicitVault } = item;
  const amends = item.assertAmends !== undefined;

  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    return withLock(settings.stateDir, kind.lockCategory, kind.lockName(key.id), async () => {
      const existing = checkOpId(settings.stateDir, identity);
      if (existing?.status === "committed" && !kind.filesOnce && !existsSync(String(existing.targetPath))) {
        // The record or its project moved after this filing, and the pin moved along.
        const filed = readFiledOnce(settings, kind, item);
        if (filed) return filed;
      }
      if (existing && !(kind.filesOnce && existing.status === "committed")) {
        const retired = settleReplacement(settings, existing);
        return finishFiling(settings, retired ?? existing, amends);
      }
      const activeProjects = listCanonicalProjects(settings, { includeArchived: false });
      const route = item.route(activeProjects);

      if (route.bucketType === "reject-sealed") {
        throw errorFromKey("project_sealed", { slug: route.project?.slug ?? key.id }, 3);
      }

      const sealedDirs = new Set(kind.filesOnce ? activeProjects.filter((p) => p.sealed).map((p) => p.dir) : []);
      // A sealed owner blocks the old plan, not a new automatic write of the same record elsewhere.
      const candidatesToSupersede = [];
      const pendingForRecord = listOps(settings.stateDir, { status: "pending" }).filter(
        (pending) => pending.op === kind.op && sameFiledKey(filedKeyOf(kind, pending), key),
      );

      for (const listed of pendingForRecord) {
        const pending = readOpIntent(settings.stateDir, validateMutationOpId(listed.opId));
        if (pending?.status !== "pending" || settleReplacement(settings, pending)) continue;
        if (
          !amends &&
          route.bucketType === "unassigned" &&
          route.reason === "sealed-project" &&
          (route.project?.dir === pending.projectDir || sealedDirs.has(String(pending.projectDir))) &&
          typeof pending.projectDir === "string" &&
          pending.contentSha256 === item.sha256
        ) {
          assertDirectoryIdentity(pending.projectDir, pending.projectDirIdentity);
          candidatesToSupersede.push(validateMutationOpId(pending.opId));
        } else {
          finishFiling(settings, pending);
        }
      }

      const supersedes = candidatesToSupersede.filter(
        (id) => readOpIntent(settings.stateDir, id)?.status === "pending",
      );
      const pendingAssigns = listOps(settings.stateDir, { status: "pending" }).filter(
        (pending) =>
          pending.op === "unassigned.assign" &&
          pending.itemKind === kind.kind &&
          sameFiledKey({ producer: String(pending.producer), id: String(pending.itemId) }, key),
      );
      if (pendingAssigns.length > 0) {
        const { finishPendingUnassignedAssignRecord } = await import("./unassigned.mjs");
        for (const listed of pendingAssigns) {
          const pending = readOpIntent(settings.stateDir, validateMutationOpId(listed.opId));
          if (pending?.status === "pending") {
            finishPendingUnassignedAssignRecord(settings, pending);
          }
        }
      }
      const pendingMoves = listOps(settings.stateDir, { status: "pending" }).filter(
        (pending) => pending.op === "project.move" && pending.itemKind === kind.kind && pending.itemId === key.id,
      );
      if (pendingMoves.length > 0) {
        const { finishPendingMoveOp } = await import("./move.mjs");
        for (const pending of pendingMoves) await finishPendingMoveOp(settings, pending, { holdsDecisionLock: true });
      }
      if (kind.filesOnce) {
        const filed = readFiledOnce(settings, kind, item);
        if (filed) return filed;
        if (existing) return finishFiling(settings, existing, amends);
      } else {
        // A record stays with its project in the archive. It is read there and never filed a second time.
        const everyProject = listCanonicalProjects(settings, { includeArchived: true });
        const kept = resolveFiledPin(settings, everyProject, kind, key, explicitVault);
        if (kept?.archived) {
          if (amends) {
            const slug = kept.project ?? key.id;
            if (kept.sealed) throw errorFromKey("project_sealed", { slug }, 3);
            throw errorFromKey("decision_project_archived", { id: key.id, slug }, 1);
          }
          const filed = readFiledOnce(settings, kind, item);
          if (filed) return filed;
        }
      }

      // Check existing pin first (must exist live on disk and not contradict explicitVault or sealed status).
      const pinFile = filedPinPath(settings.stateDir, kind, key);
      /** @type {string | null} */
      let targetPath = null;
      /** @type {"assigned" | "unassigned"} */
      let finalBucketType = route.bucketType === "assigned" ? "assigned" : "unassigned";
      /** @type {string | null} */
      let finalUnassignedBucket = route.unassignedBucket;
      /** @type {string} */
      let finalReason = route.reason;
      /** @type {string | null} */
      let finalVault = route.vault;
      /** @type {string | null} */
      let finalProjectSlug = route.project?.slug ?? null;

      const pinned = resolveFiledPin(settings, activeProjects, kind, key, explicitVault);
      if (pinned?.sealed && amends) {
        throw errorFromKey("project_sealed", { slug: pinned.project ?? key.id }, 3);
      }
      if (pinned && !pinned.sealed) {
        targetPath = pinned.targetPath;
        finalBucketType = pinned.bucketType;
        finalUnassignedBucket = pinned.unassignedBucket;
        finalVault = pinned.vault;
        finalProjectSlug = pinned.project;
        finalReason = "pinned";
      }

      if (!targetPath) {
        if (route.bucketType === "assigned" && route.project) {
          const vaultCfg = settings.vaults[route.project.vault];
          if (!vaultCfg) {
            throw errorFromKey(
              "invalid_settings",
              { path: settings.configPath, detail: `vault ${route.project.vault} missing` },
              2,
            );
          }
          const dir = join(route.project.dir, kind.projectFolder);
          assertRealPathInside(vaultCfg.root, dir);
          const existing = findFiledRecord(kind, dir, key.id, item.fileName);
          targetPath = assertOwnedPath(vaultCfg.root, dir, existing ?? join(dir, item.fileName));
          assertVaultPathCompliant(vaultCfg, targetPath, { prospective: !existing });
        } else {
          const bucket = route.unassignedBucket ?? "unknown";
          const paths = unassignedBucketPaths(settings.unassignedRoot, bucket);
          const bucketDir = assertRealPathInside(settings.unassignedRoot, paths[kind.bucketFolder]);
          const existing = findFiledRecord(kind, bucketDir, key.id, item.fileName);
          targetPath = assertRealPathInside(settings.unassignedRoot, existing ?? join(bucketDir, item.fileName));
          assertPathInside(settings.unassignedRoot, targetPath);
        }
      }

      if (supersedes.length && finalBucketType !== "unassigned") {
        throw errorFromKey("target_conflict", { path: targetPath }, 4);
      }
      if (filedByAnother(settings.stateDir, kind, key, targetPath)) throw kind.conflict(targetPath);
      const current = readOptionalRegularFile(targetPath);
      const beforeSha256 = current === null ? null : sha256(current);
      if (item.assertAmends) item.assertAmends(current);
      else if (current && beforeSha256 !== item.sha256) throw kind.conflict(targetPath);
      const bucket = finalBucketType === "unassigned" ? (finalUnassignedBucket ?? "unknown") : null;
      const indexPath =
        bucket === null
          ? null
          : assertRealPathInside(
              settings.unassignedRoot,
              unassignedBucketPaths(settings.unassignedRoot, bucket).unassignedIndexPath,
            );
      const pinBefore = readOptionalRegularFile(pinFile);
      const indexBeforeRows = indexPath ? filedIndexRows(indexPath, kind, key) : [];
      const indexBefore = indexBeforeRows[0];
      if (
        indexPath &&
        (indexBeforeRows.length > 1 ||
          (indexBefore &&
            (indexBefore.schema !== UNASSIGNED_INDEX_SCHEMA ||
              indexBefore.bucket !== bucket ||
              indexBefore.stored_path !== targetPath ||
              indexBefore.manifest_sha256 !== beforeSha256)))
      ) {
        throw errorFromKey("target_conflict", { path: indexPath }, 4);
      }
      const createdAt = nowIsoUtc();
      const project =
        finalBucketType === "assigned"
          ? activeProjects.find((p) => p.vault === finalVault && p.slug === finalProjectSlug)
          : null;
      /** @type {FiledResult} */
      const result = {
        receipt: {
          schema: item.receiptSchema,
          id: key.id,
          location: targetPath,
          bytes: item.bytes,
          sha256: item.sha256,
        },
        bucketType: finalBucketType,
        unassignedBucket: bucket,
        reason: finalReason,
      };
      const intent = {
        schema: OP_INTENT_SCHEMA,
        ...identity,
        ...writeOpPayload(settings.stateDir, identity.opId, item.markdown),
        ...(project ? operationProjectOwner(project) : {}),
        status: "pending",
        createdAt,
        ...item.intentFields,
        targetPath,
        beforeSha256,
        beforePinSha256: pinBefore === null ? null : sha256(pinBefore),
        beforeIndexDigest: indexBefore ? payloadDigest(indexBefore) : null,
        ...(supersedes.length ? { supersedes } : {}),
        pin: {
          id: key.id,
          bucketType: finalBucketType,
          vault: finalVault,
          projectSlug: finalProjectSlug,
          unassignedBucket: bucket,
          path: targetPath,
          updatedAt: createdAt,
        },
        indexPath,
        indexEntry: indexPath
          ? {
              schema: UNASSIGNED_INDEX_SCHEMA,
              kind: kind.kind,
              ...key,
              bucket,
              reason: finalReason,
              manifest_sha256: item.sha256,
              ...item.rowFields,
              stored_path: targetPath,
              filed_at: createdAt,
            }
          : null,
        result,
      };
      writeOpIntent(settings.stateDir, intent);
      return finishFiling(settings, intent);
    });
  });
}
