// script/setup and the Pi tool decision_search: added to Pi with Pi's own command, and only our own taken out again.
import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../.."));

/** Stands in for Pi: `pi install` and `pi remove` change `packages` in its settings, and each call is noted. */
const PI = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const [verb, path] = process.argv.slice(2);
appendFileSync(process.env.HOME + "/calls", verb + "\\n");
if (verb === "--version") process.exit(0);
if (process.env.PI_FAILS) { console.error("disk full"); process.exit(1); }
const file = process.env.HOME + "/.pi/agent/settings.json";
const now = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const others = (now.packages ?? []).filter((one) => one !== path);
writeFileSync(file, JSON.stringify({ ...now, packages: verb === "install" ? [...others, path] : others }));
`;

/** @param {import("node:test").TestContext} t @param {{ pi?: boolean, folder?: boolean }} [has] */
function makeHome(t, { pi = true, folder = true } = {}) {
  const home = realpathSync(tempDir("projects-pi-setup-", t));
  const programs = join(home, "programs");
  mkdirSync(programs);
  const settings = join(home, ".pi/agent/settings.json");
  if (folder) mkdirSync(dirname(settings), { recursive: true });
  if (pi) {
    writeFileSync(join(programs, "pi"), PI);
    chmodSync(join(programs, "pi"), 0o755);
  }
  // Without the Pi of this computer.
  const path = (process.env.PATH ?? "").split(delimiter).filter((one) => !existsSync(join(one, "pi")));
  // Pi can stand beside node, so node comes in by a link of its own.
  symlinkSync(process.execPath, join(programs, "node"));
  const PATH = [programs, ...path].join(delimiter);
  /** @param {string[]} args @param {{ code?: number, root?: string, env?: NodeJS.ProcessEnv }} [want] */
  const setup = async (args, { code = 0, root = REPO, env = {} } = {}) => {
    const run = await runCommand(join(root, "script/setup"), args, {
      env: { PATH, TMPDIR: process.env.TMPDIR, HOME: home, ...env },
      cwd: home,
    });
    assert.equal(run.status, code, run.stdout + run.stderr);
    return run.stdout + run.stderr;
  };
  return {
    home,
    setup,
    settings,
    /** @param {unknown[]} packages */
    write: (packages) => writeFileSync(settings, JSON.stringify({ theme: "x", packages })),
    packages: () => (existsSync(settings) ? (JSON.parse(readFileSync(settings, "utf8")).packages ?? []) : null),
    changes: () =>
      existsSync(join(home, "calls"))
        ? readFileSync(join(home, "calls"), "utf8")
            .split("\n")
            .filter((line) => line && line !== "--version")
        : [],
  };
}

it("adds the tool once, checks it, and takes it out again beside other packages", async (t) => {
  const h = makeHome(t);
  h.write(["/other"]);
  assert.match(await h.setup(["--backend", "cwd"]), /Pi has the tool decision_search/);
  await h.setup([]);
  assert.deepEqual([h.packages(), h.changes()], [["/other", REPO], ["install"]]);
  await h.setup(["--check"]);
  await h.setup(["--uninstall"]);
  assert.deepEqual(h.packages(), ["/other"]);
});

it("leaves an entry of the person's own, also one that turns the tool off", async (t) => {
  const h = makeHome(t);
  const own = [{ source: REPO, extensions: [] }];
  h.write(own);
  await h.setup(["--backend", "cwd"]);
  await h.setup(["--check"]);
  await h.setup(["--uninstall"]);
  assert.deepEqual([h.packages(), h.changes()], [own, []]);
});

it("--skills off takes the tool out, and --skills on puts it back", async (t) => {
  const h = makeHome(t);
  await h.setup(["--backend", "cwd"]);
  await h.setup(["--skills", "off"]);
  assert.deepEqual(h.packages(), []);
  await h.setup(["--check"]);
  await h.setup(["--skills", "on"]);
  assert.deepEqual(h.packages(), [REPO]);
});

it("--check fails when the tool is missing", async (t) => {
  const h = makeHome(t);
  await h.setup(["--backend", "cwd"]);
  h.write([]);
  assert.match(await h.setup(["--check"], { code: 1 }), /Pi does not have the tool decision_search/);
});

it("replaces the entry of a clone that has moved", async (t) => {
  const h = makeHome(t);
  const old = join(h.home, "old");
  cpSync(REPO, old, { recursive: true, filter: (path) => !/\/(\.git|test)$/.test(path) });
  await h.setup(["--backend", "cwd"], { root: old });
  assert.deepEqual(h.packages(), [old]);
  rmSync(old, { recursive: true });
  await h.setup(["--skills", "on"]);
  assert.deepEqual(h.packages(), [REPO]);
});

it("says what Pi said when Pi cannot change its packages", async (t) => {
  const h = makeHome(t);
  const said = await h.setup(["--backend", "cwd"], { code: 1, env: { PI_FAILS: "1" } });
  assert.match(said, /Pi could not change its packages\. disk full/);
});

it("does nothing for a person without Pi", async (t) => {
  const h = makeHome(t, { folder: false });
  assert.doesNotMatch(await h.setup(["--backend", "cwd"]), /decision_search/);
  await h.setup(["--check"]);
  assert.deepEqual([h.packages(), h.changes()], [null, []]);
});

it("says how to add the tool when there is no command pi", async (t) => {
  const h = makeHome(t, { pi: false });
  const said = await h.setup(["--backend", "cwd"]);
  assert.match(said, /Put pi on your PATH, then run script\/setup again/);
  assert.equal(h.packages(), null);
});

it("keeps the entry when the person turned the tool off after setup added it", async (t) => {
  const h = makeHome(t);
  await h.setup(["--backend", "cwd"]);
  const own = [{ source: REPO, extensions: [] }];
  h.write(own);
  await h.setup([]);
  await h.setup(["--skills", "off"]);
  await h.setup(["--check"]);
  await h.setup(["--skills", "on"]);
  await h.setup(["--uninstall"]);
  assert.deepEqual([h.packages(), h.changes()], [own, ["install"]]);
});

it("leaves the same entry in the settings of another Pi folder", async (t) => {
  const h = makeHome(t);
  await h.setup(["--backend", "cwd"]);
  const other = join(h.home, "other-pi");
  mkdirSync(other);
  writeFileSync(join(other, "settings.json"), JSON.stringify({ packages: [REPO] }));
  await h.setup(["--uninstall"], { env: { PI_CODING_AGENT_DIR: other } });
  assert.deepEqual(h.changes(), ["install"]);
});
