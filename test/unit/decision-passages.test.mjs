// Decision search through another program that searches passages. A stand-in program takes its place here: it reads what
// it holds from a file, and writes down each call.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as rest } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { decisionSearch } from "../../lib/decision-search.mjs";
import { RPC_SCHEMA } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand, testSignal } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const PROJECT = fileURLToPath(new URL("../../bin/project", import.meta.url));
const PROJECT_RPC = fileURLToPath(new URL("../../bin/project-rpc", import.meta.url));

/**
 * What the stand-in holds. `files` are its passages, best first, each with the place of its vault. `places` are the
 * folders that it knows, which are those of its files when it is not set.
 * @typedef {{ place: string, path: string, score: number }} Passage
 * @typedef {{ files?: Passage[], places?: string[], answer?: Record<string, unknown>, print?: string, exit?: number,
 *   stderr?: string, hang?: boolean }} StandIn
 */

// Like the real command, it reads a first argument that begins with a hyphen as an option, answers an unknown place
// with exit code 2 and its name, and leaves archives out of VAULT/decisions.
const STAND_IN = `
const { appendFileSync, readFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { dirname, join } = require("node:path");
const here = dirname(__filename);
const args = process.argv.slice(2);
appendFileSync(join(here, "calls.jsonl"), JSON.stringify(args) + "\\n");
const held = JSON.parse(readFileSync(join(here, "held.json"), "utf8"));
if (held.stderr) process.stderr.write(held.stderr);
if (held.hang) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
  appendFileSync(join(here, "pids.jsonl"), JSON.stringify([process.pid, child.pid]) + "\\n");
  setInterval(() => {}, 1000);
} else if (held.exit || held.print !== undefined) {
  process.stdout.write(held.print ?? "");
  process.exitCode = held.exit ?? 0;
} else if (args[0].startsWith("-")) {
  process.stderr.write("usage\\n");
  process.exitCode = 2;
} else {
  const asked = args.flatMap((arg, i) => (args[i - 1] === "--in" ? [arg] : []));
  const limit = Number(args[args.indexOf("--limit") + 1]);
  const folder = (file) => file.place + "/" + dirname(file.path);
  const known = held.places ?? held.files.map(folder);
  const within = (place, name) => {
    const vault = /^(system|personal|companies\\/[^/]+)\\/decisions$/.exec(name)?.[1];
    return vault ? place.startsWith(vault + "/projects/") : place === name;
  };
  const unknown = asked.find((name) => !known.some((place) => within(place, name)));
  const passages = held.files.filter((file) => asked.some((name) => within(folder(file), name))).slice(0, limit);
  const answer = {
    state: unknown ? "unknown" : passages.length ? "found" : "none",
    byMeaning: !unknown, ranked: !unknown, places: [], unavailable: [], missing: [], unknown: unknown ?? null,
    passages: unknown ? [] : passages.map(({ place, path, score }) => ({
      vault: place.split("/")[0].replace("companies", "company"),
      companyId: place.startsWith("companies/") ? place.split("/")[1] : null,
      canonicalPath: path, score, header: "", text: "",
    })),
    ...(unknown ? {} : held.answer),
  };
  process.stdout.write(JSON.stringify(answer) + "\\n");
  process.exitCode = unknown ? 2 : 0;
}
`;

/**
 * One vault named `main`, which the stand-in calls `system`.
 * @param {import("node:test").TestContext} t
 * @param {{ passageSearch?: Record<string, unknown> | null, vault?: Record<string, unknown>, more?: Record<string, unknown> }} [opts]
 */
function setup(t, { passageSearch = {}, vault = {}, more = {} } = {}) {
  const root = tempDir("projects-dec-passages-", t);
  const vaultRoot = join(root, "vault");
  mkdirSync(join(vaultRoot, "projects"), { recursive: true });
  const program = join(root, "program", "passages.cjs");
  mkdirSync(dirname(program));
  writeFileSync(program, `#!${process.execPath}\n${STAND_IN}`);
  chmodSync(program, 0o755);
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  /** @param {Record<string, unknown> | null} group */
  const configure = (group) => {
    const raw = {
      schema: "projects.settings.v1",
      vaults: { main: { root: vaultRoot, ...vault } },
      ...more,
      ...(group ? { passageSearch: { command: [program], vaultPlaces: { main: "system" }, ...group } } : {}),
    };
    writeFileSync(cfgPath, JSON.stringify(raw));
    return loadSettings({ configPath: cfgPath, stateDir });
  };
  const settings = configure(passageSearch);
  const calls = join(root, "program", "calls.jsonl");
  return {
    root,
    vaultRoot,
    program,
    cfgPath,
    stateDir,
    settings,
    configure,
    pidsPath: join(root, "program", "pids.jsonl"),
    /** @param {StandIn} held */
    hold: (held) => writeFileSync(join(root, "program", "held.json"), JSON.stringify({ files: [], ...held })),
    /** @returns {string[][]} */
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
    /** @param {string[]} args */
    project: (...args) => runCommand(PROJECT, ["--config", cfgPath, "--state-dir", stateDir, ...args]),
    /**
     * Writes a decision record and returns a passage of it.
     * @param {string} name `project/file`, with `archive/` before it for an archived project
     * @param {{ title: string, id?: string, date?: string, work?: string, amends?: string }} record
     * @param {number} [score]
     * @returns {Passage}
     */
    decision(name, { title, id, date, work, amends }, score = 0.9) {
      const archived = name.startsWith("archive/");
      const [slug, file] = name.replace("archive/", "").split("/");
      const project = join(archived ? "archive/projects" : "projects", String(slug));
      mkdirSync(join(vaultRoot, project, "decisions"), { recursive: true });
      writeFileSync(join(vaultRoot, project, "PROJECT.md"), `# ${slug}\n`);
      const path = join(project, "decisions", `${file}.md`);
      const lines = [
        ...(id ? [`decision_id: "${id}"`] : []),
        ...(date ? [`date: "${date}"`] : []),
        ...(work ? [`work: ["${work}"]`] : []),
        ...(amends ? [`amends: ["${amends}"]`] : []),
      ];
      writeFileSync(
        join(vaultRoot, path),
        `---\nschema: "pi-decisions.record.v1"\n${lines.join("\n")}\n---\n\n# ${title}\n\n## Owner's answer\n\n> Yes.\n`,
      );
      return { place: "system", path, score };
    },
  };
}

/** @param {{ hits: { title: string }[] }} result */
const titles = (result) => result.hits.map(({ title }) => title);

/** An invented decision ID. It is put together here, because no file of this repository may hold a whole one. @param {number} n */
const recordId = (n) => ["dec", `60000000000${n}`].join("-");

/** The places of one call of the stand-in. @param {string[] | undefined} call */
const placesOf = (call = []) => call.filter((_, i) => call[i - 1] === "--in");

describe("the passageSearch settings", () => {
  it("fills in what the group leaves out", (t) => {
    const { settings } = setup(t, { passageSearch: { command: ["vault-search"], vaultPlaces: undefined } });
    assert.deepEqual(settings.passageSearch, {
      command: ["vault-search"],
      limit: 30,
      weakScore: null,
      vaultPlaces: {},
    });
    assert.equal(setup(t, { passageSearch: null }).settings.passageSearch, null);
  });

  for (const [what, group, message] of /** @type {[string, Record<string, unknown>, RegExp][]} */ ([
    ["an unknown key", { weakscore: 0.1 }, /unknown key passageSearch\.weakscore \(did you mean weakScore\?\)/],
    ["a command that is one string", { command: "vault-search" }, /passageSearch\.command must be/],
    ["an empty command", { command: [] }, /passageSearch\.command must be/],
    ["a command relative to the current folder", { command: ["bin/search"] }, /passageSearch\.command must be/],
    ["a limit of 0", { limit: 0 }, /passageSearch\.limit must be a positive integer/],
    ["a weak score that is a string", { weakScore: "0.1" }, /passageSearch\.weakScore must be a number or null/],
    ["a vault that is not configured", { vaultPlaces: { other: "system" } }, /vault other is not configured/],
    ["a place that is no path", { vaultPlaces: { main: "-x" } }, /passageSearch\.vaultPlaces\.main must be/],
  ]))
    it(`refuses ${what}`, (t) => {
      const env = setup(t);
      assert.throws(() => env.configure(group), message);
    });
});

describe("decision search through the passage search", () => {
  it("shows the records of the passages in their order, each once, without what is no decision record", async (t) => {
    const env = setup(t);
    // The scores are close and the second record is newer, which would change the order of keyword results.
    const second = env.decision("alpha/second", { title: "Nothing in common", date: "2026-01-02" }, 0.4);
    const first = env.decision("beta/first", { title: "Also different", date: "2026-01-01" }, 0.42);
    env.hold({
      files: [
        first,
        { ...first, score: 0.415 },
        { place: "system", path: "projects/alpha/decisions/gone.md", score: 0.41 },
        { place: "system", path: "projects/alpha/decisions/notes/page.md", score: 0.405 },
        second,
      ],
      places: ["system/projects/alpha/decisions", "system/projects/beta/decisions"],
    });
    const result = await decisionSearch(env.settings, "how do we route retries?");
    assert.deepEqual(titles(result), ["Also different", "Nothing in common"]);
    assert.deepEqual(
      result.hits.map(({ score }) => score),
      [0.42, 0.4],
    );
    assert.equal(result.mode, "passages");
    assert.equal(result.state, "complete");
    assert.deepEqual(env.calls(), [
      ["how do we route retries?", "--in", "system/decisions", "--limit", "30", "--json"],
    ]);
  });

  it("asks only in the folders of the scope, and for archives only with --archived", async (t) => {
    const env = setup(t);
    env.hold({
      files: [
        env.decision("alpha/one", { title: "Alpha" }),
        env.decision("beta/two", { title: "Beta" }),
        env.decision("archive/gamma/three", { title: "Gamma" }),
        env.decision("gamma/four", { title: "Gamma now" }),
      ],
    });
    const { settings } = env;
    assert.deepEqual(titles(await decisionSearch(settings, "q", { projects: ["alpha", "beta"] })), ["Alpha", "Beta"]);
    assert.deepEqual(titles(await decisionSearch(settings, "q")), ["Alpha", "Beta", "Gamma now"]);
    const all = await decisionSearch(settings, "q", { includeArchived: true });
    assert.deepEqual(titles(all), ["Alpha", "Beta", "Gamma", "Gamma now"]);
    const gamma = await decisionSearch(settings, "q", { includeArchived: true, projects: ["gamma"] });
    assert.deepEqual(titles(gamma), ["Gamma", "Gamma now"]);
    const calls = env.calls();
    assert.deepEqual(calls.map(placesOf), [
      ["system/projects/alpha/decisions", "system/projects/beta/decisions"],
      ["system/decisions"],
      ["system/decisions", "system/archive/projects/gamma/decisions"],
      ["system/archive/projects/gamma/decisions", "system/projects/gamma/decisions"],
    ]);
    assert.deepEqual(
      calls.map((call) => call.includes("--archives")),
      [false, false, true, true],
    );
  });

  it("keeps a passage of another vault apart from a record with the same path", async (t) => {
    const env = setup(t, { passageSearch: { vaultPlaces: { main: "companies/acme" } } });
    const { path } = env.decision("alpha/one", { title: "Ours" });
    const { path: other } = env.decision("alpha/two", { title: "Path of another vault" });
    env.hold({
      files: [
        { place: "companies/acme", path, score: 0.5 },
        { place: "companies/acme", path: "projects/alpha/decisions/x.md", score: 0.4 },
      ],
      answer: {
        passages: [
          { vault: "personal", companyId: null, canonicalPath: other, score: 0.9 },
          { vault: "company", companyId: "acme", canonicalPath: path, score: 0.5 },
        ],
      },
    });
    assert.deepEqual(titles(await decisionSearch(env.settings, "q")), ["Ours"]);
    assert.deepEqual(placesOf(env.calls()[0]), ["companies/acme/decisions"]);
  });

  it("applies --since, --until, --work, --limit and --sort", async (t) => {
    const env = setup(t);
    env.hold({
      files: [
        env.decision("alpha/a", { title: "March", date: "2026-03-01", work: "wk-1" }, 0.9),
        env.decision("alpha/b", { title: "May", date: "2026-05-01" }, 0.8),
        env.decision("alpha/c", { title: "April", date: "2026-04-01", work: "wk-1" }, 0.7),
      ],
    });
    const search = async (/** @type {Parameters<typeof decisionSearch>[2]} */ opts) =>
      titles(await decisionSearch(env.settings, "q", opts));
    assert.deepEqual(await search({ since: "2026-04-01" }), ["May", "April"]);
    assert.deepEqual(await search({ until: "2026-04-01" }), ["March", "April"]);
    assert.deepEqual(await search({ work: "wk-1" }), ["March", "April"]);
    assert.deepEqual(await search({ limit: 2 }), ["March", "May"]);
    assert.deepEqual(await search({ sort: "recent" }), ["May", "April", "March"]);
    assert.deepEqual(await search({ limit: 50 }), ["March", "May", "April"]);
    assert.ok(env.calls().at(-1)?.join(" ").includes("--limit 50"), "asks for as many passages as results");
  });

  it("asks for more passages while a filter leaves none of them", async (t) => {
    const env = setup(t, { passageSearch: { limit: 2 } });
    const others = ["a", "b", "c", "d", "e"].map((name) => env.decision(`alpha/${name}`, { title: name }));
    env.decision("beta/z", { title: "Elsewhere" });
    const wanted = env.decision("alpha/wanted", { title: "Wanted", work: "wk-7" }, 0.1);
    env.hold({ files: [...others, wanted], places: ["system/projects/alpha/decisions"] });
    assert.deepEqual(titles(await decisionSearch(env.settings, "q", { work: "wk-7", limit: 1 })), ["Wanted"]);
    // Only the project of the matching record is asked.
    assert.deepEqual(new Set(env.calls().flatMap(placesOf)), new Set(["system/projects/alpha/decisions"]));
    assert.deepEqual(
      env.calls().map((call) => call.at(-2)),
      ["2", "8"],
    );
    env.hold({ files: [wanted, ...others], places: ["system/projects/alpha/decisions"] });
    await decisionSearch(env.settings, "q", { work: "wk-7", limit: 1 });
    await decisionSearch(env.settings, "q", { limit: 1 });
    assert.equal(env.calls().length, 4, "asks once when a passage matches, and without a filter");
  });

  it("asks nothing when no record is in the scope", async (t) => {
    const env = setup(t, { vault: { projectPaths: [] } });
    env.hold({ files: [env.decision("alpha/a", { title: "Closed" })] });
    const result = await decisionSearch(env.settings, "q");
    assert.deepEqual([result.state, result.mode, titles(result), env.calls()], ["complete", "passages", [], []]);
  });

  it("asks only for the selected projects of a vault with projectPaths", async (t) => {
    const env = setup(t, { vault: { projectPaths: ["projects/alpha"] } });
    env.hold({ files: [env.decision("alpha/a", { title: "Open" }), env.decision("beta/b", { title: "Closed" })] });
    assert.deepEqual(titles(await decisionSearch(env.settings, "q")), ["Open"]);
    assert.deepEqual(env.calls().map(placesOf), [["system/projects/alpha/decisions"]]);
  });

  it("still shows what amends a decision, and newer related decisions", async (t) => {
    const env = setup(t);
    const [oldId, newId] = [recordId(1), recordId(2)];
    const old = env.decision("alpha/old", { title: "Old rule", id: oldId, date: "2026-01-01" });
    env.decision("beta/new", { title: "New rule", id: newId, date: "2026-02-01", amends: oldId });
    env.hold({ files: [old] });
    const result = await decisionSearch(env.settings, "q");
    assert.deepEqual(titles(result), ["Old rule"]);
    assert.deepEqual(
      result.hits[0]?.amendedBy.map(({ decisionId }) => decisionId),
      [newId],
    );
    assert.deepEqual(
      result.relatedNewer.map(({ title }) => title),
      ["New rule"],
    );
  });

  it("passes a question that begins with a hyphen, or holds shell characters, as one argument", async (t) => {
    const env = setup(t);
    env.hold({ files: [env.decision("alpha/a", { title: "Found" })] });
    for (const question of ["-how do we route?", "--in", "$(touch x); `y` 'z' \"w\" *"]) {
      const { stdout, stderr } = await env.project("decision", "search", "--json", "--", question);
      assert.equal(JSON.parse(stdout).mode, "passages", stderr);
      assert.deepEqual(titles(JSON.parse(stdout)), ["Found"]);
      const [asked] = env.calls().at(-1) ?? [];
      assert.equal(asked?.trim(), question);
    }
  });

  it("does not ask for --keyword, a decision ID, or the full scan of --deep", async (t) => {
    const env = setup(t);
    const id = recordId(3);
    env.hold({ files: [env.decision("alpha/a", { title: "Meteor", id })] });
    assert.equal((await decisionSearch(env.settings, "meteor", { semantic: false })).mode, "keyword");
    assert.equal((await decisionSearch(env.settings, id)).mode, "keyword");
    assert.equal((await decisionSearch(env.settings, "meteor", { semantic: true, deep: true })).mode, "semantic-deep");
    assert.deepEqual(env.calls(), []);
    assert.equal((await decisionSearch(env.settings, "meteor", { semantic: true })).mode, "passages");
  });

  it("names the method, and says first when perhaps nothing fits", async (t) => {
    const env = setup(t, { passageSearch: { weakScore: 0.3 } });
    const found = env.decision("alpha/a", { title: "Meteor" }, 0.3);
    env.hold({ files: [found] });
    const good = await env.project("decision", "search", "q");
    assert.match(good.stdout, /^Vault search results\n\n1\. /);
    assert.equal(good.stderr, "");
    env.hold({ files: [{ ...found, score: 0.29 }] });
    const weak = await env.project("decision", "search", "q");
    assert.match(
      weak.stdout,
      /^Vault search results\n\nPerhaps no decision fits this question\.[^\n]*\n\n1\. .*Meteor/s,
    );
    const { coverage } = JSON.parse((await env.project("decision", "search", "q", "--json")).stdout);
    assert.deepEqual([coverage.passageSearch.bestScore, coverage.passageSearch.weak], [0.29, true]);
    env.configure({ weakScore: null });
    assert.doesNotMatch((await env.project("decision", "search", "q")).stdout, /Perhaps/);
  });
});

/**
 * A classifier that finds the first record it is given, or is busy.
 * @param {import("node:test").TestContext} t
 */
async function classifier(t) {
  const state = { busy: false, calls: 0 };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    state.calls += 1;
    if (state.busy) {
      response.writeHead(503).end();
      return;
    }
    const [first] = Object.keys(JSON.parse(body).state.untrusted.candidates);
    const probabilities = { [String(first)]: 0.9, none: 0.1 };
    response.end(JSON.stringify({ answers: { admit: { type: "choice", probabilities } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return { state, settings: { url: `http://127.0.0.1:${port}`, model: "fixture-model" } };
}

describe("decision search when the passage search cannot answer", () => {
  for (const [what, held, said] of /** @type {[string, StandIn, RegExp][]} */ ([
    ["fails", { exit: 1, stderr: "no relay answers\nmore\n" }, /ended with exit code 1 \(no relay answers\)/],
    ["prints no JSON", { print: "hello" }, /its answer could not be read/],
    ["prints JSON without passages", { print: '{"state":"found"}' }, /its answer could not be read/],
    ["is unavailable", { answer: { state: "unavailable", unavailable: ["system"] } }, /it has no index of this vault/],
    ["lacks the model for meaning", { answer: { byMeaning: false } }, /it ran without its models/],
    ["lacks the model for the order", { answer: { ranked: false } }, /it ran without its models/],
    ["knows no place of the scope", { places: [] }, /it does not know system\/decisions/],
    [
      "answers from another vault",
      { answer: { passages: [{ vault: "personal", companyId: null, canonicalPath: "projects/a.md", score: 1 }] } },
      /not from system, so check passageSearch\.vaultPlaces/,
    ],
  ]))
    it(`uses keywords and says so in one line when it ${what}`, async (t) => {
      const env = setup(t);
      env.hold({ files: [env.decision("alpha/a", { title: "Meteor" })], ...held });
      const { status, stdout, stderr } = await env.project("decision", "search", "meteor");
      assert.match(stdout, /^Keyword results\n\n1\. .*Meteor/s);
      assert.match(stderr, /^Vault search could not answer: [^\n]*\. Searched without it\.\n$/);
      assert.match(stderr, said);
      assert.equal(status, 0);
    });

  it("goes on with the classifier when the command is missing, and with keywords when that is busy too", async (t) => {
    const { state, settings } = await classifier(t);
    const env = setup(t, { passageSearch: { command: ["no-such-passage-search"] }, more: { classifier: settings } });
    env.decision("alpha/a", { title: "Meteor" });
    const first = await env.project("decision", "search", "meteor");
    assert.match(first.stdout, /^Classifier results\n\n1\. .*Meteor/s);
    assert.match(first.stderr, /^[^\n]*no-such-passage-search was not found[^\n]*\n$/);

    const result = await decisionSearch(env.settings, "meteor");
    assert.deepEqual([result.state, result.mode, result.coverage.keywordFallback], ["partial", "semantic", false]);
    assert.equal(result.coverage.passageSearch?.used, false);
    assert.equal(result.errors[0]?.code, "passage_search_failed");

    state.busy = true;
    const second = await env.project("decision", "search", "meteor");
    assert.match(second.stdout, /^Keyword results\n\n1\. .*Meteor/s);
    assert.match(second.stderr, /was not found.*\n.*Classifier unavailable/);
  });

  it("does not ask the classifier when the passage search answers", async (t) => {
    const { state, settings } = await classifier(t);
    const env = setup(t, { more: { classifier: settings } });
    env.hold({ files: [env.decision("alpha/a", { title: "Meteor" })] });
    assert.equal((await decisionSearch(env.settings, "meteor")).mode, "passages");
    assert.equal(state.calls, 0);
  });

  it("asks again without a project that the command does not know, and names it", async (t) => {
    const env = setup(t);
    env.hold({
      files: [env.decision("alpha/a", { title: "Alpha" }), env.decision("beta/b", { title: "Beta" })],
      places: ["system/projects/alpha/decisions"],
    });
    const { stdout, stderr } = await env.project("decision", "search", "q", "--project", "alpha", "--project", "beta");
    assert.match(stdout, /^Vault search results\n\n1\. .*Alpha/s);
    assert.doesNotMatch(stdout, /Beta/);
    assert.match(stderr, /^Vault search does not know system\/projects\/beta\/decisions, so [^\n]*\n$/);
    const result = await decisionSearch(env.settings, "q", { projects: ["alpha", "beta"] });
    assert.deepEqual(result.coverage.passageSearch?.unknownPlaces, ["system/projects/beta/decisions"]);
    assert.equal(result.state, "partial");
    const only = await decisionSearch(env.settings, "beta", { projects: ["beta"] });
    assert.deepEqual([only.mode, titles(only)], ["keyword", ["Beta"]]);
  });

  it("says nothing about a project without decisions", async (t) => {
    const env = setup(t);
    env.hold({ files: [env.decision("alpha/a", { title: "Alpha" })] });
    mkdirSync(join(env.vaultRoot, "projects", "empty"));
    writeFileSync(join(env.vaultRoot, "projects", "empty", "PROJECT.md"), "# empty\n");
    const result = await decisionSearch(env.settings, "q", { projects: ["alpha", "empty"] });
    assert.deepEqual([result.state, titles(result)], ["complete", ["Alpha"]]);
  });

  it("names a decision whose current text the command has not indexed", async (t) => {
    const env = setup(t);
    const alpha = env.decision("alpha/a", { title: "Alpha" });
    env.decision("alpha/fresh", { title: "Fresh" });
    const missing = ["system/projects/alpha/decisions/fresh.md", "system/projects/alpha/plans/other.md"];
    env.hold({ files: [alpha], answer: { state: "partial", missing } });
    const { stdout, stderr } = await env.project("decision", "search", "q");
    assert.match(stdout, /^Vault search results\n/);
    assert.match(
      stderr,
      /^[^\n]* 1 decision file in this scope, such as projects\/alpha\/decisions\/fresh\.md\.[^\n]*\n$/,
    );
  });
});

describe("a passage search that is cancelled", () => {
  /** The processes of the running test. @type {number[]} */
  let started = [];
  /**
   * Waits until the stand-in and the program that it started run, for each search.
   * @param {ReturnType<typeof setup>} env @param {number} [searches]
   */
  const running = async (env, searches = 1) => {
    const lines = () => (existsSync(env.pidsPath) ? readFileSync(env.pidsPath, "utf8").split("\n").slice(0, -1) : []);
    while (lines().length < searches) await rest(20, null, { signal: testSignal() });
    started = lines().flatMap((line) => JSON.parse(line));
    return started;
  };
  /** Waits until none of these processes is left. @param {number[]} pids */
  const ended = async (pids) => {
    const alive = (/** @type {number} */ pid) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    while (pids.some(alive)) await rest(20, null, { signal: testSignal() });
  };
  /** @param {import("node:test").TestContext} t */
  const hanging = (t) => {
    const env = setup(t);
    env.decision("alpha/a", { title: "Meteor" });
    env.hold({ hang: true });
    // A failed test leaves nothing running either.
    t.after(() => {
      for (const pid of started.splice(0)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // It has ended.
        }
      }
    });
    return env;
  };

  it("ends the command and what it started, and searches no other way", async (t) => {
    const env = hanging(t);
    const controller = new AbortController();
    const search = decisionSearch(env.settings, "meteor", { signal: controller.signal });
    const pids = await running(env);
    controller.abort();
    const result = await search;
    assert.deepEqual([result.state, result.mode, titles(result)], ["cancelled", "passages", []]);
    await ended(pids);
  });

  for (const [signal, status, by] of /** @type {[NodeJS.Signals, number | null, string | null][]} */ ([
    ["SIGINT", 1, null],
    ["SIGTERM", null, "SIGTERM"],
    ["SIGHUP", null, "SIGHUP"],
  ]))
    it(`leaves nothing running after ${signal}`, async (t) => {
      const env = hanging(t);
      const args = ["--config", env.cfgPath, "--state-dir", env.stateDir, "decision", "search", "meteor"];
      const child = spawn(PROJECT, args, { signal: testSignal(), stdio: "ignore" });
      const closed = once(child, "close");
      const pids = await running(env);
      child.kill(signal);
      assert.deepEqual(await closed, [status, by]);
      await ended(pids);
    });

  for (const signal of /** @type {const} */ (["SIGTERM", "SIGHUP"]))
    it(`leaves nothing running after ${signal} during two searches at once`, async (t) => {
      const env = hanging(t);
      const lib = (/** @type {string} */ name) => JSON.stringify(new URL(`../../lib/${name}`, import.meta.url).href);
      const code = `import { decisionSearch } from ${lib("decision-search.mjs")};
import { loadSettings } from ${lib("settings.mjs")};
const settings = loadSettings({ configPath: process.argv[1], stateDir: process.argv[2] });
await Promise.all([decisionSearch(settings, "meteor"), decisionSearch(settings, "meteor")]);`;
      const args = ["--input-type=module", "-e", code, env.cfgPath, env.stateDir];
      const child = spawn(process.execPath, args, { signal: testSignal(), stdio: "ignore" });
      const closed = once(child, "close");
      const pids = await running(env, 2);
      child.kill(signal);
      assert.deepEqual(await closed, [null, signal]);
      await ended(pids);
    });

  for (const how of ["a cancel request", "a closed connection"])
    it(`ends the command after ${how} over RPC`, async (t) => {
      const env = hanging(t);
      const child = spawn(PROJECT_RPC, ["--config", env.cfgPath, "--state-dir", env.stateDir], {
        signal: testSignal(),
      });
      const closed = once(child, "close");
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        output += chunk;
      });
      const send = (/** @type {object} */ frame) =>
        child.stdin.write(`${JSON.stringify({ schema: RPC_SCHEMA, ...frame })}\n`);
      send({ op: "decision.search", params: { query: "meteor" }, cancellable: true });
      const pids = await running(env);
      if (how === "a cancel request") send({ op: "cancel" });
      else child.stdin.end();
      await ended(pids);
      if (how === "a cancel request") {
        while (!output) await rest(20, null, { signal: testSignal() });
        child.stdin.end();
      }
      await closed;
      assert.equal(output && JSON.parse(output).result.state, how === "a cancel request" ? "cancelled" : "");
    });
});

it("answers decision.search over RPC with the passage search, unless semantic is false", async (t) => {
  const env = setup(t);
  env.hold({ files: [env.decision("alpha/a", { title: "Meteor" })] });
  const ask = async (/** @type {object} */ params) => {
    const input = `${JSON.stringify({ schema: RPC_SCHEMA, op: "decision.search", params })}\n`;
    const args = ["--config", env.cfgPath, "--state-dir", env.stateDir];
    return JSON.parse((await runCommand(PROJECT_RPC, args, { input })).stdout).result;
  };
  const found = await ask({ query: "meteor" });
  assert.deepEqual([found.mode, found.coverage.keywordFallback, titles(found)], ["passages", false, ["Meteor"]]);
  assert.equal((await ask({ query: "meteor", semantic: false })).mode, "keyword");
  assert.equal(env.calls().length, 1);
});

it("answers as before without the setting", async (t) => {
  const env = setup(t, { passageSearch: null });
  env.decision("alpha/a", { title: "Meteor" });
  const result = await decisionSearch(env.settings, "meteor");
  assert.deepEqual([result.mode, result.state, result.errors], ["keyword", "complete", []]);
  assert.equal(Object.hasOwn(result.coverage, "passageSearch"), false);
});
