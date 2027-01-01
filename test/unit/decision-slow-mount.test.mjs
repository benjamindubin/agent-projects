// The decision reader on a folder where each opened file costs a trip over a network: what it opens, and how many files
// it looks at or reads at once. Python's audit events say what the helper opens, and a stand-in for its thread pool says
// how many files it asked for before it waited for one.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const HELPER = fileURLToPath(new URL("../../lib/decision-fs-helper.py", import.meta.url));
const CLOSED = "2026-04-10-b.md";
const NAMES = ["2026-04-10-a.md", CLOSED, "2026-04-10-c.md", "2026-04-10-d.md"];

function makeVault() {
  const vaultRoot = realpathSync(tempDir("projects-slow-mount-"));
  const decisions = join(vaultRoot, "projects", "alpha", "decisions");
  mkdirSync(decisions, { recursive: true });
  for (const name of NAMES) writeFileSync(join(decisions, name), `# ${name}\n`);
  return { vaultRoot, decisions };
}

const scanOf = (/** @type {string} */ vaultRoot, readConcurrency = 32) => ({
  vaultName: "main",
  vaultRoot,
  projectsDir: "projects",
  archiveDir: "archive",
  readConcurrency,
});

const SAY_OPENS = `
def audit(event, args):
    if event == "open" and str(args[0]).endswith(".md"): sys.stderr.write(f"opened {args[0]}\\n")
sys.addaudithook(audit)`;

// Does a piece of work only when its result is asked for, and says then how many pieces were waiting. No thread runs, so
// the answer is the same each time.
const LAZY_POOL = `
import concurrent.futures
class LazyPool:
    def __init__(self, workers):
        self.workers, self.waiting = workers, 0
    def __enter__(self): return self
    def __exit__(self, *_): pass
    def shutdown(self): pass
    def submit(self, work, *args):
        self.waiting += 1
        pool = self
        class Piece:
            def result(self):
                sys.stderr.write(f"{pool.workers} workers, {pool.waiting} waiting\\n")
                pool.waiting -= 1
                return work(*args)
        return Piece()
    def map(self, work, *lists):
        pieces = [self.submit(work, *args) for args in zip(*lists)]
        return (piece.result() for piece in pieces)
concurrent.futures.ThreadPoolExecutor = LazyPool`;

// Each look at a file, and each open of one, waits until another has begun too. Work that runs one after the other never
// gets on, and the time limit that every test has ends it.
const IN_PAIRS = `
import os, threading
both = threading.Barrier(2)
access = os.access
def paired(*args, **kinds):
    both.wait()
    return access(*args, **kinds)
os.access = paired
def audit(event, args):
    if event == "open" and str(args[0]).endswith(".md"): both.wait()
sys.addaudithook(audit)`;

/** Runs the helper after `first`, Python lines that see what it does. */
async function run(/** @type {string} */ mode, /** @type {object} */ payload, first = "") {
  const wrapper = `
import runpy, sys
${first}
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;
  const ran = await runCommand("python3", ["-I", "-c", wrapper, HELPER, mode], { input: JSON.stringify(payload) });
  return {
    lines: ran.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    said: ran.stderr.split("\n").filter(Boolean),
  };
}

it("a scan opens no decision file it may read, because the folder's entry already says what it needs", async () => {
  const { vaultRoot } = makeVault();
  const { lines, said } = await run("scan", scanOf(vaultRoot), SAY_OPENS);
  assert.deepEqual(
    lines[0].verified.map((/** @type {any} */ leaf) => leaf.filename),
    NAMES,
  );
  assert.deepEqual(said, []);
});

it("a scan does not verify a file this account may not read, and says why", {
  skip: process.getuid?.() === 0 && "root may read every file",
}, async () => {
  const { vaultRoot, decisions } = makeVault();
  chmodSync(join(decisions, CLOSED), 0o000);
  const [scan] = (await run("scan", scanOf(vaultRoot))).lines;
  assert.deepEqual(
    scan.verified.map((/** @type {any} */ leaf) => leaf.filename),
    NAMES.filter((name) => name !== CLOSED),
  );
  assert.equal(scan.unverifiedKeys.length, 1);
  assert.deepEqual(
    scan.scanErrors.map((/** @type {any} */ error) => [error.path, error.code]),
    [[join(decisions, CLOSED), "EACCES"]],
  );
});

it("a stream of files gives them in the order asked", async () => {
  const { vaultRoot } = makeVault();
  const items = NAMES.toReversed().map((filename) => ({ zoneDir: "projects", projectSlug: "alpha", filename }));
  const { lines, said } = await run("read-stream", { vaultRoot, items, readConcurrency: 3 });
  assert.deepEqual(said, []);
  assert.deepEqual(
    lines.map((line) => line.result?.content ?? line.type),
    [...NAMES.toReversed().map((name) => `# ${name}\n`), "done"],
  );
});

it("the scan and the stream really work on several files at the same time", async () => {
  const { vaultRoot } = makeVault();
  const items = NAMES.map((filename) => ({ zoneDir: "projects", projectSlug: "alpha", filename }));
  const scan = await run("scan", scanOf(vaultRoot, 2), IN_PAIRS);
  assert.equal(scan.lines[0].verified.length, NAMES.length);
  const stream = await run("read-stream", { vaultRoot, items, readConcurrency: 2 }, IN_PAIRS);
  assert.equal(stream.lines.length, NAMES.length + 1);
});

it("the scan and the stream take as many files at once as they are told", async () => {
  const { vaultRoot } = makeVault();
  const items = NAMES.map((filename) => ({ zoneDir: "projects", projectSlug: "alpha", filename }));
  for (const [readConcurrency, waiting] of [
    [3, [3, 3, 2, 1]],
    [1, [1, 1, 1, 1]],
  ]) {
    const stream = await run("read-stream", { vaultRoot, items, readConcurrency }, LAZY_POOL);
    assert.deepEqual(
      stream.said,
      /** @type {number[]} */ (waiting).map((count) => `${readConcurrency} workers, ${count} waiting`),
    );
    assert.equal(stream.lines.length, NAMES.length + 1);
  }
  // A scan keeps only the names, so it asks for all of a folder, and its workers bound how many are looked at.
  const scan = await run("scan", scanOf(vaultRoot, 3), LAZY_POOL);
  assert.deepEqual(
    scan.said,
    [4, 3, 2, 1].map((count) => `3 workers, ${count} waiting`),
  );
  assert.equal(scan.lines[0].verified.length, NAMES.length);
});
