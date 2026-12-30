// The one place where tests make temporary folders.
import { subscribe } from "node:diagnostics_channel";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { after } from "node:test";

/** The processes that this test file has started and that may still run. */
const started = /** @type {Set<import("node:child_process").ChildProcess>} */ (new Set());
subscribe("child_process", (message) => {
  started.add(/** @type {{ process: import("node:child_process").ChildProcess }} */ (message).process);
});

/** Folders whose removal waits for a process. */
const waiting = /** @type {Set<string>} */ (new Set());
// A process that the test file does not wait for never reports its end.
process.on("exit", () => {
  for (const dir of waiting) remove(dir);
});

/**
 * Makes a temporary folder and removes it when its scope ends, pass or fail.
 *
 * The scope is the test `t`. Without `t` it is whatever runs now: the test, or the describe block or file whose body
 * makes the call. Do not call it without `t` in a `before` or `beforeEach` hook: Node runs an `after` hook that is
 * registered there as soon as that hook returns. A folder that a whole file shares, and that a test makes, comes from
 * `sharedTempDirs`.
 *
 * @param {string} prefix the start of the folder's name, in the system's temporary folder, or an absolute path
 * @param {import("node:test").TestContext} [t]
 * @returns {string} the path as `mkdtempSync` returns it
 */
export function tempDir(prefix, t) {
  const dir = make(prefix);
  const hook = () => removeWhenIdle([dir]);
  if (t) t.after(hook);
  else after(hook);
  return dir;
}

/**
 * For folders that live until the describe block or file that calls this has ended, whichever test makes them.
 * @returns {(prefix: string) => string}
 */
export function sharedTempDirs() {
  const dirs = /** @type {string[]} */ ([]);
  after(() => removeWhenIdle(dirs.splice(0)));
  return (prefix) => {
    const dir = make(prefix);
    dirs.push(dir);
    return dir;
  };
}

/** @param {string} prefix */
function make(prefix) {
  return mkdtempSync(isAbsolute(prefix) ? prefix : join(tmpdir(), prefix));
}

/**
 * Removes the folders now, or once every process that was started has exited. It never holds up the hook that calls it:
 * a hook that runs later can be the one that stops the process.
 * @param {string[]} dirs
 */
function removeWhenIdle(dirs) {
  for (const child of started) {
    // No process id: the program never started.
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) started.delete(child);
  }
  let running = started.size;
  const done = () => {
    for (const dir of dirs) {
      waiting.delete(dir);
      remove(dir);
    }
  };
  if (running === 0) return done();
  for (const dir of dirs) waiting.add(dir);
  for (const child of started) {
    child.once("exit", () => {
      running -= 1;
      if (running === 0) done();
    });
  }
}

/** @param {string} dir */
function remove(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // The test closed a folder to writing or listing.
    openUp(dir);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Gives the owner full access to `path` and every folder in it. @param {string} path */
function openUp(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  chmodSync(path, stat.mode | 0o700);
  for (const name of readdirSync(path)) openUp(join(path, name));
}
