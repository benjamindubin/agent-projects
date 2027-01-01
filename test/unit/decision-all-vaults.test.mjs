// Decision search over every vault when a request names none.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { decisionSearch } from "../../lib/decision-search.mjs";
import { dispatchRpcOp } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const PROJECT = fileURLToPath(new URL("../../bin/project", import.meta.url));
const VAULTS = ["main", "home", "acme"];

// It gives the held passages of the vaults it is asked about, best first, and notes each call.
const STAND_IN = `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(__dirname + "/calls.jsonl", JSON.stringify(args) + "\\n");
const held = JSON.parse(readFileSync(__dirname + "/held.json", "utf8"));
if (held.exit) process.exit(held.exit);
const asked = args.flatMap((arg, i) => (args[i - 1] === "--in" ? [arg.split("/")[0]] : []));
const away = (held.unavailable ?? []).filter((vault) => asked.includes(vault));
const passages = held.passages
  .filter(({ vault }) => asked.includes(vault) && !away.includes(vault))
  .sort((a, b) => b.score - a.score)
  .slice(0, Number(args[args.indexOf("--limit") + 1]));
console.log(JSON.stringify({ state: away.length ? "partial" : "found", byMeaning: true, ranked: true, unavailable: away, missing: [], passages }));
`;

/** @param {import("node:test").TestContext} t @param {{ passages?: boolean, limit?: number }} [has] */
function setup(t, { passages = true, limit = 30 } = {}) {
  const root = tempDir("projects-all-vaults-", t);
  const program = join(root, "program/passages.cjs");
  mkdirSync(dirname(program));
  writeFileSync(program, STAND_IN);
  chmodSync(program, 0o755);
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  const vaults = Object.fromEntries(VAULTS.map((name) => [name, { root: join(root, name) }]));
  for (const name of VAULTS) mkdirSync(join(root, name, "projects"), { recursive: true });
  const search = passages ? { passageSearch: { command: [program], limit, weakScore: 0.5 } } : {};
  writeFileSync(cfgPath, JSON.stringify({ defaultVault: "main", vaults, ...search }));
  const settings = loadSettings({ configPath: cfgPath, stateDir });
  /** @type {{ vault: string, canonicalPath: string, score: number }[]} */
  const held = [];
  const hold = (/** @type {Record<string, unknown>} */ more = {}) =>
    writeFileSync(join(root, "program/held.json"), JSON.stringify({ passages: held, ...more }));
  hold();
  const calls = join(root, "program/calls.jsonl");
  return {
    root,
    stateDir,
    settings,
    hold,
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
    /** @param {string} vault @param {string} project @param {string} title @param {number} score @param {string} [more] */
    decision(vault, project, title, score, more = 'date: "2026-01-01"') {
      const folder = join(root, vault, "projects", project);
      mkdirSync(join(folder, "decisions"), { recursive: true });
      writeFileSync(join(folder, "PROJECT.md"), `# ${project}\n`);
      const path = `projects/${project}/decisions/${title.toLowerCase().replaceAll(" ", "-")}.md`;
      const head = `schema: "pi-decisions.record.v1"\n${more}`;
      writeFileSync(join(root, vault, path), `---\n${head}\n---\n\n# ${title}\n\n## Owner's answer\n\n> Yes.\n`);
      held.push({ vault, canonicalPath: path, score });
      hold();
    },
    /** Whether the index of any vault has been opened. */
    hasIndex: () =>
      existsSync(stateDir) && readdirSync(stateDir, { recursive: true }).some((name) => `${name}`.includes(".sqlite")),
    /** @param {Record<string, unknown>} [opts] */
    search: (opts = {}) => decisionSearch(settings, "which color", { allVaults: true, ...opts }),
    /** @param {string[]} args */
    project: (...args) => runCommand(PROJECT, ["--config", cfgPath, "--state-dir", stateDir, ...args]),
  };
}

/** @param {Awaited<ReturnType<typeof decisionSearch>>} result */
const found = ({ hits }) => hits.map(({ vault, title }) => `${vault}: ${title}`);

it("asks once for all vaults and ranks their decisions together", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  h.decision("home", "beta", "Color two", 0.9);
  h.decision("acme", "gamma", "Color three", 0.7);
  const result = await h.search({ limit: 2 });
  assert.deepEqual(found(result), ["home: Color two", "acme: Color three"]);
  assert.equal(h.calls().length, 1);
  assert.equal(result.state, "complete");
  assert.equal(result.coverage.totalInScope, 3);
  assert.deepEqual([result.coverage.passageSearch?.bestScore, result.coverage.passageSearch?.weak], [0.9, false]);
});

it("asks before it opens the index, when it knows the folders already", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  /** @type {boolean[]} */
  const opened = [];
  const ask = async () => {
    opened.push(h.hasIndex());
    return {
      passages: [{ path: "projects/alpha/decisions/color-one.md", score: 0.4 }],
      unindexed: [],
      unknownPlaces: [],
      total: 1,
    };
  };
  for (const more of [{}, { since: "2025-01-01" }]) {
    rmSync(h.stateDir, { recursive: true, force: true });
    assert.deepEqual(found(await h.search({ allVaults: false, ask, ...more })), ["main: Color one"]);
  }
  // A filter narrows the folders, and only the index knows which.
  assert.deepEqual(opened, [false, true]);
});

it("asks for all vaults before their indexes open, also when one of them has no decisions", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  h.decision("acme", "gamma", "Color three", 0.7);
  /** @type {boolean[]} */
  const launched = [];
  const { spawn } = childProcess;
  // Notes at each launch of the search program, in the same moment, whether an index is open.
  const watched = t.mock.method(childProcess, "spawn", (/** @type {Parameters<typeof spawn>} */ ...call) => {
    const child = spawn(...call);
    if (basename(call[0]) === "passages.cjs") launched.push(h.hasIndex());
    return child;
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(found(await h.search()), ["acme: Color three", "main: Color one"]);
  } finally {
    watched.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(launched, [false]);
  assert.ok(h.hasIndex());
});

it("does not ask about a vault without decisions", async (t) => {
  const h = setup(t);
  h.decision("home", "beta", "Color two", 0.9);
  const empty = join(h.root, "main/projects/empty/decisions");
  mkdirSync(join(empty, "folder.md"), { recursive: true });
  writeFileSync(join(empty, "notes.txt"), "No decision.\n");
  symlinkSync(join(h.root, "home/projects/beta/decisions/color-two.md"), join(empty, "linked.md"));
  symlinkSync(join(h.root, "home/projects/beta"), join(h.root, "main/projects/linked"));
  assert.deepEqual(found(await h.search()), ["home: Color two"]);
  assert.deepEqual(
    h.calls().map((/** @type {string[]} */ args) => args.filter((_, i) => args[i - 1] === "--in")),
    [["home/decisions"]],
  );
});

it("keeps to one vault when the request names one, or does not ask for all", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  h.decision("home", "beta", "Color two", 0.9);
  assert.deepEqual(found(await h.search({ vault: "main" })), ["main: Color one"]);
  assert.deepEqual(found(await h.search({ allVaults: false })), ["main: Color one"]);
  // A relay that limits an agent to its vaults names one, or leaves the field out.
  const asked = /** @type {any} */ (await dispatchRpcOp(h.settings, "decision.search", { query: "which color" }));
  assert.deepEqual(found(asked), ["main: Color one"]);
  const all = /** @type {any} */ (
    await dispatchRpcOp(h.settings, "decision.search", { query: "which color", allVaults: true })
  );
  assert.deepEqual(found(all), ["home: Color two", "main: Color one"]);
});

it("the command searches all vaults without --vault, and one with it", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  h.decision("home", "beta", "Color two", 0.9);
  const all = await h.project("decision", "search", "which color");
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /home\/beta[\s\S]*main\/alpha/);
  const one = await h.project("decision", "search", "which color", "--vault", "main");
  assert.doesNotMatch(one.stdout, /home\/beta/);
});

it("finds a named project in whichever vault has it, and fails when none has it", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  h.decision("home", "beta", "Color two", 0.9);
  h.decision("home", "delta", "Color four", 0.8);
  assert.deepEqual(found(await h.search({ projects: ["beta"] })), ["home: Color two"]);
  assert.deepEqual(found(await h.search({ projects: ["beta", "alpha"] })), ["home: Color two", "main: Color one"]);
  await assert.rejects(h.search({ projects: ["beta", "nosuch"] }), /project "nosuch" not found/);
});

it("searches one vault by words when only that one has no index", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Which color one", 0.4);
  h.decision("home", "beta", "Which color two", 0.9);
  h.hold({ unavailable: ["home"] });
  const result = await h.search();
  assert.deepEqual(found(result).sort(), ["home: Which color two", "main: Which color one"]);
  assert.equal(result.state, "partial");
  assert.deepEqual(
    result.errors.map(({ code }) => code),
    ["passage_search_failed"],
  );
});

it("searches all by words when the program fails, and says so once", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Which color one", 0.4);
  h.decision("home", "beta", "Which color two", 0.9);
  h.hold({ exit: 1 });
  const result = await h.search();
  assert.equal(result.hits.length, 2);
  assert.equal(result.errors.length, 1);
});

it("still answers from the others when a vault cannot be read, and names it", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  rmSync(join(h.root, "home"), { recursive: true });
  writeFileSync(join(h.root, "home"), "no folder");
  const result = await h.search();
  assert.deepEqual(found(result), ["main: Color one"]);
  assert.equal(result.state, "partial");
  assert.ok(
    result.coverage.scanErrors.some(({ path }) => path.includes("home")),
    JSON.stringify(result.coverage.scanErrors),
  );
});

it("asks for more only while no vault has a decision that a filter lets through", async (t) => {
  const h = setup(t, { limit: 1 });
  h.decision("main", "alpha", "Color one", 0.9);
  h.decision("home", "beta", "Color two", 0.4, 'date: "2026-05-01"');
  h.decision("home", "beta", "Color old", 0.8);
  assert.deepEqual(found(await h.search({ since: "2026-04-01", limit: 1 })), ["home: Color two"]);
  assert.ok(h.calls().length > 1);
});

it("shows a newer decision only when it changes one that is shown", async (t) => {
  const h = setup(t);
  const dec = (/** @type {string} */ letter) => `dec-${letter.repeat(12)}`;
  const id = (/** @type {string} */ letter, /** @type {number} */ month) =>
    `decision_id: "${dec(letter)}"\ndate: "2026-0${month}-01"`;
  h.decision("main", "alpha", "Color one", 0.9, id("a", 1));
  h.decision("main", "alpha", "Color after one", 0.1, `${id("b", 2)}\namends: ["${dec("a")}"]`);
  h.decision("home", "beta", "Color three", 0.2, id("c", 3));
  h.decision("home", "beta", "Color after three", 0.05, `${id("d", 4)}\namends: ["${dec("c")}"]`);
  const result = await h.search({ limit: 1 });
  assert.deepEqual(found(result), ["main: Color one"]);
  assert.deepEqual(
    result.relatedNewer.map(({ title }) => title),
    ["Color after one"],
  );
});

it("puts the newest first over all vaults with --sort recent, also by words alone", async (t) => {
  for (const passages of [true, false]) {
    const h = setup(t, { passages });
    h.decision("main", "alpha", "Which color one", 0.9);
    h.decision("home", "beta", "Which color two", 0.4, 'date: "2026-05-01"');
    assert.deepEqual(found(await h.search({ sort: "recent" })), ["home: Which color two", "main: Which color one"]);
  }
});

it("orders matches by words over all vaults as it does in one vault", async (t) => {
  const h = setup(t, { passages: false });
  // The word stands more often in the older one, which gives it a slightly better score.
  h.decision("main", "alpha", "Which color or which color for the door", 0, 'date: "2026-01-01"');
  h.decision("main", "alpha", "Which color for the small garden door now", 0, 'date: "2026-06-01"');
  h.decision("home", "beta", "Which color for the roof", 0, 'date: "2026-03-01"');
  const one = (await h.search({ vault: "main" })).hits.map(({ title }) => title);
  const all = await h.search();
  assert.deepEqual(
    all.hits.filter(({ vault }) => vault === "main").map(({ title }) => title),
    one,
  );
  assert.deepEqual(
    (await h.search({ projects: ["alpha"] })).hits.map(({ title }) => title),
    one,
  );
  // Every score within the band counts the same, so the dates decide.
  const wide = { ...h.settings, recencyTieBand: 1 };
  const dates = (await decisionSearch(wide, "which color", { allVaults: true })).hits.map(({ date }) => date);
  assert.deepEqual(dates, ["2026-06-01", "2026-03-01", "2026-01-01"]);
});

it("names a vault that cannot be read also beside a project from another vault", async (t) => {
  const h = setup(t);
  h.decision("main", "alpha", "Color one", 0.4);
  rmSync(join(h.root, "home"), { recursive: true });
  writeFileSync(join(h.root, "home"), "no folder");
  const result = await h.search({ projects: ["alpha"] });
  assert.deepEqual(found(result), ["main: Color one"]);
  assert.equal(result.state, "partial");
  assert.ok(result.coverage.scanErrors.some(({ path }) => path.includes("home")));
  // The project can be in the vault that nobody could read.
  await assert.rejects(h.search({ projects: ["nosuch"] }), (/** @type {Error} */ { message }) =>
    message.includes(join(h.root, "home")),
  );
});
