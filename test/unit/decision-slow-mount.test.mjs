// The decision reader on a folder where each opened file costs a trip over a network: what it opens, and how many files
// it reads at once. Python's audit events say what the helper opens.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "../helpers/temp.mjs";

const HELPER = fileURLToPath(new URL("../../lib/decision-fs-helper.py", import.meta.url));
const NAMES = ["2026-04-10-a.md", "2026-04-10-b.md", "2026-04-10-c.md", "2026-04-10-d.md"];

function makeVault() {
  const vaultRoot = realpathSync(tempDir("projects-slow-mount-"));
  const decisions = join(vaultRoot, "projects", "alpha", "decisions");
  mkdirSync(decisions, { recursive: true });
  for (const name of NAMES) writeFileSync(join(decisions, name), `# ${name}\n`);
  return vaultRoot;
}

/** Runs the helper with `hook`, Python lines that get the path of each decision file it opens. */
function run(/** @type {string} */ mode, /** @type {object} */ payload, /** @type {string} */ hook) {
  const wrapper = `
import runpy, sys, threading
both = threading.Barrier(2)
def on_open(path):
${hook}
def audit(event, args):
    if event == "open" and str(args[0]).endswith(".md"): on_open(args[0])
sys.addaudithook(audit)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;
  const ran = spawnSync("python3", ["-I", "-c", wrapper, HELPER, mode], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  return {
    lines: ran.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    stderr: ran.stderr,
  };
}

it("a scan opens no decision file, because the folder's entry already says what it needs", () => {
  const vaultRoot = makeVault();
  const { lines, stderr } = run(
    "scan",
    { vaultName: "main", vaultRoot, projectsDir: "projects", archiveDir: "archive" },
    `    sys.stderr.write(f"opened {path}\\n")`,
  );
  assert.deepEqual(
    lines[0].verified.map((/** @type {any} */ leaf) => leaf.filename),
    NAMES,
  );
  assert.equal(stderr, "");
});

it("a stream of files reads several at once and gives them in the order asked", () => {
  const vaultRoot = makeVault();
  const items = NAMES.map((filename) => ({ zoneDir: "projects", projectSlug: "alpha", filename }));
  // Each file waits until another is being opened too. Read one by one, the first would wait alone and fail.
  const { lines, stderr } = run("read-stream", { vaultRoot, items }, "    both.wait(timeout=5)");
  assert.equal(stderr, "");
  assert.deepEqual(
    lines.map((line) => line.result?.content ?? line.type),
    [...NAMES.map((name) => `# ${name}\n`), "done"],
  );
});
