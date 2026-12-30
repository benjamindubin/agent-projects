// Lossless run-folder inventory, reserved-path escaping, strict no-follow final-tree verification,
// safe run extraction, and deterministic runs-index.jsonl rebuilding.
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { basename, isAbsolute, join, posix, resolve } from "node:path";
import { assertOutsideSeal } from "./charter.mjs";
import {
  assertRealPathInside,
  copyFileDurable,
  fsyncDir,
  isDirEmpty,
  isPathInside,
  pathsOverlap,
  readJsonl,
  resolveWithExistingRealpath,
  sha256,
  sha256File,
  toKebabSlug,
} from "./io.mjs";
import { errorFromKey, ProjectsError } from "./messages.mjs";
import { UNASSIGNED_INDEX_SCHEMA } from "./routing.mjs";
import { isCompliantRunRelPath } from "./vault-guard.mjs";

export const RUN_MANIFEST_SCHEMA = "projects.run-manifest.v1";
export const RUN_INDEX_SCHEMA = "projects.run-index.v1";
export const MANIFEST_FILENAME = ".projects-filing-manifest.json";
export const RESERVED_TOP_NAMES = new Set([MANIFEST_FILENAME, "payload"]);

/**
 * @typedef {{
 *   type: "file",
 *   original_relpath: string,
 *   stored_relpath: string,
 *   size: number,
 *   sha256: string,
 *   mode: number,
 *   escaped: boolean,
 * }} ManifestFileEntry
 *
 * @typedef {{
 *   type: "dir",
 *   original_relpath: string,
 *   stored_relpath: string | null,
 *   mode: number,
 *   escaped: boolean,
 * }} ManifestDirEntry
 *
 * @typedef {{
 *   type: "symlink",
 *   original_relpath: string,
 *   stored_relpath: null,
 *   target: string,
 *   escaped: true,
 * }} ManifestSymlinkEntry
 *
 * @typedef {ManifestFileEntry | ManifestDirEntry | ManifestSymlinkEntry} ManifestEntry
 *
 * @typedef {{
 *   schema: string,
 *   producer: string,
 *   id: string,
 *   original_basename: string,
 *   normalized_dirname: string,
 *   root_mode?: number,
 *   entries: ManifestEntry[],
 * }} RunManifest
 */

/**
 * Normalizes a producer run directory basename (e.g. `2026-11-24T04-05-25Z-ab799e8a65e719e4`)
 * into a vault-compliant lowercase kebab-case folder name.
 * @param {string} baseName
 * @param {string} [collisionSeed]
 * @returns {string}
 */
export function normalizeRunDirName(baseName, collisionSeed) {
  const base = toKebabSlug(baseName, 120);
  if (!collisionSeed) return base;
  const suffix = sha256(collisionSeed).slice(0, 8);
  return `${base}-${suffix}`;
}

/**
 * Checks whether a relative POSIX path collides with reserved top-level names (`.projects-filing-manifest.json` or `payload`).
 * @param {string} relPosix
 * @returns {boolean}
 */
export function hitsReservedTopName(relPosix) {
  const first = relPosix.split("/")[0] ?? "";
  return RESERVED_TOP_NAMES.has(first);
}

/**
 * Whether a filed run keeps this entry's own path. Any other entry is stored under `payload/` or only in the manifest.
 * @param {string} relPosix
 * @param {boolean} isDir
 */
function keepsOwnPath(relPosix, isDir) {
  return !hitsReservedTopName(relPosix) && !relPosix.includes("\\") && isCompliantRunRelPath(relPosix, isDir);
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const NORMALIZED_DIRNAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** @param {number} index @param {string} digest */
function escapedRunFilePath(index, digest) {
  return `payload/f-${String(index).padStart(4, "0")}-${digest.slice(0, 12)}.bin`;
}

/**
 * Resolves a symlink target component-by-component against a manifest's symlink table, matching POSIX resolution order
 * (intervening symlinks are expanded before collapsing subsequent `..` segments).
 * @param {string} linkRelPosix
 * @param {string} target
 * @param {{ get(relPath: string): string | undefined }} symlinkTargets
 * @returns {boolean}
 */
export function isSafeInternalSymlinkInTree(linkRelPosix, target, symlinkTargets) {
  if (!target || target.includes("\0") || isAbsolute(target) || target.startsWith("\\")) {
    return false;
  }
  const linkDir = posix.dirname(linkRelPosix);
  /** @type {string[]} */
  const stack = linkDir === "." ? [] : linkDir.split("/").filter(Boolean);
  /** @type {string[]} */
  const queue = target.split("/");
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift() ?? "";
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return false;
      stack.pop();
      continue;
    }
    stack.push(seg);
    const curRel = stack.join("/");
    const nextTarget = symlinkTargets.get(curRel);
    if (nextTarget !== undefined) {
      hops += 1;
      if (hops > 40) return false;
      if (!nextTarget || nextTarget.includes("\0") || isAbsolute(nextTarget) || nextTarget.startsWith("\\")) {
        return false;
      }
      stack.pop();
      const expanded = nextTarget.split("/");
      queue.unshift(...expanded);
    }
  }
  return true;
}

/**
 * Validates a run manifest structure, field formats, tree consistency (original + stored), modes, escape mappings,
 * component-by-component symlink resolution, and optional digest/identity bounds.
 * Throws exit 2 on any malformed or escaping manifest before staging or extraction.
 * @param {unknown} manifest
 * @param {{ producer?: string, id?: string, manifestSha256?: string }} [expected]
 * @returns {RunManifest}
 */
export function validateRunManifest(manifest, expected = {}) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw errorFromKey("invalid_argument", { name: "manifest", detail: "must be a JSON object" }, 2);
  }
  const m = /** @type {Record<string, unknown>} */ (manifest);
  if (m.schema !== RUN_MANIFEST_SCHEMA) {
    throw errorFromKey("invalid_argument", { name: "manifest.schema", detail: `expected ${RUN_MANIFEST_SCHEMA}` }, 2);
  }
  if (typeof m.producer !== "string" || !m.producer.trim()) {
    throw errorFromKey("invalid_argument", { name: "manifest.producer", detail: "must be a non-empty string" }, 2);
  }
  if (typeof m.id !== "string" || !m.id.trim()) {
    throw errorFromKey("invalid_argument", { name: "manifest.id", detail: "must be a non-empty string" }, 2);
  }
  if (expected.producer !== undefined && m.producer !== expected.producer) {
    throw errorFromKey("invalid_argument", { name: "manifest.producer", detail: "disagrees with request producer" }, 2);
  }
  if (expected.id !== undefined && m.id !== expected.id) {
    throw errorFromKey("invalid_argument", { name: "manifest.id", detail: "disagrees with request id" }, 2);
  }
  if (
    typeof m.original_basename !== "string" ||
    !m.original_basename.trim() ||
    m.original_basename.includes("/") ||
    m.original_basename.includes("\\") ||
    m.original_basename.includes("\0") ||
    m.original_basename === "." ||
    m.original_basename === ".."
  ) {
    throw errorFromKey(
      "invalid_argument",
      { name: "manifest.original_basename", detail: "must be a single safe name" },
      2,
    );
  }
  if (typeof m.normalized_dirname !== "string" || !NORMALIZED_DIRNAME_RE.test(m.normalized_dirname)) {
    throw errorFromKey(
      "invalid_argument",
      { name: "manifest.normalized_dirname", detail: "must be a single lowercase kebab-case segment" },
      2,
    );
  }
  if (
    m.root_mode !== undefined &&
    (typeof m.root_mode !== "number" || !Number.isInteger(m.root_mode) || m.root_mode < 0 || m.root_mode > 0o777)
  ) {
    throw errorFromKey("invalid_argument", { name: "manifest.root_mode", detail: "invalid directory mode" }, 2);
  }
  if (!Array.isArray(m.entries)) {
    throw errorFromKey("invalid_argument", { name: "manifest.entries", detail: "must be an array" }, 2);
  }

  /** @type {Map<string, "file" | "dir" | "symlink">} */
  const origTypes = new Map();
  /** @type {Map<string, "file" | "dir">} */
  const storedTypes = new Map();
  /** @type {Map<string, string>} */
  const symlinkTargets = new Map();
  let escapedFileIndex = 0;

  for (const rawEntry of m.entries) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw errorFromKey("invalid_argument", { name: "manifest.entries", detail: "each entry must be an object" }, 2);
    }
    const entry = /** @type {Record<string, unknown>} */ (rawEntry);
    if (typeof entry.original_relpath !== "string" || !isPlainRelativePath(entry.original_relpath)) {
      throw errorFromKey("path_escape", { path: String(entry.original_relpath ?? "") }, 2);
    }
    const origRel = entry.original_relpath;
    if (origTypes.has(origRel)) {
      throw errorFromKey(
        "invalid_argument",
        { name: "manifest.entries", detail: `duplicate original_relpath: ${origRel}` },
        2,
      );
    }
    if (typeof entry.escaped !== "boolean") {
      throw errorFromKey(
        "invalid_argument",
        { name: "manifest.entries", detail: `missing boolean escaped flag for ${origRel}` },
        2,
      );
    }

    if (entry.type === "file") {
      if (typeof entry.mode !== "number" || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) {
        throw errorFromKey(
          "invalid_argument",
          { name: "manifest.entries", detail: `invalid file mode for ${origRel}` },
          2,
        );
      }
      if (
        typeof entry.stored_relpath !== "string" ||
        !isSafeRelativePosixPath(entry.stored_relpath) ||
        entry.stored_relpath === MANIFEST_FILENAME ||
        entry.stored_relpath === "payload"
      ) {
        throw errorFromKey("path_escape", { path: String(entry.stored_relpath ?? "") }, 2);
      }
      const storedRel = entry.stored_relpath;
      const compliant = keepsOwnPath(origRel, false);
      if (entry.escaped) {
        escapedFileIndex += 1;
        if (typeof entry.sha256 !== "string" || storedRel !== escapedRunFilePath(escapedFileIndex, entry.sha256)) {
          throw errorFromKey(
            "invalid_argument",
            { name: "manifest.entries", detail: `invalid escaped file mapping for ${origRel}` },
            2,
          );
        }
      } else {
        if (!compliant || storedRel !== origRel) {
          throw errorFromKey(
            "invalid_argument",
            { name: "manifest.entries", detail: `non-escaped file mapping invalid: ${origRel} -> ${storedRel}` },
            2,
          );
        }
      }
      if (storedTypes.has(storedRel)) {
        throw errorFromKey(
          "invalid_argument",
          { name: "manifest.entries", detail: `duplicate stored_relpath: ${storedRel}` },
          2,
        );
      }
      if (typeof entry.size !== "number" || !Number.isInteger(entry.size) || entry.size < 0) {
        throw errorFromKey(
          "invalid_argument",
          { name: "manifest.entries", detail: `invalid file size for ${origRel}` },
          2,
        );
      }
      if (typeof entry.sha256 !== "string" || !SHA256_HEX_RE.test(entry.sha256)) {
        throw errorFromKey(
          "invalid_argument",
          { name: "manifest.entries", detail: `invalid sha256 for ${origRel}` },
          2,
        );
      }
      origTypes.set(origRel, "file");
      storedTypes.set(storedRel, "file");
    } else if (entry.type === "dir") {
      if (typeof entry.mode !== "number" || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) {
        throw errorFromKey(
          "invalid_argument",
          { name: "manifest.entries", detail: `invalid dir mode for ${origRel}` },
          2,
        );
      }
      const compliant = keepsOwnPath(origRel, true);
      if (entry.escaped) {
        if (entry.stored_relpath !== null) {
          throw errorFromKey(
            "invalid_argument",
            { name: "manifest.entries", detail: `escaped dir must have null stored_relpath: ${origRel}` },
            2,
          );
        }
      } else {
        if (
          !compliant ||
          typeof entry.stored_relpath !== "string" ||
          entry.stored_relpath !== origRel ||
          !isSafeRelativePosixPath(entry.stored_relpath) ||
          entry.stored_relpath === MANIFEST_FILENAME ||
          entry.stored_relpath === "payload"
        ) {
          throw errorFromKey(
            "invalid_argument",
            { name: "manifest.entries", detail: `non-escaped dir mapping invalid: ${origRel}` },
            2,
          );
        }
        if (storedTypes.has(entry.stored_relpath)) {
          throw errorFromKey(
            "invalid_argument",
            { name: "manifest.entries", detail: `duplicate stored_relpath: ${entry.stored_relpath}` },
            2,
          );
        }
        storedTypes.set(entry.stored_relpath, "dir");
      }
      origTypes.set(origRel, "dir");
    } else if (entry.type === "symlink") {
      if (entry.escaped !== true || entry.stored_relpath !== null) {
        throw errorFromKey(
          "invalid_argument",
          {
            name: "manifest.entries",
            detail: `symlink entry must have escaped: true and stored_relpath: null: ${origRel}`,
          },
          2,
        );
      }
      if (typeof entry.target !== "string" || !isSafeInternalSymlink(origRel, entry.target)) {
        throw errorFromKey("path_escape", { path: `${origRel} -> ${String(entry.target ?? "")}` }, 2);
      }
      origTypes.set(origRel, "symlink");
      symlinkTargets.set(origRel, entry.target);
    } else {
      throw errorFromKey(
        "invalid_argument",
        { name: "manifest.entries", detail: `unknown entry type: ${String(entry.type)}` },
        2,
      );
    }
  }

  if (escapedFileIndex > 0) {
    if (storedTypes.has("payload") && storedTypes.get("payload") !== "dir") {
      throw errorFromKey("invalid_argument", { name: "manifest.entries", detail: "payload collides with a file" }, 2);
    }
    storedTypes.set("payload", "dir");
  }

  // Validate tree structure: no strict ancestor of any path may be a file or symlink (in original OR stored tree!).
  for (const [rel] of origTypes) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const anc = parts.slice(0, i).join("/");
      const ancType = origTypes.get(anc);
      if (ancType !== "dir") {
        throw errorFromKey(
          "invalid_argument",
          { name: "manifest.entries", detail: `path ${rel} has non-directory ancestor ${anc} (${ancType})` },
          2,
        );
      }
    }
  }
  for (const [rel] of storedTypes) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const anc = parts.slice(0, i).join("/");
      const ancType = storedTypes.get(anc);
      if (ancType !== "dir") {
        throw errorFromKey(
          "invalid_argument",
          { name: "manifest.entries", detail: `stored path ${rel} has non-directory ancestor ${anc} (${ancType})` },
          2,
        );
      }
    }
  }

  // Validate every symlink component-by-component against the full symlink table (POSIX resolution order!).
  for (const [linkRel, target] of symlinkTargets) {
    if (!isSafeInternalSymlinkInTree(linkRel, target, symlinkTargets)) {
      throw errorFromKey("path_escape", { path: `${linkRel} -> ${target}` }, 2);
    }
  }

  if (expected.manifestSha256 !== undefined) {
    if (typeof expected.manifestSha256 !== "string" || !SHA256_HEX_RE.test(expected.manifestSha256)) {
      throw errorFromKey("invalid_argument", { name: "manifestSha256", detail: "must be a 64-char hex digest" }, 2);
    }
    const actualSha = sha256(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));
    if (actualSha !== expected.manifestSha256) {
      throw errorFromKey("invalid_argument", { name: "manifestSha256", detail: "does not match manifest contents" }, 2);
    }
  }

  return /** @type {RunManifest} */ (manifest);
}

/**
 * Validates that a relative POSIX path contains no absolute prefix, backslashes, NUL bytes, or `.`/`..` segments.
 * @param {string} relPosix
 * @returns {boolean}
 */
export function isSafeRelativePosixPath(relPosix) {
  return !relPosix.includes("\\") && isPlainRelativePath(relPosix);
}

/**
 * The same check for a path in the source folder, where a backslash is an ordinary character of a name.
 * @param {string} relPosix
 * @returns {boolean}
 */
function isPlainRelativePath(relPosix) {
  if (!relPosix || relPosix.startsWith("/") || relPosix.includes("\0")) return false;
  const parts = relPosix.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false;
  }
  return true;
}

/**
 * Validates that a symlink `target` placed at `linkRelPosix` resolves strictly inside the root directory.
 * @param {string} linkRelPosix
 * @param {string} target
 * @param {string | null} [sourceRoot]
 * @returns {boolean}
 */
export function isSafeInternalSymlink(linkRelPosix, target, sourceRoot = null) {
  if (!isSafeInternalSymlinkInTree(linkRelPosix, target, new Map())) return false;
  if (sourceRoot) {
    const realRoot = resolveWithExistingRealpath(sourceRoot);
    const resolvedTarget = resolve(realRoot, posix.dirname(linkRelPosix), target);
    const realTarget = resolveWithExistingRealpath(resolvedTarget);
    if (!isPathInside(realRoot, realTarget)) return false;
  }
  return true;
}

/**
 * Builds a complete, deterministic, lossless manifest by walking `sourceDir` strictly without following symlinks.
 * Rejects escaping symlinks, sockets, FIFOs, and block/char devices.
 * @param {string} sourceDir
 * @param {{ producer: string, id: string, originalBasename: string, normalizedDirName: string }} meta
 * @returns {{ manifest: RunManifest, manifestBytes: Buffer, manifestSha256: string }}
 */
export function buildRunManifest(sourceDir, meta) {
  const realRoot = resolveWithExistingRealpath(sourceDir);
  const requireRepresentableMode = (/** @type {number} */ mode, /** @type {string} */ relpath) => {
    if ((mode & 0o7000) !== 0) {
      throw errorFromKey("run_disallowed_entry", { path: sourceDir, relpath, kind: "special permission bits" }, 2);
    }
  };
  const rootMode = lstatSync(realRoot).mode;
  requireRepresentableMode(rootMode, ".");
  /** @type {{ rel: string, full: string, st: import("node:fs").Stats }[]} */
  const discovered = [];

  /** @param {string} absDir @param {string} relPrefix */
  const walk = (absDir, relPrefix) => {
    const names = readdirSync(absDir).sort();
    for (const name of names) {
      const full = join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const target = readlinkSync(full);
        if (!isSafeInternalSymlink(rel, target, realRoot)) {
          throw errorFromKey("run_disallowed_entry", { path: sourceDir, relpath: rel, kind: "escaping-symlink" }, 2);
        }
        discovered.push({ rel, full, st });
      } else if (st.isDirectory()) {
        requireRepresentableMode(st.mode, rel);
        discovered.push({ rel, full, st });
        walk(full, rel);
      } else if (st.isFile()) {
        requireRepresentableMode(st.mode, rel);
        discovered.push({ rel, full, st });
      } else {
        const kind = st.isSocket()
          ? "socket"
          : st.isFIFO()
            ? "fifo"
            : st.isBlockDevice()
              ? "block-device"
              : st.isCharacterDevice()
                ? "char-device"
                : "special";
        throw errorFromKey("run_disallowed_entry", { path: sourceDir, relpath: rel, kind }, 2);
      }
    }
  };

  walk(realRoot, "");
  discovered.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  /** @type {ManifestEntry[]} */
  const entries = [];
  let escapedFileIndex = 0;

  for (const item of discovered) {
    const { rel, full, st } = item;
    if (st.isSymbolicLink()) {
      const target = readlinkSync(full);
      entries.push({
        type: "symlink",
        original_relpath: rel,
        stored_relpath: null,
        target,
        escaped: true,
      });
      continue;
    }

    const compliant = keepsOwnPath(rel, st.isDirectory());
    const mode = st.mode & 0o777;

    if (st.isDirectory()) {
      entries.push({
        type: "dir",
        original_relpath: rel,
        stored_relpath: compliant ? rel : null,
        mode,
        escaped: !compliant,
      });
    } else if (st.isFile()) {
      const digest = sha256File(full);
      let storedRel = rel;
      let escaped = false;
      if (!compliant) {
        escapedFileIndex += 1;
        storedRel = escapedRunFilePath(escapedFileIndex, digest);
        escaped = true;
      }
      entries.push({
        type: "file",
        original_relpath: rel,
        stored_relpath: storedRel,
        size: st.size,
        sha256: digest,
        mode,
        escaped,
      });
    }
  }

  /** @type {RunManifest} */
  const manifest = {
    schema: RUN_MANIFEST_SCHEMA,
    producer: meta.producer,
    id: meta.id,
    original_basename: meta.originalBasename,
    normalized_dirname: meta.normalizedDirName,
    root_mode: rootMode & 0o777,
    entries,
  };
  // Verify the built manifest against full tree & component-by-component symlink chain rules!
  try {
    validateRunManifest(manifest, { producer: meta.producer, id: meta.id });
  } catch (err) {
    if (/** @type {{ code?: string }} */ (err)?.code === "path_escape") {
      throw errorFromKey(
        "run_disallowed_entry",
        { path: sourceDir, relpath: "symlink-chain", kind: "escaping-symlink" },
        2,
      );
    }
    throw err;
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const manifestSha256 = sha256(manifestBytes);
  return { manifest, manifestBytes, manifestSha256 };
}

/** @param {number} sourceMode @param {"assigned" | "unassigned"} bucketType */
export function storedRunFileMode(sourceMode, bucketType) {
  return sourceMode & (bucketType === "unassigned" ? 0o600 : 0o644);
}

/**
 * Executes complete no-follow final-tree verification of a committed run folder against its
 * `.projects-filing-manifest.json`. Checks 1-to-1 entry equality, zero symlinks/specials/extras,
 * exact file sizes, and exact SHA-256 digests. A `.DS_Store` file that the manifest does not name is ignored, because
 * Finder adds one to any folder it shows.
 * @param {string} destDir
 * @param {{ expectedManifestSha256?: string | null, expectedProducer?: string | null, expectedId?: string | null, bucketType?: "assigned" | "unassigned" }} [opts]
 * @returns {{ ok: true, manifest: RunManifest, manifestSha256: string, entriesVerified: number } | { ok: false, error: string, errorObj?: ProjectsError }}
 */
export function verifyCommittedRunTree(destDir, opts = {}) {
  if (!existsSync(destDir)) {
    return { ok: false, error: `destination directory missing: ${destDir}` };
  }
  const rootStat = lstatSync(destDir);
  if (!rootStat.isDirectory()) {
    return { ok: false, error: `destination is not a real directory: ${destDir}` };
  }

  const manifestPath = join(destDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    return { ok: false, error: `manifest missing at ${manifestPath}` };
  }
  const mStat = lstatSync(manifestPath);
  if (!mStat.isFile()) {
    return { ok: false, error: `manifest is not a regular file: ${manifestPath}` };
  }
  const actualManifestSha = sha256File(manifestPath);
  if (opts.expectedManifestSha256 && actualManifestSha !== opts.expectedManifestSha256) {
    return {
      ok: false,
      error: `manifest sha256 mismatch: expected ${opts.expectedManifestSha256}, got ${actualManifestSha}`,
    };
  }

  /** @type {RunManifest} */
  let manifest;
  try {
    const rawParsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest = validateRunManifest(rawParsed, {
      producer: opts.expectedProducer ?? undefined,
      id: opts.expectedId ?? undefined,
    });
  } catch (err) {
    return {
      ok: false,
      error: `invalid manifest: ${err instanceof Error ? err.message : String(err)}`,
      errorObj: err instanceof ProjectsError ? err : undefined,
    };
  }

  /** @type {Map<string, { type: "file", size: number, sha256: string, allowedMode: number | null } | { type: "dir" }>} */
  const expected = new Map();
  expected.set(MANIFEST_FILENAME, {
    type: "file",
    size: mStat.size,
    sha256: actualManifestSha,
    allowedMode: opts.bucketType ? storedRunFileMode(0o644, opts.bucketType) : null,
  });

  let needsPayloadDir = false;
  for (const entry of manifest.entries) {
    if (entry.type === "file") {
      if (entry.stored_relpath.startsWith("payload/")) needsPayloadDir = true;
      expected.set(entry.stored_relpath, {
        type: "file",
        size: entry.size,
        sha256: entry.sha256,
        allowedMode: opts.bucketType ? storedRunFileMode(entry.mode, opts.bucketType) : null,
      });
    } else if (entry.stored_relpath !== null) {
      expected.set(entry.stored_relpath, { type: "dir" });
    }
  }
  if (needsPayloadDir) {
    expected.set("payload", { type: "dir" });
  }

  /** @type {Set<string>} */
  const observed = new Set();
  /** @type {string | null} */
  let walkError = null;

  /** @param {string} absDir @param {string} relPrefix */
  const walkVerify = (absDir, relPrefix) => {
    if (walkError) return;
    for (const name of readdirSync(absDir)) {
      if (walkError) return;
      const full = join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        walkError = `unexpected symlink in committed run dir: ${rel}`;
        return;
      }
      if (!st.isFile() && !st.isDirectory()) {
        walkError = `unexpected special file in committed run dir: ${rel}`;
        return;
      }
      const exp = expected.get(rel);
      if (!exp && name === ".DS_Store" && st.isFile()) continue;
      if (!exp) {
        walkError = `unexpected entry in committed run dir: ${rel}`;
        return;
      }
      observed.add(rel);
      if (st.isDirectory()) {
        if (exp.type !== "dir") {
          walkError = `expected file but found directory: ${rel}`;
          return;
        }
        walkVerify(full, rel);
      } else {
        if (exp.type !== "file") {
          walkError = `expected directory but found file: ${rel}`;
          return;
        }
        if (exp.allowedMode !== null && (st.mode & 0o7777 & ~exp.allowedMode) !== 0) {
          walkError = `stored permissions exceed the allowed mode for ${rel}`;
          return;
        }
        if (st.size !== exp.size) {
          walkError = `size mismatch for ${rel}: expected ${exp.size}, got ${st.size}`;
          return;
        }
        const actual = sha256File(full);
        if (actual !== exp.sha256) {
          walkError = `sha256 mismatch for ${rel}`;
          return;
        }
      }
    }
  };

  walkVerify(destDir, "");
  if (walkError) {
    return { ok: false, error: walkError };
  }
  for (const [rel] of expected) {
    if (!observed.has(rel)) {
      return { ok: false, error: `missing expected entry in committed run dir: ${rel}` };
    }
  }

  return { ok: true, manifest, manifestSha256: actualManifestSha, entriesVerified: observed.size };
}

/**
 * Verifies every required JSONL index contains one row binding the run identity and digest to its destination.
 * @param {{
 *   bucketType: "assigned" | "unassigned",
 *   destDir: string,
 *   runsIndexPath: string,
 *   unassignedIndexPath?: string | null,
 *   unassignedBucket: string | null,
 *   producer: string,
 *   id: string,
 *   manifestSha256: string,
 * }} params
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function verifyRequiredRunIndexes(params) {
  try {
    if (!lstatSync(params.runsIndexPath).isFile()) throw new Error("index is not a regular file");
    const matches = readJsonl(params.runsIndexPath).filter((r) => r.producer === params.producer && r.id === params.id);
    if (
      matches.length !== 1 ||
      matches[0]?.schema !== RUN_INDEX_SCHEMA ||
      matches[0]?.stored_dir !== params.destDir ||
      matches[0]?.manifest_sha256 !== params.manifestSha256
    ) {
      return {
        ok: false,
        error: `runs-index.jsonl at ${params.runsIndexPath} missing row for (${params.producer}, ${params.id}, ${params.manifestSha256})`,
      };
    }
  } catch (err) {
    return { ok: false, error: `failed reading runs-index.jsonl: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (params.bucketType === "unassigned") {
    if (!params.unassignedIndexPath || !params.unassignedBucket) {
      return { ok: false, error: "unassigned run missing unassignedIndexPath" };
    }
    try {
      if (!lstatSync(params.unassignedIndexPath).isFile()) throw new Error("index is not a regular file");
      const matches = readJsonl(params.unassignedIndexPath).filter(
        (r) => r.kind === "run" && r.producer === params.producer && r.id === params.id,
      );
      if (
        matches.length !== 1 ||
        matches[0]?.schema !== UNASSIGNED_INDEX_SCHEMA ||
        matches[0]?.bucket !== params.unassignedBucket ||
        matches[0]?.stored_path !== params.destDir ||
        matches[0]?.manifest_sha256 !== params.manifestSha256
      ) {
        return {
          ok: false,
          error: `unassigned-index.jsonl at ${params.unassignedIndexPath} missing row for (${params.producer}, ${params.id}, ${params.manifestSha256})`,
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: `failed reading unassigned-index.jsonl: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { ok: true };
}

/**
 * Reconstructs a filed run directory back into its original filenames, escaped/empty directories,
 * and internal relative symlinks inside `outputDir`. Unconditionally enforces confinement inside `outputDir`.
 * @param {string} filedRunDir
 * @param {string} outputDir
 * @param {{ force?: boolean }} [opts]
 */
export function extractFiledRun(filedRunDir, outputDir, opts = {}) {
  const verified = verifyCommittedRunTree(filedRunDir);
  if (!verified.ok) {
    if (verified.errorObj?.code === "path_escape") {
      throw verified.errorObj;
    }
    throw errorFromKey("run_verify_failed", { id: filedRunDir, detail: verified.error }, 1);
  }
  validateRunManifest(verified.manifest);

  const realFiled = resolveWithExistingRealpath(filedRunDir);
  const absOut = resolve(outputDir);
  const resolvedOut = resolveWithExistingRealpath(absOut);
  if (pathsOverlap(realFiled, resolvedOut) || pathsOverlap(realFiled, absOut)) {
    throw errorFromKey("run_overlap", { source: realFiled, dest: absOut }, 2);
  }

  assertOutsideSeal(resolvedOut);
  let outStat = null;
  try {
    outStat = lstatSync(absOut);
  } catch (err) {
    if (/** @type {{ code?: string }} */ (err)?.code !== "ENOENT") throw err;
  }
  if (outStat) {
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      throw errorFromKey(
        "invalid_argument",
        { name: "--to", detail: "output path exists and is a symlink or non-directory" },
        2,
      );
    }
    if (!opts.force && !isDirEmpty(absOut)) {
      throw errorFromKey("extract_target_nonempty", { path: absOut }, 2);
    }
  }

  if (outStat && opts.force) {
    const affectedDirs = new Set(
      verified.manifest.entries.map((entry) => {
        const target = join(resolvedOut, ...entry.original_relpath.split("/"));
        return entry.type === "dir" ? target : posix.dirname(target);
      }),
    );
    for (const path of affectedDirs) assertOutsideSeal(path);
  }
  mkdirSync(absOut, { recursive: true });
  const realOut = resolveWithExistingRealpath(absOut);
  if (pathsOverlap(realFiled, realOut)) {
    throw errorFromKey("run_overlap", { source: realFiled, dest: realOut }, 2);
  }

  // A second extraction can find the output folder read-only, as the first one left it.
  const readOnlyRoot = opts.force && outStat && (outStat.mode & 0o200) === 0 ? outStat : null;
  if (readOnlyRoot) addOwnerAccess(realOut, readOnlyRoot);
  let counts;
  try {
    counts = restoreRunEntries(verified.manifest, realFiled, realOut, opts.force === true);
  } finally {
    if (readOnlyRoot) chmodSync(realOut, readOnlyRoot.mode & 0o7777);
  }

  if (!outStat && verified.manifest.root_mode !== undefined) {
    const fd = openSync(realOut, "r");
    try {
      fchmodSync(fd, verified.manifest.root_mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  return {
    extractedTo: realOut,
    producer: verified.manifest.producer,
    id: verified.manifest.id,
    manifestSha256: verified.manifestSha256,
    ...counts,
  };
}

/** Lets the owner change what a folder holds. @param {string} path @param {import("node:fs").Stats} st */
function addOwnerAccess(path, st) {
  if ((st.mode & 0o700) !== 0o700) chmodSync(path, (st.mode & 0o7777) | 0o700);
}

/**
 * Puts every inventoried entry under its original path in `realOut`.
 * @param {RunManifest} manifest
 * @param {string} realFiled
 * @param {string} realOut
 * @param {boolean} force Merge into existing folders and replace existing files and links.
 */
function restoreRunEntries(manifest, realFiled, realOut, force) {
  const dirEntries = manifest.entries
    .filter((e) => e.type === "dir")
    .sort((a, b) => a.original_relpath.split("/").length - b.original_relpath.split("/").length);

  // Use exclusive creation so the destination filesystem decides which names alias.
  // Do not publish restored files, or replace existing files, until every name and link passes.
  const probe = mkdtempSync(join(realOut, ".extract-"));
  try {
    for (const entry of [...dirEntries, ...manifest.entries.filter((e) => e.type !== "dir")]) {
      const path = join(probe, ...entry.original_relpath.split("/"));
      try {
        if (entry.type === "dir") mkdirSync(path);
        else if (entry.type === "symlink") symlinkSync(entry.target, path);
        else closeSync(openSync(path, "wx"));
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") throw error;
        throw errorFromKey(
          "invalid_argument",
          { name: "--to", detail: `output name aliases another entry: ${entry.original_relpath}` },
          2,
        );
      }
    }

    const mergedLinks = {
      get(/** @type {string} */ relPath) {
        for (const root of [probe, realOut]) {
          const full = join(root, ...relPath.split("/"));
          try {
            const st = lstatSync(full, { throwIfNoEntry: false });
            if (st) return st.isSymbolicLink() ? readlinkSync(full) : undefined;
          } catch (error) {
            if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOTDIR") throw error;
          }
        }
      },
    };
    for (const entry of manifest.entries) {
      if (entry.type === "symlink" && !isSafeInternalSymlinkInTree(entry.original_relpath, entry.target, mergedLinks)) {
        throw errorFromKey("path_escape", { path: `${entry.original_relpath} -> ${entry.target}` }, 2);
      }
    }
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }

  /**
   * Ensures every directory component under `realOut` exists as a real non-symlink directory.
   * @param {string} relDirPosix
   */
  const ensureSafeDir = (relDirPosix) => {
    if (!relDirPosix || relDirPosix === ".") return realOut;
    const parts = relDirPosix.split("/").filter(Boolean);
    let cur = realOut;
    for (const part of parts) {
      const parent = cur;
      cur = join(parent, part);
      let st = null;
      try {
        st = lstatSync(cur);
      } catch (err) {
        if (/** @type {{ code?: string }} */ (err)?.code !== "ENOENT") throw err;
      }
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory() || !readdirSync(parent).includes(part)) {
          throw errorFromKey("path_escape", { path: cur }, 2);
        }
        addOwnerAccess(cur, st);
      } else {
        mkdirSync(cur, { mode: 0o755 });
      }
    }
    return cur;
  };

  let dirsCount = 0;
  let filesCount = 0;
  let symlinksCount = 0;

  // 1. Directories first (shallow-to-deep, writable 0o755 during extraction; modes restored after descendants).
  for (const d of dirEntries) {
    ensureSafeDir(d.original_relpath);
    dirsCount += 1;
  }

  // 2. Files (strictly no symlink ancestors or leaf-following; atomic replacement on --force).
  for (const entry of manifest.entries) {
    if (entry.type !== "file") continue;
    const src = assertRealPathInside(realFiled, join(realFiled, ...entry.stored_relpath.split("/")));
    const parentRel = posix.dirname(entry.original_relpath);
    const parentDir = ensureSafeDir(parentRel === "." ? "" : parentRel);
    const dest = assertRealPathInside(realOut, join(parentDir, posix.basename(entry.original_relpath)), {
      rejectSymlinkLeaf: false,
    });
    let destStat = null;
    try {
      destStat = lstatSync(dest);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code !== "ENOENT") throw err;
    }
    if (destStat) {
      if (!force) {
        throw errorFromKey("extract_target_nonempty", { path: dest }, 2);
      }
      if (!destStat.isFile() || !readdirSync(parentDir).includes(posix.basename(entry.original_relpath))) {
        throw errorFromKey("path_escape", { path: dest }, 2);
      }
      const tmpDest = join(parentDir, `.extract-${basename(dest)}-${process.pid}-${randomBytes(6).toString("hex")}`);
      copyFileDurable(src, tmpDest, { mode: entry.mode & 0o777 });
      renameSync(tmpDest, dest);
      fsyncDir(parentDir);
    } else {
      copyFileDurable(src, dest, { mode: entry.mode & 0o777 });
    }
    const actualSha = sha256File(dest);
    if (actualSha !== entry.sha256 || (lstatSync(dest).mode & 0o7777) !== entry.mode) {
      throw errorFromKey(
        "run_verify_failed",
        { id: manifest.id, detail: `extracted content or mode mismatch for ${entry.original_relpath}` },
        1,
      );
    }
    filesCount += 1;
  }

  // 3. Internal relative symlinks (never follow existing symlinks).
  for (const entry of manifest.entries) {
    if (entry.type !== "symlink") continue;
    const parentRel = posix.dirname(entry.original_relpath);
    const parentDir = ensureSafeDir(parentRel === "." ? "" : parentRel);
    const dest = assertRealPathInside(realOut, join(parentDir, posix.basename(entry.original_relpath)), {
      rejectSymlinkLeaf: false,
    });
    let destStat = null;
    try {
      destStat = lstatSync(dest);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code !== "ENOENT") throw err;
    }
    if (destStat) {
      if (!force) {
        throw errorFromKey("extract_target_nonempty", { path: dest }, 2);
      }
      if (
        (!destStat.isFile() && !destStat.isSymbolicLink()) ||
        !readdirSync(parentDir).includes(posix.basename(entry.original_relpath))
      ) {
        throw errorFromKey("path_escape", { path: dest }, 2);
      }
      unlinkSync(dest);
    }
    symlinkSync(entry.target, dest);
    fsyncDir(parentDir);
    symlinksCount += 1;
  }

  // 4. Restore directory permissions deepest-to-shallowest after extracting all descendants.
  for (const d of [...dirEntries].reverse()) {
    if (typeof d.mode === "number") {
      const dest = assertRealPathInside(realOut, join(realOut, ...d.original_relpath.split("/")));
      chmodSync(dest, d.mode);
    }
  }

  return { files: filesCount, dirs: dirsCount, symlinks: symlinksCount };
}

/**
 * Inventories project run folders under the index lock. Planning and replay share the same duplicate rule.
 * @param {string} runsParentDir
 */
function inspectProjectRunFolders(runsParentDir) {
  /** @type {Map<string, ReturnType<typeof verifyCommittedRunTree>>} */
  const folders = new Map();
  if (!existsSync(runsParentDir)) return folders;
  const identities = new Set();
  const entries = readdirSync(runsParentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const runDir = join(runsParentDir, ent.name);
    if (!existsSync(join(runDir, MANIFEST_FILENAME))) continue;
    const verified = verifyCommittedRunTree(runDir, { bucketType: "assigned" });
    if (verified.ok) {
      const identity = JSON.stringify([verified.manifest.producer, verified.manifest.id]);
      if (identities.has(identity)) throw errorFromKey("target_conflict", { path: runDir }, 4);
      identities.add(identity);
    }
    folders.set(runDir, verified);
  }
  return folders;
}

/**
 * Plans the replacement index from verified run folders while the caller holds the index lock.
 * @param {string} runsParentDir
 */
export function planRunsIndexRebuild(runsParentDir) {
  const indexPath = join(runsParentDir, "runs-index.jsonl");
  /** @type {Map<string, Record<string, unknown>>} */
  const previous = new Map();
  for (const row of readJsonl(indexPath, { ignoreCorrupt: true })) {
    previous.set(JSON.stringify([row.producer, row.id]), row);
  }
  /** @type {Record<string, unknown>[]} */
  const rows = [];
  /** @type {string[]} */
  const skipped = [];

  for (const [runDir, verified] of inspectProjectRunFolders(runsParentDir)) {
    const name = basename(runDir);
    const manifestPath = join(runDir, MANIFEST_FILENAME);
    if (!verified.ok) {
      skipped.push(`${name}: ${verified.error}`);
      continue;
    }
    const m = verified.manifest;
    const priorRow = previous.get(JSON.stringify([m.producer, m.id]));
    const previousTime =
      priorRow?.stored_dir === runDir && priorRow.manifest_sha256 === verified.manifestSha256
        ? priorRow.filed_at
        : null;
    let runMeta = null;
    const runJsonEntry = m.entries.find((e) => e.type === "file" && e.original_relpath === "run.json");
    if (runJsonEntry && runJsonEntry.type === "file") {
      try {
        runMeta = JSON.parse(readFileSync(join(runDir, ...runJsonEntry.stored_relpath.split("/")), "utf8"));
      } catch {
        runMeta = null;
      }
    }
    rows.push({
      schema: RUN_INDEX_SCHEMA,
      producer: m.producer,
      id: m.id,
      state: typeof runMeta?.state === "string" ? runMeta.state : "unknown",
      normalized_dirname: name,
      stored_dir: runDir,
      manifest_sha256: verified.manifestSha256,
      entries_count: m.entries.length,
      started_at:
        typeof runMeta?.startedAt === "string"
          ? runMeta.startedAt
          : typeof runMeta?.started_at === "string"
            ? runMeta.started_at
            : null,
      ended_at:
        typeof runMeta?.endedAt === "string"
          ? runMeta.endedAt
          : typeof runMeta?.ended_at === "string"
            ? runMeta.ended_at
            : null,
      filed_at: typeof previousTime === "string" ? previousTime : lstatSync(manifestPath).mtime.toISOString(),
    });
  }

  const body = rows.map((row) => JSON.stringify(row)).join("\n");
  return { rendered: body ? `${body}\n` : "", result: { indexPath, count: rows.length, skipped } };
}

/**
 * Revalidates the exact rows of a journaled project index before accepting or publishing it.
 * @param {string} runsParentDir @param {Buffer} bytes
 */
export function verifyPlannedRunIndex(runsParentDir, bytes) {
  const conflict = () => errorFromKey("target_conflict", { path: join(runsParentDir, "runs-index.jsonl") }, 4);
  const folders = inspectProjectRunFolders(runsParentDir);
  const planned = new Set();
  for (const raw of bytes.toString("utf8").split("\n")) {
    if (!raw) continue;
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      throw conflict();
    }
    const name = row?.normalized_dirname;
    if (
      row?.schema !== RUN_INDEX_SCHEMA ||
      typeof name !== "string" ||
      !name ||
      name.startsWith(".") ||
      basename(name) !== name ||
      name.includes("\\") ||
      name.includes("\0") ||
      typeof row.producer !== "string" ||
      typeof row.id !== "string" ||
      typeof row.manifest_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(row.manifest_sha256)
    )
      throw conflict();
    const runDir = join(runsParentDir, name);
    if (row.stored_dir !== runDir || planned.has(runDir)) throw conflict();
    planned.add(runDir);
    const verified = folders.get(runDir);
    if (!verified?.ok) {
      throw errorFromKey(
        "run_verify_failed",
        { id: row.id, detail: verified?.error ?? `missing run folder: ${runDir}` },
        1,
      );
    }
    if (
      row.manifest_sha256 !== verified.manifestSha256 ||
      row.producer !== verified.manifest.producer ||
      row.id !== verified.manifest.id ||
      row.entries_count !== verified.manifest.entries.length
    )
      throw conflict();
  }
  for (const [runDir, verified] of folders) {
    if (verified.ok && !planned.has(runDir)) throw conflict();
  }
}
