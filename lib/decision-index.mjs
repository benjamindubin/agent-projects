// Root-bound, parser-bound, versioned SQLite FTS5 decision cache with flock leases,
// single WAL read-transaction snapshots pinned before writer unlock, and exhaustive three-way scan partitioning.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { timeZone } from "./decision-day.mjs";
import {
  decisionParserConfigHash,
  extractCanonicalIdentifiers,
  normalizeSearchProse,
  parseDecisionRecord,
} from "./decision-parser.mjs";
import {
  acquireSharedGenerationLease,
  canonicalVaultRoot,
  parseDecisionRecordKey,
  scanVaultDecisions,
  streamVerifiedDecisionBatch,
  tryReclaimGeneration,
} from "./decision-reader.mjs";
import {
  assertRealPathInside,
  canonicalJson,
  fsyncDir,
  nowIsoUtc,
  pathsOverlap,
  resolveWithExistingRealpath,
  sha256,
  writeFileAtomic,
} from "./io.mjs";
import { withLock } from "./lock.mjs";
import { errorFromKey, msg, ProjectsError } from "./messages.mjs";
import { requireVault } from "./settings.mjs";

const DECISION_INDEX_SCHEMA_VERSION = "6";

/**
 * @typedef {{
 *   schema_version: string,
 *   vault_name: string,
 *   vault_root_real: string,
 *   vault_root_dev: string,
 *   vault_root_ino: string,
 *   projects_dir: string,
 *   archive_dir: string,
 *   project_paths?: string,
 *   parser_config_hash: string,
 *   time_zone: string,
 * }} ExpectedIndexMeta
 *
 * @typedef {{
 *   record_key: string,
 *   archived: number,
 *   project_slug: string,
 *   rel_path: string,
 *   dev: string,
 *   ino: string,
 *   mtime_ns: string,
 *   ctime_ns: string,
 *   size_bytes: number,
 *   sha256: string,
 * }} CachedDecisionMetaRow
 *
 * @typedef {{
 *   vaultName: string,
 *   vaultRootReal: string,
 *   rootDev: string | null,
 *   rootIno: string | null,
 *   cacheDir: string,
 *   generationId: string,
 *   db: DatabaseSync,
 *   verifiedKeys: Set<string>,
 *   unverifiedKeys: Set<string>,
 *   scanErrors: import("./decision-reader.mjs").DecisionScanError[],
 *   release: () => Promise<void>,
 * }} VerifiedDecisionSnapshot
 */

/**
 * Verifies that an existing private directory or file is not a symlink, is owned by the current user,
 * and has zero group/world permissions (`mode & 0o077 === 0`).
 * @param {string} targetPath
 * @param {"dir" | "file"} expectedKind
 */
function assertOwnerOnlyPermissions(targetPath, expectedKind) {
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw errorFromKey("unsafe_cache_permissions", { path: targetPath, detail: "symlinks are refused" }, 2);
  }
  if (expectedKind === "dir" && !st.isDirectory()) {
    throw errorFromKey("unsafe_cache_permissions", { path: targetPath, detail: "expected a directory" }, 2);
  }
  if (expectedKind === "file" && !st.isFile()) {
    throw errorFromKey("unsafe_cache_permissions", { path: targetPath, detail: "expected a regular file" }, 2);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw errorFromKey("unsafe_cache_permissions", { path: targetPath, detail: "owned by another user" }, 2);
  }
  if ((st.mode & 0o077) !== 0) {
    throw errorFromKey(
      "unsafe_cache_permissions",
      { path: targetPath, detail: `mode ${(st.mode & 0o777).toString(8)} allows group or world access` },
      2,
    );
  }
}

/**
 * Writes a path as one word of a shell command.
 * @param {string} path
 */
function shellWord(path) {
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * Verifies every existing ancestor strictly above `targetPath` is owned by the current user or root
 * and is neither group-writable nor world-writable unless the sticky bit (`0o1000`) is set.
 * Checks both the unresolved absolute path and its resolved realpath so symlinks in writable directories are refused.
 * @param {string} targetPath
 */
function assertSafeAncestors(targetPath) {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const checkChain = (/** @type {string} */ startPath) => {
    let cur = dirname(resolve(startPath));
    while (true) {
      try {
        const st = lstatSync(cur);
        if (uid !== null && st.uid !== uid && st.uid !== 0) {
          throw errorFromKey(
            "unsafe_cache_permissions",
            { path: cur, detail: "ancestor directory is owned by another user" },
            2,
          );
        }
        if (st.isDirectory() && (st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) {
          throw errorFromKey(
            "unsafe_cache_permissions",
            {
              path: cur,
              detail: msg("errors", "writable_state_parent_detail", {
                command: `chmod ${(st.mode & 0o002) === 0 ? "g-w" : "go-w"} ${shellWord(cur)}`,
              }),
            },
            2,
          );
        }
      } catch (err) {
        if (err instanceof ProjectsError) throw err;
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== "ENOENT") {
          throw errorFromKey(
            "unsafe_cache_permissions",
            { path: cur, detail: err instanceof Error ? err.message : String(err) },
            2,
          );
        }
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };
  checkChain(targetPath);
  const resolved = resolveWithExistingRealpath(targetPath);
  if (resolved !== resolve(targetPath)) {
    checkChain(resolved);
  }
}

/**
 * Opens an existing directory with `O_NOFOLLOW | O_DIRECTORY`, verifies ownership and mode on the fd,
 * and optionally tightens a newly created directory's mode via `fchmodSync` (never path-based `chmodSync`).
 * @param {string} dirPath
 * @param {{ newlyCreated: boolean, forbiddenModeMask: number, targetMode: number }} opts
 */
function verifyAndTightenDirFd(dirPath, opts) {
  let fd;
  try {
    fd = openSync(dirPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    const detail =
      code === "ELOOP"
        ? "symlinks are refused"
        : code === "ENOTDIR"
          ? "expected a directory"
          : err instanceof Error
            ? err.message
            : String(err);
    throw errorFromKey("unsafe_cache_permissions", { path: dirPath, detail }, 2);
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isDirectory()) {
      throw errorFromKey("unsafe_cache_permissions", { path: dirPath, detail: "expected a directory" }, 2);
    }
    if (typeof process.getuid === "function" && fst.uid !== process.getuid()) {
      throw errorFromKey("unsafe_cache_permissions", { path: dirPath, detail: "owned by another user" }, 2);
    }
    if (opts.newlyCreated && (fst.mode & 0o777) !== opts.targetMode) {
      fchmodSync(fd, opts.targetMode);
    }
    const post = fstatSync(fd);
    if ((post.mode & opts.forbiddenModeMask) !== 0) {
      throw errorFromKey(
        "unsafe_cache_permissions",
        { path: dirPath, detail: `mode ${(post.mode & 0o777).toString(8)} allows unsafe group or world permissions` },
        2,
      );
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Ensures `stateDir` exists (creating with `0700` when absent) and verifies it and its ancestors
 * cannot be replaced by another user (owned by current user/root, non-group/world-writable unless sticky).
 * Uses `O_NOFOLLOW` descriptor checks and `fchmodSync` so a substituted symlink is never chmod'd.
 * @param {string} stateDir
 */
function ensureSafeStateDir(stateDir) {
  assertSafeAncestors(stateDir);
  const existed = existsSync(stateDir);
  if (!existed) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  }
  assertSafeAncestors(stateDir);
  verifyAndTightenDirFd(stateDir, { newlyCreated: !existed, forbiddenModeMask: 0o022, targetMode: 0o700 });
}

/**
 * Ensures a private owner-only `0700` directory exists and validates its ownership and mode via `O_NOFOLLOW` fd.
 * @param {string} dirPath
 */
function ensurePrivateDir(dirPath) {
  const existed = existsSync(dirPath);
  if (!existed) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  verifyAndTightenDirFd(dirPath, { newlyCreated: !existed, forbiddenModeMask: 0o077, targetMode: 0o700 });
}

/**
 * Enforces owner-only `0600` mode on a newly created regular file via `O_NOFOLLOW` descriptor `fchmodSync`.
 * @param {string} filePath
 */
function enforcePrivateFile(filePath) {
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    throw errorFromKey(
      "unsafe_cache_permissions",
      {
        path: filePath,
        detail: code === "ELOOP" ? "symlinks are refused" : err instanceof Error ? err.message : String(err),
      },
      2,
    );
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw errorFromKey("unsafe_cache_permissions", { path: filePath, detail: "expected a file" }, 2);
    }
    if (typeof process.getuid === "function" && fst.uid !== process.getuid()) {
      throw errorFromKey("unsafe_cache_permissions", { path: filePath, detail: "owned by another user" }, 2);
    }
    fchmodSync(fd, 0o600);
    const post = fstatSync(fd);
    if ((post.mode & 0o077) !== 0) {
      throw errorFromKey(
        "unsafe_cache_permissions",
        { path: filePath, detail: `mode ${(post.mode & 0o777).toString(8)} allows group or world access` },
        2,
      );
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Computes the root-bound cache folder fingerprint (`sha16`), pinned root identity (`rootDev`, `rootIno`),
 * and full cache directory path (`<stateDir>/decision-index/<vault>-<sha16>`).
 * `canonicalVaultRoot` never follows a symlink installed at `vault.root`, and this function refuses it.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vaultName
 * @returns {{
 *   sha16: string,
 *   vaultRootReal: string,
 *   rootDev: string | null,
 *   rootIno: string | null,
 *   cacheDir: string,
 *   indexRoot: string,
 * }}
 */
export function decisionCacheIdentity(settings, vaultName) {
  const vault = requireVault(settings, vaultName);
  const vaultRootReal = canonicalVaultRoot(vault.root);
  /** @type {string | null} */
  let rootDev = null;
  /** @type {string | null} */
  let rootIno = null;
  try {
    const st = lstatSync(vaultRootReal, { bigint: true });
    if (st.isSymbolicLink()) {
      throw errorFromKey(
        "decision_reader_failed",
        { path: vault.root, detail: msg("errors", "linked_vault_root_detail") },
        1,
      );
    }
    if (!st.isDirectory()) {
      throw errorFromKey("decision_reader_failed", { path: vault.root, detail: "vault root is not a directory" }, 1);
    }
    rootDev = String(st.dev);
    rootIno = String(st.ino);
  } catch (err) {
    if (err instanceof ProjectsError) throw err;
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== "ENOENT") {
      throw errorFromKey(
        "decision_reader_failed",
        { path: vault.root, detail: err instanceof Error ? err.message : String(err) },
        1,
      );
    }
  }
  const identity = [vaultRootReal, vault.projectsDir, vault.archiveDir];
  if (vault.projectPaths !== undefined) identity.push(canonicalJson(vault.projectPaths));
  const sha16 = sha256(canonicalJson(identity)).slice(0, 16);
  const indexRoot = join(settings.stateDir, "decision-index");
  const cacheDir = join(indexRoot, `${vaultName}-${sha16}`);
  return { sha16, vaultRootReal, rootDev, rootIno, cacheDir, indexRoot };
}

/**
 * Returns the root-bound cache folder path for a configured vault.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vaultName
 * @returns {string}
 */
export function decisionCacheDir(settings, vaultName) {
  return decisionCacheIdentity(settings, vaultName).cacheDir;
}

/**
 * Builds the expected `index_meta` key/value map for a vault, its pinned root identity, and effective parser config.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vaultName
 * @param {string} vaultRootReal
 * @param {string | null} rootDev
 * @param {string | null} rootIno
 * @returns {ExpectedIndexMeta}
 */
function buildExpectedMeta(settings, vaultName, vaultRootReal, rootDev, rootIno) {
  const vault = requireVault(settings, vaultName);
  return {
    schema_version: DECISION_INDEX_SCHEMA_VERSION,
    vault_name: vaultName,
    vault_root_real: vaultRootReal,
    vault_root_dev: rootDev ?? "",
    vault_root_ino: rootIno ?? "",
    projects_dir: vault.projectsDir,
    archive_dir: vault.archiveDir,
    ...(vault.projectPaths !== undefined ? { project_paths: canonicalJson(vault.projectPaths) } : {}),
    parser_config_hash: decisionParserConfigHash(settings.decisionParser),
    // The index holds the day of each decision, and a day belongs to a time zone.
    time_zone: timeZone(),
  };
}

/**
 * Initializes all schema tables and FTS5 virtual tables on a freshly created generation database.
 * @param {DatabaseSync} db
 * @param {ExpectedIndexMeta} expectedMeta
 */
function initGenerationSchema(db, expectedMeta) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE index_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE decisions (
      record_key TEXT PRIMARY KEY,
      decision_id TEXT,
      vault TEXT NOT NULL,
      project_slug TEXT NOT NULL,
      frontmatter_project TEXT,
      archived INTEGER NOT NULL,
      rel_path TEXT NOT NULL,
      canonical_path TEXT NOT NULL,
      dev TEXT NOT NULL,
      ino TEXT NOT NULL,
      mtime_ns TEXT NOT NULL,
      ctime_ns TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      date TEXT,
      answered_at TEXT,
      title TEXT NOT NULL,
      work_ids_json TEXT NOT NULL,
      affects_json TEXT NOT NULL,
      amends_json TEXT NOT NULL,
      supersedes_json TEXT NOT NULL,
      superseded_by_json TEXT NOT NULL,
      body_citations_json TEXT NOT NULL,
      question_text TEXT NOT NULL,
      owner_words TEXT,
      owner_note TEXT,
      interpretations_json TEXT NOT NULL,
      interpretation_text TEXT NOT NULL,
      unstructured_body TEXT NOT NULL,
      metadata_tokens TEXT NOT NULL,
      parse_warning TEXT
    );

    CREATE INDEX idx_decisions_decision_id ON decisions(decision_id);
    CREATE INDEX idx_decisions_date ON decisions(date);
    CREATE INDEX idx_decisions_scope ON decisions(archived, project_slug);

    CREATE TABLE decision_refs (
      source_key TEXT NOT NULL,
      target_key TEXT,
      target_decision_id TEXT,
      ref_kind TEXT NOT NULL
    );

    CREATE INDEX idx_decision_refs_target_key ON decision_refs(target_key);
    CREATE INDEX idx_decision_refs_target_id ON decision_refs(target_decision_id);
    CREATE INDEX idx_decision_refs_source_key ON decision_refs(source_key);
  `);
  initDecisionFts(db);

  const insMeta = db.prepare("INSERT INTO index_meta(key, value) VALUES (?, ?)");
  for (const [k, v] of Object.entries(expectedMeta)) {
    insMeta.run(k, v);
  }
  insMeta.run("built_at", nowIsoUtc());
}

/** @param {DatabaseSync} db */
function initDecisionFts(db) {
  db.exec(`
    CREATE VIRTUAL TABLE decisions_fts USING fts5(
      record_key UNINDEXED,
      title,
      owner_words,
      question_text,
      interpretation_text,
      unstructured_body,
      metadata_tokens,
      tokenize='porter unicode61'
    );

    CREATE VIRTUAL TABLE decisions_id_fts USING fts5(
      record_key UNINDEXED,
      title,
      owner_words,
      question_text,
      interpretation_text,
      unstructured_body,
      metadata_tokens,
      tokenize="unicode61 tokenchars '-_'"
    );
  `);
}

const FTS_TABLES = ["decisions_fts", "decisions_id_fts"];
const FTS_COLUMNS =
  "record_key, title, owner_words, question_text, interpretation_text, unstructured_body, metadata_tokens";

/** @param {DatabaseSync} db */
function prepareDecisionFtsInsert(db) {
  const [prose, identifiers] = FTS_TABLES.map((table) =>
    db.prepare(`INSERT INTO ${table} (rowid, ${FTS_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  );
  return (
    /** @type {string} */ key,
    /** @type {string[]} */ columns,
    /** @type {number | bigint | null} */ rowid = null,
  ) => {
    prose?.run(rowid, key, ...columns.map(normalizeSearchProse));
    identifiers?.run(rowid, key, ...columns.map((text) => extractCanonicalIdentifiers(text).join(" ")));
  };
}

/**
 * Builds the ranking corpus from only the eligible rows in the pinned snapshot. FTS5 weights document
 * length and term frequency against the entire table, so filtering MATCH results alone is not enough.
 * This copy is private to the query and never writes the snapshot, index cache, or vault.
 * @param {DatabaseSync} snapshotDb
 * @param {Iterable<string>} eligibleKeys
 */
export function createScopedDecisionFts(snapshotDb, eligibleKeys) {
  const db = new DatabaseSync(":memory:");
  try {
    initDecisionFts(db);
    const insert = prepareDecisionFtsInsert(db);
    const select = snapshotDb.prepare(`SELECT ${FTS_COLUMNS} FROM decisions WHERE record_key = ?`);
    db.exec("BEGIN");
    for (const key of eligibleKeys) {
      const row = /** @type {import("./decision-query.mjs").DecisionDbRow} */ (select.get(key));
      insert(key, [
        row.title,
        row.owner_words ?? "",
        row.question_text,
        row.interpretation_text,
        row.unstructured_body,
        row.metadata_tokens,
      ]);
    }
    db.exec("COMMIT");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Checks `index_meta` inside an open database (already inside a transaction) against `expectedMeta`.
 * @param {DatabaseSync} db
 * @param {ExpectedIndexMeta} expectedMeta
 * @returns {boolean}
 */
function verifyIndexMeta(db, expectedMeta) {
  try {
    const rows = /** @type {{ key: string, value: string }[]} */ (
      db.prepare("SELECT key, value FROM index_meta").all()
    );
    const map = new Map(rows.map((r) => [r.key, r.value]));
    for (const [k, expected] of Object.entries(expectedMeta)) {
      if (map.get(k) !== expected) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies SQLite structural health via `PRAGMA quick_check`.
 * @param {DatabaseSync} db
 * @returns {boolean}
 */
function checkQuickCheck(db) {
  try {
    const rows = /** @type {{ quick_check?: string }[]} */ (db.prepare("PRAGMA quick_check").all());
    return rows.length === 1 && rows[0]?.quick_check === "ok";
  } catch {
    return false;
  }
}

/**
 * Deletes a record's search rows. They carry the rowid of its `decisions` row, because `record_key` has no index in
 * the FTS5 tables. Does nothing for a record that is not in the cache.
 * @param {DatabaseSync} db
 * @param {string} recordKey
 */
function deleteDecisionFtsRows(db, recordKey) {
  const cached = db.prepare("SELECT rowid FROM decisions WHERE record_key = ?").get(recordKey);
  if (!cached) return;
  for (const table of FTS_TABLES) db.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(cached.rowid ?? null);
}

/**
 * Upserts one parsed decision row plus its prose and column-preserving identifier FTS5 entries.
 * @param {DatabaseSync} db
 * @param {import("./decision-reader.mjs").VerifiedLeafStat} stat
 * @param {string} digest
 * @param {import("./decision-parser.mjs").ParsedDecisionRecord} parsed
 */
function upsertDecisionRow(db, stat, digest, parsed) {
  deleteDecisionFtsRows(db, stat.recordKey);
  const { lastInsertRowid } = db
    .prepare(
      `INSERT OR REPLACE INTO decisions (
      record_key, decision_id, vault, project_slug, frontmatter_project, archived, rel_path, canonical_path,
      dev, ino, mtime_ns, ctime_ns, size_bytes, sha256,
      date, answered_at, title,
      work_ids_json, affects_json, amends_json, supersedes_json, superseded_by_json, body_citations_json,
      question_text, owner_words, owner_note, interpretations_json, interpretation_text,
      unstructured_body, metadata_tokens, parse_warning
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?
    )`,
    )
    .run(
      stat.recordKey,
      parsed.decisionId,
      stat.vault,
      stat.projectSlug,
      parsed.frontmatterProject,
      stat.archived ? 1 : 0,
      stat.relPath,
      stat.canonicalPath,
      stat.dev,
      stat.ino,
      stat.mtimeNs,
      stat.ctimeNs,
      stat.sizeBytes,
      digest,
      parsed.date,
      parsed.answeredAt,
      parsed.title,
      JSON.stringify(parsed.workIds),
      JSON.stringify(parsed.affects),
      JSON.stringify(parsed.amends),
      JSON.stringify(parsed.supersedes),
      JSON.stringify(parsed.supersededBy),
      JSON.stringify(parsed.bodyCitations),
      parsed.questionText,
      parsed.ownerWords,
      parsed.ownerNote,
      JSON.stringify(parsed.interpretations),
      parsed.interpretationText,
      parsed.unstructuredBody,
      parsed.metadataTokens,
      parsed.parseWarning,
    );

  const columns = [
    parsed.title,
    parsed.ownerWords ?? "",
    parsed.questionText,
    parsed.interpretationText,
    parsed.unstructuredBody,
    parsed.metadataTokens,
  ];
  prepareDecisionFtsInsert(db)(stat.recordKey, columns, lastInsertRowid);
}

/**
 * Deletes a confirmed-absent record from `decisions`, both FTS5 tables, and `decision_refs`.
 * @param {DatabaseSync} db
 * @param {string} recordKey
 */
function deleteDecisionRow(db, recordKey) {
  deleteDecisionFtsRows(db, recordKey);
  db.prepare("DELETE FROM decisions WHERE record_key = ?").run(recordKey);
  db.prepare("DELETE FROM decision_refs WHERE source_key = ? OR target_key = ?").run(recordKey, recordKey);
}

/**
 * Recomputes resolved `decision_refs` edges keyed by `record_key` across all indexed records in the vault.
 * Handles forward `amends`/`supersedes`, inverted `superseded_by` (including ID-less older records),
 * and body-only prose `cites` excluding formal amendment pairs.
 * @param {DatabaseSync} db
 */
function recomputeDecisionRefs(db) {
  const rows =
    /** @type {{ record_key: string, decision_id: string | null, amends_json: string, supersedes_json: string, superseded_by_json: string, body_citations_json: string }[]} */ (
      db
        .prepare(
          "SELECT record_key, decision_id, amends_json, supersedes_json, superseded_by_json, body_citations_json FROM decisions",
        )
        .all()
    );

  /** @type {Map<string, string[]>} */
  const idToKeys = new Map();
  for (const row of rows) {
    if (!row.decision_id) continue;
    const list = idToKeys.get(row.decision_id) ?? [];
    list.push(row.record_key);
    idToKeys.set(row.decision_id, list);
  }

  db.exec("DELETE FROM decision_refs");
  const ins = db.prepare(
    "INSERT INTO decision_refs(source_key, target_key, target_decision_id, ref_kind) VALUES (?, ?, ?, ?)",
  );

  /** @type {Set<string>} */
  const seenAmends = new Set();
  /** @type {Set<string>} */
  const seenCites = new Set();

  /**
   * @param {string} sourceKey
   * @param {string | null} targetKey
   * @param {string | null} targetDecisionId
   */
  const addAmends = (sourceKey, targetKey, targetDecisionId) => {
    if (targetKey && targetKey === sourceKey) return;
    const dedup = `${sourceKey}|${targetKey ?? ""}|${targetDecisionId ?? ""}`;
    if (seenAmends.has(dedup)) return;
    seenAmends.add(dedup);
    ins.run(sourceKey, targetKey, targetDecisionId, "amends");
  };

  for (const row of rows) {
    /** @type {string[]} */
    const amends = JSON.parse(row.amends_json);
    /** @type {string[]} */
    const supersedes = JSON.parse(row.supersedes_json);
    /** @type {string[]} */
    const supersededBy = JSON.parse(row.superseded_by_json);

    // Forward amends / supersedes headers on source_key
    for (const targetId of [...new Set([...amends, ...supersedes])]) {
      const targets = idToKeys.get(targetId);
      if (targets && targets.length > 0) {
        for (const tKey of targets) {
          addAmends(row.record_key, tKey, targetId);
        }
      } else {
        addAmends(row.record_key, null, targetId);
      }
    }

    // Inverted superseded_by header on older record (works even when older record has decision_id = null!)
    for (const newerId of supersededBy) {
      const amenderKeys = idToKeys.get(newerId);
      if (amenderKeys && amenderKeys.length > 0) {
        for (const amenderKey of amenderKeys) {
          addAmends(amenderKey, row.record_key, row.decision_id);
        }
      }
    }
  }

  // Prose body citations (excluding targets already linked by a formal amends edge from source_key)
  for (const row of rows) {
    /** @type {string[]} */
    const bodyCitations = JSON.parse(row.body_citations_json);
    for (const citedId of bodyCitations) {
      const targets = idToKeys.get(citedId);
      if (!targets || targets.length === 0) continue;
      for (const tKey of targets) {
        if (tKey === row.record_key) continue;
        if (seenAmends.has(`${row.record_key}|${tKey}|${citedId}`)) continue;
        const citeDedup = `${row.record_key}|${tKey}|${citedId}`;
        if (seenCites.has(citeDedup)) continue;
        seenCites.add(citeDedup);
        ins.run(row.record_key, tKey, citedId, "cites");
      }
    }
  }
}

/**
 * Exhaustively partitions live and cached keys in the scanned zone(s) into:
 *   1. verified (with toAdd / toCheckDigest diffs),
 *   2. confirmedAbsent (only when parent zone enumerated cleanly to completion!),
 *   3. unverified (exhaustive fallback: retained in SQLite, excluded from all admission/results/links/fallback).
 * @param {import("./decision-reader.mjs").VaultDecisionScanResult} scan
 * @param {CachedDecisionMetaRow[]} cachedRows
 * @param {boolean} includeArchived
 */
function partitionScanAgainstCache(scan, cachedRows, includeArchived) {
  /** @type {Set<number>} */
  const scannedZones = new Set(includeArchived ? [0, 1] : [0]);
  /** @type {Set<number>} */
  const enumeratedZones = new Set(scan.enumeratedZones.map((a) => (a ? 1 : 0)));
  const verifiedMap = new Map(scan.verified.map((v) => [v.recordKey, v]));
  const explicitUnverified = new Set(scan.unverifiedKeys);
  const confirmedAbsentProjects = new Set(
    scan.confirmedAbsentProjects.map((p) => `${p.archived ? 1 : 0}:${p.projectSlug}`),
  );
  /** @type {Map<string, Set<string>>} */
  const enumeratedSubtrees = new Map(
    scan.enumeratedSubtrees.map((s) => [`${s.archived ? 1 : 0}:${s.projectSlug}`, new Set(s.filenames)]),
  );

  const cachedMap = new Map(cachedRows.map((r) => [r.record_key, r]));

  /** @type {Set<string>} */
  const verifiedKeys = new Set();
  /** @type {Set<string>} */
  const unverifiedKeys = new Set(scan.unverifiedKeys);
  /** @type {import("./decision-reader.mjs").VerifiedLeafStat[]} */
  const toAdd = [];
  /** @type {import("./decision-reader.mjs").VerifiedLeafStat[]} */
  const toCheckDigest = [];
  /** @type {string[]} */
  const confirmedAbsentKeys = [];

  for (const leaf of scan.verified) {
    verifiedKeys.add(leaf.recordKey);
    const cached = cachedMap.get(leaf.recordKey);
    if (!cached) {
      toAdd.push(leaf);
    } else if (
      cached.rel_path !== leaf.relPath ||
      cached.dev !== leaf.dev ||
      cached.ino !== leaf.ino ||
      cached.mtime_ns !== leaf.mtimeNs ||
      cached.ctime_ns !== leaf.ctimeNs ||
      cached.size_bytes !== leaf.sizeBytes
    ) {
      toCheckDigest.push(leaf);
    }
  }

  for (const row of cachedRows) {
    if (!scannedZones.has(row.archived)) continue;
    if (verifiedMap.has(row.record_key)) continue;

    // Confirmed absent ONLY when parent zone enumerated cleanly to completion AND leaf was not explicitly unverified!
    if (enumeratedZones.has(row.archived) && !explicitUnverified.has(row.record_key)) {
      const subKey = `${row.archived}:${row.project_slug}`;
      if (confirmedAbsentProjects.has(subKey)) {
        confirmedAbsentKeys.push(row.record_key);
        continue;
      }
      const listedFiles = enumeratedSubtrees.get(subKey);
      const parsedKey = parseDecisionRecordKey(row.record_key);
      if (listedFiles && parsedKey && !listedFiles.has(parsedKey.filename)) {
        confirmedAbsentKeys.push(row.record_key);
        continue;
      }
    }

    // Exhaustive fallback: unverified! Retained in SQLite, excluded from results/links/fallback/admission.
    unverifiedKeys.add(row.record_key);
  }

  return {
    verifiedKeys,
    unverifiedKeys,
    toAdd,
    toCheckDigest,
    confirmedAbsentKeys,
  };
}

/**
 * Reads `current.json` pointer safely (enforcing `0600` owner-only permissions).
 * @param {string} cacheDir
 * @returns {{ ok: true, generationId: string } | { ok: false, reason: string }}
 */
function readCurrentPointer(cacheDir) {
  const ptrPath = join(cacheDir, "current.json");
  if (!existsSync(ptrPath)) return { ok: false, reason: "missing_pointer" };
  assertOwnerOnlyPermissions(ptrPath, "file");
  try {
    const raw = JSON.parse(readFileSync(ptrPath, "utf8"));
    const genId = typeof raw?.generationId === "string" ? raw.generationId : "";
    if (!/^gen-[0-9a-f]{16}$/.test(genId)) {
      return { ok: false, reason: "invalid_pointer" };
    }
    return { ok: true, generationId: genId };
  } catch {
    return { ok: false, reason: "corrupt_pointer" };
  }
}

/**
 * Checks owner-only file permissions while treating a concurrent `ENOENT` disappearance as retryable.
 * @param {string} filePath
 * @returns {"ok" | "ENOENT"}
 */
function checkPrivateFileOrMissing(filePath) {
  try {
    assertOwnerOnlyPermissions(filePath, "file");
    return "ok";
  } catch (err) {
    if (err instanceof ProjectsError) throw err;
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === "ENOENT") {
      return "ENOENT";
    }
    throw err;
  }
}

/**
 * Pins a specific generation's shared `flock(LOCK_SH)` lease and opens a single WAL read transaction
 * (`BEGIN DEFERRED` + `SELECT` from `index_meta`).
 * @param {string} cacheDir
 * @param {string} generationId
 * @param {ExpectedIndexMeta} expectedMeta
 * @param {{ verifyQuickCheck?: boolean }} [opts]
 * @returns {Promise<{ ok: true, db: DatabaseSync, release: () => Promise<void> } | { ok: false, reason: string }>}
 */
async function pinGenerationReadSnapshot(cacheDir, generationId, expectedMeta, opts = {}) {
  const lockPath = join(cacheDir, `${generationId}.lock`);
  const dbPath = join(cacheDir, `${generationId}.sqlite`);

  if (checkPrivateFileOrMissing(lockPath) === "ENOENT" || checkPrivateFileOrMissing(dbPath) === "ENOENT") {
    return { ok: false, reason: "ENOENT" };
  }

  const lease = await acquireSharedGenerationLease(lockPath);
  if (!lease.ok) {
    return { ok: false, reason: lease.code };
  }

  /** @type {DatabaseSync | null} */
  let db = null;
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    if (db) {
      try {
        db.exec("COMMIT");
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore teardown error.
        }
      }
      try {
        db.close();
      } catch {
        // Ignore teardown error.
      }
      db = null;
    }
    await lease.release();
  };

  try {
    if (checkPrivateFileOrMissing(dbPath) === "ENOENT") {
      await release();
      return { ok: false, reason: "ENOENT" };
    }
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA query_only = ON");
    db.exec("BEGIN DEFERRED");
    // Immediately execute a SELECT inside BEGIN DEFERRED to acquire SQLite's WAL read mark!
    if (!verifyIndexMeta(db, expectedMeta)) {
      await release();
      return { ok: false, reason: "meta_mismatch" };
    }
    if (opts.verifyQuickCheck && !checkQuickCheck(db)) {
      await release();
      return { ok: false, reason: "corrupt_db" };
    }
    return { ok: true, db, release };
  } catch (err) {
    await release();
    if (err instanceof ProjectsError) throw err;
    return { ok: false, reason: "corrupt_db" };
  }
}

/**
 * Reads `current.json` and pins the active generation with bounded retries (`indexOpenMaxRetries`) on concurrent retirement.
 * @param {string} cacheDir
 * @param {ExpectedIndexMeta} expectedMeta
 * @param {number} maxRetries
 */
async function pinActiveGenerationWithRetry(cacheDir, expectedMeta, maxRetries) {
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const ptr = readCurrentPointer(cacheDir);
    if (!ptr.ok) return { ok: false, reason: ptr.reason };
    const pinned = await pinGenerationReadSnapshot(cacheDir, ptr.generationId, expectedMeta, {
      verifyQuickCheck: true,
    });
    if (pinned.ok) {
      return { ok: true, generationId: ptr.generationId, db: pinned.db, release: pinned.release };
    }
    if (pinned.reason === "ENOENT") {
      continue;
    }
    return { ok: false, reason: pinned.reason };
  }
  return { ok: false, reason: "retries_exhausted" };
}

/**
 * Lists the generations in `cacheDir` other than the active one.
 * @param {string} cacheDir
 * @param {string} activeGenerationId
 * @returns {Set<string>}
 */
function listRetiredGenerations(cacheDir, activeGenerationId) {
  /** @type {Set<string>} */
  const genIds = new Set();
  let entries;
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return genIds;
  }
  for (const name of entries) {
    const m = /^(gen-[0-9a-f]{16})\.(?:lock|sqlite)$/.exec(name);
    if (m?.[1] && m[1] !== activeGenerationId) genIds.add(m[1]);
  }
  return genIds;
}

/**
 * Attempts non-blocking reclamation of retired generation files in `cacheDir` (call only under rank-4 index lock).
 * @param {string} cacheDir
 * @param {string} activeGenerationId
 */
function reclaimRetiredGenerations(cacheDir, activeGenerationId) {
  for (const oldGen of listRetiredGenerations(cacheDir, activeGenerationId)) {
    const lockPath = join(cacheDir, `${oldGen}.lock`);
    const baseDb = join(cacheDir, `${oldGen}.sqlite`);
    tryReclaimGeneration(lockPath, [baseDb, `${baseDb}-wal`, `${baseDb}-shm`]);
  }
}

/**
 * Lists distinct cached `(archived, projectSlug)` pairs from an open SQLite snapshot.
 * @param {DatabaseSync} db
 * @returns {CachedDecisionMetaRow[]}
 */
function readCachedDecisionMetaRows(db) {
  return /** @type {CachedDecisionMetaRow[]} */ (
    db
      .prepare(
        "SELECT record_key, archived, project_slug, rel_path, dev, ino, mtime_ns, ctime_ns, size_bytes, sha256 FROM decisions",
      )
      .all()
  );
}

/**
 * Extracts unique `(archived, projectSlug)` pairs for cached-only project probing.
 * @param {CachedDecisionMetaRow[]} rows
 * @returns {{ archived: boolean, projectSlug: string }[]}
 */
function cachedProjectPairs(rows) {
  /** @type {Map<string, { archived: boolean, projectSlug: string }>} */
  const map = new Map();
  for (const r of rows) {
    const key = `${r.archived}:${r.project_slug}`;
    if (!map.has(key)) {
      map.set(key, { archived: r.archived === 1, projectSlug: r.project_slug });
    }
  }
  return [...map.values()];
}

/**
 * Reads the given records from the vault and saves each one in `db`, inside the caller's transaction. A record that
 * fails verification moves from `verifiedKeys` to `unverifiedKeys`, and its cached row stays. Throws when the read as
 * a whole fails. Returns whether any record's content changed.
 * @param {DatabaseSync} db
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {ReturnType<typeof requireVault>} vault
 * @param {{ vaultRootReal: string, rootDev: string | null, rootIno: string | null }} root
 * @param {import("./decision-reader.mjs").VerifiedLeafStat[]} leaves
 * @param {{
 *   cachedByKey: Map<string, CachedDecisionMetaRow>,
 *   verifiedKeys: Set<string>,
 *   unverifiedKeys: Set<string>,
 *   scanErrors: import("./decision-reader.mjs").DecisionScanError[],
 * }} state
 * @returns {Promise<boolean>}
 */
async function readAndSaveRecords(db, settings, vault, root, leaves, state) {
  const updateMetaStmt = db.prepare(
    "UPDATE decisions SET rel_path = ?, canonical_path = ?, dev = ?, ino = ?, mtime_ns = ?, ctime_ns = ?, size_bytes = ? WHERE record_key = ?",
  );
  let contentChanged = false;
  const streamRes = await streamVerifiedDecisionBatch(
    {
      readConcurrency: settings.decisionReadConcurrency,
      vaultRoot: root.vaultRootReal,
      expectedRootDev: root.rootDev,
      expectedRootIno: root.rootIno,
      items: leaves.map((leaf) => ({
        zoneDir: leaf.archived ? vault.archiveDir : vault.projectsDir,
        projectSlug: leaf.projectSlug,
        filename: leaf.filename,
      })),
    },
    (i, readRes) => {
      const leaf = /** @type {import("./decision-reader.mjs").VerifiedLeafStat} */ (leaves[i]);
      if (!readRes?.ok) {
        // Leaf failed verification during read: classify unverified for this run, never delete cached row!
        state.verifiedKeys.delete(leaf.recordKey);
        state.unverifiedKeys.add(leaf.recordKey);
        state.scanErrors.push({
          path: leaf.canonicalPath,
          recordKey: leaf.recordKey,
          projectSlug: leaf.projectSlug,
          archived: leaf.archived,
          code: readRes && !readRes.ok ? readRes.code : "read_failed",
          message: readRes && !readRes.ok ? readRes.message : "failed verified read",
        });
        return;
      }
      const { canonicalPath, dev, ino, mtimeNs, ctimeNs, sizeBytes } = readRes;
      if (state.cachedByKey.get(leaf.recordKey)?.sha256 === readRes.sha256) {
        // Unchanged digest: update metadata only.
        updateMetaStmt.run(leaf.relPath, canonicalPath, dev, ino, mtimeNs, ctimeNs, sizeBytes, leaf.recordKey);
        return;
      }
      const parsed = parseDecisionRecord(
        readRes.content,
        { vault: leaf.vault, projectSlug: leaf.projectSlug, archived: leaf.archived, filename: leaf.filename },
        settings.decisionParser,
      );
      const stat = { ...leaf, canonicalPath, dev, ino, mtimeNs, ctimeNs, sizeBytes };
      upsertDecisionRow(db, stat, readRes.sha256, parsed);
      contentChanged = true;
    },
  );
  if (!streamRes.ok) {
    throw errorFromKey(
      "decision_reader_failed",
      { path: root.vaultRootReal, detail: streamRes.message ?? streamRes.code ?? "batch read failed" },
      1,
    );
  }
  return contentChanged;
}

/**
 * Ensures the SQLite cache for one vault is up to date and returns an already-pinned WAL read snapshot
 * (holding `flock(LOCK_SH)` and an open `BEGIN DEFERRED` transaction) plus verified/unverified key sets.
 * Callers MUST invoke `await snapshot.release()` in a `finally` block (and before any classifier HTTP call).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   vault: string,
 *   includeArchived?: boolean,
 *   rootIdentity?: ReturnType<typeof decisionCacheIdentity>,
 *   testHooks?: Record<string, unknown>,
 * }} opts
 * @returns {Promise<VerifiedDecisionSnapshot>}
 */
export async function openVerifiedDecisionSnapshot(settings, opts) {
  const vaultName = opts.vault;
  const vault = requireVault(settings, vaultName);
  const includeArchived = Boolean(opts.includeArchived);
  const identity = opts.rootIdentity ?? decisionCacheIdentity(settings, vaultName);
  const { sha16, vaultRootReal, cacheDir, indexRoot } = identity;
  let { rootDev, rootIno } = identity;
  let expectedMeta = buildExpectedMeta(settings, vaultName, vaultRootReal, rootDev, rootIno);
  const lockName = `decisions-${vaultName}-${sha16}`;

  // Never write a SQLite cache inside any vault root (configured or implicit CWD vault).
  if (
    pathsOverlap(vault.root, settings.stateDir) ||
    pathsOverlap(vaultRootReal, settings.stateDir) ||
    pathsOverlap(vaultRootReal, indexRoot)
  ) {
    throw errorFromKey(
      "unsafe_cache_permissions",
      { path: settings.stateDir, detail: "runtime state directory overlaps the vault root" },
      2,
    );
  }

  // Enforce safe ancestor directories, non-group/world-writable stateDir, and strict owner-only 0700 cache dirs.
  ensureSafeStateDir(settings.stateDir);
  assertRealPathInside(settings.stateDir, indexRoot);
  ensurePrivateDir(indexRoot);
  assertRealPathInside(indexRoot, cacheDir);
  ensurePrivateDir(cacheDir);

  // 1. Try warm read path (no application writer lock if active generation is valid and matches live scan).
  const warmPinned = await pinActiveGenerationWithRetry(cacheDir, expectedMeta, settings.indexOpenMaxRetries);
  if (warmPinned.ok && warmPinned.db && warmPinned.release && warmPinned.generationId) {
    try {
      const cachedRows = readCachedDecisionMetaRows(warmPinned.db);
      const scan = scanVaultDecisions({
        vaultName,
        readConcurrency: settings.decisionReadConcurrency,
        vaultRoot: vaultRootReal,
        expectedRootDev: rootDev,
        expectedRootIno: rootIno,
        projectsDir: vault.projectsDir,
        archiveDir: vault.archiveDir,
        projectPaths: vault.projectPaths,
        includeArchived,
        cachedProjects: cachedProjectPairs(cachedRows),
        ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
      });
      if (!scan.ok) {
        await warmPinned.release();
        throw errorFromKey(
          "decision_reader_failed",
          { path: vaultRootReal, detail: scan.message ?? scan.code ?? "scan failed" },
          1,
        );
      }
      // If vault root was absent at initial lstat and appeared before warm scan, keep its acquired identity
      // and recompute expectedMeta before entering the locked path; if an already-pinned root changed, fail closed.
      if ((scan.rootDev ?? null) !== rootDev || (scan.rootIno ?? null) !== rootIno) {
        await warmPinned.release();
        if (rootDev === null && rootIno === null && scan.rootDev != null && scan.rootIno != null) {
          rootDev = scan.rootDev;
          rootIno = scan.rootIno;
          if (opts.rootIdentity) {
            opts.rootIdentity.rootDev = rootDev;
            opts.rootIdentity.rootIno = rootIno;
          }
          expectedMeta = buildExpectedMeta(settings, vaultName, vaultRootReal, rootDev, rootIno);
        } else {
          throw errorFromKey(
            "decision_reader_failed",
            { path: vaultRootReal, detail: "vault root identity changed during warm scan" },
            1,
          );
        }
      } else {
        const part = partitionScanAgainstCache(scan, cachedRows, includeArchived);
        if (part.toAdd.length === 0 && part.toCheckDigest.length === 0 && part.confirmedAbsentKeys.length === 0) {
          const needsReclaim = listRetiredGenerations(cacheDir, warmPinned.generationId).size > 0;
          const releaseWithReclaim = async () => {
            await warmPinned.release();
            if (needsReclaim) {
              try {
                await withLock(settings.stateDir, "index", lockName, async () => {
                  const latest = readCurrentPointer(cacheDir);
                  if (latest.ok) {
                    reclaimRetiredGenerations(cacheDir, latest.generationId);
                  }
                });
              } catch {
                // Non-fatal deferred reclamation retry; next writer or warm reader will retry.
              }
            }
          };
          return {
            vaultName,
            vaultRootReal,
            rootDev,
            rootIno,
            cacheDir,
            generationId: warmPinned.generationId,
            db: warmPinned.db,
            verifiedKeys: part.verifiedKeys,
            unverifiedKeys: part.unverifiedKeys,
            scanErrors: scan.scanErrors,
            release: releaseWithReclaim,
          };
        }
        await warmPinned.release();
      }
    } catch (err) {
      await warmPinned.release();
      throw err;
    }
  }

  // 2. Locked incremental refresh or full generation rebuild under rank-4 index lock.
  // Crucially, pin the post-commit WAL read snapshot BEFORE releasing the rank-4 writer lock!
  return withLock(settings.stateDir, "index", lockName, async () => {
    // Re-check permissions and current.json under lock.
    assertOwnerOnlyPermissions(cacheDir, "dir");
    const ptr = readCurrentPointer(cacheDir);
    let canIncremental = false;
    let activeGenId = "";
    let activeDbPath = "";

    if (ptr.ok) {
      activeGenId = ptr.generationId;
      activeDbPath = join(cacheDir, `${activeGenId}.sqlite`);
      const activeLockPath = join(cacheDir, `${activeGenId}.lock`);
      if (existsSync(activeDbPath) && existsSync(activeLockPath)) {
        assertOwnerOnlyPermissions(activeDbPath, "file");
        assertOwnerOnlyPermissions(activeLockPath, "file");
        /** @type {DatabaseSync | null} */
        let probeDb = null;
        try {
          probeDb = new DatabaseSync(activeDbPath);
          if (verifyIndexMeta(probeDb, expectedMeta) && checkQuickCheck(probeDb)) {
            canIncremental = true;
          }
        } catch {
          canIncremental = false;
        } finally {
          try {
            probeDb?.close();
          } catch {
            // Ignore.
          }
        }
      }
    }

    if (canIncremental) {
      const writeDb = new DatabaseSync(activeDbPath);
      /** @type {import("./decision-reader.mjs").VaultDecisionScanResult} */
      let scan;
      /** @type {ReturnType<typeof partitionScanAgainstCache>} */
      let part;
      try {
        const cachedRows = readCachedDecisionMetaRows(writeDb);
        const cachedByKey = new Map(cachedRows.map((r) => [r.record_key, r]));
        scan = scanVaultDecisions({
          vaultName,
          readConcurrency: settings.decisionReadConcurrency,
          vaultRoot: vaultRootReal,
          expectedRootDev: rootDev,
          expectedRootIno: rootIno,
          projectsDir: vault.projectsDir,
          archiveDir: vault.archiveDir,
          projectPaths: vault.projectPaths,
          includeArchived,
          cachedProjects: cachedProjectPairs(cachedRows),
          ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
        });
        if (!scan.ok) {
          throw errorFromKey(
            "decision_reader_failed",
            { path: vaultRootReal, detail: scan.message ?? scan.code ?? "scan failed" },
            1,
          );
        }
        if ((scan.rootDev ?? null) !== rootDev || (scan.rootIno ?? null) !== rootIno) {
          throw errorFromKey(
            "decision_reader_failed",
            { path: vaultRootReal, detail: "vault root identity changed during incremental refresh" },
            1,
          );
        }
        part = partitionScanAgainstCache(scan, cachedRows, includeArchived);

        const toRead = [...part.toAdd, ...part.toCheckDigest];
        writeDb.exec("BEGIN IMMEDIATE");
        try {
          const contentChanged = await readAndSaveRecords(
            writeDb,
            settings,
            vault,
            { vaultRootReal, rootDev, rootIno },
            toRead,
            {
              cachedByKey,
              verifiedKeys: part.verifiedKeys,
              unverifiedKeys: part.unverifiedKeys,
              scanErrors: scan.scanErrors,
            },
          );

          for (const absentKey of part.confirmedAbsentKeys) {
            deleteDecisionRow(writeDb, absentKey);
          }

          if (contentChanged || part.confirmedAbsentKeys.length > 0) {
            recomputeDecisionRefs(writeDb);
          }
          writeDb.exec("COMMIT");
        } catch (err) {
          try {
            writeDb.exec("ROLLBACK");
          } catch {
            // Ignore.
          }
          throw err;
        }
      } finally {
        writeDb.close();
      }

      // Pin fresh WAL read snapshot WHILE STILL HOLDING rank-4 lock!
      const pinned = await pinGenerationReadSnapshot(cacheDir, activeGenId, expectedMeta);
      if (!pinned.ok) {
        throw errorFromKey(
          "decision_index_open_failed",
          { vault: vaultName, detail: `post-refresh pin failed: ${pinned.reason}` },
          1,
        );
      }
      // Retry lease-safe reclamation of any previously deferred retired generations under rank-4 lock.
      reclaimRetiredGenerations(cacheDir, activeGenId);
      return {
        vaultName,
        vaultRootReal,
        rootDev,
        rootIno,
        cacheDir,
        generationId: activeGenId,
        db: pinned.db,
        verifiedKeys: part.verifiedKeys,
        unverifiedKeys: part.unverifiedKeys,
        scanErrors: scan.scanErrors,
        release: pinned.release,
      };
    }

    // Full generation rebuild into fresh gen-<newId>.sqlite + gen-<newId>.lock beside old files.
    const newGenId = `gen-${randomBytes(8).toString("hex")}`;
    const newDbPath = join(cacheDir, `${newGenId}.sqlite`);
    const newLockPath = join(cacheDir, `${newGenId}.lock`);

    // Always scan BOTH active and archived zones when building a brand-new generation so the cache is complete.
    const fullScan = scanVaultDecisions({
      vaultName,
      readConcurrency: settings.decisionReadConcurrency,
      vaultRoot: vaultRootReal,
      expectedRootDev: rootDev,
      expectedRootIno: rootIno,
      projectsDir: vault.projectsDir,
      archiveDir: vault.archiveDir,
      projectPaths: vault.projectPaths,
      includeArchived: true,
      ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
    });
    if (!fullScan.ok) {
      throw errorFromKey(
        "decision_reader_failed",
        { path: vaultRootReal, detail: fullScan.message ?? fullScan.code ?? "scan failed" },
        1,
      );
    }
    if (rootDev !== null && ((fullScan.rootDev ?? null) !== rootDev || (fullScan.rootIno ?? null) !== rootIno)) {
      throw errorFromKey(
        "decision_reader_failed",
        { path: vaultRootReal, detail: "vault root identity changed during rebuild" },
        1,
      );
    }

    // Carry the exact (dev, ino) acquired by fullScan through batch reads, index_meta, and returned snapshot!
    const effectiveRootDev = fullScan.rootDev ?? rootDev;
    const effectiveRootIno = fullScan.rootIno ?? rootIno;
    if (
      opts.rootIdentity &&
      opts.rootIdentity.rootDev === null &&
      effectiveRootDev !== null &&
      effectiveRootIno !== null
    ) {
      opts.rootIdentity.rootDev = effectiveRootDev;
      opts.rootIdentity.rootIno = effectiveRootIno;
    }
    const rebuildExpectedMeta = buildExpectedMeta(
      settings,
      vaultName,
      vaultRootReal,
      effectiveRootDev,
      effectiveRootIno,
    );

    const verifiedKeys = new Set(
      fullScan.verified.filter((leaf) => includeArchived || !leaf.archived).map((leaf) => leaf.recordKey),
    );
    /** @type {Set<string>} */
    const unverifiedKeys = new Set(fullScan.unverifiedKeys);
    const scanErrors = [...fullScan.scanErrors];

    // Create lock file (0600) and fresh SQLite generation (0600)
    writeFileAtomic(newLockPath, "", { mode: 0o600, syncRoot: cacheDir });
    enforcePrivateFile(newLockPath);

    const buildDb = new DatabaseSync(newDbPath);
    try {
      enforcePrivateFile(newDbPath);
      initGenerationSchema(buildDb, rebuildExpectedMeta);
      buildDb.exec("BEGIN IMMEDIATE");
      try {
        await readAndSaveRecords(
          buildDb,
          settings,
          vault,
          { vaultRootReal, rootDev: effectiveRootDev, rootIno: effectiveRootIno },
          fullScan.verified,
          { cachedByKey: new Map(), verifiedKeys, unverifiedKeys, scanErrors },
        );
        recomputeDecisionRefs(buildDb);
        buildDb.exec("COMMIT");
      } catch (err) {
        try {
          buildDb.exec("ROLLBACK");
        } catch {
          // Ignore.
        }
        throw err;
      }

      if (!checkQuickCheck(buildDb)) {
        throw errorFromKey(
          "decision_index_open_failed",
          { vault: vaultName, detail: "quick_check failed after build" },
          1,
        );
      }
      // Checkpoint WAL cleanly before publishing generation.
      buildDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      buildDb.close();
    }

    enforcePrivateFile(newDbPath);
    const syncFd = openSync(newDbPath, "r");
    try {
      fsyncSync(syncFd);
    } finally {
      closeSync(syncFd);
    }

    writeFileAtomic(
      join(cacheDir, "current.json"),
      `${JSON.stringify({ generationId: newGenId, builtAt: nowIsoUtc() }, null, 2)}\n`,
      { mode: 0o600, syncRoot: cacheDir },
    );
    fsyncDir(cacheDir);

    // Pin new generation's lease and WAL read snapshot WHILE STILL HOLDING rank-4 lock!
    const pinned = await pinGenerationReadSnapshot(cacheDir, newGenId, rebuildExpectedMeta);
    if (!pinned.ok) {
      throw errorFromKey(
        "decision_index_open_failed",
        { vault: vaultName, detail: `post-rebuild pin failed: ${pinned.reason}` },
        1,
      );
    }

    // Attempt non-blocking reclamation of older retired generations (skips any held by active readers).
    reclaimRetiredGenerations(cacheDir, newGenId);

    const scopedScanErrors = includeArchived ? scanErrors : scanErrors.filter((e) => !e.archived);
    return {
      vaultName,
      vaultRootReal,
      rootDev: effectiveRootDev,
      rootIno: effectiveRootIno,
      cacheDir,
      generationId: newGenId,
      db: pinned.db,
      verifiedKeys,
      unverifiedKeys,
      scanErrors: scopedScanErrors,
      release: pinned.release,
    };
  });
}
