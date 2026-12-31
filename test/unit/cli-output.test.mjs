// What a person sees from project and project-record: vault filters, control codes, closed pipes, option errors, help.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { dispatchRpcOp } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand, testSignal } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HOSTILE = "a\x1b]52;c;eA==\x07b\x7fc\u009bd\re\tf";
const VISIBLE = "a\\x1b]52;c;eA==\\x07b\\x7fc\\x9bd\\x0de\tf";

/** @param {import("node:test").TestContext} t */
function makeHome(t) {
  const root = tempDir("projects-cli-output-", t);
  const config = join(root, "settings.json");
  writeFileSync(config, JSON.stringify({ vaults: { main: { root: join(root, "vault") } } }));
  mkdirSync(join(root, "vault"));
  const env = { ...process.env, HOME: root, PROJECTS_CONFIG: config, PROJECTS_STATE_DIR: join(root, "state") };
  /** @param {string} command @param {string[]} args */
  const run = (command, args) => runCommand(join(REPO, "bin", command), args, { env, cwd: root });
  /** @param {string} command @param {string[]} args */
  const ok = async (command, args) => {
    const res = await run(command, args);
    assert.equal(res.status, 0, res.stderr);
    return res;
  };
  return { root, env, config, run, ok };
}

for (const args of [["check"], ["list"], ["ticket", "list"]])
  it(`project ${args.join(" ")} --vault with an unknown name fails like decision list`, async (t) => {
    const h = makeHome(t);
    const wanted = await h.run("project", ["decision", "list", "--vault", "nosuch"]);
    const got = await h.run("project", [...args, "--vault", "nosuch"]);
    assert.deepEqual([got.status, got.stdout, got.stderr], [2, "", wanted.stderr]);
    // The canonical host answers an SSH client the same way.
    const settings = loadSettings({ configPath: h.config, stateDir: join(h.root, "state") });
    await assert.rejects(
      async () => dispatchRpcOp(settings, args.join(".").replace(/^(check|list)$/, "project.$1"), { vault: "nosuch" }),
      { code: "invalid_settings" },
    );
  });

for (const command of ["show", "open", "path"])
  it(`project ${command} says that the vault is unknown, and not that the project is missing`, async (t) => {
    const h = makeHome(t);
    await h.ok("project", ["new", "sample", "--key", "sa"]);
    const wanted = await h.run("project", ["decision", "list", "--vault", "nosuch"]);
    const got = await h.run("project", [command, "sample", "--vault", "nosuch"]);
    assert.deepEqual([got.status, got.stdout, got.stderr], [2, "", wanted.stderr]);
  });

it("says that a claim with a status of its own does not hold the ticket", async (t) => {
  const h = makeHome(t);
  await h.ok("project", ["new", "sample", "--key", "sa"]);
  for (const title of ["One", "Two"]) await h.ok("project", ["ticket", "new", "sample", "--title", title]);
  assert.equal((await h.ok("project", ["ticket", "claim", "sa-1", "--status", "claimed"])).stderr, "");
  const own = await h.ok("project", ["ticket", "claim", "sa-2", "--status", "reading"]);
  assert.match(own.stdout, /Claimed sa-2 \(reading\)/);
  assert.match(own.stderr, /sa-2 .*reading.*someone else can claim it.*in-progress, in_progress or claimed/);
});

it("shows control codes from filed records in a visible form", async (t) => {
  const h = makeHome(t);
  await h.ok("project-record", ["error", `--title=${HOSTILE}`]);
  assert.ok((await h.ok("project-record", ["list"])).stdout.includes(VISIBLE));
  await h.ok("project", ["new", "sample", "--key", "sa"]);
  await h.ok("project", ["ticket", "new", "sample", `--title=${HOSTILE}`]);
  assert.ok((await h.ok("project", ["ticket", "list"])).stdout.includes("a\\x1b]52;c;eA==\\x07b"));
});

it("names each decision that a list leaves out, and says why", async (t) => {
  const h = makeHome(t);
  await h.ok("project", ["new", "sample"]);
  const record = join(h.root, "vault", "projects", "sample", "decisions", "2026-01-01-color.md");
  writeFileSync(record, "# Color\n\n## Owner's answer\n\n> Blue.\n");
  linkSync(record, join(h.root, "second-name.md"));
  const { stderr } = await h.ok("project", ["decision", "list"]);
  assert.match(stderr, /1 decision path .* could not be verified/);
  assert.match(stderr, /2026-01-01-color\.md: the file has 2 hard links/);
});

it("shows control codes in error messages in a visible form", async (t) => {
  const h = makeHome(t);
  for (const command of ["project", "project-record"]) {
    const res = await h.run(command, ["\x1b[2J"]);
    assert.equal(res.status, 2);
    assert.ok(res.stderr.includes("\\x1b[2J") && !res.stderr.includes("\x1b"), res.stderr);
  }
});

it("keeps JSON output byte for byte, and output without --json stays valid JSON", async (t) => {
  const h = makeHome(t);
  await h.ok("project", ["new", "sample", `--purpose=x\u009by`]);
  assert.ok((await h.ok("project", ["show", "sample", "--json"])).stdout.includes("x\u009by"));
  const shown = (await h.ok("project", ["show", "sample"])).stdout;
  assert.ok(!shown.includes("\u009b"), shown);
  assert.equal(JSON.parse(shown).purpose, "x\u009by");
});

for (const [command, args] of /** @type {const} */ ([
  ["project", ["check"]],
  ["project-record", ["list"]],
]))
  it(`${command} ${args[0]} ends quietly when the reader has closed the pipe`, async (t) => {
    const h = makeHome(t);
    const child = spawn(join(REPO, "bin", command), args, { env: h.env, cwd: h.root, signal: testSignal() });
    child.stdout.destroy();
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    const code = await new Promise((done) => child.on("close", done));
    assert.deepEqual([stderr, code], ["", 0]);
  });

it("says how to write a value that starts with a dash", async (t) => {
  const h = makeHome(t);
  const res = await h.run("project-record", ["error", "--title", "x", "--body", "- first step"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--body=value/);
});

it("reports an unknown option as unknown, not as a missing argument", async (t) => {
  const h = makeHome(t);
  for (const [command, args] of /** @type {const} */ ([
    ["project", ["--versions"]],
    ["project", ["list", "--version", "--json"]],
    ["project-record", ["--version"]],
    ["project-rpc", ["--version"]],
  ])) {
    const res = await h.run(command, [...args]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /--versions?: unknown option/);
  }
  assert.match((await h.run("project", ["--h"])).stderr, /--h: unknown option/);
});

it("prints the version in package.json, without reading any settings", async (t) => {
  const h = makeHome(t);
  const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const res = await runCommand(join(REPO, "bin", "project"), ["--version"], {
    env: { ...h.env, PROJECTS_CONFIG: "/nowhere/settings.json" },
    cwd: h.root,
  });
  assert.deepEqual([res.stdout, res.stderr, res.status], [`${version}\n`, "", 0]);
  assert.match((await h.ok("project", ["--help"])).stdout, /^ {2}--version$/m);
});

it("lists the working options in help", async (t) => {
  const h = makeHome(t);
  const lines = (await h.ok("project", ["--help"])).stdout.split("\n");
  const line = (/** @type {string[]} */ text, /** @type {string} */ start) =>
    text.find((l) => l.trim().startsWith(start)) ?? "";
  for (const option of ["--project-id", "--status"]) assert.ok(line(lines, "new ").includes(option), option);
  for (const option of ["--vault", "--body-file", "--related-decision"])
    assert.ok(line(lines, "ticket new ").includes(option), option);
  const records = (await h.ok("project-record", ["--help"])).stdout.split("\n");
  for (const command of ["error ", "carry "])
    for (const option of ["--id ", "--op-id "]) assert.ok(line(records, command).includes(option), command + option);
});

for (const args of [["--run-root", "other"], ["--run-root=other"], ["--own", "other"], ["--own=other"]])
  it(`script/test refuses ${args.join(" ")} from the caller, before it starts the test pool`, async (t) => {
    const h = makeHome(t);
    // A copy of script/test beside a stand-in pool, so that a missing refusal starts no real test run.
    mkdirSync(join(h.root, "script"));
    copyFileSync(join(REPO, "script", "test"), join(h.root, "script", "test"));
    writeFileSync(join(h.root, "script", "test-pool.mjs"), 'console.log("pool started");\n');
    const test = join(h.root, "script", "test");
    const res = await runCommand("/bin/sh", [test, "--fresh", ...args], { env: h.env, cwd: h.root });
    assert.deepEqual([res.status, res.stdout], [2, ""], res.stderr);
    assert.match(res.stderr, /^[^\n]*script\/test sets --run-root and --own itself[^\n]*\n$/);
  });

it("script/test passes its other options on to the test pool", async (t) => {
  const h = makeHome(t);
  mkdirSync(join(h.root, "script"));
  copyFileSync(join(REPO, "script", "test"), join(h.root, "script", "test"));
  writeFileSync(join(h.root, "script", "test-pool.mjs"), 'console.log(process.argv.slice(6).join(" "));\n');
  const res = await runCommand("/bin/sh", [join(h.root, "script", "test"), "--fresh", "--only", "unit"], {
    // script/test makes its run folder here, and the stand-in pool does not delete it.
    env: { ...h.env, TMPDIR: h.root },
    cwd: h.root,
  });
  assert.deepEqual([res.status, res.stdout], [0, "--fresh --only unit\n"], res.stderr);
});
