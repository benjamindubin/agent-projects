// Fast operational logger for <recordsVault>/records/errors/ and <recordsVault>/records/carries/
// with durable intent-before-write op deduplication. Canonical Markdown files are the sole source of truth.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseDocument, stringify } from "yaml";
import { patchYamlFrontmatter, splitFrontmatter } from "./charter.mjs";
import {
  assertOwnedPath,
  assertRealPathInside,
  commitTime,
  fsyncDirAncestors,
  fsyncFile,
  isPathInside,
  newOpId,
  nowIsoUtc,
  payloadDigest,
  resolveWithExistingRealpath,
  sha256,
  sha256File,
  todayUtcDate,
  toKebabSlug,
  writeFileAtomic,
} from "./io.mjs";
import { withLock } from "./lock.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import {
  checkOpId,
  finishEarlierWrites,
  finishPendingFilePublishOp,
  finishPendingFileReplacement,
  listOps,
  mutationIdentity,
  OP_INTENT_SCHEMA,
  replaceFileWithIntent,
  syncPendingOpIntent,
  validateMutationOpId,
  writeOpIntent,
  writeOpPayload,
} from "./ops.mjs";
import { assertVaultPathCompliant, SLUG_RE } from "./vault-guard.mjs";

export const RECORD_SCHEMA = "projects.record.v1";
export const CARRY_DEDUP_SCHEMA = "projects.carry-dedup.v1";

/**
 * Returns true if the token contains ASCII control characters or whitespace.
 * @param {string} value
 * @returns {boolean}
 */
function hasWhitespaceOrControl(value) {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates a carry deduplication key.
 * @param {unknown} raw
 * @returns {string}
 */
function validateDedupKey(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 256 || hasWhitespaceOrControl(raw)) {
    throw errorFromKey(
      "invalid_argument",
      { name: "--dedup-key", detail: "must be a non-empty token without whitespace or control characters" },
      2,
    );
  }
  return raw;
}

/**
 * Computes confined state-folder paths for a carry dedup ledger record and its temporary payload.
 * @param {string} stateDir
 * @param {string} dedupKey
 * @param {string} [name] File name without its extension.
 */
function carryLedgerPaths(stateDir, dedupKey, name = sha256(dedupKey)) {
  const dir = assertRealPathInside(stateDir, join(stateDir, "dedup", "carries"));
  return {
    keyHash: sha256(dedupKey),
    ledgerPath: assertRealPathInside(stateDir, join(dir, `${name}.json`)),
    payloadPath: assertRealPathInside(stateDir, join(dir, `${name}.payload`)),
  };
}

/**
 * Whether a planned carry file lies in this records vault's `carries/` folder.
 * @param {ReturnType<typeof resolveRecordsDirs>} dirs
 * @param {unknown} targetPath
 */
function isCurrentCarry(dirs, targetPath) {
  return resolveWithExistingRealpath(dirname(String(targetPath))) === resolveWithExistingRealpath(dirs.carriesDir);
}

/**
 * Returns the ledger for a dedup key in this records vault. Vaults can share a state folder, so when the key's usual
 * name holds another vault's record, this vault's name also includes its root.
 * @param {string} stateDir
 * @param {string} dedupKey
 * @param {ReturnType<typeof resolveRecordsDirs>} dirs
 */
function carryDedupPaths(stateDir, dedupKey, dirs) {
  const usual = carryLedgerPaths(stateDir, dedupKey);
  const entry = readCarryDedupEntry(usual.ledgerPath, dedupKey);
  if (!entry || isCurrentCarry(dirs, entry.targetPath)) return usual;
  return carryLedgerPaths(stateDir, dedupKey, sha256(`${dirs.vaultCfg.root}\0${dedupKey}`));
}

/**
 * Reads and validates an existing carry dedup ledger entry, or returns null if absent.
 * @param {string} ledgerPath
 * @param {string} dedupKey
 * @returns {Record<string, unknown> | null}
 */
function readCarryDedupEntry(ledgerPath, dedupKey) {
  const st = lstatSync(ledgerPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) {
    throw errorFromKey("path_escape", { path: ledgerPath }, 2);
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(ledgerPath, "utf8"));
  } catch {
    throw errorFromKey("target_conflict", { path: ledgerPath }, 4);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw errorFromKey("target_conflict", { path: ledgerPath }, 4);
  }
  const entry = /** @type {Record<string, unknown>} */ (parsed);
  if (
    entry.schema !== CARRY_DEDUP_SCHEMA ||
    entry.dedupKey !== dedupKey ||
    (entry.status !== "reserved" && entry.status !== "committed") ||
    !entry.result ||
    typeof entry.result !== "object" ||
    Array.isArray(entry.result)
  ) {
    throw errorFromKey("target_conflict", { path: ledgerPath }, 4);
  }
  return entry;
}

/**
 * Lists all reserved (uncommitted) carry dedup ledger entries under `<stateDir>/dedup/carries`.
 * @param {string} stateDir
 * @returns {Record<string, unknown>[]}
 */
function listReservedCarryDedupEntries(stateDir) {
  const dir = assertRealPathInside(stateDir, join(stateDir, "dedup", "carries"));
  const dirSt = lstatSync(dir, { throwIfNoEntry: false });
  if (!dirSt?.isDirectory()) return [];
  /** @type {Record<string, unknown>[]} */
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const full = assertRealPathInside(stateDir, join(dir, name));
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8"));
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed.schema === CARRY_DEDUP_SCHEMA &&
        parsed.status === "reserved"
      ) {
        entries.push(/** @type {Record<string, unknown>} */ (parsed));
      }
    } catch {
      // Malformed entries fail closed when accessed by their own key.
    }
  }
  return entries;
}

/**
 * Checks whether an existing file at `targetPath` is the carry file belonging to `(recordId, dedupKey)`.
 * Used when a published carry was legitimately edited (for example resolved) before its dedup ledger committed.
 * @param {string} targetPath
 * @param {string} recordId
 * @param {string} dedupKey
 * @returns {boolean}
 */
function matchesCarryFrontmatter(targetPath, recordId, dedupKey) {
  let raw;
  try {
    raw = readFileSync(targetPath, "utf8");
  } catch {
    return false;
  }
  const split = splitFrontmatter(raw);
  if (!split) return false;
  try {
    const js = parseDocument(split.yamlText).toJS();
    if (!js || typeof js !== "object" || Array.isArray(js)) return false;
    const fm = /** @type {Record<string, unknown>} */ (js);
    return (
      fm.schema === RECORD_SCHEMA &&
      fm.kind === "carry" &&
      typeof fm.id === "string" &&
      fm.id.trim().toLowerCase() === recordId.toLowerCase() &&
      fm.dedup_key === dedupKey
    );
  } catch {
    return false;
  }
}

/**
 * Completes a reserved dedup carry entry: publishes or verifies/fsyncs the carry file, then commits the ledger.
 * Caller must hold `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {ReturnType<typeof resolveRecordsDirs>} dirs
 * @param {string} ledgerPath
 * @param {Record<string, unknown>} entry
 * @returns {Record<string, unknown>}
 */
function finishReservedDedupCarry(settings, dirs, ledgerPath, entry) {
  fsyncFile(ledgerPath);
  fsyncDirAncestors(dirname(ledgerPath), settings.stateDir);

  const targetPath = assertOwnedPath(dirs.vaultCfg.root, dirs.carriesDir, String(entry.targetPath));
  assertVaultPathCompliant(dirs.vaultCfg, targetPath, { prospective: true });
  const recordId = String(entry.recordId ?? "").toLowerCase();
  const dedupKey = String(entry.dedupKey ?? "");
  const expectedSha = String(entry.contentSha256);
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw errorFromKey("path_escape", { path: targetPath }, 2);
    if (sha256File(targetPath) !== expectedSha && !matchesCarryFrontmatter(targetPath, recordId, dedupKey)) {
      throw errorFromKey("target_conflict", { path: targetPath }, 4);
    }
  } else {
    const conflict = recordList(settings).find(
      (row) => String(row.id).toLowerCase() === recordId && String(row.path) !== targetPath,
    );
    if (conflict) throw errorFromKey("target_conflict", { path: String(conflict.path) }, 4);
    const payloadFile = typeof entry.payloadFile === "string" ? entry.payloadFile : "";
    if (!payloadFile) throw errorFromKey("op_payload_missing", { opId: String(entry.opId ?? ""), path: ledgerPath }, 1);
    const confinedPayload = assertRealPathInside(settings.stateDir, payloadFile);
    const payloadSt = lstatSync(confinedPayload, { throwIfNoEntry: false });
    if (!payloadSt?.isFile()) {
      throw errorFromKey("op_payload_missing", { opId: String(entry.opId ?? ""), path: confinedPayload }, 1);
    }
    const bytes = readFileSync(confinedPayload);
    if (sha256(bytes) !== expectedSha) {
      throw errorFromKey("op_payload_mismatch", { opId: String(entry.opId ?? "") }, 1);
    }
    writeFileAtomic(targetPath, bytes, { syncRoot: dirs.vaultCfg.root });
    if (sha256File(targetPath) !== expectedSha) {
      throw errorFromKey("op_readback_mismatch", { path: targetPath }, 1);
    }
  }
  fsyncFile(targetPath);
  fsyncDirAncestors(dirname(targetPath), dirs.vaultCfg.root);

  const committed = {
    ...entry,
    status: "committed",
    payloadFile: null,
    committedAt: commitTime(),
  };
  writeFileAtomic(ledgerPath, `${JSON.stringify(committed, null, 2)}\n`, { syncRoot: settings.stateDir });

  if (typeof entry.payloadFile === "string" && entry.payloadFile.length > 0) {
    try {
      unlinkSync(assertRealPathInside(settings.stateDir, entry.payloadFile));
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== "ENOENT") throw err;
    }
  }
  return /** @type {Record<string, unknown>} */ (entry.result);
}

/**
 * Recovers or finishes a pending `record.carry` op intent that carries a `dedupKey`.
 * Caller must hold `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @returns {Record<string, unknown>}
 */
export function recoverDedupCarryOp(settings, intent) {
  syncPendingOpIntent(settings.stateDir, intent);
  const dedupKey = validateDedupKey(intent.dedupKey);
  const dirs = resolveRecordsDirs(settings);
  // The ledger that already planned this file wins, so a recovery from another folder still finds it.
  const usual = carryLedgerPaths(settings.stateDir, dedupKey).ledgerPath;
  const planned = readCarryDedupEntry(usual, dedupKey)?.targetPath === intent.targetPath;
  // Another folder's carry waits for a recovery from that folder. This folder's entry for the key is not its result.
  if (!planned) assertOwnedPath(dirs.vaultCfg.root, dirs.carriesDir, String(intent.targetPath));
  const ledgerPath = planned ? usual : carryDedupPaths(settings.stateDir, dedupKey, dirs).ledgerPath;
  const existingEntry = readCarryDedupEntry(ledgerPath, dedupKey);
  /** @type {Record<string, unknown>} */
  let result;
  if (existingEntry) {
    if (existingEntry.status === "committed") {
      fsyncFile(ledgerPath);
      fsyncDirAncestors(dirname(ledgerPath), settings.stateDir);
      result = /** @type {Record<string, unknown>} */ (existingEntry.result);
    } else {
      result = finishReservedDedupCarry(settings, dirs, ledgerPath, existingEntry);
    }
  } else {
    const reserved = {
      schema: CARRY_DEDUP_SCHEMA,
      dedupKey,
      status: "reserved",
      recordId: intent.recordId,
      vault: dirs.vaultName,
      targetPath: intent.targetPath,
      contentSha256: intent.contentSha256,
      payloadFile: intent.payloadFile ?? null,
      opId: intent.opId,
      reservedAt: nowIsoUtc(),
      committedAt: null,
      result: intent.result,
    };
    writeFileAtomic(ledgerPath, `${JSON.stringify(reserved, null, 2)}\n`, { syncRoot: settings.stateDir });
    result = finishReservedDedupCarry(settings, dirs, ledgerPath, reserved);
  }

  const committedIntent = {
    ...intent,
    status: "committed",
    vault: dirs.vaultName,
    recordId: result.id,
    targetPath: result.path,
    contentSha256: result.sha256,
    committedAt: commitTime(),
    result,
  };
  writeOpIntent(settings.stateDir, committedIntent);
  return committedIntent;
}

/**
 * Resolves the configured records vault and directories (`errors/` and `carries/`).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 */
function resolveRecordsDirs(settings) {
  if (settings.recordsVault === null) {
    throw errorFromKey(
      "invalid_settings",
      { path: settings.configPath, detail: msg("errors", "records_disabled_detail") },
      2,
    );
  }
  const vaultCfg = settings.vaults[settings.recordsVault];
  if (!vaultCfg) {
    throw errorFromKey(
      "invalid_settings",
      { path: settings.configPath, detail: `recordsVault ${settings.recordsVault} is not configured` },
      2,
    );
  }
  const base = join(vaultCfg.root, vaultCfg.recordsDir);
  assertRealPathInside(vaultCfg.root, base);
  return {
    vaultName: settings.recordsVault,
    vaultCfg,
    base,
    errorsDir: join(base, "errors"),
    carriesDir: join(base, "carries"),
  };
}

/**
 * Logs an operational error or carry record under `vault-write` lock with durable op-id deduplication.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {"error" | "carry"} kind
 * @param {{
 *   title: string,
 *   body?: string | null,
 *   project?: string | null,
 *   source?: string | null,
 *   severity?: string | null,
 *   evidence?: string | null,
 *   id?: string | null,
 *   dedupKey?: string | null,
 *   opId?: string | null,
 *   requestDigest?: string,
 * }} input
 * @returns {Promise<any>}
 */
export async function recordCreate(settings, kind, input) {
  const title = input.title?.trim();
  if (!title) {
    throw errorFromKey("missing_argument", { name: "--title" }, 2);
  }
  /** @type {string | null} */
  let dedupKey = null;
  if (input.dedupKey != null) {
    if (kind !== "carry") {
      throw errorFromKey("invalid_argument", { name: "--dedup-key", detail: "supported only for carry records" }, 2);
    }
    dedupKey = validateDedupKey(input.dedupKey);
  }
  const op = kind === "error" ? "record.error" : "record.carry";
  const opId = input.opId == null ? newOpId() : validateMutationOpId(input.opId);
  const digest =
    input.requestDigest ??
    payloadDigest({
      op,
      title,
      body: input.body ?? "",
      project: input.project ?? null,
      source: input.source ?? null,
      severity: input.severity ?? null,
      evidence: input.evidence ?? null,
      id: input.id ?? null,
      ...(dedupKey !== null ? { dedupKey } : {}),
    });

  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, { opId, op, payloadDigest: digest });
    if (existing) {
      if (existing.status === "committed") return existing.result;
      if (typeof existing.dedupKey === "string") {
        return recoverDedupCarryOp(settings, existing).result;
      }
      const done = finishPendingFilePublishOp(settings, existing);
      return done.result;
    }

    if (dedupKey !== null) {
      const dirs = resolveRecordsDirs(settings);
      const { keyHash, ledgerPath, payloadPath } = carryDedupPaths(settings.stateDir, dedupKey, dirs);
      let existingEntry = readCarryDedupEntry(ledgerPath, dedupKey);
      if (!existingEntry) {
        const pendingForKey = listOps(settings.stateDir, { status: "pending" }).find(
          (row) => row.op === "record.carry" && row.dedupKey === dedupKey && isCurrentCarry(dirs, row.targetPath),
        );
        if (pendingForKey) {
          recoverDedupCarryOp(settings, pendingForKey);
          existingEntry = readCarryDedupEntry(ledgerPath, dedupKey);
        }
      }
      if (existingEntry) {
        const pendingReplay = {
          schema: OP_INTENT_SCHEMA,
          opId,
          op,
          payloadDigest: digest,
          status: "pending",
          vault: dirs.vaultName,
          recordId: existingEntry.recordId,
          targetPath: existingEntry.targetPath,
          contentSha256: existingEntry.contentSha256,
          payloadFile: existingEntry.payloadFile ?? null,
          dedupKey,
          createdAt: nowIsoUtc(),
          result: existingEntry.result,
        };
        writeOpIntent(settings.stateDir, pendingReplay);
        return recoverDedupCarryOp(settings, pendingReplay).result;
      }

      const today = todayUtcDate();
      const shortId = keyHash.slice(0, 8);
      const recordId = input.id?.trim().toLowerCase() || `cry-${today}-${shortId}`;
      if (!SLUG_RE.test(recordId)) {
        throw errorFromKey("invalid_argument", { name: "--id", detail: "must be lowercase kebab-case" }, 2);
      }
      const duplicate = recordList(settings).find((row) => String(row.id).toLowerCase() === recordId);
      if (duplicate) throw errorFromKey("target_conflict", { path: String(duplicate.path) }, 4);
      const reservedOp = listOps(settings.stateDir, { status: "pending" }).find(
        (row) =>
          row.recordId === recordId &&
          isPathInside(resolveWithExistingRealpath(dirs.base), resolveWithExistingRealpath(String(row.targetPath))),
      );
      if (reservedOp) throw errorFromKey("target_conflict", { path: String(reservedOp.targetPath) }, 4);
      const reservedDedup = listReservedCarryDedupEntries(settings.stateDir).find(
        (row) => String(row.recordId ?? "").toLowerCase() === recordId && isCurrentCarry(dirs, row.targetPath),
      );
      if (reservedDedup) throw errorFromKey("target_conflict", { path: String(reservedDedup.targetPath) }, 4);

      const slug = toKebabSlug(title, 48);
      const fileName = `${today}-${slug}-${shortId}.md`;
      const targetPath = assertOwnedPath(dirs.vaultCfg.root, dirs.carriesDir, join(dirs.carriesDir, fileName));
      assertVaultPathCompliant(dirs.vaultCfg, targetPath, { prospective: true });

      /** @type {Record<string, unknown>} */
      const fm = {
        schema: RECORD_SCHEMA,
        kind: "carry",
        id: recordId,
        status: "open",
        date: today,
        recorded_at: nowIsoUtc(),
        title,
        dedup_key: dedupKey,
        ...(input.project ? { project: input.project.trim() } : {}),
        ...(input.source ? { source: input.source.trim() } : {}),
        ...(input.severity ? { severity: input.severity.trim() } : {}),
        ...(input.evidence ? { evidence: input.evidence.trim() } : {}),
      };
      const yamlBlock = stringify(fm, { lineWidth: 0 }).replace(/\r?\n$/, "");
      const bodyText = input.body?.trim() ? `${input.body.trim()}\n` : "Record details, root cause, and follow-up.\n";
      const rendered = `---\n${yamlBlock}\n---\n\n# ${recordId}: ${title}\n\n${bodyText}`;
      const contentSha256 = sha256(rendered);

      writeFileAtomic(payloadPath, rendered, { syncRoot: settings.stateDir });
      const plannedResult = {
        id: recordId,
        kind: "carry",
        status: "open",
        vault: dirs.vaultName,
        path: targetPath,
        sha256: contentSha256,
        dedupKey,
      };
      const pendingIntent = {
        schema: OP_INTENT_SCHEMA,
        opId,
        op,
        payloadDigest: digest,
        status: "pending",
        vault: dirs.vaultName,
        recordId,
        targetPath,
        contentSha256,
        payloadFile: payloadPath,
        dedupKey,
        createdAt: nowIsoUtc(),
        result: plannedResult,
      };
      writeOpIntent(settings.stateDir, pendingIntent);
      const reserved = {
        schema: CARRY_DEDUP_SCHEMA,
        dedupKey,
        status: "reserved",
        recordId,
        vault: dirs.vaultName,
        targetPath,
        contentSha256,
        payloadFile: payloadPath,
        opId,
        reservedAt: nowIsoUtc(),
        committedAt: null,
        result: plannedResult,
      };
      writeFileAtomic(ledgerPath, `${JSON.stringify(reserved, null, 2)}\n`, { syncRoot: settings.stateDir });
      return recoverDedupCarryOp(settings, pendingIntent).result;
    }

    const dirs = resolveRecordsDirs(settings);
    const today = todayUtcDate();
    const shortRand = randomBytes(4).toString("hex");
    const prefix = kind === "error" ? "err" : "cry";
    const recordId = input.id?.trim().toLowerCase() || `${prefix}-${today}-${shortRand}`;
    if (!SLUG_RE.test(recordId)) {
      throw errorFromKey("invalid_argument", { name: "--id", detail: "must be lowercase kebab-case" }, 2);
    }

    const duplicate = recordList(settings).find((row) => String(row.id).toLowerCase() === recordId);
    if (duplicate) throw errorFromKey("target_conflict", { path: String(duplicate.path) }, 4);
    const reserved = listOps(settings.stateDir, { status: "pending" }).find((row) => row.recordId === recordId);
    if (reserved) throw errorFromKey("target_conflict", { path: String(reserved.targetPath) }, 4);
    const reservedDedup = listReservedCarryDedupEntries(settings.stateDir).find(
      (row) => String(row.recordId ?? "").toLowerCase() === recordId,
    );
    if (reservedDedup) throw errorFromKey("target_conflict", { path: String(reservedDedup.targetPath) }, 4);
    const subDir = kind === "error" ? dirs.errorsDir : dirs.carriesDir;
    const slug = toKebabSlug(title, 48);
    const fileName = `${today}-${slug}-${shortRand}.md`;
    const targetPath = assertOwnedPath(dirs.vaultCfg.root, subDir, join(subDir, fileName));
    assertVaultPathCompliant(dirs.vaultCfg, targetPath, { prospective: true });

    /** @type {Record<string, unknown>} */
    const fm = {
      schema: RECORD_SCHEMA,
      kind,
      id: recordId,
      status: "open",
      date: today,
      recorded_at: nowIsoUtc(),
      title,
      ...(input.project ? { project: input.project.trim() } : {}),
      ...(input.source ? { source: input.source.trim() } : {}),
      ...(input.severity ? { severity: input.severity.trim() } : {}),
      ...(input.evidence ? { evidence: input.evidence.trim() } : {}),
    };
    const yamlBlock = stringify(fm, { lineWidth: 0 }).replace(/\r?\n$/, "");
    const bodyText = input.body?.trim() ? `${input.body.trim()}\n` : "Record details, root cause, and follow-up.\n";
    const rendered = `---\n${yamlBlock}\n---\n\n# ${recordId}: ${title}\n\n${bodyText}`;

    const { payloadFile, contentSha256 } = writeOpPayload(settings.stateDir, opId, rendered);
    const result = {
      id: recordId,
      kind,
      status: "open",
      vault: dirs.vaultName,
      path: targetPath,
      sha256: contentSha256,
    };
    const intent = {
      schema: OP_INTENT_SCHEMA,
      opId,
      op,
      payloadDigest: digest,
      status: "pending",
      vault: dirs.vaultName,
      recordId,
      targetPath,
      contentSha256,
      payloadFile,
      createdAt: nowIsoUtc(),
      result,
    };
    writeOpIntent(settings.stateDir, intent);

    const committed = finishPendingFilePublishOp(settings, intent);
    return committed.result;
  });
}

/**
 * Reads all operational records from `errors/` and/or `carries/` (strictly read-only).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ kind?: "error" | "carry" | null, status?: string | null, project?: string | null }} [opts]
 */
export function recordList(settings, opts = {}) {
  const dirs = resolveRecordsDirs(settings);
  /** @type {{ dir: string, kind: "error" | "carry" }[]} */
  const targets = [];
  if (!opts.kind || opts.kind === "error") targets.push({ dir: dirs.errorsDir, kind: "error" });
  if (!opts.kind || opts.kind === "carry") targets.push({ dir: dirs.carriesDir, kind: "carry" });

  /** @type {Record<string, unknown>[]} */
  const rows = [];
  for (const t of targets) {
    if (!existsSync(t.dir)) continue;
    const dirSt = lstatSync(t.dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue;
    for (const name of readdirSync(t.dir).sort()) {
      if (!name.endsWith(".md") || name.startsWith(".")) continue;
      const full = join(t.dir, name);
      const st = lstatSync(full);
      if (!st.isFile()) continue;
      const raw = readFileSync(full, "utf8");
      const split = splitFrontmatter(raw);
      /** @type {Record<string, unknown>} */
      let fm = {};
      if (split) {
        try {
          const js = parseDocument(split.yamlText).toJS();
          if (js && typeof js === "object" && !Array.isArray(js)) {
            fm = /** @type {Record<string, unknown>} */ (js);
          }
        } catch {
          fm = {};
        }
      }
      const id = typeof fm.id === "string" && fm.id.trim() ? fm.id.trim() : basename(name, ".md");
      const status = typeof fm.status === "string" && fm.status.trim() ? fm.status.trim().toLowerCase() : "open";
      const project = typeof fm.project === "string" && fm.project.trim() ? fm.project.trim() : null;
      const title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : basename(name, ".md");
      const date = typeof fm.date === "string" ? fm.date : null;

      if (opts.status && status !== opts.status.trim().toLowerCase()) continue;
      if (opts.project && project !== opts.project.trim()) continue;

      rows.push({
        id,
        kind: t.kind,
        status,
        date,
        title,
        project,
        source: typeof fm.source === "string" ? fm.source : null,
        severity: typeof fm.severity === "string" ? fm.severity : null,
        path: full,
      });
    }
  }
  return rows;
}

/**
 * Resolves an existing operational record by ID or filename stem under `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} recordId
 * @param {import("./ops.mjs").MutationInput & { status?: string | null, resolution?: string | null, evidence?: string | null }} [opts]
 */
export async function recordResolve(settings, recordId, opts = {}) {
  const query = recordId.trim().toLowerCase();
  const identity = mutationIdentity(
    "record.resolve",
    { id: query, status: opts.status ?? null, resolution: opts.resolution ?? null, evidence: opts.evidence ?? null },
    opts,
  );
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing) {
      const complete = existing.status === "committed" ? existing : finishPendingFileReplacement(settings, existing);
      return /** @type {{ id: unknown, kind: unknown, status: string, resolution: string | null, path: string }} */ (
        complete.result
      );
    }
    const all = recordList(settings);
    const matches = all.filter(
      (r) => String(r.id).toLowerCase() === query || basename(String(r.path), ".md").toLowerCase() === query,
    );
    const hit = matches.at(0);
    if (matches.length > 1 && hit) throw errorFromKey("target_conflict", { path: String(hit.path) }, 4);
    if (!hit) {
      throw errorFromKey("record_not_found", { id: recordId }, 1);
    }
    const dirs = resolveRecordsDirs(settings);
    const subDir = hit.kind === "error" ? dirs.errorsDir : dirs.carriesDir;
    const targetPath = assertOwnedPath(dirs.vaultCfg.root, subDir, String(hit.path));
    if (!lstatSync(targetPath).isFile()) {
      throw errorFromKey("path_escape", { path: targetPath }, 2);
    }
    await finishEarlierWrites(
      settings,
      (intent) =>
        (intent.op === "record.resolve" || intent.op === "record.error" || intent.op === "record.carry") &&
        intent.targetPath === targetPath,
    );
    const nextStatus = (opts.status?.trim() || (hit.kind === "error" ? "fixed" : "resolved")).toLowerCase();
    const raw = readFileSync(targetPath, "utf8");
    const split = splitFrontmatter(raw);
    if (!split) {
      throw errorFromKey("invalid_argument", { name: targetPath, detail: "missing YAML frontmatter" }, 2);
    }
    if (hit.kind === "carry") {
      /** @type {unknown} */
      let dedupVal = null;
      try {
        const js = parseDocument(split.yamlText).toJS();
        if (js && typeof js === "object" && !Array.isArray(js)) {
          dedupVal = /** @type {Record<string, unknown>} */ (js).dedup_key;
        }
      } catch {
        // Leave malformed frontmatter handling to the resolve path below.
      }
      if (typeof dedupVal === "string" && dedupVal.length > 0) {
        const { ledgerPath } = carryDedupPaths(settings.stateDir, dedupVal, dirs);
        const pendingEntry = readCarryDedupEntry(ledgerPath, dedupVal);
        if (pendingEntry && pendingEntry.status === "reserved" && pendingEntry.targetPath === targetPath) {
          finishReservedDedupCarry(settings, dirs, ledgerPath, pendingEntry);
        } else if (pendingEntry && pendingEntry.status === "committed") {
          fsyncFile(ledgerPath);
          fsyncDirAncestors(dirname(ledgerPath), settings.stateDir);
        }
      }
    }
    /** @type {Array<[string, unknown]>} */
    const updates = [
      ["status", nextStatus],
      ["resolved_at", nowIsoUtc()],
    ];
    if (opts.resolution) updates.push(["resolution", opts.resolution.trim()]);
    if (opts.evidence) updates.push(["evidence", opts.evidence.trim()]);
    const rendered = patchYamlFrontmatter(split, updates, targetPath);
    return replaceFileWithIntent(settings, identity, {
      owner: { vault: dirs.vaultName, recordKind: hit.kind },
      targetPath,
      raw,
      rendered,
      result: {
        id: hit.id,
        kind: hit.kind,
        status: nextStatus,
        resolution: opts.resolution?.trim() ?? null,
        path: targetPath,
      },
    });
  });
}
