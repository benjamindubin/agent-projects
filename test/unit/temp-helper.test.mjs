import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const TESTS = fileURLToPath(new URL("..", import.meta.url));
const HELPER = join(TESTS, "helpers", "temp.mjs");

/**
 * The files under test/ that may make a temporary folder themselves. Those in shared/ are a copy that stays like its
 * original. systemone-client.test.mjs runs them, inside a folder of the helper.
 */
const ALLOWED = ["helpers/temp.mjs", "shared/systemone-client/index.mjs", "shared/systemone-client/server.mjs"];

it("leaves making temporary folders to test/helpers/temp.mjs", () => {
  const direct = /\bmkd?te(?:mp)\w*/;
  const found = readdirSync(TESTS, { recursive: true, encoding: "utf8" })
    .map((name) => relative(TESTS, resolve(TESTS, name)))
    .filter((name) => /\.(?:[cm]?js|sh)$/.test(name) && !ALLOWED.includes(name))
    .filter((name) => direct.test(readFileSync(join(TESTS, name), "utf8")));
  assert.deepEqual(found, []);
});

/**
 * Runs `body` as a test file of its own, with an empty folder as its temporary folder.
 * @param {import("node:test").TestContext} t @param {string} body
 */
async function runFile(t, body) {
  const root = tempDir("projects-temp-helper-", t);
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  const file = join(root, "inner.test.mjs");
  writeFileSync(
    file,
    `import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { sharedTempDirs, tempDir } from ${JSON.stringify(pathToFileURL(HELPER).href)};
${body}`,
  );
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, TMPDIR: tmp };
  delete env.NODE_TEST_CONTEXT;
  const res = await runCommand(process.execPath, ["--test", "--test-reporter=tap", file], { env });
  return { ...res, tmp, left: readdirSync(tmp) };
}

describe("tempDir", () => {
  it("removes a test's folder when the test ends, pass or fail", async (t) => {
    const res = await runFile(
      t,
      `let first;
it("passes", (t) => { first = tempDir("a-", t); });
it("fails", () => { tempDir("b-"); throw new Error("on purpose"); });
it("finds both gone", () => { if (existsSync(first)) throw new Error("still there"); });`,
    );
    assert.match(res.stdout, /# pass 2\n# fail 1\n/);
    assert.deepEqual(res.left, []);
  });

  it("keeps a shared folder until the last test of its block or file has ended", async (t) => {
    const res = await runFile(
      t,
      `const inFile = sharedTempDirs();
let block, file;
describe("block", () => {
  block = tempDir("block-");
  it("makes a folder for the file", () => { file = inFile("file-"); });
  it("still sees both", () => { if (!existsSync(block) || !existsSync(file)) throw new Error("gone"); });
});
it("sees the block's folder gone and the file's still there", () => {
  if (existsSync(block) || !existsSync(file)) throw new Error("wrong lifetime");
});`,
    );
    assert.match(res.stdout, /# pass 3\n# fail 0\n/);
    assert.deepEqual(res.left, []);
  });

  it("removes a folder that the test made read-only", async (t) => {
    const res = await runFile(
      t,
      `it("closes folders", () => {
  const dir = tempDir("closed-");
  mkdirSync(join(dir, "a", "b"), { recursive: true });
  writeFileSync(join(dir, "a", "b", "file"), "");
  chmodSync(join(dir, "a", "b"), 0o000);
  chmodSync(join(dir, "a"), 0o555);
  chmodSync(dir, 0o111);
});`,
    );
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.left, []);
  });

  it("removes a folder only after the processes that the test started have exited", async (t) => {
    // The process writes into the folder's parent whether the folder is still there when it is told to stop, which a
    // hook that is registered after the folder does.
    const res = await runFile(
      t,
      `it("leaves a process to a later hook", async (t) => {
  const dir = tempDir("busy-");
  const code = 'process.stdout.write("up"); process.stdin.resume().on("end", () => setTimeout(() => ' +
    'require("node:fs").writeFileSync(process.argv[2], String(require("node:fs").existsSync(process.argv[1]))), 100))';
  const child = spawn(process.execPath, ["-e", code, dir, join(process.env.TMPDIR, "seen")], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.stdin.end());
  await new Promise((done) => child.stdout.once("data", done));
});`,
    );
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.left, ["seen"]);
    assert.equal(readFileSync(join(res.tmp, "seen"), "utf8"), "true");
  });
});
