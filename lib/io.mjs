// Atomic filesystem I/O, SHA-256 digests, path confinement, and origin Git worktree resolution.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { errorFromKey } from "./messages.mjs";
import { findProgram } from "./programs.mjs";

/**
 * Returns SHA-256 hex digest of a Buffer or UTF-8 string.
 * @param {Buffer | string} data
 * @returns {string}
 */
export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Node refuses to read a file over 2 GiB in one piece, so files are read through this buffer. */
const CHUNK = Buffer.allocUnsafeSlow(1024 * 1024);

/**
 * Hands each piece of an open file to `use`. The piece is only valid during the call.
 * @param {number} fd
 * @param {(piece: Buffer) => void} use
 */
function readChunks(fd, use) {
  for (;;) {
    const n = readSync(fd, CHUNK, 0, CHUNK.length, null);
    if (n === 0) return;
    use(CHUNK.subarray(0, n));
  }
}

/**
 * Returns SHA-256 hex digest of a file's raw bytes.
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    readChunks(fd, (piece) => hash.update(piece));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Returns canonical deterministic SHA-256 digest of a JSON-serializable payload.
 * @param {unknown} value
 * @returns {string}
 */
export function payloadDigest(value) {
  return sha256(canonicalJson(value));
}

/**
 * Produces deterministic JSON with sorted object keys.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/** @returns {string} */
export function newOpId() {
  return randomUUID();
}

/** @returns {string} */
export function nowIsoUtc() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * When an operation finished, to the millisecond. Its order against others decides where a filed run is now, and two
 * operations can finish within one second.
 */
export function commitTime() {
  return new Date().toISOString();
}

/** @returns {string} */
export function todayUtcDate() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * In-process cache of directory identities (`${dev}:${ino}`) already flushed by this process at a given
 * `${mtimeNs}:${ctimeNs}:${size}` stamp. A fresh process starts empty, preserving full crash-retry durability.
 * @type {Map<string, string>}
 */
const syncedDirStamps = new Map();

/**
 * How far a file system's clock can lag, in milliseconds. Linux often moves it forward only every 4 to 10 ms, so a
 * second change within that time leaves a folder's stamp as it was.
 */
const CLOCK_STEP_MS = process.platform === "darwin" ? 0 : 20;

/** Clears the in-process synced-directory cache (used by tests simulating a cold retrying process). */
export function resetSyncedDirCache() {
  syncedDirStamps.clear();
}

/**
 * @param {import("node:fs").BigIntStats} st
 * @returns {{ key: string, stamp: string }}
 */
function dirStamp(st) {
  return {
    key: `${st.dev}:${st.ino}`,
    stamp: `${st.mtimeNs}:${st.ctimeNs}:${st.size}`,
  };
}

/**
 * Syncs directory entries before acknowledging an operation.
 * Records the pre-fsync directory stamp so subsequent ancestor walks in the same process can skip re-flushing
 * unchanged directories while still flushing any directory modified during or after the sync. A stamp from this very
 * moment is not recorded, because the next change could leave it the same.
 * @param {string} dirPath
 */
export function fsyncDir(dirPath) {
  const fd = openSync(dirPath, "r");
  try {
    const seenAt = Date.now();
    const st = fstatSync(fd, { bigint: true });
    fsyncSync(fd);
    const { key, stamp } = dirStamp(st);
    if (Number(st.ctimeNs / 1_000_000n) + CLOCK_STEP_MS <= seenAt) syncedDirStamps.set(key, stamp);
    else syncedDirStamps.delete(key);
  } finally {
    closeSync(fd);
  }
}

/**
 * Syncs a directory and its ancestry on the same filesystem. A directory visible on retry may not be durable yet.
 * Within one running process, skips re-flushing an ancestor whose device, inode, modification time, change time,
 * and size have not changed since this process already flushed it.
 * When `stopAt` is provided and is an ancestor of `dirPath`, strictly syncs every directory from `dirPath` through
 * `stopAt` (inclusive), then continues walking higher ancestors best-effort on the same filesystem until the
 * filesystem root, a device change, or an inaccessible boundary (`EACCES`/`EPERM`).
 * @param {string} dirPath
 * @param {string | null} [stopAt]
 */
export function fsyncDirAncestors(dirPath, stopAt = null) {
  let cur = realpathSync(dirPath);
  let curStat = lstatSync(cur, { bigint: true });
  const dev = curStat.dev;
  /** @type {string | null} */
  let boundary = null;
  if (typeof stopAt === "string" && stopAt.length > 0 && existsSync(stopAt)) {
    const realStop = realpathSync(stopAt);
    if (cur === realStop || isPathInside(realStop, cur)) {
      boundary = realStop;
    }
  }
  let bestEffort = false;
  for (;;) {
    const { key, stamp } = dirStamp(curStat);
    const alreadySynced = syncedDirStamps.get(key) === stamp;
    if (!alreadySynced) {
      if (bestEffort) {
        try {
          fsyncDir(cur);
        } catch (err) {
          const code = /** @type {{ code?: string }} */ (err)?.code;
          if (code === "EACCES" || code === "EPERM") return;
          throw err;
        }
      } else {
        fsyncDir(cur);
      }
    }
    if (!bestEffort && boundary !== null && cur === boundary) {
      bestEffort = true;
    }
    const parent = dirname(cur);
    if (parent === cur) return;
    /** @type {import("node:fs").BigIntStats} */
    let parentStat;
    if (bestEffort) {
      try {
        parentStat = lstatSync(parent, { bigint: true });
      } catch (err) {
        const code = /** @type {{ code?: string }} */ (err)?.code;
        if (code === "EACCES" || code === "EPERM") return;
        throw err;
      }
    } else {
      parentStat = lstatSync(parent, { bigint: true });
    }
    if (parentStat.dev !== dev) return;
    cur = parent;
    curStat = parentStat;
  }
}

/**
 * Creates missing directories and syncs the directory entries, including directories left visible by a failed attempt.
 * When `stopAt` is provided, strictly syncs through `stopAt` and continues best-effort across higher accessible ancestors.
 * @param {string} dirPath
 * @param {number} [mode]
 * @param {string | null} [stopAt]
 */
export function mkdirDurable(dirPath, mode = 0o755, stopAt = null) {
  mkdirSync(dirPath, { recursive: true, mode });
  fsyncDirAncestors(dirPath, stopAt);
}

/**
 * Syncs a regular file's data and metadata to stable storage.
 * @param {string} filePath
 */
export function fsyncFile(filePath) {
  const fd = openSync(filePath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** @param {string} path */
export function syncPublishedFile(path) {
  fsyncFile(path);
  fsyncDir(dirname(path));
}

/**
 * Copies a regular file to a non-existent destination without syncing it. The caller syncs the whole tree afterwards.
 * Never follows an existing destination symlink.
 * @param {string} srcPath
 * @param {string} dstPath
 * @param {{ mode?: number }} [opts]
 */
export function copyFileUnsynced(srcPath, dstPath, opts = {}) {
  copyFile(srcPath, dstPath, opts.mode, false);
}

/**
 * Copies a regular file durably to a non-existent destination (exclusive create + write + fsync + optional chmod + dir fsync).
 * Never follows an existing destination symlink.
 * @param {string} srcPath
 * @param {string} dstPath
 * @param {{ mode?: number }} [opts]
 */
export function copyFileDurable(srcPath, dstPath, opts = {}) {
  copyFile(srcPath, dstPath, opts.mode, true);
  fsyncDir(dirname(dstPath));
}

/** @param {string} srcPath @param {string} dstPath @param {number | undefined} mode @param {boolean} sync */
function copyFile(srcPath, dstPath, mode, sync) {
  const src = openSync(srcPath, "r");
  try {
    mkdirSync(dirname(dstPath), { recursive: true });
    writeCopy(src, dstPath, mode, sync);
  } finally {
    closeSync(src);
  }
}

/** @param {number} src @param {string} dstPath @param {number | undefined} mode @param {boolean} sync */
function writeCopy(src, dstPath, mode, sync) {
  const fd = openSync(dstPath, "wx", mode ?? 0o644);
  try {
    readChunks(src, (piece) => {
      let offset = 0;
      while (offset < piece.length) offset += writeSync(fd, piece, offset, piece.length - offset);
    });
    if (typeof mode === "number") fchmodSync(fd, mode);
    if (sync) fsyncSync(fd);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors.
    }
    try {
      unlinkSync(dstPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
  closeSync(fd);
}

/**
 * Recursively fsyncs every regular file and directory in a tree bottom-up without following symlinks.
 * @param {string} rootDir
 */
export function fsyncTree(rootDir) {
  const walk = (/** @type {string} */ cur) => {
    for (const name of readdirSync(cur).sort()) {
      const full = join(cur, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        fsyncFile(full);
      }
    }
    fsyncDir(cur);
  };
  walk(rootDir);
}

/** @param {string} rel */
function isInsideRelative(rel) {
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Verifies that `targetPath` lies strictly inside `rootDir` with ZERO symlink components inside `rootDir`.
 * @param {string} rootDir
 * @param {string} targetPath
 * @param {{ allowRoot?: boolean, rejectSymlinkLeaf?: boolean }} [opts]
 * @returns {string}
 */
export function assertRealPathInside(rootDir, targetPath, opts = {}) {
  const realRoot = resolveWithExistingRealpath(rootDir);
  const absTarget = resolve(targetPath);
  const relFromReal = relative(realRoot, absTarget);
  const relFromRaw = relative(resolve(rootDir), absTarget);
  const rel = isInsideRelative(relFromReal) ? relFromReal : relFromRaw;
  if (!isInsideRelative(rel)) {
    throw errorFromKey("path_escape", { path: targetPath }, 2);
  }
  if (!rel) {
    if (!opts.allowRoot) throw errorFromKey("path_escape", { path: targetPath }, 2);
    return realRoot;
  }
  const parts = rel.split(sep).filter(Boolean);
  let cur = realRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    if (!part || part === "." || part === "..") {
      throw errorFromKey("path_escape", { path: targetPath }, 2);
    }
    cur = join(cur, part);
    const isLast = i === parts.length - 1;
    let st = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code !== "ENOENT") {
        throw err;
      }
    }
    if (st) {
      if (st.isSymbolicLink()) {
        if (!isLast || opts.rejectSymlinkLeaf !== false) {
          throw errorFromKey("path_escape", { path: targetPath }, 2);
        }
      } else if (!isLast && !st.isDirectory()) {
        throw errorFromKey("path_escape", { path: targetPath }, 2);
      }
    }
  }
  const finalReal = resolveWithExistingRealpath(cur);
  if (!isPathInside(realRoot, finalReal)) {
    throw errorFromKey("path_escape", { path: targetPath }, 2);
  }
  return cur;
}

/**
 * Confines a descendant to its logical owner and checks every component from the configured trust root.
 * @param {string} rootDir
 * @param {string} ownerDir
 * @param {string} targetPath
 * @returns {string}
 */
export function assertOwnedPath(rootDir, ownerDir, targetPath) {
  if (resolve(ownerDir) === resolve(targetPath) || !isPathInside(ownerDir, targetPath)) {
    throw errorFromKey("path_escape", { path: targetPath }, 2);
  }
  assertRealPathInside(rootDir, targetPath);
  return resolve(targetPath);
}

/**
 * Moves a staged directory into `dstDir` atomically (same-volume rename + dir fsync; EXDEV fallback copies durably
 * into a lock-protected staging sibling in `dstParent`, fsyncs tree, renames atomically, and removes `srcDir`).
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {string} dstParent
 * @param {{ dirMode?: number, syncRoot?: string | null }} [opts]
 */
export function moveDirDurable(srcDir, dstDir, dstParent, opts = {}) {
  mkdirDurable(dstParent, opts.dirMode, opts.syncRoot ?? null);
  fsyncTree(srcDir);
  let renamed = false;
  try {
    renameSync(srcDir, dstDir);
    renamed = true;
  } catch (err) {
    if (/** @type {{ code?: string }} */ (err)?.code !== "EXDEV") throw err;
  }
  if (renamed) {
    fsyncDir(dstParent);
    if (dirname(srcDir) !== dstParent) fsyncDir(dirname(srcDir));
    return;
  }
  const tmpDest = join(dstParent, `.staging-xdev-${process.pid}-${randomBytes(6).toString("hex")}`);
  mkdirSync(tmpDest, { recursive: true, mode: opts.dirMode ?? 0o755 });
  try {
    const copyWalk = (/** @type {string} */ sDir, /** @type {string} */ dDir) => {
      for (const name of readdirSync(sDir).sort()) {
        const sFull = join(sDir, name);
        const dFull = join(dDir, name);
        const st = lstatSync(sFull);
        if (st.isSymbolicLink()) {
          throw errorFromKey("path_escape", { path: sFull }, 2);
        }
        if (st.isDirectory()) {
          mkdirSync(dFull, { recursive: true, mode: st.mode & 0o777 });
          copyWalk(sFull, dFull);
        } else if (st.isFile()) {
          copyFileDurable(sFull, dFull, { mode: st.mode & 0o777 });
        }
      }
    };
    copyWalk(srcDir, tmpDest);
    fsyncTree(tmpDest);
    renameSync(tmpDest, dstDir);
    fsyncDir(dstParent);
    rmSync(srcDir, { recursive: true, force: true });
    fsyncDir(dirname(srcDir));
  } catch (err) {
    try {
      rmSync(tmpDest, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

/**
 * Atomically writes bytes or UTF-8 string to `targetPath` (temp file + fsync + rename + dir fsync).
 * @param {string} targetPath
 * @param {Buffer | string} content
 * @param {{ mode?: number, dirMode?: number, syncRoot?: string | null }} [opts]
 */
export function writeFileAtomic(targetPath, content, opts = {}) {
  const dir = dirname(targetPath);
  mkdirDurable(dir, opts.dirMode, opts.syncRoot ?? null);
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const tmpName = `.tmp-${basename(targetPath)}-${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmpPath = join(dir, tmpName);
  const fd = openSync(tmpPath, "wx", opts.mode ?? 0o644);
  let owned;
  try {
    try {
      owned = fstatSync(fd);
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetPath);
    fsyncDir(dir);
  } catch (err) {
    try {
      const current = lstatSync(tmpPath, { throwIfNoEntry: false });
      if (owned && current?.dev === owned.dev && current.ino === owned.ino) unlinkSync(tmpPath);
    } catch {
      // Preserve the original write error.
    }
    throw err;
  }
}

/**
 * Atomically writes pretty-printed JSON to `targetPath`.
 * @param {string} targetPath
 * @param {unknown} data
 * @param {{ mode?: number, dirMode?: number, syncRoot?: string | null }} [opts]
 */
export function writeJsonAtomic(targetPath, data, opts = {}) {
  writeFileAtomic(targetPath, `${JSON.stringify(data, null, 2)}\n`, opts);
}

/**
 * Reads and parses a JSON file, returning `fallback` when missing.
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {any}
 */
export function readJsonOr(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

/**
 * Parses a JSONL file into objects. Fails closed on corrupt lines unless `ignoreCorrupt` is true.
 * @param {string} filePath
 * @param {{ ignoreCorrupt?: boolean }} [opts]
 * @returns {Record<string, unknown>[]}
 */
export function readJsonl(filePath, opts = {}) {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? "";
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(/** @type {Record<string, unknown>} */ (parsed));
      } else if (!opts.ignoreCorrupt) {
        throw new Error(`Line ${i + 1} is not a JSON object`);
      }
    } catch (err) {
      if (!opts.ignoreCorrupt) {
        throw new Error(
          `Corrupt JSONL line ${i + 1} in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return rows;
}

/**
 * Atomically replaces a JSONL file from an array of row objects.
 * @param {string} filePath
 * @param {Record<string, unknown>[]} rows
 * @param {{ mode?: number, dirMode?: number, syncRoot?: string | null }} [opts]
 */
export function writeJsonlAtomic(filePath, rows, opts = {}) {
  const body = rows.map((row) => JSON.stringify(row)).join("\n");
  writeFileAtomic(filePath, body ? `${body}\n` : "", opts);
}

/**
 * Upserts a row in a JSONL file atomically using `keyFn` to deduplicate.
 * @param {string} filePath
 * @param {Record<string, unknown>} row
 * @param {(r: Record<string, unknown>) => string} keyFn
 * @param {{ mode?: number, dirMode?: number, syncRoot?: string | null }} [opts]
 */
export function upsertJsonlAtomic(filePath, row, keyFn, opts = {}) {
  const existing = readJsonl(filePath);
  const key = keyFn(row);
  const next = existing.filter((r) => keyFn(r) !== key);
  next.push(row);
  writeJsonlAtomic(filePath, next, opts);
}

/**
 * Resolves a path safely, expanding leading `~` using `homeDir`.
 * @param {string} input
 * @param {string} homeDir
 * @returns {string}
 */
export function expandHome(input, homeDir) {
  if (input === "~") return resolve(homeDir);
  if (input.startsWith("~/")) return resolve(homeDir, input.slice(2));
  return resolve(input);
}

/**
 * Resolves realpath for the deepest existing ancestor so symlinks cannot escape confinement.
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveWithExistingRealpath(targetPath) {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  /** @type {string[]} */
  const missing = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    missing.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return resolve(realBase, ...missing);
}

/**
 * Returns true if `child` is identical to or strictly inside `parent` on path-component boundaries.
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isPathInside(parent, child) {
  return isInsideRelative(relative(parent, child));
}

/**
 * Verifies `candidate` stays inside `root` (even across symlinks). Throws ProjectsError on escape.
 * @param {string} root
 * @param {string} candidate
 * @returns {string}
 */
export function assertPathInside(root, candidate) {
  const realRoot = resolveWithExistingRealpath(root);
  const realCandidate = resolveWithExistingRealpath(candidate);
  if (!isPathInside(realRoot, realCandidate)) {
    throw errorFromKey("path_escape", { path: candidate }, 2);
  }
  return realCandidate;
}

/**
 * Returns true if two paths overlap (identical, or either is an ancestor of the other).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function pathsOverlap(a, b) {
  return pathNamesOverlap(resolveWithExistingRealpath(a), resolveWithExistingRealpath(b));
}

/**
 * Compare path components without opening either path. Case and normalization aliases
 * count as overlaps even before creation.
 * @param {string} a
 * @param {string} b
 */
export function pathNamesOverlap(a, b) {
  const key = (/** @type {string} */ path) => path.normalize("NFD").toUpperCase().normalize("NFD");
  const ra = key(a);
  const rb = key(b);
  return isPathInside(ra, rb) || isPathInside(rb, ra);
}

/**
 * Converts free text to lowercase kebab-case slug.
 * @param {string} text
 * @param {number} [maxLen]
 * @returns {string}
 */
export function toKebabSlug(text, maxLen = 60) {
  const cleaned = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const clipped = cleaned.slice(0, maxLen).replace(/-+$/, "");
  return clipped || "item";
}

/**
 * Resolves the Git repository root (main repo root when inside a worktree) for `dir`, or null if not in Git.
 * @param {string} dir
 * @returns {string | null}
 */
export function resolveGitCommonRoot(dir) {
  try {
    if (!dir || !existsSync(dir)) return null;
    // core.fsmonitor, core.hooksPath, and a promisor remote start nothing for this command. Other Git commands do run
    // them, so check again before changing it.
    const git = findProgram("git");
    const out = execFileSync(git.file, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: dir,
      // Git sets these for its hooks, and they would name the hook's repository instead of the one that holds `dir`.
      env: {
        ...git.env,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_INDEX_FILE: undefined,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    const realCommon = resolveWithExistingRealpath(out);
    if (basename(realCommon) === ".git") {
      return dirname(realCommon);
    }
    return realCommon;
  } catch {
    return null;
  }
}

/**
 * Recursively deletes a directory only if it is strictly inside `allowedParent`.
 * @param {string} targetDir
 * @param {string} allowedParent
 */
export function safeRmInside(targetDir, allowedParent) {
  const realParent = resolveWithExistingRealpath(allowedParent);
  const absTarget = resolve(targetDir);
  const canonicalTarget = join(resolveWithExistingRealpath(dirname(absTarget)), basename(absTarget));
  if (canonicalTarget === realParent || !isPathInside(realParent, canonicalTarget)) {
    throw errorFromKey("path_escape", { path: targetDir }, 2);
  }
  rmSync(canonicalTarget, { recursive: true, force: true });
}

/**
 * Returns POSIX-normalized forward-slash relative path from `root` to `target`.
 * @param {string} root
 * @param {string} target
 * @returns {string}
 */
export function toPosixRel(root, target) {
  return relative(root, target).split(sep).join("/");
}

/**
 * Returns true if `dir` exists and contains zero entries.
 * @param {string} dir
 * @returns {boolean}
 */
export function isDirEmpty(dir) {
  if (!existsSync(dir)) return true;
  return readdirSync(dir).length === 0;
}

/**
 * Returns safe `{ dev, ino }` identity tuple for a path using lstat.
 * @param {string} targetPath
 * @returns {{ dev: number, ino: number }}
 */
export function statIdentity(targetPath) {
  const st = lstatSync(targetPath);
  return { dev: Number(st.dev), ino: Number(st.ino) };
}

/**
 * Whether a file or folder is the one whose identity was saved earlier. A disk can get another device number when the
 * computer restarts, so only the inode is compared.
 * @param {{ ino: number } | null | undefined} stat
 * @param {unknown} saved
 */
export function hasSavedIdentity(stat, saved) {
  const identity = /** @type {{ ino?: unknown } | null | undefined} */ (saved);
  return stat != null && typeof identity?.ino === "number" && stat.ino === identity.ino;
}
