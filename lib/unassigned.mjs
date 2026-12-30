// Promote unassigned inbox items (delegated runs, decision records, and reviews) into an active canonical project
// with durable intent-before-write crash recovery, strict lock order, and journal/pin synchronization.
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { findProject, listCanonicalProjects } from "./charter.mjs";
import { filedKeyOf, filedKindNamed, filedPinPath, sameFiledKey } from "./filed-kinds.mjs";
import {
  assertOwnedPath,
  assertPathInside,
  assertRealPathInside,
  commitTime,
  copyFileDurable,
  fsyncDir,
  fsyncDirAncestors,
  fsyncFile,
  fsyncTree,
  mkdirDurable,
  moveDirDurable,
  nowIsoUtc,
  readJsonl,
  readJsonOr,
  resolveWithExistingRealpath,
  safeRmInside,
  sha256,
  sha256File,
  upsertJsonlAtomic,
  writeFileAtomic,
  writeJsonAtomic,
  writeJsonlAtomic,
} from "./io.mjs";
import { indexLockName, runLockName, withLock } from "./lock.mjs";
import { filedByAnother, findFiledRecord } from "./markdown-filing.mjs";
import { errorFromKey } from "./messages.mjs";
import {
  assertDirectoryIdentity,
  assertReplayProjectUnsealed,
  checkOpId,
  listOps,
  mutationIdentity,
  OP_INTENT_SCHEMA,
  operationProjectOwner,
  operationSyncRoot,
  opPayloadPath,
  readOpIntent,
  removeOpPayload,
  syncPendingOpIntent,
  validateMutationOpId,
  writeOpIntent,
  writeOpPayload,
} from "./ops.mjs";
import { ensurePrivateReservedDir, ensureRunDenyAcl } from "./reserved-dir.mjs";
import { unassignedBucketPaths } from "./routing.mjs";
import {
  MANIFEST_FILENAME,
  normalizeRunDirName,
  RUN_INDEX_SCHEMA,
  storedRunFileMode,
  verifyCommittedRunTree,
  verifyRequiredRunIndexes,
} from "./run-verify.mjs";
import { RUN_JOURNAL_SCHEMA, runJournalPath } from "./runs.mjs";
import { requireVault } from "./settings.mjs";
import { unassignedList } from "./tickets.mjs";
import { assertVaultPathCompliant } from "./vault-guard.mjs";

const ALLOWED_KINDS = new Set(["run", "decision", "review"]);

/**
 * Validates optional unassigned bucket name (`unknown` or a configured vault).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string | null | undefined} bucket
 * @returns {string | null}
 */
function normalizeBucket(settings, bucket) {
  if (bucket == null) return null;
  const trimmed = String(bucket).trim();
  if (!trimmed) return null;
  if (trimmed !== "unknown" && !Object.hasOwn(settings.vaults, trimmed)) {
    throw errorFromKey("invalid_argument", { name: "--bucket", detail: `unknown bucket ${trimmed}` }, 2);
  }
  return trimmed;
}

/**
 * Normalizes and validates user arguments for `unassigned.assign`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   id: string,
 *   project: string,
 *   vault?: string | null,
 *   bucket?: string | null,
 *   kind?: string | null,
 *   producer?: string | null,
 * }} params
 */
function normalizeAssignParams(settings, params) {
  const id = typeof params.id === "string" ? params.id.trim() : "";
  if (!id) throw errorFromKey("missing_argument", { name: "id" }, 2);
  const project = typeof params.project === "string" ? params.project.trim() : "";
  if (!project) throw errorFromKey("missing_argument", { name: "--project" }, 2);
  const vault = typeof params.vault === "string" && params.vault.trim() ? params.vault.trim() : null;
  const bucket = normalizeBucket(settings, params.bucket);
  const rawKind = typeof params.kind === "string" && params.kind.trim() ? params.kind.trim() : null;
  if (rawKind !== null && !ALLOWED_KINDS.has(rawKind)) {
    throw errorFromKey("invalid_argument", { name: "--kind", detail: "must be run, decision, or review" }, 2);
  }
  const producer = typeof params.producer === "string" && params.producer.trim() ? params.producer.trim() : null;
  return {
    id,
    project,
    vault,
    bucket,
    kind: /** @type {"run" | "decision" | "review" | null} */ (rawKind),
    producer,
  };
}

/**
 * Finds the unique unassigned inbox row matching the caller's filters.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ id: string, bucket: string | null, kind: "run" | "decision" | "review" | null, producer: string | null }} query
 * @returns {Record<string, unknown>}
 */
function selectUnassignedItem(settings, query) {
  const listed = unassignedList(settings, { bucket: query.bucket });
  const matches = listed.items.filter((row) => {
    if (String(row.id ?? "") !== query.id) return false;
    if (query.kind !== null && String(row.kind ?? "") !== query.kind) return false;
    if (query.producer !== null && String(row.producer ?? "") !== query.producer) return false;
    return true;
  });
  if (matches.length === 0) {
    throw errorFromKey("unassigned_not_found", { id: query.id }, 1);
  }
  if (matches.length > 1) {
    const desc = matches
      .map((m) => `${String(m.bucket)}/${String(m.kind)}/${String(m.producer)}`)
      .sort()
      .join(", ");
    throw errorFromKey("unassigned_ambiguous", { id: query.id, matches: desc }, 2);
  }
  return /** @type {Record<string, unknown>} */ (matches[0]);
}

/**
 * Revalidates the target canonical project recorded in an `unassigned.assign` intent.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {string} conflictPath
 */
function revalidateAssignTargetProject(settings, intent, conflictPath) {
  const vault = typeof intent.vault === "string" ? intent.vault : null;
  const projectSlug = typeof intent.projectSlug === "string" ? intent.projectSlug : null;
  const expectedDir = typeof intent.projectDir === "string" ? intent.projectDir : null;
  if (!vault || !projectSlug || !expectedDir) {
    throw errorFromKey("target_conflict", { path: conflictPath }, 4);
  }
  const vaultCfg = requireVault(settings, vault);
  const proj = listCanonicalProjects(settings, { vault, includeArchived: false }).find((p) => p.slug === projectSlug);
  if (!proj) {
    throw errorFromKey("project_not_found", { slug: `${vault}/${projectSlug}` }, 1);
  }
  if (proj.sealed) {
    throw errorFromKey("project_sealed", { slug: proj.slug }, 3);
  }
  if (proj.dir !== expectedDir) {
    throw errorFromKey("target_conflict", { path: conflictPath }, 4);
  }
  assertDirectoryIdentity(proj.dir, intent.projectDirIdentity);
  return { vaultCfg, proj };
}

/**
 * Inspects whether a local origin run journal exists and needs syncing to the promoted destination.
 * @param {string} stateDir
 * @param {{
 *   producer: string,
 *   id: string,
 *   manifestSha256: string,
 *   sourceDir: string,
 *   vault: string,
 *   projectSlug: string,
 *   destDir: string,
 *   destRunsIndexPath: string,
 * }} info
 * @returns {{ status: "absent" | "already_synced" | "needs_sync", jPath: string, journal: Record<string, unknown> | null }}
 */
function inspectOriginRunJournal(stateDir, info) {
  const jPath = runJournalPath(stateDir, info.producer, info.id);
  const st = lstatSync(jPath, { throwIfNoEntry: false });
  if (!st?.isFile()) return { status: "absent", jPath, journal: null };
  const journal = readJsonOr(jPath, null);
  if (
    !journal ||
    journal.schema !== RUN_JOURNAL_SCHEMA ||
    journal.producer !== info.producer ||
    journal.id !== info.id ||
    journal.manifestSha256 !== info.manifestSha256
  ) {
    return { status: "absent", jPath, journal: null };
  }
  if (
    journal.bucketType === "assigned" &&
    journal.vault === info.vault &&
    journal.projectSlug === info.projectSlug &&
    journal.destDir === info.destDir &&
    journal.runsIndexPath === info.destRunsIndexPath &&
    journal.unassignedIndexPath === null &&
    journal.unassignedBucket === null
  ) {
    return { status: "already_synced", jPath, journal };
  }
  if (
    typeof journal.destDir !== "string" ||
    resolveWithExistingRealpath(journal.destDir) !== resolveWithExistingRealpath(info.sourceDir)
  ) {
    return { status: "absent", jPath, journal: null };
  }
  return { status: "needs_sync", jPath, journal };
}

/**
 * Updates an existing local origin run journal when the caller holds the rank-1 run lock.
 * When invoked from `ops.recover` (which holds only `vault-write`), skips writing the journal
 * to avoid racing with origin cleanup; live verification still follows the committed promotion.
 * @param {string} stateDir
 * @param {{
 *   producer: string,
 *   id: string,
 *   manifestSha256: string,
 *   sourceDir: string,
 *   vault: string,
 *   projectSlug: string,
 *   destDir: string,
 *   destRunsIndexPath: string,
 * }} info
 * @param {{ holdsRunLock: boolean }} opts
 * @returns {boolean}
 */
function syncOriginRunJournal(stateDir, info, opts) {
  const inspected = inspectOriginRunJournal(stateDir, info);
  if (inspected.status === "absent") return false;
  if (inspected.status === "already_synced") return true;
  if (!opts.holdsRunLock) return false;
  const next = {
    ...inspected.journal,
    bucketType: "assigned",
    vault: info.vault,
    projectSlug: info.projectSlug,
    destDir: info.destDir,
    runsIndexPath: info.destRunsIndexPath,
    unassignedIndexPath: null,
    unassignedBucket: null,
    reason: "unassigned-assign",
    updatedAt: nowIsoUtc(),
  };
  writeJsonAtomic(inspected.jPath, next, { mode: 0o600, dirMode: 0o700, syncRoot: stateDir });
  return true;
}

/**
 * Stages a verified unassigned run folder into a fresh assigned-mode copy and publishes it to `destDir`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} opId
 * @param {string} sourceDir
 * @param {string} destDir
 * @param {string} destParent
 * @param {{ producer: string, id: string, manifestSha256: string }} expected
 * @param {string | null} destSyncRoot
 */
function copyAndPublishAssignedRun(settings, opId, sourceDir, destDir, destParent, expected, destSyncRoot) {
  const { stateDir } = settings;
  const sourceCheck = verifyCommittedRunTree(sourceDir, {
    bucketType: "unassigned",
    expectedManifestSha256: expected.manifestSha256,
    expectedProducer: expected.producer,
    expectedId: expected.id,
  });
  if (!sourceCheck.ok) {
    throw errorFromKey("run_verify_failed", { id: expected.id, detail: sourceCheck.error }, 1);
  }
  const manifest = sourceCheck.manifest;
  const stagingRoot = join(stateDir, "staging");
  const stagingDir = join(stagingRoot, `.staging-assign-${opId}`);
  assertRealPathInside(stateDir, stagingDir);
  if (existsSync(stagingDir)) safeRmInside(stagingDir, stagingRoot);
  mkdirDurable(stagingRoot, 0o700, stateDir);
  try {
    mkdirDurable(stagingDir, 0o755, stateDir);
    let needsPayload = false;
    for (const entry of manifest.entries) {
      if (entry.type === "dir" && entry.stored_relpath !== null) {
        mkdirSync(join(stagingDir, ...entry.stored_relpath.split("/")), { recursive: true, mode: 0o755 });
      } else if (entry.type === "file" && (entry.escaped || entry.stored_relpath.startsWith("payload/"))) {
        needsPayload = true;
      }
    }
    if (needsPayload) {
      mkdirSync(join(stagingDir, "payload"), { recursive: true, mode: 0o755 });
    }
    for (const entry of manifest.entries) {
      if (entry.type !== "file") continue;
      const src = join(sourceDir, ...entry.stored_relpath.split("/"));
      const dst = join(stagingDir, ...entry.stored_relpath.split("/"));
      assertPathInside(sourceDir, src);
      assertPathInside(stagingDir, dst);
      copyFileDurable(src, dst, {
        mode: storedRunFileMode(entry.mode, "assigned"),
      });
    }
    copyFileDurable(join(sourceDir, MANIFEST_FILENAME), join(stagingDir, MANIFEST_FILENAME), {
      mode: 0o644,
    });
    fsyncTree(stagingDir);
    const stageCheck = verifyCommittedRunTree(stagingDir, {
      bucketType: "assigned",
      expectedManifestSha256: expected.manifestSha256,
      expectedProducer: expected.producer,
      expectedId: expected.id,
    });
    if (!stageCheck.ok) {
      throw errorFromKey(
        "run_verify_failed",
        { id: expected.id, detail: `stage verify failed: ${stageCheck.error}` },
        1,
      );
    }
    ensurePrivateReservedDir(destParent, settings);
    ensureRunDenyAcl(stagingDir, settings);
    moveDirDurable(stagingDir, destDir, destParent, { dirMode: 0o755, syncRoot: destSyncRoot });
  } catch (err) {
    if (existsSync(stagingDir)) {
      try {
        safeRmInside(stagingDir, stagingRoot);
      } catch {
        // Preserve original error.
      }
    }
    throw err;
  }
}

/**
 * Finishes a pending `unassigned.assign` intent for a run. Caller holds `vault-write` (rank 2).
 * Only updates a local origin run journal when `opts.holdsRunLock` is true (caller also holds rank-1 run lock).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {{ holdsRunLock?: boolean }} [opts]
 * @returns {Promise<Record<string, unknown>>}
 */
async function finishPendingUnassignedAssignRun(settings, intent, opts = {}) {
  const holdsRunLock = opts.holdsRunLock === true;
  syncPendingOpIntent(settings.stateDir, intent);
  const stateDir = settings.stateDir;
  const opId = validateMutationOpId(intent.opId);
  const producer = String(intent.producer);
  const id = String(intent.itemId);
  const bucket = String(intent.bucket);
  const manifestSha256 = String(intent.manifestSha256);
  const destDir = String(intent.destDir);
  const destRunsIndexPath = String(intent.destRunsIndexPath);
  const sourceDir = String(intent.sourceDir);
  const sourceRunsIndexPath = String(intent.sourceRunsIndexPath);
  const sourceUnassignedIndexPath = String(intent.sourceUnassignedIndexPath);
  const runsIndexEntry = /** @type {Record<string, unknown>} */ (intent.runsIndexEntry);

  const { vaultCfg, proj } = revalidateAssignTargetProject(settings, intent, destDir);
  const destParent = join(proj.dir, "work");
  assertOwnedPath(vaultCfg.root, destParent, destDir);
  if (destRunsIndexPath !== join(destParent, "runs-index.jsonl")) {
    throw errorFromKey("target_conflict", { path: destRunsIndexPath }, 4);
  }
  assertOwnedPath(vaultCfg.root, destParent, destRunsIndexPath);

  const bucketPaths = unassignedBucketPaths(settings.unassignedRoot, bucket);
  const realRunsDir = assertRealPathInside(settings.unassignedRoot, bucketPaths.runsDir);
  assertOwnedPath(settings.unassignedRoot, realRunsDir, assertRealPathInside(settings.unassignedRoot, sourceDir));
  if (
    sourceRunsIndexPath !== bucketPaths.runsIndexPath ||
    sourceUnassignedIndexPath !== bucketPaths.unassignedIndexPath
  ) {
    throw errorFromKey("target_conflict", { path: sourceUnassignedIndexPath }, 4);
  }

  let cur = { ...intent };
  if (!["copying", "cleaning_source", "updating_journal"].includes(String(cur.phase))) {
    throw errorFromKey("target_conflict", { path: destDir }, 4);
  }

  if (cur.phase === "copying") {
    await withLock(stateDir, "index", indexLockName(destParent), async () => {
      const existingDest = lstatSync(destDir, { throwIfNoEntry: false });
      if (existingDest) {
        const destCheck = verifyCommittedRunTree(destDir, {
          bucketType: "assigned",
          expectedManifestSha256: manifestSha256,
          expectedProducer: producer,
          expectedId: id,
        });
        if (!destCheck.ok) {
          throw errorFromKey("target_conflict", { path: destDir }, 4);
        }
        const staleStageRoot = join(stateDir, "staging");
        const staleStage = join(staleStageRoot, `.staging-assign-${opId}`);
        if (existsSync(staleStage)) {
          safeRmInside(staleStage, staleStageRoot);
          fsyncDir(staleStageRoot);
        }
        if (settings.reservedDirDenyUsers.length > 0) {
          ensurePrivateReservedDir(destParent, settings);
        }
      } else {
        copyAndPublishAssignedRun(
          settings,
          opId,
          sourceDir,
          destDir,
          destParent,
          {
            producer,
            id,
            manifestSha256,
          },
          vaultCfg.root,
        );
      }
      upsertJsonlAtomic(destRunsIndexPath, runsIndexEntry, (r) => JSON.stringify([r.producer, r.id]), {
        mode: 0o644,
        dirMode: 0o755,
        syncRoot: vaultCfg.root,
      });
      const treeCheck = verifyCommittedRunTree(destDir, {
        bucketType: "assigned",
        expectedManifestSha256: manifestSha256,
        expectedProducer: producer,
        expectedId: id,
      });
      if (!treeCheck.ok) {
        throw errorFromKey("run_verify_failed", { id, detail: treeCheck.error }, 1);
      }
      const idxCheck = verifyRequiredRunIndexes({
        bucketType: "assigned",
        destDir,
        runsIndexPath: destRunsIndexPath,
        unassignedIndexPath: null,
        unassignedBucket: null,
        producer,
        id,
        manifestSha256,
      });
      if (!idxCheck.ok) {
        throw errorFromKey("run_verify_failed", { id, detail: idxCheck.error }, 1);
      }
    });
    cur = { ...cur, phase: "cleaning_source", updatedAt: nowIsoUtc() };
    writeOpIntent(stateDir, cur);
  }

  if (cur.phase === "cleaning_source") {
    const destCheck = verifyCommittedRunTree(destDir, {
      bucketType: "assigned",
      expectedManifestSha256: manifestSha256,
      expectedProducer: producer,
      expectedId: id,
    });
    if (!destCheck.ok) {
      throw errorFromKey("run_verify_failed", { id, detail: destCheck.error }, 1);
    }
    const idxCheck = verifyRequiredRunIndexes({
      bucketType: "assigned",
      destDir,
      runsIndexPath: destRunsIndexPath,
      unassignedIndexPath: null,
      unassignedBucket: null,
      producer,
      id,
      manifestSha256,
    });
    if (!idxCheck.ok) {
      throw errorFromKey("run_verify_failed", { id, detail: idxCheck.error }, 1);
    }

    await withLock(stateDir, "index", indexLockName(bucketPaths.runsDir), async () => {
      if (existsSync(sourceRunsIndexPath)) {
        const rows = readJsonl(sourceRunsIndexPath);
        const kept = rows.filter((r) => !(r.producer === producer && r.id === id));
        if (kept.length !== rows.length) {
          writeJsonlAtomic(sourceRunsIndexPath, kept, {
            mode: 0o600,
            dirMode: 0o700,
            syncRoot: settings.unassignedRoot,
          });
        }
      }
      if (existsSync(sourceUnassignedIndexPath)) {
        const rows = readJsonl(sourceUnassignedIndexPath);
        const kept = rows.filter((r) => !(r.kind === "run" && r.producer === producer && r.id === id));
        if (kept.length !== rows.length) {
          writeJsonlAtomic(sourceUnassignedIndexPath, kept, {
            mode: 0o600,
            dirMode: 0o700,
            syncRoot: settings.unassignedRoot,
          });
        }
      }
      if (existsSync(sourceDir)) {
        safeRmInside(sourceDir, realRunsDir);
        fsyncDir(realRunsDir);
      }
    });
    cur = { ...cur, phase: "updating_journal", updatedAt: nowIsoUtc() };
    writeOpIntent(stateDir, cur);
  }

  const journalUpdated = syncOriginRunJournal(
    stateDir,
    {
      producer,
      id,
      manifestSha256,
      sourceDir,
      vault: proj.vault,
      projectSlug: proj.slug,
      destDir,
      destRunsIndexPath,
    },
    { holdsRunLock },
  );

  const result = {
    kind: "run",
    id,
    producer,
    fromBucket: bucket,
    fromPath: sourceDir,
    vault: proj.vault,
    project: proj.slug,
    destPath: destDir,
    runsIndexPath: destRunsIndexPath,
    manifestSha256,
    journalUpdated,
  };
  const committed = {
    ...cur,
    status: "committed",
    phase: "committed",
    committedAt: commitTime(),
    result,
  };
  writeOpIntent(stateDir, committed);
  return result;
}

/** @param {Record<string, unknown>} intent */
function assignedKind(intent) {
  const kind = filedKindNamed(intent.itemKind);
  if (!kind) {
    throw errorFromKey("target_conflict", { path: String(intent.destDir ?? intent.destPath ?? intent.opId) }, 4);
  }
  return kind;
}

/**
 * Finishes a pending `unassigned.assign` intent for a filed Markdown record.
 * Caller holds `vault-write` (rank 2) and the per-record lock (rank 3).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, unknown>}
 */
export function finishPendingUnassignedAssignRecord(settings, intent) {
  syncPendingOpIntent(settings.stateDir, intent);
  const stateDir = settings.stateDir;
  const opId = validateMutationOpId(intent.opId);
  const kind = assignedKind(intent);
  const id = String(intent.itemId);
  const producer = String(intent.producer);
  const bucket = String(intent.bucket);
  const sourcePath = String(intent.sourcePath);
  const sourceUnassignedIndexPath = String(intent.sourceUnassignedIndexPath);
  const destPath = String(intent.destPath);
  const pinFile = String(intent.pinFile);
  const expectedSha = String(intent.contentSha256);
  const bytes = Number(intent.bytes);
  const pin = /** @type {Record<string, unknown>} */ (intent.pin);

  const { vaultCfg, proj } = revalidateAssignTargetProject(settings, intent, destPath);
  assertOwnedPath(vaultCfg.root, join(proj.dir, kind.projectFolder), destPath);
  assertVaultPathCompliant(vaultCfg, destPath, { prospective: !existsSync(destPath) });

  const bucketPaths = unassignedBucketPaths(settings.unassignedRoot, bucket);
  const realBucketDir = assertRealPathInside(settings.unassignedRoot, bucketPaths[kind.bucketFolder]);
  assertOwnedPath(settings.unassignedRoot, realBucketDir, assertRealPathInside(settings.unassignedRoot, sourcePath));
  if (sourceUnassignedIndexPath !== bucketPaths.unassignedIndexPath) {
    throw errorFromKey("target_conflict", { path: sourceUnassignedIndexPath }, 4);
  }
  if (pinFile !== filedPinPath(stateDir, kind, { producer, id })) {
    throw errorFromKey("target_conflict", { path: pinFile }, 4);
  }

  // Guard against source drift (e.g., an interpretation written to the inbox file while interrupted)
  // before updating the pin or deleting the inbox copy.
  const preSrcStat = lstatSync(sourcePath, { throwIfNoEntry: false });
  if (preSrcStat) {
    if (!preSrcStat.isFile()) throw errorFromKey("path_escape", { path: sourcePath }, 2);
    if (sha256File(sourcePath) !== expectedSha) {
      throw errorFromKey("target_conflict", { path: sourcePath }, 4);
    }
  }

  const destStat = lstatSync(destPath, { throwIfNoEntry: false });
  if (destStat) {
    if (!destStat.isFile()) throw errorFromKey("path_escape", { path: destPath }, 2);
    if (sha256File(destPath) !== expectedSha) {
      throw kind.conflict(destPath);
    }
  } else {
    const payloadFile = opPayloadPath(stateDir, opId);
    if (!existsSync(payloadFile)) {
      throw errorFromKey("op_payload_missing", { opId, path: payloadFile }, 1);
    }
    const payloadBytes = readFileSync(payloadFile);
    if (sha256(payloadBytes) !== expectedSha) {
      throw errorFromKey("op_payload_mismatch", { opId }, 1);
    }
    writeFileAtomic(destPath, payloadBytes, {
      mode: 0o644,
      dirMode: 0o755,
      syncRoot: operationSyncRoot(settings, destPath),
    });
    if (sha256File(destPath) !== expectedSha) {
      throw errorFromKey("op_readback_mismatch", { path: destPath }, 1);
    }
  }
  fsyncFile(destPath);
  fsyncDirAncestors(dirname(destPath), operationSyncRoot(settings, destPath));

  const srcStat = lstatSync(sourcePath, { throwIfNoEntry: false });
  if (srcStat) {
    if (!srcStat.isFile()) throw errorFromKey("path_escape", { path: sourcePath }, 2);
    if (sha256File(sourcePath) !== expectedSha) {
      throw errorFromKey("target_conflict", { path: sourcePath }, 4);
    }
  }

  writeJsonAtomic(pinFile, pin, { mode: 0o600, dirMode: 0o700, syncRoot: stateDir });
  fsyncFile(pinFile);
  fsyncDirAncestors(dirname(pinFile), stateDir);

  if (existsSync(sourceUnassignedIndexPath)) {
    const rows = readJsonl(sourceUnassignedIndexPath);
    const kept = rows.filter((r) => !(r.kind === kind.kind && r.producer === producer && r.id === id));
    if (kept.length !== rows.length) {
      writeJsonlAtomic(sourceUnassignedIndexPath, kept, {
        mode: 0o600,
        dirMode: 0o700,
        syncRoot: settings.unassignedRoot,
      });
    }
  }
  if (srcStat) {
    unlinkSync(sourcePath);
    fsyncDir(dirname(sourcePath));
  }

  const result = {
    kind: kind.kind,
    id,
    producer,
    fromBucket: bucket,
    fromPath: sourcePath,
    vault: proj.vault,
    project: proj.slug,
    destPath,
    pinPath: pinFile,
    sha256: expectedSha,
    bytes,
  };
  const committed = {
    ...intent,
    status: "committed",
    phase: "committed",
    committedAt: commitTime(),
    result,
  };
  writeOpIntent(stateDir, committed);
  removeOpPayload(stateDir, opId);
  return result;
}

/**
 * Resumes a pending `unassigned.assign` intent during `ops.recover`. Caller holds `vault-write` (rank 2).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 */
export async function recoverUnassignedAssign(settings, intent) {
  if (intent.itemKind === "run") {
    return finishPendingUnassignedAssignRun(settings, intent, { holdsRunLock: false });
  }
  const kind = assignedKind(intent);
  return withLock(settings.stateDir, kind.lockCategory, kind.lockName(String(intent.itemId)), () =>
    finishPendingUnassignedAssignRecord(settings, intent),
  );
}

/**
 * Promotes one item (delegated run, decision record, or review) from the unassigned inbox into an active project.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   id: string,
 *   project: string,
 *   vault?: string | null,
 *   bucket?: string | null,
 *   kind?: string | null,
 *   producer?: string | null,
 * }} params
 * @param {import("./ops.mjs").MutationInput} [request]
 */
export async function unassignedAssign(settings, params, request = {}) {
  const norm = normalizeAssignParams(settings, params);
  const identity = mutationIdentity("unassigned.assign", norm, request);

  // Determine whether a rank-1 origin run lock is needed before acquiring rank-2 vault-write.
  /** @type {{ producer: string, id: string } | null} */
  let runLockTarget = null;
  const existingPeek = readOpIntent(settings.stateDir, identity.opId);
  if (existingPeek?.op === "unassigned.assign" && existingPeek.itemKind === "run") {
    runLockTarget = { producer: String(existingPeek.producer), id: String(existingPeek.itemId) };
  } else if (!existingPeek) {
    try {
      const peekItem = selectUnassignedItem(settings, norm);
      if (peekItem.kind === "run" && typeof peekItem.producer === "string" && peekItem.producer.trim()) {
        runLockTarget = { producer: peekItem.producer, id: String(peekItem.id) };
      }
    } catch {
      // Let the authoritative locked path raise the exact error.
    }
  }

  /** @param {{ producer: string, id: string } | null} lockedRun */
  const executeUnderLocks = async (lockedRun) => {
    const runVaultWork = async () => {
      const existing = checkOpId(settings.stateDir, identity);
      if (existing) {
        if (existing.status === "committed") {
          assertReplayProjectUnsealed(settings, existing);
          return /** @type {Record<string, unknown>} */ (existing.result);
        }
        if (existing.itemKind === "run") {
          const needed = { producer: String(existing.producer), id: String(existing.itemId) };
          if (!lockedRun || lockedRun.producer !== needed.producer || lockedRun.id !== needed.id) {
            return { __retryWithRunLock: needed };
          }
          return finishPendingUnassignedAssignRun(settings, existing, { holdsRunLock: true });
        }
        return recoverUnassignedAssign(settings, existing);
      }

      const target = findProject(settings, norm.project, { vault: norm.vault, includeArchived: true });
      if (target.sealed || target.archived) {
        throw errorFromKey("project_sealed", { slug: target.slug }, 3);
      }
      const targetVaultCfg = requireVault(settings, target.vault);
      const item = selectUnassignedItem(settings, norm);
      const bucket = String(item.bucket);
      const itemKind = String(item.kind);
      const producer = String(item.producer ?? "");
      const itemId = String(item.id);
      const bucketPaths = unassignedBucketPaths(settings.unassignedRoot, bucket);

      if (itemKind === "run") {
        if (!lockedRun || lockedRun.producer !== producer || lockedRun.id !== itemId) {
          return { __retryWithRunLock: { producer, id: itemId } };
        }
        const pendingRunOps = listOps(settings.stateDir, { status: "pending" }).filter(
          (o) =>
            (o.op === "run.file" && o.producer === producer && o.id === itemId) ||
            (o.op === "unassigned.assign" && o.itemKind === "run" && o.producer === producer && o.itemId === itemId),
        );
        if (pendingRunOps.length > 0) {
          throw errorFromKey("unassigned_pending_op", { id: itemId }, 4);
        }
        const localJournal = readJsonOr(runJournalPath(settings.stateDir, producer, itemId), null);
        if (localJournal?.schema === RUN_JOURNAL_SCHEMA && localJournal.state === "manifested") {
          throw errorFromKey("unassigned_pending_op", { id: itemId }, 4);
        }

        const realRunsDir = assertRealPathInside(settings.unassignedRoot, bucketPaths.runsDir);
        const sourceDir = assertOwnedPath(
          settings.unassignedRoot,
          realRunsDir,
          assertRealPathInside(settings.unassignedRoot, String(item.stored_path ?? "")),
        );
        const expectedManifestSha =
          typeof item.manifest_sha256 === "string" && item.manifest_sha256.trim() ? item.manifest_sha256.trim() : null;
        const treeCheck = verifyCommittedRunTree(sourceDir, {
          bucketType: "unassigned",
          expectedManifestSha256: expectedManifestSha,
          expectedProducer: producer,
          expectedId: itemId,
        });
        if (!treeCheck.ok) {
          throw errorFromKey("run_verify_failed", { id: itemId, detail: treeCheck.error }, 1);
        }
        const manifest = treeCheck.manifest;
        const manifestSha256 = treeCheck.manifestSha256;

        const destParent = join(target.dir, "work");
        let dirName = manifest.normalized_dirname;
        let destDir = join(destParent, dirName);
        assertRealPathInside(targetVaultCfg.root, destDir);
        if (existsSync(destDir)) {
          const existingCheck = verifyCommittedRunTree(destDir, {
            bucketType: "assigned",
            expectedManifestSha256: manifestSha256,
            expectedProducer: producer,
            expectedId: itemId,
          });
          if (!existingCheck.ok) {
            dirName = normalizeRunDirName(manifest.normalized_dirname, `${producer}:${itemId}:${manifestSha256}`);
            destDir = join(destParent, dirName);
            assertRealPathInside(targetVaultCfg.root, destDir);
          }
        }

        // Preflight every stored path against target vault naming rules before staging.
        assertVaultPathCompliant(targetVaultCfg, join(destDir, MANIFEST_FILENAME), { prospective: true });
        for (const entry of manifest.entries) {
          if (entry.type === "file") {
            assertVaultPathCompliant(targetVaultCfg, join(destDir, ...entry.stored_relpath.split("/")), {
              prospective: true,
            });
          } else if (entry.type === "dir" && entry.stored_relpath !== null) {
            assertVaultPathCompliant(targetVaultCfg, join(destDir, ...entry.stored_relpath.split("/"), "probe.md"), {
              prospective: true,
            });
          }
        }

        const destRunsIndexPath = join(destParent, "runs-index.jsonl");
        assertRealPathInside(targetVaultCfg.root, destRunsIndexPath);
        const destIndexStat = lstatSync(destRunsIndexPath, { throwIfNoEntry: false });
        if (destIndexStat) {
          if (!destIndexStat.isFile()) throw errorFromKey("path_escape", { path: destRunsIndexPath }, 2);
          const conflicting = readJsonl(destRunsIndexPath).filter(
            (r) =>
              r.producer === producer &&
              r.id === itemId &&
              (r.stored_dir !== destDir || r.manifest_sha256 !== manifestSha256),
          );
          if (conflicting.length > 0) {
            throw errorFromKey("target_conflict", { path: destRunsIndexPath }, 4);
          }
        }

        const sourceRunsRows = existsSync(bucketPaths.runsIndexPath) ? readJsonl(bucketPaths.runsIndexPath) : [];
        const sourceRunsRow = sourceRunsRows.find((r) => r.producer === producer && r.id === itemId) ?? null;
        let fallbackState = "unknown";
        let fallbackStartedAt = null;
        let fallbackEndedAt = null;
        if (!sourceRunsRow) {
          const runJsonEntry = manifest.entries.find((e) => e.type === "file" && e.original_relpath === "run.json");
          if (runJsonEntry && runJsonEntry.type === "file") {
            try {
              const parsedRun = JSON.parse(
                readFileSync(join(sourceDir, ...runJsonEntry.stored_relpath.split("/")), "utf8"),
              );
              if (typeof parsedRun?.state === "string" && parsedRun.state.trim())
                fallbackState = parsedRun.state.trim();
              if (typeof parsedRun?.started_at === "string") fallbackStartedAt = parsedRun.started_at;
              if (typeof parsedRun?.ended_at === "string") fallbackEndedAt = parsedRun.ended_at;
            } catch {
              // Keep defaults when run.json metadata is optional.
            }
          }
        }

        const runsIndexEntry = {
          schema: RUN_INDEX_SCHEMA,
          producer,
          id: itemId,
          state: typeof sourceRunsRow?.state === "string" ? sourceRunsRow.state : fallbackState,
          normalized_dirname: dirName,
          stored_dir: destDir,
          manifest_sha256: manifestSha256,
          entries_count: manifest.entries.length,
          started_at: sourceRunsRow?.started_at ?? fallbackStartedAt,
          ended_at: sourceRunsRow?.ended_at ?? fallbackEndedAt,
          filed_at: typeof sourceRunsRow?.filed_at === "string" ? sourceRunsRow.filed_at : nowIsoUtc(),
        };

        const intent = {
          schema: OP_INTENT_SCHEMA,
          ...identity,
          status: "pending",
          phase: "copying",
          itemKind: "run",
          producer,
          itemId,
          bucket,
          sourceDir,
          sourceRunsIndexPath: bucketPaths.runsIndexPath,
          sourceUnassignedIndexPath: bucketPaths.unassignedIndexPath,
          manifestSha256,
          ...operationProjectOwner(target),
          destDir,
          destRunsIndexPath,
          runsIndexEntry,
          createdAt: nowIsoUtc(),
        };
        writeOpIntent(settings.stateDir, intent);
        return finishPendingUnassignedAssignRun(settings, intent, { holdsRunLock: true });
      }

      const kind = filedKindNamed(itemKind);
      if (kind) {
        const key = { producer, id: itemId };
        return withLock(settings.stateDir, kind.lockCategory, kind.lockName(itemId), () => {
          const pendingRecordOps = listOps(settings.stateDir, { status: "pending" }).filter(
            (o) =>
              (o.op === kind.op && sameFiledKey(filedKeyOf(kind, o), key)) ||
              (o.op === "unassigned.assign" &&
                o.itemKind === kind.kind &&
                o.producer === producer &&
                o.itemId === itemId),
          );
          if (pendingRecordOps.length > 0) {
            throw errorFromKey("unassigned_pending_op", { id: itemId }, 4);
          }

          const realBucketDir = assertRealPathInside(settings.unassignedRoot, bucketPaths[kind.bucketFolder]);
          const sourcePath = assertOwnedPath(
            settings.unassignedRoot,
            realBucketDir,
            assertRealPathInside(settings.unassignedRoot, String(item.stored_path ?? "")),
          );
          const srcStat = lstatSync(sourcePath, { throwIfNoEntry: false });
          if (!srcStat?.isFile()) {
            throw errorFromKey("unassigned_not_found", { id: itemId }, 1);
          }
          const sourceBytes = readFileSync(sourcePath);
          const actualSha = sha256(sourceBytes);
          if (typeof item.manifest_sha256 === "string" && item.manifest_sha256 !== actualSha) {
            throw errorFromKey("target_conflict", { path: sourcePath }, 4);
          }

          const fileName = basename(sourcePath);
          const destFolder = join(target.dir, kind.projectFolder);
          const existingDest = findFiledRecord(kind, destFolder, itemId, fileName);
          let destPath = join(destFolder, fileName);
          if (existingDest) {
            const existingStat = lstatSync(existingDest, { throwIfNoEntry: false });
            if (!existingStat?.isFile()) throw errorFromKey("path_escape", { path: existingDest }, 2);
            if (sha256File(existingDest) !== actualSha) {
              throw kind.conflict(existingDest);
            }
            destPath = existingDest;
          }
          if (filedByAnother(settings.stateDir, kind, key, destPath)) throw kind.conflict(destPath);

          assertOwnedPath(targetVaultCfg.root, destFolder, destPath);
          assertVaultPathCompliant(targetVaultCfg, destPath, { prospective: !existsSync(destPath) });

          const pinFile = filedPinPath(settings.stateDir, kind, key);
          const pin = {
            id: itemId,
            bucketType: "assigned",
            vault: target.vault,
            projectSlug: target.slug,
            unassignedBucket: null,
            path: destPath,
            updatedAt: nowIsoUtc(),
          };
          const { contentSha256 } = writeOpPayload(settings.stateDir, identity.opId, sourceBytes);
          const intent = {
            schema: OP_INTENT_SCHEMA,
            ...identity,
            status: "pending",
            phase: "publishing",
            itemKind: kind.kind,
            producer,
            itemId,
            bucket,
            sourcePath,
            sourceUnassignedIndexPath: bucketPaths.unassignedIndexPath,
            contentSha256,
            bytes: sourceBytes.length,
            ...operationProjectOwner(target),
            destPath,
            pinFile,
            pin,
            createdAt: nowIsoUtc(),
          };
          writeOpIntent(settings.stateDir, intent);
          return finishPendingUnassignedAssignRecord(settings, intent);
        });
      }

      throw errorFromKey("invalid_argument", { name: "kind", detail: `unsupported unassigned kind ${itemKind}` }, 2);
    };

    if (lockedRun) {
      return withLock(settings.stateDir, "run", runLockName(lockedRun.producer, lockedRun.id), () =>
        withLock(settings.stateDir, "vault", "vault-write", runVaultWork),
      );
    }
    return withLock(settings.stateDir, "vault", "vault-write", runVaultWork);
  };

  const first = await executeUnderLocks(runLockTarget);
  if (first && typeof first === "object" && "__retryWithRunLock" in first) {
    const retryTarget = /** @type {{ producer: string, id: string }} */ (first.__retryWithRunLock);
    const second = await executeUnderLocks(retryTarget);
    if (second && typeof second === "object" && "__retryWithRunLock" in second) {
      throw errorFromKey("target_conflict", { path: norm.id }, 4);
    }
    return second;
  }
  return first;
}
