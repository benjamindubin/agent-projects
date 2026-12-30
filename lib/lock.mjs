// OS-released cross-process exclusive locking backed by node:sqlite DatabaseSync (BEGIN EXCLUSIVE).
// Locks are never unlinked or renamed. When a holding process exits or dies via SIGKILL, the OS kernel
// releases the lock immediately, eliminating stale-lock reaping races.
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertRealPathInside, sha256 } from "./io.mjs";

/**
 * Strict universal lock order across local and RPC flows:
 *   1: run-<producer>-<id>
 *   2: vault-write
 *   3: dec-<id> or review-<id>
 *   4: index-<sha16>
 * Never acquire a lower-numbered rank while holding a higher-numbered rank.
 */
const LOCK_RANK = {
  run: 1,
  vault: 2,
  decision: 3,
  review: 3,
  index: 4,
};

/** @typedef {{ stateDir: string, name: string, rank: number, held: boolean, parent: LockScope | undefined }} LockScope */
/** @type {AsyncLocalStorage<LockScope>} */
const lockScope = new AsyncLocalStorage();

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Checks whether an error indicates SQLite lock contention.
 * @param {unknown} err
 * @returns {boolean}
 */
function isBusyError(err) {
  const e = /** @type {{ errcode?: number, message?: string } | null} */ (err);
  return e?.errcode === 5 || e?.errcode === 6 || /locked|busy/i.test(String(e?.message ?? ""));
}

/**
 * Sanitizes a lock name component into lowercase ASCII/hyphen safe filename.
 * @param {string} name
 * @returns {string}
 */
function safeLockName(name) {
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
}

/**
 * Acquires an OS-released exclusive lock on `<stateDir>/locks/<fileName>.lock.sqlite`.
 * @param {string} stateDir
 * @param {keyof typeof LOCK_RANK} category
 * @param {string} name
 * @returns {Promise<() => void>}
 */
async function acquireLock(stateDir, category, name) {
  const rank = LOCK_RANK[category];
  let scope = lockScope.getStore();
  while (scope && !scope.held) scope = scope.parent;
  const currentMax = scope?.rank ?? 0;
  if (rank <= currentMax) {
    throw new Error(`Lock order violation: cannot acquire ${category} (rank ${rank}) while holding rank ${currentMax}`);
  }
  const locksDir = join(stateDir, "locks");
  const lockPath = join(locksDir, `${safeLockName(name)}.lock.sqlite`);
  assertRealPathInside(stateDir, lockPath);
  mkdirSync(locksDir, { recursive: true, mode: 0o700 });

  for (let attempt = 0; ; attempt += 1) {
    const db = new DatabaseSync(lockPath);
    try {
      db.exec("BEGIN EXCLUSIVE");
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error during teardown.
        }
        try {
          db.close();
        } catch {
          // Ignore close error during teardown.
        }
      };
    } catch (err) {
      try {
        db.close();
      } catch {
        // Ignore close error.
      }
      if (!isBusyError(err)) throw err;
      const jitter = Math.floor(Math.random() * 25);
      const backoff = Math.min(20 + attempt * 10 + jitter, 150);
      await sleep(backoff);
    }
  }
}

/**
 * Runs `fn` while holding an OS-released exclusive lock.
 * @template T
 * @param {string} stateDir
 * @param {keyof typeof LOCK_RANK} category
 * @param {string} name
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function withLock(stateDir, category, name, fn) {
  const release = await acquireLock(stateDir, category, name);
  const scope = { stateDir, name, rank: LOCK_RANK[category], held: true, parent: lockScope.getStore() };
  try {
    return await lockScope.run(scope, fn);
  } finally {
    scope.held = false;
    release();
  }
}

/**
 * Whether the calling code runs inside `withLock` for this lock.
 * @param {string} stateDir
 * @param {string} name
 * @returns {boolean}
 */
export function holdsLock(stateDir, name) {
  for (let scope = lockScope.getStore(); scope; scope = scope.parent) {
    if (scope.held && scope.name === name && scope.stateDir === stateDir) return true;
  }
  return false;
}

/**
 * Helper to compute the per-destination index lock name.
 * @param {string} destParent
 * @returns {string}
 */
export function indexLockName(destParent) {
  return `index-${sha256(destParent).slice(0, 16)}`;
}

/**
 * Helper to compute the origin-side per-run lock name.
 * @param {string} producer
 * @param {string} id
 * @returns {string}
 */
export function runLockName(producer, id) {
  return `run-${safeLockName(producer)}-${safeLockName(id)}`;
}

/**
 * Helper to compute the canonical per-decision lock name.
 * @param {string} id
 * @returns {string}
 */
export function decisionLockName(id) {
  return `dec-${safeLockName(id)}`;
}

/**
 * Helper to compute the canonical per-review lock name.
 * @param {string} id
 * @returns {string}
 */
export function reviewLockName(id) {
  return `review-${safeLockName(id)}`;
}
