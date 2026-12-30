// script/setup and the entry it writes for agent-toolshed, a program that reads such files from the XDG data folder.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE = join(REPO, "lib/toolshed-entry.json");
const ENTRY = "toolshed/entries/agent-projects.json";

/** An empty home folder, and script/setup run in it. @param {import("node:test").TestContext} t */
function makeHome(t) {
  const temp = tempDir("projects-toolshed-test-", t);
  const home = join(temp, "home");
  mkdirSync(home);
  /** @param {string[]} args @param {{ code?: number, env?: NodeJS.ProcessEnv, repo?: string }} [want] */
  const setup = async (args, { code = 0, env = {}, repo = REPO } = {}) => {
    /** @type {NodeJS.ProcessEnv} */
    const clean = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, ...env };
    const run = await runCommand(join(repo, "script/setup"), args, { env: clean, cwd: temp });
    assert.equal(run.status, code, run.stdout + run.stderr);
    return run.stdout + run.stderr;
  };
  return { temp, home, setup, entry: join(home, ".local/share", ENTRY) };
}

/** A copy of this clone, which a test can change or move. @param {string} to */
function clone(to) {
  for (const name of ["bin", "lib", "script", "skills", "messages.json", "package.json"])
    cpSync(join(REPO, name), join(to, name), { recursive: true });
  symlinkSync(join(REPO, "node_modules"), join(to, "node_modules"));
  return to;
}

/** @param {string} output */
const entryLines = (output) => output.split("\n").filter((line) => line.includes("agent-projects.json"));

/** @param {string} path */
const textOf = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);

it("an install writes the entry into the data folder", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  assert.equal(textOf(h.entry), textOf(SOURCE));
  const { schema, entries } = JSON.parse(readFileSync(h.entry, "utf8"));
  assert.equal(schema, "toolshed.declarations.v1");
  assert.deepEqual(
    entries.map((/** @type {{ id: string }} */ item) => item.id),
    ["project"],
  );
});

it("XDG_DATA_HOME names the data folder when it is an absolute path, and only then", async (t) => {
  const h = makeHome(t);
  const data = join(h.temp, "data");
  await h.setup([], { env: { XDG_DATA_HOME: data } });
  assert.equal(textOf(join(data, ENTRY)), textOf(SOURCE));
  assert.equal(existsSync(h.entry), false);
  await h.setup([], { env: { XDG_DATA_HOME: "relative" } });
  assert.equal(textOf(h.entry), textOf(SOURCE));
  assert.equal(existsSync(join(h.temp, "relative")), false);
});

it("--uninstall removes the entry it wrote and the folders it made for it, after a second install too", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  await h.setup([]);
  await h.setup(["--uninstall"]);
  assert.equal(existsSync(join(h.home, ".local/share/toolshed")), false);
  assert.equal(existsSync(join(h.home, ".local/share")), true);
});

it("--uninstall keeps a folder that was there before, and one that holds another file", async (t) => {
  const h = makeHome(t);
  mkdirSync(join(h.home, ".local/share/toolshed"), { recursive: true });
  await h.setup([]);
  await h.setup(["--uninstall"]);
  assert.equal(existsSync(h.entry), false);
  assert.equal(existsSync(dirname(h.entry)), false);
  assert.equal(existsSync(join(h.home, ".local/share/toolshed")), true);
  await h.setup([]);
  const other = join(dirname(h.entry), "other.json");
  writeFileSync(other, "{}");
  await h.setup(["--uninstall"]);
  assert.deepEqual([textOf(h.entry), textOf(other)], [null, "{}"]);
});

it("a later install updates the entry that setup wrote before", async (t) => {
  const h = makeHome(t);
  const repo = clone(join(h.temp, "clone"));
  const source = join(repo, "lib/toolshed-entry.json");
  for (const version of ["first\n", "second\n", "third\n"]) {
    writeFileSync(source, version);
    assert.deepEqual(entryLines(await h.setup([], { repo })), []);
    assert.equal(textOf(h.entry), version);
  }
  await h.setup(["--uninstall"], { repo });
  assert.equal(existsSync(h.entry), false);
});

for (const [name, wrote] of /** @type {const} */ ([
  ["a changed entry", true],
  ["an entry that setup did not write", false],
]))
  it(`install and --uninstall leave ${name} as it is, and say so in one line`, async (t) => {
    const h = makeHome(t);
    if (wrote) await h.setup([]);
    mkdirSync(dirname(h.entry), { recursive: true });
    writeFileSync(h.entry, "theirs");
    const line = `Setup left ${h.entry} as it is: it is not the file that setup wrote.`;
    assert.deepEqual(entryLines(await h.setup([])), [line]);
    assert.equal(textOf(h.entry), "theirs");
    // --uninstall speaks only of a file that setup wrote.
    assert.deepEqual(entryLines(await h.setup(["--uninstall"])), wrote ? [line] : []);
    assert.equal(textOf(h.entry), "theirs");
  });

it("--check says what state the entry is in, and changes nothing", async (t) => {
  const h = makeHome(t);
  const repo = clone(join(h.temp, "clone"));
  const source = join(repo, "lib/toolshed-entry.json");
  /** @param {number} code @param {string} line @param {string | null} text */
  const check = async (code, line, text) => {
    assert.deepEqual(entryLines(await h.setup(["--check"], { code, repo })), [line]);
    assert.equal(textOf(h.entry), text);
  };
  await h.setup([], { repo });
  const written = textOf(source);
  await check(0, `The entry for agent-toolshed is up to date: ${h.entry}.`, written);
  writeFileSync(source, "newer");
  await check(1, `Out of date: ${h.entry}. Run script/setup to update it.`, written);
  unlinkSync(h.entry);
  await check(1, `Missing: ${h.entry}. Run script/setup to reinstall.`, null);
  writeFileSync(h.entry, "theirs");
  await check(0, `Setup left ${h.entry} as it is: it is not the file that setup wrote.`, "theirs");
});

it("--uninstall from a clone that moved removes the entry, as it does the links", async (t) => {
  const h = makeHome(t);
  await h.setup([], { repo: clone(join(h.temp, "clone")) });
  renameSync(join(h.temp, "clone"), join(h.temp, "moved"));
  await h.setup(["--uninstall"], { repo: join(h.temp, "moved") });
  assert.equal(existsSync(h.entry), false);
});

it("a second clone is refused for its links, and leaves the entry as the first one wrote it", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  const second = clone(join(h.temp, "second"));
  writeFileSync(join(second, "lib/toolshed-entry.json"), "from the second clone");
  assert.match(await h.setup([], { code: 1, repo: second }), /belongs to another file or installation/);
  assert.equal(textOf(h.entry), textOf(SOURCE));
});

it("an older entry that somebody put back stays, on an install and on --uninstall", async (t) => {
  const h = makeHome(t);
  const repo = clone(join(h.temp, "clone"));
  const source = join(repo, "lib/toolshed-entry.json");
  for (const version of ["first\n", "second\n"]) {
    writeFileSync(source, version);
    await h.setup([], { repo });
  }
  writeFileSync(h.entry, "first\n");
  for (const args of [[], ["--uninstall"]]) {
    assert.equal(entryLines(await h.setup(args, { repo })).length, 1);
    assert.equal(textOf(h.entry), "first\n");
  }
});

it("a file that setup did not write but that says the same counts as up to date, and --uninstall leaves it", async (t) => {
  const h = makeHome(t);
  mkdirSync(dirname(h.entry), { recursive: true });
  writeFileSync(h.entry, readFileSync(SOURCE));
  assert.deepEqual(entryLines(await h.setup([])), []);
  await h.setup(["--check"]);
  await h.setup(["--uninstall"]);
  assert.equal(textOf(h.entry), textOf(SOURCE));
});
