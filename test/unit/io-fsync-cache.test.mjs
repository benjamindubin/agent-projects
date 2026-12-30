import assert from "node:assert/strict";
import fs, { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  fsyncDirAncestors,
  mkdirDurable,
  resetSyncedDirCache,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../lib/io.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { sharedTempDirs } from "../helpers/temp.mjs";

const inFile = sharedTempDirs();

const IO_MODULE_URL = new URL("../../lib/io.mjs", import.meta.url).href;
/** Waits until a change that was just made is older than one step of any file system's clock. */
const settle = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);

function makeTempRoot() {
  return inFile("projects-fsync-cache-");
}

/**
 * Intercepts `fs.openSync` read-only directory opens (used by `fsyncDir`) and limits the filesystem device walk at
 * `dirname(realRoot)` so tests inspect deterministic chains under `root`.
 * @param {string} root
 * @param {() => void} fn
 * @returns {string[]}
 */
function recordSyncedDirs(root, fn) {
  const realRoot = fs.realpathSync(root);
  const realRootParent = dirname(realRoot);
  const origOpenSync = fs.openSync;
  const origLstatSync = fs.lstatSync;
  const realRootDev = origLstatSync(realRoot).dev;
  const realRootDevBig = origLstatSync(realRoot, { bigint: true }).dev;
  /** @type {string[]} */
  const synced = [];

  fs.openSync = /** @type {typeof fs.openSync} */ (
    (/** @type {any} */ p, /** @type {any} */ flags, ...rest) => {
      if (flags === "r" && typeof p === "string") synced.push(fs.realpathSync(p));
      return origOpenSync(p, flags, ...rest);
    }
  );
  /** @type {any} */ (fs).lstatSync = (/** @type {any} */ p, /** @type {any} */ opts) => {
    const st = origLstatSync(p, opts);
    if (st && typeof p === "string" && p === realRootParent) {
      const fakeDev = opts?.bigint ? realRootDevBig + 1n : realRootDev + 1;
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: fakeDev });
    }
    return st;
  };
  syncBuiltinESMExports();
  try {
    fn();
  } finally {
    fs.openSync = origOpenSync;
    /** @type {any} */ (fs).lstatSync = origLstatSync;
    syncBuiltinESMExports();
  }
  return synced;
}

describe("in-process unchanged ancestor fsync cache", () => {
  it("skips unchanged ancestors on repeat writes in the same process while still flushing leaf directories", () => {
    resetSyncedDirCache();
    const root = makeTempRoot();
    const nested = join(root, "a", "b", "c");
    mkdirSync(nested, { recursive: true });
    settle();
    const realRoot = fs.realpathSync(root);
    const realA = fs.realpathSync(join(root, "a"));
    const realB = fs.realpathSync(join(root, "a", "b"));
    const realC = fs.realpathSync(nested);

    const first = recordSyncedDirs(root, () => {
      mkdirDurable(nested, 0o755, join(root, "a"));
    });
    assert.deepEqual(first, [realC, realB, realA, realRoot]);

    const second = recordSyncedDirs(root, () => {
      mkdirDurable(nested, 0o755, join(root, "a"));
    });
    assert.deepEqual(second, []);

    // Atomic writes in the same directory skip ancestors but still flush the leaf directory after rename. The leaf is
    // settled and flushed before each write, so the one flush that follows is the one after the rename.
    const write1 = recordSyncedDirs(root, () => {
      writeJsonAtomic(join(nested, "one.json"), { n: 1 }, { syncRoot: join(root, "a") });
    });
    assert.deepEqual(write1, [realC]);

    settle();
    mkdirDurable(nested, 0o755, join(root, "a"));

    const write2 = recordSyncedDirs(root, () => {
      writeFileAtomic(join(nested, "two.txt"), "hello\n", { syncRoot: join(root, "a") });
    });
    assert.deepEqual(write2, [realC]);
  });

  it("flushes modified ancestors and replaced inodes while skipping unmodified higher parents", () => {
    resetSyncedDirCache();
    const root = makeTempRoot();
    const parent = join(root, "parent");
    const child = join(parent, "child");
    mkdirSync(child, { recursive: true });
    const realRoot = fs.realpathSync(root);
    settle();
    const realParent = fs.realpathSync(parent);
    const realChild = fs.realpathSync(child);

    recordSyncedDirs(root, () => {
      mkdirDurable(child);
    });

    // Mutate `parent` (add a sibling file); `parent` changes mtime/ctime while `root` stays unchanged.
    writeFileSync(join(parent, "sibling.txt"), "x");
    const afterMutation = recordSyncedDirs(root, () => {
      fsyncDirAncestors(child);
    });
    assert.ok(
      afterMutation.includes(realParent),
      `expected modified parent to flush: ${JSON.stringify(afterMutation)}`,
    );
    assert.equal(
      afterMutation.includes(realChild),
      false,
      `expected unchanged child to skip: ${JSON.stringify(afterMutation)}`,
    );
    assert.equal(
      afterMutation.includes(realRoot),
      false,
      `expected unchanged root to skip: ${JSON.stringify(afterMutation)}`,
    );

    // Replace `child` with a brand-new inode at the same path; it must miss the cache and flush.
    const moved = join(parent, "child-old");
    renameSync(child, moved);
    mkdirSync(child);
    const realNewChild = fs.realpathSync(child);
    const afterReplace = recordSyncedDirs(root, () => {
      fsyncDirAncestors(child);
    });
    assert.deepEqual(afterReplace, [realNewChild, realParent]);
  });

  it("flushes a folder that changes right after it was flushed, however coarse the file system's clock is", () => {
    const parent = join(makeTempRoot(), "parent");
    const child = join(parent, "child");
    mkdirSync(child, { recursive: true });
    const realParent = fs.realpathSync(parent);
    for (let i = 0; i < 20; i += 1) {
      fsyncDirAncestors(child);
      writeFileSync(join(parent, `${i}.txt`), "x");
      assert.ok(recordSyncedDirs(parent, () => fsyncDirAncestors(child)).includes(realParent), `change ${i}`);
    }
  });

  it("flushes the full pre-existing ancestor chain in a fresh process (cold crash retry)", async () => {
    resetSyncedDirCache();
    const root = makeTempRoot();
    const nested = join(root, "x", "y");
    mkdirSync(nested, { recursive: true });

    // Warm the current process cache.
    recordSyncedDirs(root, () => {
      mkdirDurable(nested);
    });

    // A separate cold Node process starts with an empty cache and must flush every ancestor up to the boundary.
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { dirname } from "node:path";
      import { mkdirDurable } from ${JSON.stringify(IO_MODULE_URL)};
      const root = ${JSON.stringify(root)};
      const nested = ${JSON.stringify(nested)};
      const realRoot = fs.realpathSync(root);
      const realRootParent = dirname(realRoot);
      const origOpen = fs.openSync;
      const origLstat = fs.lstatSync;
      const dev = origLstat(realRoot).dev;
      const devBig = origLstat(realRoot, { bigint: true }).dev;
      const synced = [];
      fs.openSync = (p, flags, ...rest) => {
        if (flags === "r" && typeof p === "string") synced.push(p);
        return origOpen(p, flags, ...rest);
      };
      fs.lstatSync = (p, opts) => {
        const st = origLstat(p, opts);
        if (st && typeof p === "string" && p === realRootParent) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: opts?.bigint ? devBig + 1n : dev + 1 });
        }
        return st;
      };
      syncBuiltinESMExports();
      mkdirDurable(nested);
      console.log(JSON.stringify(synced));
    `;
    const child = await runCommand(process.execPath, ["--input-type=module", "-e", script]);
    assert.equal(child.status, 0, child.stderr);
    const synced = JSON.parse(child.stdout.trim());
    assert.deepEqual(synced, [fs.realpathSync(nested), fs.realpathSync(join(root, "x")), fs.realpathSync(root)]);
  });

  it("never swallows a strict EACCES error after a prior best-effort walk stopped at a permission boundary", () => {
    resetSyncedDirCache();
    const root = makeTempRoot();
    const sealed = join(root, "sealed");
    const opRoot = join(sealed, "op-root");
    const nested = join(opRoot, "leaf");
    mkdirSync(nested, { recursive: true });
    chmodSync(sealed, 0o111);
    try {
      // Best-effort walk above opRoot stops cleanly at sealed (0o111).
      fsyncDirAncestors(nested, opRoot);
      // Strict walk (no stopAt) must still reach sealed and throw EACCES instead of hitting a best-effort cache entry.
      assert.throws(() => fsyncDirAncestors(nested), { code: "EACCES" });
    } finally {
      chmodSync(sealed, 0o755);
    }
  });
});
