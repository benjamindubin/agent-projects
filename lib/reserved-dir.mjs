// Validation and private staging for reserved project directories (such as work/) with inherited deny ACLs.
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fsyncDir, mkdirDurable } from "./io.mjs";
import { errorFromKey } from "./messages.mjs";

const SAFE_USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

// Canonical permission tokens displayed by `/bin/ls -lde` on macOS directories and regular files.
const CANONICAL_DIR_DENY_RIGHTS = [
  "list",
  "add_file",
  "search",
  "delete",
  "add_subdirectory",
  "delete_child",
  "readattr",
  "writeattr",
  "readextattr",
  "writeextattr",
  "readsecurity",
  "writesecurity",
  "chown",
  "file_inherit",
  "directory_inherit",
];
const CANONICAL_FILE_DENY_RIGHTS = [
  "read",
  "write",
  "execute",
  "delete",
  "append",
  "readattr",
  "writeattr",
  "readextattr",
  "writeextattr",
  "readsecurity",
  "writesecurity",
  "chown",
];
const DIR_DENY_PERMS = CANONICAL_DIR_DENY_RIGHTS.join(",");
const FILE_DENY_PERMS = CANONICAL_FILE_DENY_RIGHTS.join(",");
const DIR_DENY_RIGHT_SET = new Set(CANONICAL_DIR_DENY_RIGHTS);
const FILE_DENY_RIGHT_SET = new Set(CANONICAL_FILE_DENY_RIGHTS);

/**
 * Validates `reservedDirDenyUsers` from `projects.settings.v1`.
 * Returns a deduplicated list preserving first-seen order.
 * @param {unknown} raw
 * @param {string} configPath
 * @returns {string[]}
 */
export function validateReservedDirDenyUsers(raw, configPath) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw errorFromKey(
      "invalid_settings",
      { path: configPath, detail: "reservedDirDenyUsers must be an array of user names" },
      2,
    );
  }
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string" || !SAFE_USER_RE.test(item)) {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: "reservedDirDenyUsers entries must be valid user names" },
        2,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * @typedef {object} ParsedAce
 * @property {number} index
 * @property {string} principal
 * @property {boolean} inherited
 * @property {"allow" | "deny"} action
 * @property {Set<string>} rights
 */

/**
 * Parses one indexed ACE line from `/bin/ls -lde -q --` into structured tokens, or returns `null` if malformed.
 * @param {string} line
 * @returns {ParsedAce | null}
 */
function parseAceLine(line) {
  const match = /^\s*(\d+):\s+(.+?)\s+(?:(inherited)\s+)?(allow|deny)\s+(.+)$/.exec(line);
  if (!match?.[1] || !match[2] || !match[4] || !match[5]) return null;
  const index = Number(match[1]);
  if (!Number.isSafeInteger(index) || index < 0) return null;
  return {
    index,
    principal: match[2],
    inherited: match[3] === "inherited",
    action: /** @type {"allow" | "deny"} */ (match[4]),
    rights: new Set(
      match[5]
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  };
}

/**
 * Reads and strictly validates macOS ACL entries from `/bin/ls -lde -q -- <targetPath>`.
 * Fails closed on any unparsable trailing line, gap, or duplicate in the printed 0..N-1 indices.
 * @param {string} targetPath
 * @param {((path: string) => string) | undefined} [readAclOutput]
 * @returns {ParsedAce[]}
 */
function readExistingAces(targetPath, readAclOutput) {
  const raw = readAclOutput
    ? readAclOutput(targetPath)
    : execFileSync("/bin/ls", ["-lde", "-q", "--", targetPath], { encoding: "utf8" });
  const normalized = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const lines = normalized.length > 0 ? normalized.split("\n") : [];
  if (lines.length === 0 || !lines[0]) {
    throw errorFromKey(
      "reserved_dir_acl_invalid_listing",
      { path: targetPath, detail: "missing directory listing header" },
      1,
    );
  }
  /** @type {ParsedAce[]} */
  const aces = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const expectedIndex = i - 1;
    const ace = parseAceLine(line);
    if (!ace) {
      throw errorFromKey(
        "reserved_dir_acl_invalid_listing",
        { path: targetPath, detail: `unrecognized ACL line at entry ${expectedIndex}` },
        1,
      );
    }
    if (ace.index !== expectedIndex) {
      throw errorFromKey(
        "reserved_dir_acl_invalid_listing",
        { path: targetPath, detail: `expected ACL index ${expectedIndex}, got ${ace.index}` },
        1,
      );
    }
    aces.push(ace);
  }
  return aces;
}

/**
 * Resolves a macOS user account name (primary name or alias) to its system UID string, or `null` if unknown.
 * @param {string} user
 * @returns {string | null}
 */
function resolveSystemUserId(user) {
  if (!SAFE_USER_RE.test(user)) return null;
  try {
    const uid = execFileSync("/usr/bin/id", ["-u", "--", user], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return /^\d+$/.test(uid) ? uid : null;
  } catch {
    return null;
  }
}

/**
 * Wraps a user identity resolver in a per-operation cache.
 * @param {(user: string) => string | null} resolveUserIdentity
 * @returns {(user: string) => string | null}
 */
function createUserIdLookup(resolveUserIdentity) {
  /** @type {Map<string, string | null>} */
  const cache = new Map();
  return (user) => {
    if (cache.has(user)) return cache.get(user) ?? null;
    const raw = resolveUserIdentity(user);
    const uid = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
    cache.set(user, uid);
    return uid;
  };
}

/**
 * Checks whether two parsed ACEs match on principal, action, inherited flag, and exact rights set.
 * @param {Pick<ParsedAce, "principal" | "inherited" | "action" | "rights"> | null | undefined} ace
 * @param {Pick<ParsedAce, "principal" | "inherited" | "action" | "rights">} expected
 * @returns {boolean}
 */
function aceEquals(ace, expected) {
  if (!ace) return false;
  if (ace.principal !== expected.principal) return false;
  if (ace.action !== expected.action) return false;
  if (ace.inherited !== expected.inherited) return false;
  if (ace.rights.size !== expected.rights.size) return false;
  for (const right of expected.rights) {
    if (!ace.rights.has(right)) return false;
  }
  return true;
}

/**
 * Checks whether a parsed `ls` ACE matches a canonical user deny entry by resolved account identity (UID)
 * rather than name spelling, failing closed when either side does not resolve or is not a `user:` principal.
 * @param {ParsedAce | null | undefined} ace
 * @param {{ uid: string | null, inherited: boolean, action: "deny", rights: Set<string> }} expected
 * @param {(user: string) => string | null} lookupUserId
 * @returns {boolean}
 */
function aceMatchesCanonical(ace, expected, lookupUserId) {
  if (!ace || expected.uid === null) return false;
  if (!ace.principal.startsWith("user:")) return false;
  const aceUid = lookupUserId(ace.principal.slice("user:".length));
  if (aceUid === null || aceUid !== expected.uid) return false;
  if (ace.action !== expected.action) return false;
  if (ace.inherited !== expected.inherited) return false;
  if (ace.rights.size !== expected.rights.size) return false;
  for (const right of expected.rights) {
    if (!ace.rights.has(right)) return false;
  }
  return true;
}

/**
 * Formats an error thrown by `/bin/chmod` into a `reserved_dir_acl_failed` error.
 * @param {unknown} err
 * @param {string} targetPath
 * @param {string} user
 */
function chmodAclError(err, targetPath, user) {
  const stderr =
    err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string"
      ? err.stderr.trim()
      : err instanceof Error
        ? err.message
        : String(err);
  return errorFromKey("reserved_dir_acl_failed", { path: targetPath, user, detail: stderr || "chmod failed" }, 1);
}

/**
 * The entries that a file or folder gets, in order. Two names of one account count once.
 * @param {readonly string[]} users
 * @param {boolean} isDir
 * @param {(user: string) => string | null} lookupUserId
 */
function canonicalDenyEntries(users, isDir, lookupUserId) {
  const rights = isDir ? DIR_DENY_RIGHT_SET : FILE_DENY_RIGHT_SET;
  /** @type {Set<string>} */
  const seenUids = new Set();
  /** @type {{ user: string, principal: string, uid: string | null, inherited: false, action: "deny", rights: Set<string> }[]} */
  const canonical = [];
  for (const user of users) {
    const uid = lookupUserId(user);
    if (uid !== null) {
      if (seenUids.has(uid)) continue;
      seenUids.add(uid);
    }
    canonical.push({ user, principal: `user:${user}`, uid, inherited: false, action: "deny", rights });
  }
  return canonical;
}

/**
 * Puts one deny entry in front of the entries that `paths` have. All paths are folders, or all are files.
 * @param {string[]} paths
 * @param {string} user
 * @param {boolean} isDir
 */
function prependDenyEntry(paths, user, isDir) {
  const entry = `user:${user} deny ${isDir ? DIR_DENY_PERMS : FILE_DENY_PERMS}`;
  try {
    execFileSync("/bin/chmod", ["+a#", "0", entry, ...paths], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    throw chmodAclError(err, paths.length === 1 ? String(paths[0]) : dirname(String(paths[0])), user);
  }
}

/**
 * Ensures the first N ACL entries on `targetPath` equal the canonical direct deny entries for `users`
 * (one entry per listed user, applying directly to the object with exact rights and never `only_inherit`).
 * Leaves the object untouched when its first N ACEs already match exactly; otherwise prepends the canonical
 * entries at index 0 and removes any older copies of those canonical entries further down the ACL using
 * validated printed indices from highest index down, re-reading and re-validating after each delete.
 * @param {string} targetPath
 * @param {readonly string[]} users
 * @param {{ isDir: boolean, checkExisting?: boolean, readAclOutput?: (path: string) => string, resolveUserIdentity?: (user: string) => string | null, lookupUserId?: (user: string) => string | null }} opts
 * @returns {boolean} false when the entries were there already
 */
function applyDenyAclEntry(targetPath, users, opts) {
  if (users.length === 0) return false;
  if (process.platform !== "darwin") {
    throw errorFromKey("reserved_dir_acl_unsupported", { platform: process.platform }, 1);
  }
  const lookupUserId = opts.lookupUserId ?? createUserIdLookup(opts.resolveUserIdentity ?? resolveSystemUserId);
  const canonical = canonicalDenyEntries(users, opts.isDir, lookupUserId);

  if (opts.checkExisting) {
    const existing = readExistingAces(targetPath, opts.readAclOutput);
    if (
      existing.length >= canonical.length &&
      canonical.every((exp, i) => aceMatchesCanonical(existing[i], exp, lookupUserId))
    ) {
      return false;
    }
  }

  for (let i = canonical.length - 1; i >= 0; i -= 1) {
    const entry = canonical[i];
    if (entry) prependDenyEntry([targetPath], entry.user, opts.isDir);
  }

  if (opts.checkExisting) {
    let current = readExistingAces(targetPath, opts.readAclOutput);
    if (
      current.length < canonical.length ||
      !canonical.every((exp, i) => aceMatchesCanonical(current[i], exp, lookupUserId))
    ) {
      throw errorFromKey(
        "reserved_dir_acl_invalid_listing",
        { path: targetPath, detail: "leading canonical ACL entries did not match after update" },
        1,
      );
    }
    /** @type {{ index: number, user: string }[]} */
    const targets = [];
    for (const ace of current) {
      if (ace.index < canonical.length) continue;
      const duplicate = canonical.find((exp) => aceMatchesCanonical(ace, exp, lookupUserId));
      if (duplicate) targets.push({ index: ace.index, user: duplicate.user });
    }
    targets.sort((a, b) => b.index - a.index);

    for (const target of targets) {
      const slot = current[target.index];
      const expectedDup = canonical.find((exp) => exp.user === target.user);
      if (
        !slot ||
        slot.index !== target.index ||
        !expectedDup ||
        !aceMatchesCanonical(slot, expectedDup, lookupUserId)
      ) {
        throw errorFromKey(
          "reserved_dir_acl_invalid_listing",
          { path: targetPath, detail: `ACL entry ${target.index} changed before duplicate cleanup` },
          1,
        );
      }
      const expectedAfter = current.filter((ace) => ace.index !== target.index);
      try {
        execFileSync("/bin/chmod", ["-a#", String(target.index), targetPath], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        throw chmodAclError(err, targetPath, target.user);
      }
      const after = readExistingAces(targetPath, opts.readAclOutput);
      if (after.length !== expectedAfter.length || !expectedAfter.every((exp, i) => aceEquals(after[i], exp))) {
        throw errorFromKey(
          "reserved_dir_acl_invalid_listing",
          { path: targetPath, detail: "ACL changed unexpectedly during duplicate cleanup" },
          1,
        );
      }
      current = after;
    }
  }
  return true;
}

/**
 * Applies entry-0 inherited deny ACLs across `rootDir` and every existing non-symlink descendant.
 * No-op when `settings.reservedDirDenyUsers` is empty.
 * @param {string} rootDir
 * @param {{ reservedDirDenyUsers?: readonly string[] }} settings
 * @param {{ checkExisting?: boolean, readAclOutput?: (path: string) => string, resolveUserIdentity?: (user: string) => string | null }} [opts]
 */
export function applyReservedDirDenyAclTree(rootDir, settings, opts = {}) {
  const users = settings.reservedDirDenyUsers ?? [];
  if (users.length === 0) return;
  const lookupUserId = createUserIdLookup(opts.resolveUserIdentity ?? resolveSystemUserId);
  /** @param {string} cur */
  const walk = (cur) => {
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      applyDenyAclEntry(cur, users, {
        isDir: true,
        checkExisting: opts.checkExisting,
        readAclOutput: opts.readAclOutput,
        lookupUserId,
      });
      for (const name of readdirSync(cur).sort()) {
        walk(join(cur, name));
      }
    } else if (st.isFile()) {
      applyDenyAclEntry(cur, users, {
        isDir: false,
        checkExisting: opts.checkExisting,
        readAclOutput: opts.readAclOutput,
        lookupUserId,
      });
    }
  };
  walk(rootDir);
}

/**
 * Gives a run folder and everything in it the deny entries. `/bin/chmod` takes many paths at a time, because starting it
 * for each file takes minutes in a large run. The folder itself comes last, so its own entries show that the rest has them.
 * @param {string} runDir
 * @param {{ reservedDirDenyUsers: readonly string[] }} settings
 * @returns {boolean} false when nothing was missing
 */
export function ensureRunDenyAcl(runDir, settings) {
  if (settings.reservedDirDenyUsers.length === 0) return false;
  if (process.platform !== "darwin") {
    throw errorFromKey("reserved_dir_acl_unsupported", { platform: process.platform }, 1);
  }
  const lookupUserId = createUserIdLookup(resolveSystemUserId);
  const canonical = canonicalDenyEntries(settings.reservedDirDenyUsers, true, lookupUserId);
  const existing = readExistingAces(runDir);
  if (canonical.every((entry, i) => aceMatchesCanonical(existing[i], entry, lookupUserId))) return false;

  const paths = { files: /** @type {string[]} */ ([]), dirs: /** @type {string[]} */ ([]) };
  const collect = (/** @type {string} */ dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) collect(join(dir, entry.name));
      else if (entry.isFile()) paths.files.push(join(dir, entry.name));
    }
    paths.dirs.push(dir);
  };
  collect(runDir);
  for (const { user } of [...canonical].reverse()) {
    for (const batch of argumentBatches(paths.files)) prependDenyEntry(batch, user, false);
    for (const batch of argumentBatches(paths.dirs)) prependDenyEntry(batch, user, true);
  }
  return true;
}

/** Splits paths into groups that fit on one command line, which macOS ends at 1 MiB. @param {string[]} paths */
function argumentBatches(paths) {
  /** @type {string[][]} */
  const batches = [];
  let bytes = Number.POSITIVE_INFINITY;
  for (const path of paths) {
    const size = Buffer.byteLength(path) + 16;
    if (bytes + size > 256 * 1024) {
      batches.push([]);
      bytes = 0;
    }
    batches.at(-1)?.push(path);
    bytes += size;
  }
  return batches;
}

/**
 * Ensures `targetDir` exists with mode `0700` and entry-0 inherited deny ACLs for every user in
 * `settings.reservedDirDenyUsers`.
 *
 * When `targetDir` does not exist yet, stages it at mode `0700` inside `<stateDir>/staging/` (outside
 * any readable vault tree), verifies that staging and `dirname(targetDir)` share a filesystem device,
 * applies the entry-0 inherited deny ACLs, fsyncs, and atomically `rename()`s it into place.
 *
 * No-op when `settings.reservedDirDenyUsers` is empty.
 * @param {string} targetDir
 * @param {{ stateDir: string, reservedDirDenyUsers?: readonly string[] }} settings
 * @param {{ getDeviceId?: (path: string) => number, readAclOutput?: (path: string) => string, resolveUserIdentity?: (user: string) => string | null }} [opts]
 */
export function ensurePrivateReservedDir(targetDir, settings, opts = {}) {
  const users = settings.reservedDirDenyUsers ?? [];
  if (users.length === 0) return;
  if (process.platform !== "darwin") {
    throw errorFromKey("reserved_dir_acl_unsupported", { platform: process.platform }, 1);
  }

  const existing = lstatSync(targetDir, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) {
      throw errorFromKey("path_escape", { path: targetDir }, 2);
    }
    chmodSync(targetDir, 0o700);
    const check = {
      checkExisting: true,
      readAclOutput: opts.readAclOutput,
      resolveUserIdentity: createUserIdLookup(opts.resolveUserIdentity ?? resolveSystemUserId),
    };
    // The folder's own entry closes everything below it, and what a filing adds has its entries before it moves in. So
    // the contents need a look only when the folder had no entry yet: reading each one starts a program, which takes
    // minutes in a folder with many runs.
    if (applyDenyAclEntry(targetDir, users, { ...check, isDir: true })) {
      for (const name of readdirSync(targetDir).sort())
        applyReservedDirDenyAclTree(join(targetDir, name), settings, check);
    }
    fsyncDir(targetDir);
    return;
  }

  const targetParent = dirname(targetDir);
  const stagingRoot = join(settings.stateDir, "staging");
  mkdirDurable(stagingRoot, 0o700, settings.stateDir);
  const getDeviceId = opts.getDeviceId ?? ((/** @type {string} */ p) => lstatSync(p).dev);
  if (getDeviceId(stagingRoot) !== getDeviceId(targetParent)) {
    throw errorFromKey("reserved_dir_cross_device", { path: targetDir, stagingDir: stagingRoot }, 1);
  }

  const stageDir = mkdtempSync(join(stagingRoot, ".work-stage-"));
  let published = false;
  try {
    chmodSync(stageDir, 0o700);
    applyDenyAclEntry(stageDir, users, {
      isDir: true,
      checkExisting: false,
      resolveUserIdentity: opts.resolveUserIdentity,
    });
    fsyncDir(stageDir);
    try {
      renameSync(stageDir, targetDir);
      published = true;
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code === "EXDEV") {
        throw errorFromKey("reserved_dir_cross_device", { path: targetDir, stagingDir: stagingRoot }, 1);
      }
      throw err;
    }
    fsyncDir(targetParent);
    fsyncDir(stagingRoot);
  } finally {
    if (!published) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors to preserve original failure.
      }
    }
  }
}
