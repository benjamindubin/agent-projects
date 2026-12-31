// decision_search in Pi: the same answer as `project decision search`, its failures, a cancel, and its place in view.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import decisionSearchTool from "../../pi/decision-search.mjs";
import { decisionText } from "../helpers/move-fixtures.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** What Pi gives an extension, as far as this one uses it. @param {NodeJS.ProcessEnv} [env] */
function load(env = {}) {
  /** @type {Record<string, any>[]} */
  const tools = [];
  const events = new EventEmitter();
  decisionSearchTool({ events, registerTool: (/** @type {Record<string, any>} */ tool) => tools.push(tool) }, env);
  assert.equal(tools.length, 1);
  return { tool: /** @type {Record<string, any>} */ (tools[0]), events };
}

/** Two vaults, each with a decision. @param {import("node:test").TestContext} t @param {Record<string, unknown>} [more] */
function makeHome(t, more = {}) {
  const root = tempDir("projects-pi-tool-", t);
  const ids = { main: "dec-aaaaaaaaaaaa", other: "dec-bbbbbbbbbbbb" };
  for (const [vault, id] of Object.entries(ids)) {
    const folder = join(root, vault, "projects", "alpha", "decisions");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(root, vault, "projects", "alpha", "PROJECT.md"),
      '---\nschema: "projects.charter.v1"\nproject_id: "prj-11111111111111111111111111"\nslug: "alpha"\nkey: "alp"\nstatus: "active"\ncreated: "2026-01-01"\n---\n# Alpha\n',
    );
    writeFileSync(join(folder, `2026-01-01-format-${id}.md`), decisionText(id));
  }
  const config = join(root, "settings.json");
  const vaults = { main: { root: join(root, "main") }, other: { root: join(root, "other") } };
  writeFileSync(config, JSON.stringify({ defaultVault: "main", vaults, ...more }));
  const env = { ...process.env, HOME: root, PROJECTS_CONFIG: config, PROJECTS_STATE_DIR: join(root, "state") };
  const { tool } = load(env);
  return {
    root,
    ids,
    /** @param {string[]} args */
    command: (args) => runCommand(join(REPO, "bin", "project"), ["decision", "search", ...args], { env, cwd: root }),
    /** @param {Record<string, unknown>} params @param {AbortSignal} [signal] */
    call: (params, signal) => tool.execute("call", params, signal, undefined, { cwd: root }),
  };
}

it("answers what the command answers, in the vault and project that the call names", async (t) => {
  const h = makeHome(t);
  for (const [params, args, id] of /** @type {[Record<string, string>, string[], string][]} */ ([
    [{ query: "Which format?" }, ["Which format?"], h.ids.main],
    [{ query: "Which format?", vault: "other" }, ["--vault", "other", "Which format?"], h.ids.other],
    [{ query: "Which format?", project: "alpha" }, ["--project", "alpha", "Which format?"], h.ids.main],
  ])) {
    const wanted = await h.command(args);
    assert.equal(wanted.status, 0, wanted.stderr);
    const text = (await h.call(params)).content[0].text;
    assert.equal(text, `${wanted.stderr}${wanted.stdout}`.trim());
    assert.match(text, new RegExp(id));
  }
});

it("looks in a period, and puts the newest first when the call asks for it", async (t) => {
  const h = makeHome(t);
  const folder = join(h.root, "main", "projects", "alpha", "decisions");
  const later = "dec-cccccccccccc";
  // The older one fits the question better, so the two orders differ.
  writeFileSync(
    join(folder, `2026-02-03-format-${later}.md`),
    decisionText(later, "How do we print it?").replaceAll("2026-02-01", "2026-02-03"),
  );
  const query = "Which format?";
  for (const [params, args, found] of /** @type {[Record<string, unknown>, string[], string[]][]} */ ([
    [{ since: "2026-02-03" }, ["--since", "2026-02-03"], [later]],
    [{ until: "2026-02-01" }, ["--until", "2026-02-01"], [h.ids.main]],
    [{ since: "2026-02-03", until: "2026-02-03" }, ["--since", "2026-02-03", "--until", "2026-02-03"], [later]],
    [{ since: "2026-03-01", until: "2026-03-07" }, ["--since", "2026-03-01", "--until", "2026-03-07"], []],
    [{ newestFirst: true }, ["--sort", "recent"], [later, h.ids.main]],
    [{ newestFirst: false }, [], [h.ids.main, later]],
  ])) {
    const wanted = await h.command(["--vault", "main", ...args, query]);
    assert.equal(wanted.status, 0, wanted.stderr);
    const text = (await h.call({ query, vault: "main", ...params })).content[0].text;
    assert.equal(text, `${wanted.stderr}${wanted.stdout}`.trim());
    assert.deepEqual([...new Set(text.match(/dec-[a-c]{12}/g) ?? [])], found, JSON.stringify(params));
  }
  const wanted = await h.command(["--since", "last week", query]);
  await assert.rejects(h.call({ query, since: "last week" }), { message: wanted.stderr.trim() });
});

it("takes a question that starts like an option as a question", async (t) => {
  const h = makeHome(t);
  const { content } = await h.call({ query: "--format" });
  assert.match(content[0].text, /dec-aaaaaaaaaaaa/);
});

it("fails with the words of the command", async (t) => {
  const h = makeHome(t);
  const wanted = await h.command(["--vault", "nosuch", "x"]);
  await assert.rejects(h.call({ query: "x", vault: "nosuch" }), { message: wanted.stderr.trim() });
});

it("stops the command when the call is canceled", async (t) => {
  const root = tempDir("projects-pi-tool-slow-", t);
  const program = join(root, "slow.cjs");
  const started = join(root, "started");
  writeFileSync(
    program,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(started)}, String(process.pid));setInterval(() => {}, 1000);\n`,
  );
  chmodSync(program, 0o755);
  const h = makeHome(t, { passageSearch: { command: [program], vaultPlaces: { main: "system" } } });
  const controller = new AbortController();
  const call = h.call({ query: "x" }, controller.signal);
  const failed = assert.rejects(call);
  const watcher = watch(root);
  t.after(() => watcher.close());
  const running = async () => {
    while (!existsSync(started) || readFileSync(started, "utf8") === "") await once(watcher, "change");
  };
  // A command that ends before the search has started has failed, and the test shows its words.
  await Promise.race([running(), call.then(() => assert.fail("it answered before the cancel"))]);
  controller.abort();
  await failed;
  assert.throws(() => process.kill(Number(readFileSync(started, "utf8")), 0), { code: "ESRCH" });
});

it("asks to stay in view, and starts inactive in a delegated run", () => {
  const { tool, events } = load();
  /** @type {string[]} */
  const kept = [];
  events.emit("toolshed:keep-in-view", (/** @type {string} */ name) => kept.push(name));
  events.emit("toolshed:keep-in-view");
  assert.deepEqual(kept, [tool.name]);
  assert.equal(tool.defaultActive, true);
  assert.equal(load({ PI_DELEGATED_RUN: "1" }).tool.defaultActive, false);
});
