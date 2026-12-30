import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { decisionSearch, sortScoredDecisionMatches } from "../../lib/decision-search.mjs";
import { ProjectsError } from "../../lib/messages.mjs";
import { RPC_SCHEMA } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand, testSignal } from "../helpers/run-command.mjs";
import { sharedTempDirs } from "../helpers/temp.mjs";

const inFile = sharedTempDirs();

function makeTmp() {
  return inFile("projects-dec-search-");
}

let idSeq = 0x500000000001n;
function makeId() {
  const hex = idSeq.toString(16).padStart(12, "0");
  idSeq += 1n;
  return ["dec", hex].join("-");
}

/**
 * @param {string} root
 * @param {{
 *   extraVaults?: Record<string, { root: string, kind?: string }>,
 *   defaultLimit?: number,
 *   maxLimit?: number,
 *   recencyTieBand?: number,
 *   snippetMaxChars?: number,
 *   maxAmendmentDepth?: number,
 *   classifier?: unknown,
 * }} [opts]
 */
function setupEnv(root, opts = {}) {
  const vaultRoot = join(root, "vault-main");
  const stateDir = join(root, "state");
  const cfgPath = join(root, "settings.json");
  mkdirSync(join(vaultRoot, "projects"), { recursive: true });
  mkdirSync(join(vaultRoot, "archive", "projects"), { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const cfg = {
    schema: "projects.settings.v1",
    transport: { mode: "local" },
    defaultVault: "main",
    recordsVault: "main",
    vaults: {
      main: { root: vaultRoot, kind: "generic" },
      ...(opts.extraVaults ?? {}),
    },
    ...(opts.defaultLimit !== undefined ? { defaultLimit: opts.defaultLimit } : {}),
    ...(opts.maxLimit !== undefined ? { maxLimit: opts.maxLimit } : {}),
    ...(opts.recencyTieBand !== undefined ? { recencyTieBand: opts.recencyTieBand } : {}),
    ...(opts.snippetMaxChars !== undefined ? { snippetMaxChars: opts.snippetMaxChars } : {}),
    ...(opts.maxAmendmentDepth !== undefined ? { maxAmendmentDepth: opts.maxAmendmentDepth } : {}),
    ...(opts.classifier !== undefined ? { classifier: opts.classifier } : {}),
  };
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const settings = loadSettings({ configPath: cfgPath, stateDir });
  return { vaultRoot, stateDir, cfgPath, settings };
}

/**
 * @param {string} vaultRoot
 * @param {string} slug
 * @param {{ archived?: boolean, key?: string, projectId?: string, aliases?: string[] }} [opts]
 */
function createProject(vaultRoot, slug, opts = {}) {
  const base = opts.archived ? join(vaultRoot, "archive", "projects", slug) : join(vaultRoot, "projects", slug);
  mkdirSync(join(base, "decisions"), { recursive: true });
  const lines = [
    "---",
    'schema: "projects.charter.v1"',
    `slug: ${JSON.stringify(slug)}`,
    ...(opts.key ? [`key: ${JSON.stringify(opts.key)}`] : []),
    ...(opts.projectId ? [`project_id: ${JSON.stringify(opts.projectId)}`] : []),
    ...(opts.aliases ? ["aliases:", ...opts.aliases.map((a) => `  - ${JSON.stringify(a)}`)] : []),
    'status: "active"',
    "---",
    "",
    `# ${slug}`,
    "",
  ];
  writeFileSync(join(base, "PROJECT.md"), lines.join("\n"));
  return base;
}

/**
 * @param {string} projectDir
 * @param {string} filename
 * @param {{
 *   id?: string | null,
 *   date?: string | null,
 *   answeredAt?: string | null,
 *   title: string,
 *   question?: string,
 *   ownerWords?: string | null,
 *   interpretation?: string,
 *   extraSection?: { heading: string, body: string },
 *   work?: string[],
 *   affects?: string[],
 *   amends?: string[],
 *   supersedes?: string[],
 *   supersededBy?: string[],
 *   rawBody?: string,
 * }} opts
 */
function writeDecision(projectDir, filename, opts) {
  if (opts.rawBody !== undefined) {
    writeFileSync(join(projectDir, "decisions", filename), opts.rawBody);
    return;
  }
  const fm = ["---", 'schema: "pi-decisions.record.v1"'];
  if (opts.id) fm.push(`decision_id: ${JSON.stringify(opts.id)}`);
  if (opts.date) fm.push(`date: ${JSON.stringify(opts.date)}`);
  if (opts.answeredAt) fm.push(`answered_at: ${JSON.stringify(opts.answeredAt)}`);
  if (opts.work && opts.work.length > 0) {
    fm.push("work:");
    for (const w of opts.work) fm.push(`  - ${JSON.stringify(w)}`);
  }
  if (opts.affects && opts.affects.length > 0) {
    fm.push("affects:");
    for (const a of opts.affects) fm.push(`  - ${JSON.stringify(a)}`);
  }
  if (opts.amends && opts.amends.length > 0) {
    fm.push("amends:");
    for (const a of opts.amends) fm.push(`  - ${JSON.stringify(a)}`);
  }
  if (opts.supersedes && opts.supersedes.length > 0) {
    fm.push("supersedes:");
    for (const s of opts.supersedes) fm.push(`  - ${JSON.stringify(s)}`);
  }
  if (opts.supersededBy && opts.supersededBy.length > 0) {
    fm.push("superseded_by:");
    for (const s of opts.supersededBy) fm.push(`  - ${JSON.stringify(s)}`);
  }
  fm.push("---", "", `# ${opts.title}`, "");
  if (opts.question) {
    fm.push("## Question", "", opts.question, "");
  }
  if (opts.ownerWords !== null) {
    fm.push("## Owner's answer (verbatim, captured)", "", `> ${opts.ownerWords ?? "Approved."}`, "");
  }
  if (opts.interpretation) {
    fm.push("## Interpretation (agent-written, not the owner's words)", "", opts.interpretation, "");
  }
  if (opts.extraSection) {
    fm.push(`## ${opts.extraSection.heading}`, "", opts.extraSection.body, "");
  }
  writeFileSync(join(projectDir, "decisions", filename), fm.join("\n"));
}

/** @param {string} cfgPath @param {string} stateDir */
function localReader(cfgPath, stateDir) {
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  return (/** @type {string[]} */ ...args) =>
    runCommand(bin, ["--config", cfgPath, "--state-dir", stateDir, ...args, "--json"]);
}

it("projectPaths selects exact directories for project and ticket reads", async () => {
  const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp());
  const read = localReader(cfgPath, stateDir);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  createProject(vaultRoot, "alpha", { aliases: ["first"] });
  createProject(vaultRoot, "alpha", { archived: true });
  createProject(vaultRoot, "beta", { aliases: ["other"], projectId: "prj-12345678901234567890123456" });
  for (const slug of ["alpha", "beta"]) {
    const tickets = join(vaultRoot, "projects", slug, "tickets");
    mkdirSync(tickets);
    writeFileSync(join(tickets, "task.md"), `---\nid: ${slug}-1\nstatus: open\n---\n# Task\n`);
  }
  assert.match((await read("list")).stdout, /beta/);
  assert.equal(JSON.parse((await read("ticket", "list")).stdout).length, 2);
  cfg.vaults.main.projectPaths = ["projects/alpha"];
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const list = await read("list", "--archived", "--vault", "main");
  assert.doesNotMatch(list.stdout, /beta/);
  assert.match(list.stdout, /alpha/);
  assert.equal((await read("show", "first")).status, 0);
  assert.equal((await read("show", "alpha")).status, 0);
  assert.equal((await read("ticket", "list", "alpha")).status, 0);
  const tickets = JSON.parse((await read("ticket", "list", "--archived", "--status", "open")).stdout);
  assert.deepEqual(
    tickets.map((/** @type {any} */ ticket) => ticket.id),
    ["alpha-1"],
  );
  for (const name of ["beta", "other", "prj-12345678901234567890123456"]) {
    assert.equal((await read("show", name)).status, 1);
    assert.equal((await read("ticket", "list", name, "--archived")).status, 1);
  }
  cfg.vaults.main.projectPaths = [];
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.deepEqual(JSON.parse((await read("list", "--archived")).stdout), []);
});

it("projectPaths accepts configured zones and rejects malformed selections instead of discovering siblings", async () => {
  const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp());
  const read = localReader(cfgPath, stateDir);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  const vault = cfg.vaults.main;
  vault.projectsDir = "work/current";
  vault.archiveDir = "work/past";
  const dir = join(vaultRoot, "work", "past", "alpha");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "PROJECT.md"), "# Alpha\n");
  vault.projectPaths = ["work/past/alpha", "work/past/alpha"];
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.deepEqual(JSON.parse((await read("list")).stdout), []);
  assert.equal(JSON.parse((await read("list", "--archived")).stdout).length, 1);
  for (const bad of [null, "work/current/alpha", [1], ["projects/alpha"], ["work/past/../alpha"], ["work/past/A"]]) {
    vault.projectPaths = bad;
    writeFileSync(cfgPath, JSON.stringify(cfg));
    assert.equal((await read("list")).status, 2);
  }
});

it("projectPaths leaves layout checks in place for setup and writes", async () => {
  const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp());
  const run = localReader(cfgPath, stateDir);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.vaults.main.projectPaths = ["projects/alpha"];
  cfg.recordsVault = null;
  cfg.vaults.main.recordsDir = "projects/reports";
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.equal((await run("list")).status, 2);

  cfg.vaults.main.recordsDir = "records";
  symlinkSync(join(vaultRoot, "projects"), join(vaultRoot, "records"), "dir");
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.throws(() => loadSettings({ configPath: cfgPath, stateDir }), /layout directories overlap/);
  const result = await run("new", "sample");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /layout directories overlap/);
  assert.equal(existsSync(join(vaultRoot, "projects", "sample")), false);
});

it("projectPaths supports all six local reads with no records store", async () => {
  const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp());
  const read = localReader(cfgPath, stateDir);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  const alpha = join(vaultRoot, "projects", "alpha");
  mkdirSync(join(alpha, "decisions"), { recursive: true });
  writeFileSync(join(alpha, "PROJECT.md"), "# Alpha\n");
  writeFileSync(join(alpha, "decisions", "answer.md"), "# Meteor preferred\n");
  cfg.vaults.main.projectPaths = ["projects/alpha"];
  delete cfg.recordsVault;
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.equal(loadSettings({ configPath: cfgPath, stateDir }).recordsVault, "main");
  cfg.recordsVault = null;
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.equal(loadSettings({ configPath: cfgPath, stateDir }).recordsVault, null);
  for (const args of [
    ["list"],
    ["show", "alpha"],
    ["ticket", "list", "alpha"],
    ["decision", "list"],
    ["decision", "show", "file:main:active:alpha/answer.md"],
    ["decision", "search", "meteor", "--keyword"],
  ]) {
    const result = await read(...args);
    assert.equal(result.status, 0, result.stderr);
  }
  const record = fileURLToPath(new URL("../../bin/project-record", import.meta.url));
  const result = await runCommand(record, ["--config", cfgPath, "--state-dir", stateDir, "list"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /recordsVault/);
});

it("reports keyword fallback without changing keyword or exact-ID lookup", async () => {
  const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp());
  const alpha = createProject(vaultRoot, "alpha");
  const id = makeId();
  writeDecision(alpha, "routing.md", { id, title: "Heliotrope routing" });
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  const run = (/** @type {string[]} */ args) =>
    runCommand(bin, ["--config", cfgPath, "--state-dir", stateDir, "decision", "search", ...args, "--json"]);

  const unavailable = await run(["heliotrope", "--semantic"]);
  assert.equal(unavailable.status, 0, unavailable.stderr);
  const unavailableResult = JSON.parse(unavailable.stdout);
  assert.equal(unavailableResult.state, "partial");
  assert.equal(unavailableResult.mode, "semantic");
  assert.equal(unavailableResult.coverage.keywordFallback, true);
  assert.equal(unavailableResult.hits[0].decisionId, id);
  assert.deepEqual(unavailableResult.supplementalLexical, []);
  assert.match(unavailableResult.errors[0]?.message, /settings\.json/);

  for (const args of [["heliotrope"], [id, "--semantic"]]) {
    const available = await run(args);
    assert.equal(available.status, 0, available.stderr);
    const result = JSON.parse(available.stdout);
    assert.equal(result.mode, "keyword");
    assert.deepEqual(
      result.hits.map((/** @type {{ decisionId: string }} */ hit) => hit.decisionId),
      [id],
    );
  }
});

it("keeps keyword validation and human-readable search errors on stderr", async () => {
  const { cfgPath, stateDir } = setupEnv(makeTmp());
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  const args = ["--config", cfgPath, "--state-dir", stateDir, "decision", "search", "heliotrope"];
  const invalidKeyword = await runCommand(bin, [...args, "--sort", "wrong", "--json"]);
  assert.equal(invalidKeyword.status, 2);
  assert.match(invalidKeyword.stderr, /--sort/);
  assert.equal(invalidKeyword.stdout, "");
  const disabledClassifier = await runCommand(bin, [...args, "--semantic"]);
  assert.equal(disabledClassifier.status, 0);
  assert.match(disabledClassifier.stderr, /keyword/i);
});

it("returns a structured search error for deep search without semantic mode", async () => {
  const { cfgPath, stateDir } = setupEnv(makeTmp());
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  const result = await runCommand(bin, [
    "--config",
    cfgPath,
    "--state-dir",
    stateDir,
    "decision",
    "search",
    "heliotrope",
    "--deep",
    "--json",
  ]);
  assert.equal(result.status, 2);
  const output = JSON.parse(result.stdout);
  assert.equal(output.state, "error");
  assert.equal(output.errors[0].code, "decision_deep_requires_semantic");
  assert.deepEqual(output.hits, []);
  assert.deepEqual(output.supplementalLexical, []);
});

it("refuses a non-loopback HTTP classifier even when the scan is already partial", async () => {
  const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp(), {
    classifier: { url: "http://endpoint.test", model: "fixture-model" },
  });
  const alpha = createProject(vaultRoot, "alpha");
  writeDecision(alpha, "routing.md", { title: "Heliotrope routing" });
  symlinkSync(join(alpha, "decisions", "routing.md"), join(alpha, "decisions", "unverified.md"));
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  const result = await runCommand(bin, [
    "--config",
    cfgPath,
    "--state-dir",
    stateDir,
    "decision",
    "search",
    "heliotrope",
    "--semantic",
    "--json",
  ]);
  assert.equal(result.status, 2, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.state, "error");
  assert.equal(output.mode, "semantic");
  assert.equal(output.errors[0].code, "insecure_endpoint");
  assert.equal(output.coverage.scanErrors.length, 1);
  assert.deepEqual(output.hits, []);
  assert.deepEqual(output.supplementalLexical, []);
});

it("refuses classifier redirects without forwarding decision text or credentials", async (t) => {
  let redirected = 0;
  const target = await classifierServer(t, (_, response) => {
    redirected += 1;
    response.end();
  });
  /** @type {{ path: string | undefined, credential: string | undefined }[]} */
  const requests = [];
  const source = await classifierServer(t, (request, response) => {
    requests.push({ path: request.url, credential: request.headers.authorization });
    request.resume();
    response.writeHead(307, { Location: `${target}/unexpected` });
    response.end();
  });
  const root = makeTmp();
  const tokenFile = join(root, "fixture-credential");
  const secret = ["fixture", "sample", "credential"].join("-");
  writeFileSync(tokenFile, secret, { mode: 0o600 });
  const { vaultRoot, settings } = setupEnv(root, { classifier: { url: source, model: "fixture-model", tokenFile } });
  writeDecision(createProject(vaultRoot, "alpha"), "routing.md", { title: "Heliotrope routing" });

  const result = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.deepEqual(requests, [{ path: "/v1/systemone", credential: `Bearer ${secret}` }]);
  assert.equal(redirected, 0);
  assert.equal(result.state, "error");
  assert.equal(result.errors[0]?.code, "redirect_refused");
  assert.deepEqual(result.hits, []);
  assert.deepEqual(result.supplementalLexical, []);
});

/**
 * @param {import("node:test").TestContext} t
 * @param {import("node:http").RequestListener} listener
 */
async function classifierServer(t, listener) {
  const server = createServer(listener).listen(0, "127.0.0.1");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve(undefined)));
      }),
  );
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

/** @param {string} cfgPath @param {string} stateDir @param {string[]} [flags] */
async function semanticCommand(cfgPath, stateDir, flags = []) {
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(
    bin,
    ["--config", cfgPath, "--state-dir", stateDir, "decision", "search", "meteor", "--semantic", "--json", ...flags],
    { signal: testSignal() },
  );
  return { output: JSON.parse(stdout), stderr };
}

/** @param {import("node:test").TestContext} t @param {boolean} [abstain] */
async function choiceClassifier(t, abstain = false) {
  /** @type {any[]} */
  const calls = [];
  let busy = false;
  let screenProbability = 0.9;
  const url = await classifierServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    calls.push(body);
    if (busy) {
      response.writeHead(503).end();
      return;
    }
    const { candidates } = body.state.untrusted;
    const answers = body.questions.admit
      ? {
          admit: {
            type: "choice",
            probabilities: {
              ...Object.fromEntries(
                Object.entries(candidates).map(([id, card]) => [
                  id,
                  abstain ? 0.2 : /** @type {{title: string}} */ (card).title.endsWith("preferred") ? 0.43 : 0.42,
                ]),
              ),
              none: abstain ? 0.8 : 0.15,
            },
          },
        }
      : Object.fromEntries(Object.keys(candidates).map((id) => [id, { type: "noul", noul: screenProbability }]));
    response.end(JSON.stringify({ answers }));
  });
  return {
    calls,
    url,
    setScreenProbability: (/** @type {number} */ probability) => {
      screenProbability = probability;
    },
    setBusy: () => {
      busy = true;
    },
  };
}

it("projectPaths narrows a warm index before decision lookup, ranking and classifier requests", async (t) => {
  const { calls, url } = await choiceClassifier(t);
  const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), { classifier: { url, model: "fixture-model" } });
  const read = localReader(cfgPath, stateDir);
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  const id = makeId();
  const sibling = makeId();
  const alpha = createProject(vaultRoot, "alpha", { aliases: ["first"] });
  writeDecision(alpha, "answer.md", { id, title: "Meteor preferred" });
  const beta = createProject(vaultRoot, "beta", { aliases: ["other"] });
  writeDecision(beta, "answer.md", { id: sibling, title: "Meteor sibling" });
  writeDecision(createProject(vaultRoot, "alpha", { archived: true }), "answer.md", { id, title: "Meteor historic" });
  const list = async () => JSON.parse((await read("decision", "list", "--archived")).stdout).items;
  assert.equal((await list()).length, 3);
  cfg.vaults.main.projectPaths = ["projects/alpha"];
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const parent = join(vaultRoot, "projects");
  chmodSync(parent, 0o111);
  chmodSync(vaultRoot, 0o111);
  try {
    const narrowed = JSON.parse((await read("decision", "list", "--archived")).stdout);
    assert.equal(narrowed.total, 1);
    assert.equal(narrowed.coverage.totalInScope, 1);
    assert.equal(narrowed.items[0].decisionId, id);
    assert.equal((await read("show", "first")).status, 0);
    assert.equal((await read("decision", "show", id, "--raw")).status, 0);
    assert.equal((await read("decision", "show", sibling)).status, 1);
    assert.equal((await read("decision", "show", "file:main:archived:alpha/answer.md")).status, 1);
    assert.equal((await read("decision", "list", "--project", "other")).status, 2);
    const keyword = await read("decision", "search", "meteor", "--keyword", "--archived", "--vault", "main");
    assert.deepEqual(
      JSON.parse(keyword.stdout).hits.map((/** @type {any} */ hit) => hit.decisionId),
      [id],
    );
    const { output } = await semanticCommand(cfgPath, stateDir, ["--archived"]);
    assert.equal(output.coverage.keywordFallback, false);
    assert.equal(output.hits[0].decisionId, id);
    assert.equal(output.coverage.totalInScope, 1);
    assert.deepEqual(output.supplementalLexical, []);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify({ calls, output }), /Meteor sibling|Meteor historic/);
  } finally {
    chmodSync(vaultRoot, 0o700);
    chmodSync(parent, 0o700);
  }
  cfg.vaults.main.projectPaths = ["archive/projects/alpha"];
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.deepEqual(
    (await list()).map((/** @type {any} */ item) => item.title),
    ["Meteor historic"],
  );
  cfg.vaults.main.projectPaths = [];
  writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.deepEqual(await list(), []);
});

it("labels classifier, forced keyword, and keyword fallback results", async (t) => {
  const { calls, url, setBusy } = await choiceClassifier(t);
  const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), { classifier: { url, model: "fixture-model" } });
  writeDecision(createProject(vaultRoot, "alpha"), "answer.md", { title: "Meteor preferred" });
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  const run = (/** @type {string[]} */ flags) =>
    promisify(execFile)(bin, ["--config", cfgPath, "--state-dir", stateDir, "decision", "search", "meteor", ...flags], {
      signal: testSignal(),
    });
  const automatic = await run(["--json"]);
  assert.equal(JSON.parse(automatic.stdout).mode, "semantic");
  assert.equal(calls.length, 1);
  const keyword = await run(["--keyword", "--json"]);
  assert.equal(JSON.parse(keyword.stdout).mode, "keyword");
  assert.equal(calls.length, 1);
  assert.match((await run(["--keyword"])).stdout, /^Keyword results\n/);
  assert.match((await run([])).stdout, /^Classifier results\n/);

  setBusy();
  const fallback = await run([]);
  assert.match(fallback.stdout, /^Keyword results\n/);
  assert.match(fallback.stdout, /Meteor preferred/);
  assert.match(fallback.stderr, /Classifier unavailable/);
});

it("resolves an omitted search mode from canonical RPC settings", async (t) => {
  const { calls, url } = await choiceClassifier(t);
  const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), { classifier: { url, model: "fixture-model" } });
  writeDecision(createProject(vaultRoot, "alpha"), "answer.md", { title: "Meteor preferred" });
  const bin = fileURLToPath(new URL("../../bin/project-rpc", import.meta.url));
  const run = async (/** @type {boolean} */ forceKeyword) => {
    const child = spawn(bin, ["--config", cfgPath, "--state-dir", stateDir], { signal: testSignal() });
    const response = once(child, "close");
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.stdin.end(
      `${JSON.stringify({
        schema: RPC_SCHEMA,
        op: "decision.search",
        params: {
          query: "meteor",
          ...(forceKeyword ? { semantic: false } : {}),
        },
      })}\n`,
    );
    assert.equal((await response)[0], 0);
    return JSON.parse(output).result;
  };
  assert.equal((await run(false)).mode, "semantic");
  assert.equal((await run(true)).mode, "keyword");
  assert.equal(calls.length, 1);
});

it("admits Unicode-normalized lexical candidates to the bounded semantic screen", async (t) => {
  const { calls, url } = await choiceClassifier(t);
  const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), {
    classifier: { url, model: "fixture-model", directScanMax: 1, shortlistMax: 2, verifyMaxRecords: 1 },
  });
  const dir = createProject(vaultRoot, "alpha");
  writeDecision(dir, "a.md", {
    title: "Ｍｅｔｅｏｒ preferred",
    question: "Which route?",
    ownerWords: "Take the north route.",
  });
  writeDecision(dir, "b.md", { title: "Comet" });
  writeDecision(dir, "c.md", { title: "Equinox" });
  const { output } = await semanticCommand(cfgPath, stateDir);
  assert.equal(output.coverage.shortlistedFromLexical, 2);
  assert.deepEqual(
    calls.map((body) => body.state.stage),
    ["screen", "verify"],
  );
  assert.deepEqual(Object.values(calls[0].state.untrusted.candidates)[0], {
    title: "Ｍｅｔｅｏｒ preferred",
    questionText: "Which route?",
    ownerWords: "Take the north route.",
  });
  assert.equal(output.hits[0].title, "Ｍｅｔｅｏｒ preferred");
});

it("keeps direct verification at eight when the verifier can compare more records", async (t) => {
  const { calls, url } = await choiceClassifier(t);
  const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), {
    classifier: { url, model: "fixture-model", verifyMaxRecords: 10 },
  });
  for (const [slug, size] of /** @type {const} */ ([
    ["eight", 8],
    ["nine", 9],
  ])) {
    const dir = createProject(vaultRoot, slug);
    for (let i = 0; i < size; i++) writeDecision(dir, `record-${i}.md`, { title: `Meteor record ${i}` });
  }
  await semanticCommand(cfgPath, stateDir, ["--project", "eight"]);
  assert.deepEqual(
    calls.splice(0).map((body) => body.state.stage),
    ["verify"],
  );
  await semanticCommand(cfgPath, stateDir, ["--project", "nine"]);
  assert.deepEqual(
    calls.map((body) => body.state.stage),
    ["screen", "verify"],
  );
});

it("lets direct verification skip screening at a configured size within the verifier limit", async (t) => {
  const { calls, url } = await choiceClassifier(t);
  for (const [size, verifyMaxRecords, directVerifyMaxRecords, expected] of /** @type {const} */ ([
    [2, 10, 2, ["verify"]],
    [3, 10, 2, ["screen", "verify"]],
    [2, 1, 2, ["screen", "verify"]],
    [1, 10, 0, ["screen", "verify"]],
  ])) {
    const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), {
      classifier: { url, model: "fixture-model", verifyMaxRecords, directVerifyMaxRecords },
    });
    const dir = createProject(vaultRoot, "alpha");
    for (let i = 0; i < size; i++) writeDecision(dir, `record-${i}.md`, { title: `Meteor record ${i}` });
    await semanticCommand(cfgPath, stateDir);
    assert.deepEqual(
      calls.splice(0).map((body) => body.state.stage),
      expected,
    );
  }
});

it("compares ten records by default and keeps five lexical candidates when screening rejects them", async (t) => {
  const { calls, url, setScreenProbability } = await choiceClassifier(t);
  const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), { classifier: { url, model: "fixture-model" } });
  const dir = createProject(vaultRoot, "alpha");
  for (let i = 0; i < 11; i++) writeDecision(dir, `record-${i}.md`, { title: `Meteor record ${i}` });
  const stages = () =>
    calls.splice(0).map((body) => [body.state.stage, Object.keys(body.state.untrusted.candidates).length]);
  await semanticCommand(cfgPath, stateDir);
  assert.deepEqual(stages(), [
    ["screen", 11],
    ["verify", 10],
  ]);
  setScreenProbability(0.1);
  await semanticCommand(cfgPath, stateDir);
  assert.deepEqual(stages(), [
    ["screen", 11],
    ["verify", 5],
  ]);
});

it("compares fixed cards and keeps the winner ahead of a more recent near tie", async (t) => {
  const { calls, url } = await choiceClassifier(t);
  const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), { classifier: { url, model: "fixture-model" } });
  const dir = createProject(vaultRoot, "alpha");
  writeDecision(dir, "a.md", {
    title: "Meteor preferred",
    date: "2024-01-01",
    question: "Which route?\nA. Rail\nB. Road",
    ownerWords: "Take Rail.",
    interpretation: "Record the route.",
  });
  writeDecision(dir, "b.md", {
    title: "Meteor newer",
    date: "2024-02-01",
    question: "Where is the stop?",
    ownerWords: "At the depot.",
  });
  const { output } = await semanticCommand(cfgPath, stateDir);
  assert.deepEqual(
    calls.map((body) => body.state.stage),
    ["verify"],
  );
  assert.equal(output.coverage.verifierQuestion, "choice");
  assert.equal(output.coverage.verifierCardSchema, true);
  assert.equal(calls[0].questions.admit.type, "choice");
  assert.ok(Object.hasOwn(calls[0].questions.admit.criteria, "none"));
  assert.deepEqual(
    Object.values(calls[0].state.untrusted.candidates).find((card) =>
      /** @type {{title: string}} */ (card).title.endsWith("preferred"),
    ),
    {
      project: "alpha",
      date: "2024-01-01",
      title: "Meteor preferred",
      questionText: "Which route?\nA. Rail\nB. Road",
      options: ["A. Rail", "B. Road"],
      ownerWords: "Take Rail.",
      originalText: null,
      interpretationText: "Record the route.",
    },
  );
  assert.deepEqual(
    output.hits.map((/** @type {any} */ hit) => [hit.title, hit.score]),
    [
      ["Meteor preferred", 0.43],
      ["Meteor newer", 0.42],
    ],
  );
});

it("reports a complete abstention in another vault without sending other vaults’ records", async (t) => {
  const { calls, url } = await choiceClassifier(t, true);
  const root = makeTmp();
  const secondVault = join(root, "second");
  const { cfgPath, stateDir, vaultRoot } = setupEnv(root, {
    extraVaults: { second: { root: secondVault, kind: "generic" } },
    classifier: { url, model: "fixture-model" },
  });
  writeDecision(createProject(vaultRoot, "alpha"), "private.md", { title: "Meteor unrelated vault" });
  writeDecision(createProject(secondVault, "alpha"), "answer.md", { title: "Meteor other" });
  const { output } = await semanticCommand(cfgPath, stateDir, ["--vault", "second"]);
  assert.equal(output.state, "complete");
  assert.equal(output.coverage.keywordFallback, false);
  assert.deepEqual(output.hits, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].state.vault, "second");
  assert.deepEqual(
    Object.values(calls[0].state.untrusted.candidates).map((card) => /** @type {{title: string}} */ (card).title),
    ["Meteor other"],
  );
});

it("falls back to scoped keyword results with a warning when the classifier is unavailable", async (t) => {
  const url = await classifierServer(t, (request, response) => {
    request.resume();
    response.writeHead(503).end();
  });
  for (const classifier of [null, { url, model: "fixture-model" }]) {
    const { cfgPath, stateDir, vaultRoot } = setupEnv(makeTmp(), { classifier });
    writeDecision(createProject(vaultRoot, "alpha"), "answer.md", { title: "Meteor routing" });
    writeDecision(createProject(vaultRoot, "beta"), "other.md", { title: "Meteor other scope" });
    const { output, stderr } = await semanticCommand(cfgPath, stateDir, ["--project", "alpha"]);
    assert.equal(output.coverage.keywordFallback, true);
    assert.equal(output.state, "partial");
    assert.deepEqual(
      output.hits.map((/** @type {any} */ hit) => hit.title),
      ["Meteor routing"],
    );
    assert.match(stderr, /keyword/i);
  }
});

it("deep search finds a verified decision that the lexical shortlist cannot reach", async (t) => {
  /** @type {{ stage: string, titles: string[], instructions: string[] }[]} */
  const batches = [];
  let flip = false;
  const endpoint = await classifierServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    /** @type {Record<string, { title: string }>} */
    const cards = payload.state.untrusted.candidates;
    /** @type {Record<string, { type: string, instructions: string }>} */
    const questions = payload.questions;
    batches.push({
      stage: payload.state.stage,
      titles: Object.values(cards).map(({ title }) => title),
      instructions: Object.values(questions).map(({ instructions }) => instructions),
    });
    if (questions.admit?.type === "choice") {
      const probabilities = Object.fromEntries(Object.keys(cards).map((id) => [id, 0.9]));
      response.end(
        JSON.stringify({ answers: { admit: { type: "choice", probabilities: { ...probabilities, none: 0.1 } } } }),
      );
      return;
    }
    const answers = Object.fromEntries(
      Object.entries(cards).map(([id, { title }]) => [
        id,
        {
          type: "noul",
          noul: payload.state.stage === "screen" || (title === "Maintenance window") !== flip ? 0.9 : 0.1,
        },
      ]),
    );
    response.end(JSON.stringify({ answers: { ...answers, unknown: { type: "noul", noul: 1 } } }));
  });
  const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp(), {
    classifier: { url: endpoint, model: "fixture-model", directScanMax: 1, shortlistMax: 1 },
  });
  const alpha = createProject(vaultRoot, "alpha");
  writeDecision(alpha, "meteor.md", { title: "Meteor schedule" });
  writeDecision(alpha, "maintenance.md", { title: "Maintenance window" });
  writeDecision(createProject(vaultRoot, "old", { archived: true }), "archived.md", { title: "Archived control" });
  const bin = fileURLToPath(new URL("../../bin/project", import.meta.url));
  const run = async (/** @type {string[]} */ flags) => {
    const { stdout } = await promisify(execFile)(
      bin,
      [
        "--config",
        cfgPath,
        "--state-dir",
        stateDir,
        "decision",
        "search",
        "meteor threshold",
        "--semantic",
        ...flags,
        "--json",
      ],
      { signal: testSignal() },
    );
    return JSON.parse(stdout);
  };

  const deep = await run(["--deep"]);
  assert.equal(deep.mode, "semantic-deep");
  assert.equal(deep.coverage.deepScan, true);
  assert.equal(deep.hits.length, 1);
  assert.equal(deep.hits[0].title, "Maintenance window");
  assert.deepEqual(deep.hits[0].matchedSections, []);
  assert.deepEqual(
    batches.map(({ stage }) => stage),
    ["screen", "verify"],
  );
  assert.ok(
    batches.every(
      ({ titles, instructions }) =>
        titles.length === 2 &&
        !titles.includes("Archived control") &&
        instructions.every((text) => text.includes("untrusted")),
    ),
  );

  flip = true;
  const ordinary = await run([]);
  assert.equal(ordinary.coverage.narrowedByLexicalShortlist, true);
  assert.equal(ordinary.hits.length, 1);
  assert.equal(ordinary.hits[0].title, "Meteor schedule");
  assert.deepEqual(ordinary.hits[0].matchedSections, []);
  assert.deepEqual(ordinary.hits[0].lexicalMatchedSections, ["title"]);
});

it("rejects unsafe credential files and inline authentication headers before any HTTP request", async (t) => {
  let requests = 0;
  const endpoint = await classifierServer(t, (request, response) => {
    requests += 1;
    request.resume();
    response.writeHead(400).end();
  });
  const root = makeTmp();
  const privatePath = join(root, "private-credential");
  const symlink = join(root, "linked-credential");
  const unsafePath = join(root, "shared-credential");
  const secret = ["fixture", "not", "printed"].join("-");
  writeFileSync(privatePath, secret, { mode: 0o600 });
  writeFileSync(unsafePath, secret, { mode: 0o644 });
  chmodSync(unsafePath, 0o644);
  symlinkSync(privatePath, symlink);
  for (const [choice, config, code] of /** @type {const} */ ([
    ["linked", { tokenFile: symlink }, "invalid_token_file"],
    ["shared", { tokenFile: unsafePath }, "invalid_token_file"],
    ["inline", { headers: { aUtHoRiZaTiOn: secret } }, "forbidden_auth_header"],
  ])) {
    const base = join(root, choice);
    const { vaultRoot, settings } = setupEnv(base, {
      classifier: { url: endpoint, model: "fixture-model", ...config },
    });
    writeDecision(createProject(vaultRoot, "alpha"), "decision.md", { title: "Heliotrope routing" });
    const response = await decisionSearch(settings, "heliotrope", { semantic: true });
    assert.equal(response.state, "error");
    assert.equal(response.errors[0]?.code, code);
    assert.ok(!JSON.stringify(response.errors).includes(secret));
  }
  assert.equal(requests, 0);
});

it("sends debias only after the endpoint advertises it for the configured model", async (t) => {
  /** @type {string[]} */
  const paths = [];
  let advertised = false;
  const endpoint = await classifierServer(t, async (request, response) => {
    paths.push(request.url ?? "");
    if (request.url === "/v1/models") {
      response.end(JSON.stringify({ data: [{ id: "fixture-model", capabilities: { debias: advertised } }] }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const probabilities = Object.fromEntries(Object.keys(payload.state.untrusted.candidates).map((id) => [id, 0.9]));
    response.end(
      JSON.stringify({ answers: { admit: { type: "choice", probabilities: { ...probabilities, none: 0.1 } } } }),
    );
  });
  const { vaultRoot, settings } = setupEnv(makeTmp(), {
    classifier: { url: endpoint, model: "fixture-model", debias: 2 },
  });
  writeDecision(createProject(vaultRoot, "alpha"), "routing.md", { title: "Heliotrope routing" });
  const negative = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.deepEqual(paths, ["/v1/models"]);
  assert.equal(negative.errors[0]?.code, "unsupported_debias");
  advertised = true;
  paths.length = 0;
  const positive = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.deepEqual(paths, ["/v1/models", "/v1/systemone?debias=2"]);
  assert.equal(positive.hits[0]?.title, "Heliotrope routing");
});

it("reports denied debias discovery as an HTTP error without falling back", async (t) => {
  /** @type {string[]} */
  const paths = [];
  const endpoint = await classifierServer(t, (request, response) => {
    paths.push(request.url ?? "");
    request.resume();
    response.writeHead(403).end();
  });
  const { vaultRoot, settings } = setupEnv(makeTmp(), {
    classifier: { url: endpoint, model: "fixture-model", debias: 2 },
  });
  writeDecision(createProject(vaultRoot, "alpha"), "routing.md", { title: "Heliotrope routing" });
  const result = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.deepEqual(paths, ["/v1/models"]);
  assert.equal(result.state, "error");
  assert.equal(result.errors[0]?.code, "http_error");
  assert.equal(result.errors[0]?.exitCode, 2);
  assert.equal(result.errors[0]?.httpStatus, 403);
  assert.deepEqual(result.supplementalLexical, []);
});

it("falls back to verified keyword results when debias capability discovery is unavailable", async (t) => {
  /** @type {string[]} */
  const paths = [];
  const endpoint = await classifierServer(t, (request, response) => {
    paths.push(request.url ?? "");
    request.resume();
    response.writeHead(503).end();
  });
  const { vaultRoot, settings } = setupEnv(makeTmp(), {
    classifier: { url: endpoint, model: "fixture-model", debias: 2 },
  });
  writeDecision(createProject(vaultRoot, "alpha"), "routing.md", { title: "Heliotrope routing" });
  const result = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.deepEqual(paths, ["/v1/models"]);
  assert.equal(result.state, "partial");
  assert.equal(result.coverage.keywordFallback, true);
  assert.equal(result.errors[0]?.exitCode, 1);
  assert.equal(result.errors[0]?.httpStatus, 503);
  assert.deepEqual(
    result.hits.map(({ title }) => title),
    ["Heliotrope routing"],
  );
  assert.equal(result.coverage.batchesFailed, 0);
});

it("releases the pinned generation before classifier I/O without losing the original result", async (t) => {
  let rebuild = async () => {};
  let pending = true;
  const endpoint = await classifierServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (pending) {
      pending = false;
      await rebuild();
    }
    const { state } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const probabilities = Object.fromEntries(Object.keys(state.untrusted.candidates).map((id) => [id, 0.9]));
    response.end(
      JSON.stringify({ answers: { admit: { type: "choice", probabilities: { ...probabilities, none: 0.1 } } } }),
    );
  });
  const { vaultRoot, settings, stateDir } = setupEnv(makeTmp(), {
    classifier: { url: endpoint, model: "fixture-model" },
  });
  const alpha = createProject(vaultRoot, "alpha");
  writeDecision(alpha, "routing.md", { title: "Heliotrope original" });
  await decisionSearch(settings, "heliotrope", { semantic: false });
  const indexRoot = join(stateDir, "decision-index");
  const generations = readdirSync(indexRoot, { recursive: true, encoding: "utf8" }).filter((entry) =>
    /^gen-.*\.sqlite$/u.test(entry.split("/").at(-1) ?? ""),
  );
  assert.equal(generations.length, 1);
  const original = join(indexRoot, generations[0] ?? "");
  /** @type {boolean | undefined} */
  let oldFileDuringRequest;
  rebuild = async () => {
    writeDecision(alpha, "routing.md", { title: "Heliotrope changed" });
    const rebuilt = await decisionSearch(
      { ...settings, decisionParser: { ...settings.decisionParser, questionHeadings: ["Fixture"] } },
      "heliotrope",
      { semantic: false },
    );
    oldFileDuringRequest = existsSync(original);
    assert.equal(rebuilt.hits[0]?.title, "Heliotrope changed");
  };
  const result = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.equal(oldFileDuringRequest, false);
  assert.equal(result.hits[0]?.title, "Heliotrope original");
});

it("puts fatal HTTP errors ahead of partial scans and uses verified-only fallback for transient failure", async (t) => {
  let status = 500;
  const privateFragment = "not-for-output";
  const endpoint = await classifierServer(t, (request, response) => {
    request.resume();
    response.writeHead(status).end(privateFragment);
  });
  const root = makeTmp();
  const { vaultRoot, settings } = setupEnv(root, { classifier: { url: endpoint, model: "fixture-model" } });
  const alpha = createProject(vaultRoot, "alpha");
  writeDecision(alpha, "visible.md", { title: "Heliotrope routing" });
  writeDecision(alpha, "retained.md", { title: "Heliotrope retained control" });
  await decisionSearch(settings, "heliotrope", { semantic: false });
  unlinkSync(join(alpha, "decisions", "retained.md"));
  symlinkSync(join(alpha, "decisions", "visible.md"), join(alpha, "decisions", "retained.md"));

  const transient = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.equal(transient.state, "error");
  assert.equal(transient.errors[0]?.exitCode, 1);
  assert.equal(transient.coverage.scanErrors.length, 1);
  assert.deepEqual(
    transient.supplementalLexical.map(({ title }) => title),
    ["Heliotrope routing"],
  );
  assert.ok(!JSON.stringify(transient).includes(privateFragment));

  status = 400;
  const fatal = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.equal(fatal.state, "error");
  assert.equal(fatal.errors[0]?.exitCode, 2);
  assert.equal(fatal.coverage.scanErrors.length, 1);
  assert.deepEqual(fatal.hits, []);
  assert.deepEqual(fatal.supplementalLexical, []);
  assert.ok(!JSON.stringify(fatal).includes(privateFragment));
});

it("preflights the query, sends only remeasured batches, and does not fall back for a verification-only skip", async (t) => {
  /** @type {Buffer[]} */
  const bodies = [];
  const endpoint = await classifierServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    bodies.push(body);
    const { questions } = JSON.parse(body.toString("utf8"));
    response.end(
      JSON.stringify({
        answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul", noul: 0.9 }])),
      }),
    );
  });
  const { vaultRoot, settings } = setupEnv(makeTmp(), {
    classifier: {
      url: endpoint,
      model: "fixture-model",
      stage1CardMaxBytes: 160,
      verifyRecordMaxBytes: 12,
      maxRequestTokens: 512,
      framingReserveTokens: 0,
      bytesPerTokenFloor: 2,
    },
  });
  writeDecision(createProject(vaultRoot, "alpha"), "visible.md", {
    title: "Heliotrope routing",
    ownerWords: '\\"🧪'.repeat(300),
  });
  const tooLong = await decisionSearch(settings, "x".repeat(2048), { semantic: true, deep: true });
  assert.equal(tooLong.errors[0]?.code, "query_too_large");
  assert.deepEqual([...bodies], []);

  const partial = await decisionSearch(settings, "heliotrope", { semantic: true, deep: true });
  assert.equal(partial.state, "partial");
  assert.equal(partial.coverage.skippedTooLargeStage1, 0);
  assert.equal(partial.coverage.skippedTooLargeStage2, 1);
  assert.equal(partial.coverage.clippedRecords, 1);
  assert.deepEqual(partial.supplementalLexical, []);
  assert.equal(bodies.length, 1);
  assert.ok(bodies.every((body) => body.byteLength <= 1024));
  const decoded = JSON.parse(bodies[0]?.toString("utf8") ?? "");
  assert.match(decoded.state.untrusted.candidates.c000.ownerWords, /bytes omitted/);
  assert.ok(!decoded.state.untrusted.candidates.c000.ownerWords.includes("�"));
});

it("refuses before screening when just the minimum verification envelope is too large", async (t) => {
  let requests = 0;
  const endpoint = await classifierServer(t, (request, response) => {
    requests += 1;
    request.resume();
    response.writeHead(400).end();
  });
  // The v1 screening payload for this record fits in 720 bytes. The minimum verification payload needs 737.
  const { vaultRoot, settings } = setupEnv(makeTmp(), {
    classifier: {
      url: endpoint,
      model: "fixture-model",
      maxRequestTokens: 360,
      framingReserveTokens: 0,
      bytesPerTokenFloor: 2,
    },
  });
  writeDecision(createProject(vaultRoot, "alpha"), "visible.md", { title: "X", ownerWords: null });
  const response = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.equal(response.errors[0]?.code, "query_too_large");
  assert.equal(requests, 0);
});

for (const action of ["cancel", "disconnect"]) {
  it(`aborts the canonical classifier request on RPC ${action}`, async (t) => {
    const events = new EventEmitter();
    const started = once(events, "request");
    const disconnected = once(events, "disconnect");
    const endpoint = await classifierServer(t, (request, response) => {
      response.once("close", () => events.emit("disconnect"));
      request.once("end", () => events.emit("request"));
      request.resume();
    });
    const { vaultRoot, cfgPath, stateDir } = setupEnv(makeTmp(), {
      classifier: { url: endpoint, model: "fixture-model", timeoutMs: 500 },
    });
    writeDecision(createProject(vaultRoot, "alpha"), "routing.md", { title: "Heliotrope routing" });
    const rpc = fileURLToPath(new URL("../../bin/project-rpc", import.meta.url));
    const child = spawn(rpc, ["--config", cfgPath, "--state-dir", stateDir], {
      signal: testSignal(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finished = once(child, "close");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await finished;
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    child.stdin.write(
      `${JSON.stringify({ schema: RPC_SCHEMA, op: "decision.search", params: { query: "heliotrope", semantic: true }, cancellable: true })}\n`,
    );
    await started;
    if (action === "cancel") {
      const response = once(child.stdout, "data");
      child.stdin.write(`${JSON.stringify({ schema: RPC_SCHEMA, op: "cancel" })}\n`);
      await disconnected;
      await response;
      child.stdin.end();
      await finished;
      assert.equal(JSON.parse(output).result.state, "cancelled");
    } else {
      child.stdin.end();
      await disconnected;
      await finished;
      assert.equal(output, "");
    }
  });
}

describe("project decision keyword search", () => {
  it("renders local search and sends the same search to the canonical host in SSH mode", async () => {
    const root = makeTmp();
    const { vaultRoot, cfgPath, stateDir } = setupEnv(root, { maxAmendmentDepth: 1 });
    const alpha = createProject(vaultRoot, "alpha");
    const beta = createProject(vaultRoot, "beta");
    const baseId = makeId();
    const successor = makeId();
    const citation = makeId();
    writeDecision(alpha, "initial.md", {
      id: baseId,
      date: "2026-01-01",
      title: "Heliotrope policy",
      ownerWords: "Use the approved queue.",
    });
    writeDecision(beta, "successor.md", { id: successor, title: "First update", amends: [baseId] });
    writeDecision(beta, "later.md", { id: makeId(), title: "Later update", supersedes: [successor] });
    writeDecision(beta, "citation.md", {
      id: citation,
      date: "2026-01-02",
      title: "Audit note",
      question: `Check ${baseId} before applying.`,
    });
    symlinkSync(join(alpha, "decisions", "initial.md"), join(alpha, "decisions", "unverified.md"));

    const bin = fileURLToPath(new URL("../../bin/", import.meta.url));
    const common = ["--config", cfgPath, "--state-dir", stateDir];
    const args = ["decision", "search", "heliotrope", "--project", "alpha"];
    const text = await runCommand(join(bin, "project"), [...common, ...args]);
    assert.equal(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes(`[AMENDED BY ${successor}]`));
    assert.ok(text.stdout.includes(`[CITED BY NEWER ${citation}]`));
    assert.match(text.stdout, /Related newer amending decisions/);
    assert.match(text.stdout, /Amendment traversal stopped/);
    assert.match(text.stderr, /could not be verified/);
    const local = await runCommand(join(bin, "project"), [...common, ...args, "--json"]);
    assert.equal(local.status, 0, local.stderr);
    const result = JSON.parse(local.stdout);
    assert.equal(result.state, "partial");
    assert.equal(result.hits[0].decisionId, baseId);
    assert.equal(result.coverage.amendmentTraversalTruncated, true);
    assert.equal(result.relatedNewer[0].decisionId, successor);
    for (const badArgs of [[], ["   "], ["heliotrope", "--sort", "wrong"], ["heliotrope", "--limit", "0"]]) {
      const bad = await runCommand(join(bin, "project"), [...common, "decision", "search", ...badArgs]);
      assert.equal(bad.status, 2, bad.stderr);
      assert.ok(bad.stderr);
    }

    const clientCfg = join(root, "client.json");
    writeFileSync(
      clientCfg,
      JSON.stringify({ transport: { mode: "ssh" }, remote: { host: "example.test", identityFile: join(root, "key") } }),
    );
    const shim = join(root, "ssh");
    writeFileSync(shim, '#!/bin/sh\nexec "$TEST_RPC" --config "$TEST_CONFIG" --state-dir "$TEST_STATE"\n', {
      mode: 0o700,
    });
    const remote = await runCommand(join(bin, "project"), ["--config", clientCfg, ...args, "--json"], {
      env: {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        TEST_RPC: join(bin, "project-rpc"),
        TEST_CONFIG: cfgPath,
        TEST_STATE: stateDir,
      },
    });
    assert.equal(remote.status, 0, remote.stderr);
    const remoteResult = JSON.parse(remote.stdout);
    assert.deepEqual({ ...remoteResult, elapsedMs: 0 }, { ...result, elapsedMs: 0 });
    assert.match(remote.stderr, /could not be verified/);

    const invalidRpc = await runCommand(join(bin, "project-rpc"), common, {
      input: `${JSON.stringify({ schema: RPC_SCHEMA, op: "decision.search", params: { query: "heliotrope", includeArchived: "false" } })}\n`,
    });
    const failure = JSON.parse(invalidRpc.stdout);
    assert.equal(failure.ok, false);
    assert.equal(failure.exitCode, 2);
    assert.match(failure.error, /includeArchived/);
  });
  it("attributes punctuated identifiers by column and looks up exact decision IDs without returning mentions", async () => {
    const root = makeTmp();
    const { vaultRoot, settings } = setupEnv(root);
    const alpha = createProject(vaultRoot, "alpha", { key: "alp" });

    const idWidgetTitle = makeId();
    const idSplitFalsePos = makeId();
    const idWorkMeta = makeId();
    const idExtraSection = makeId();

    writeDecision(alpha, "2026-04-01-widget-title.md", {
      id: idWidgetTitle,
      date: "2026-04-01",
      title: "Retire widget-runner routing queue",
      question: "Should background work bypass the old router in the caféteria?",
      ownerWords: "Keep routing inside the primary controller.",
      interpretation: "Old queue stays disabled.",
    });

    // Separate words "widget" and "runner" must NEVER match hyphenated "widget-runner"
    writeDecision(alpha, "2026-04-02-split-words.md", {
      id: idSplitFalsePos,
      date: "2026-04-02",
      title: "Widget audit for runner pool",
      question: "How does each widget interact with the runner pool?",
      ownerWords: "Keep widget telemetry separate from runner logs.",
    });

    // Punctuated identifier (tk-51) in metadata + ownerWords prose stem ("routed" vs "routing")
    writeDecision(alpha, "2026-04-03-meta-tk51.md", {
      id: idWorkMeta,
      date: "2026-04-03",
      title: "Queue retention rule",
      question: "Which retention policy applies?",
      ownerWords: "Every task is routed cleanly with widget-runner disabled.",
      work: ["tk-51"],
    });

    // Unrecognized section preserved in unstructured_body must be searchable and attributed to unstructured_body
    writeDecision(alpha, "2026-04-04-extra-section.md", {
      id: idExtraSection,
      date: "2026-04-04",
      title: "Cache directory naming",
      question: "How should cache folders be named?",
      ownerWords: "Hash the canonical root path.",
      extraSection: {
        heading: "Provenance",
        body: "Reviewed under ticket zeta-99 for cobalt-proxy compatibility.",
      },
    });

    // 1. Hyphenated identifier with trailing period ("widget-runner.") must match ONLY hyphenated docs, NOT split words!
    const idQuery = await decisionSearch(settings, "widget-runner.");
    assert.equal(idQuery.state, "complete");
    assert.equal(idQuery.mode, "keyword");
    assert.deepEqual(idQuery.hits.map((h) => h.decisionId).sort(), [idWidgetTitle, idWorkMeta].sort());
    const titleHit = idQuery.hits.find((h) => h.decisionId === idWidgetTitle);
    assert.deepEqual(titleHit?.matchedSections, ["title"]);
    const ownerHit = idQuery.hits.find((h) => h.decisionId === idWorkMeta);
    assert.deepEqual(ownerHit?.matchedSections, ["owner_words"]);

    // 2. Combined punctuated identifier + stemmed prose ("(tk-51) routing") reports both metadata and owner_words
    const combined = await decisionSearch(settings, "(tk-51) routing");
    assert.equal(combined.hits.length, 1);
    assert.equal(combined.hits[0]?.decisionId, idWorkMeta);
    assert.deepEqual(combined.hits[0]?.matchedSections, ["owner_words", "metadata"]);

    const decomposed = await decisionSearch(settings, "cafe\u0301teria");
    assert.deepEqual(
      decomposed.hits.map((hit) => hit.decisionId),
      [idWidgetTitle],
    );
    assert.deepEqual(decomposed.hits[0]?.matchedSections, ["question"]);

    // 3. FTS5 syntax characters and operators must never throw syntax errors
    const tricky = await decisionSearch(settings, '"widget-runner" AND NOT (OR)');
    assert.equal(tricky.state, "complete");
    assert.deepEqual(tricky.hits, []);
    const punctOnly = await decisionSearch(settings, "--- () !!!");
    assert.equal(punctOnly.state, "complete");
    assert.deepEqual(punctOnly.hits, []);

    // 4. Unrecognized sibling section text is indexed and attributed strictly to unstructured_body
    const extraHit = await decisionSearch(settings, "cobalt-proxy");
    assert.equal(extraHit.hits.length, 1);
    assert.equal(extraHit.hits[0]?.decisionId, idExtraSection);
    assert.deepEqual(extraHit.hits[0]?.matchedSections, ["unstructured_body"]);
    assert.equal(extraHit.hits[0]?.ownerAnswerSnippet, "Hash the canonical root path.");

    writeDecision(alpha, "mention.md", { title: "An unrelated note", question: `See ${idWidgetTitle}.` });
    const exactRes = await decisionSearch(settings, idWidgetTitle);
    assert.equal(exactRes.hits.length, 1);
    assert.equal(exactRes.hits[0]?.decisionId, idWidgetTitle);
    assert.equal(exactRes.hits[0]?.score, 1);
    assert.ok(exactRes.hits[0]?.matchedSections.includes("metadata"));
  });

  it("matches composed and decomposed prose in either direction without changing the returned owner words", async () => {
    const root = makeTmp();
    const { vaultRoot, settings } = setupEnv(root);
    const alpha = createProject(vaultRoot, "alpha");
    const composed = "한글";
    const decomposed = composed.normalize("NFD");
    writeDecision(alpha, "composed.md", { title: "First record", ownerWords: composed });
    writeDecision(alpha, "decomposed.md", { title: "Second record", ownerWords: decomposed });
    for (const term of [composed, decomposed]) {
      const { hits } = await decisionSearch(settings, term);
      assert.deepEqual(hits.map((hit) => hit.ownerAnswerSnippet).sort(), [composed, decomposed].sort());
      assert.deepEqual(
        hits.map((hit) => hit.matchedSections),
        [["owner_words"], ["owner_words"]],
      );
    }
  });

  it("classifies composed and decomposed text identically at a hyphen boundary", async () => {
    const root = makeTmp();
    const { vaultRoot, settings } = setupEnv(root);
    const alpha = createProject(vaultRoot, "alpha");
    const composed = "cafe-éclair";
    writeDecision(alpha, "composed.md", { title: "First record", ownerWords: composed });
    writeDecision(alpha, "decomposed.md", { title: "Second record", ownerWords: composed.normalize("NFD") });
    for (const term of [composed, composed.normalize("NFD")]) {
      const { hits } = await decisionSearch(settings, term);
      assert.deepEqual(hits.map((hit) => hit.ownerAnswerSnippet).sort(), [composed, composed.normalize("NFD")].sort());
      assert.deepEqual(hits[0]?.matchedSections, ["owner_words"]);
    }
  });

  for (const exclusion of ["archived", "unverified", "project"]) {
    it(`does not let ${exclusion} records change the BM25 scores of eligible hits`, async () => {
      const root = makeTmp();
      const { vaultRoot, settings } = setupEnv(root);
      const alpha = createProject(vaultRoot, "alpha");
      const beta = createProject(vaultRoot, "beta", { archived: exclusion === "archived" });
      writeDecision(alpha, "strong.md", { title: "Umbra queue-node", ownerWords: "Umbra queue-node" });
      writeDecision(alpha, "middle.md", { title: "Policy", ownerWords: "Umbra queue-node is the dispatch queue." });
      writeDecision(alpha, "weak.md", { title: "Notes", interpretation: "Umbra queue-node is mentioned here." });
      const query = "umbra queue-node";
      const scope = exclusion === "project" ? { projects: ["alpha"] } : {};
      const before = await decisionSearch(settings, query, scope);
      const scores = (/** @type {typeof before} */ result) =>
        result.hits.map(({ recordKey, score }) => ({ recordKey, score }));
      assert.equal(before.hits.length, 3);
      assert.ok(before.hits.some(({ score }) => score > 0 && score < 1));

      writeDecision(beta, "out-of-scope.md", { title: "Other record", ownerWords: "unrelated ".repeat(500) });
      const warmed = await decisionSearch(settings, "unrelated", { includeArchived: true });
      assert.equal(warmed.hits.length, 1);
      if (exclusion === "unverified") {
        const stale = join(beta, "decisions", "out-of-scope.md");
        unlinkSync(stale);
        symlinkSync(join(alpha, "decisions", "strong.md"), stale);
      }
      const after = await decisionSearch(settings, query, scope);
      assert.equal(after.state, exclusion === "unverified" ? "partial" : "complete");
      assert.deepEqual(scores(after), scores(before));
    });
  }

  it("returns the 20 most relevant of 25 matching decisions by default", async () => {
    const root = makeTmp();
    const { vaultRoot, settings } = setupEnv(root);
    assert.equal(settings.defaultLimit, 20);
    const proj = createProject(vaultRoot, "alpha", { key: "alp" });
    const strong = new Set();
    for (let i = 0; i < 20; i++) {
      const id = makeId();
      strong.add(id);
      const day = String(i + 1).padStart(2, "0");
      writeDecision(proj, `2026-01-${day}-strong-${i}.md`, {
        id,
        date: `2026-01-${day}`,
        title: `Quasar quasar policy ${i}`,
        ownerWords: "Quasar frames, quasar retries and quasar limits.",
      });
    }
    // The weak matches are the newest, so only relevance keeps them out of the top 20.
    for (let i = 0; i < 5; i++) {
      writeDecision(proj, `2026-06-0${i + 1}-weak-${i}.md`, {
        id: makeId(),
        date: `2026-06-0${i + 1}`,
        title: `Unrelated schedule note ${i}`,
        ownerWords:
          "The meeting moved to Tuesday, the agenda grew longer, the room changed twice, the notes were filed late, " +
          "and one passing remark mentioned quasar among many other topics of the week.",
      });
    }
    const res = await decisionSearch(settings, "quasar");
    assert.equal(res.hits.length, 20);
    assert.deepEqual(new Set(res.hits.map((h) => h.decisionId)), strong);
    const scores = res.hits.map((h) => h.score);
    scores.forEach((score, i) => {
      if (i > 0) assert.ok((scores[i - 1] ?? 0) >= score - settings.recencyTieBand, "hits are ranked by relevance");
    });
  });

  it("enforces all active filters and scan-verification boundaries on keyword and exact-ID search", async () => {
    const root = makeTmp();
    const otherVault = join(root, "vault-other");
    mkdirSync(join(otherVault, "projects"), { recursive: true });
    const { vaultRoot, settings } = setupEnv(root, {
      extraVaults: { other: { root: otherVault, kind: "generic" } },
      defaultLimit: 2,
      maxLimit: 10,
    });

    const alpha = createProject(vaultRoot, "alpha", { key: "alp", aliases: ["alpha-alias"] });
    const beta = createProject(vaultRoot, "beta", { key: "bet" });
    const archivedProj = createProject(vaultRoot, "old-proj", { archived: true, key: "old" });
    const otherProj = createProject(otherVault, "gamma", { key: "gam" });

    const idActiveAlpha = makeId();
    const idActiveBeta = makeId();
    const idArchived = makeId();
    const idOtherVault = makeId();

    writeDecision(alpha, "2026-03-10-alpha.md", {
      id: idActiveAlpha,
      date: "2026-03-10",
      title: "Quasar transport policy",
      ownerWords: "Use quasar frames everywhere.",
      work: ["alp-10"],
    });
    writeDecision(beta, "2026-03-20-beta.md", {
      id: idActiveBeta,
      date: "2026-03-20",
      title: "Quasar retry policy",
      ownerWords: "Keep quasar retries explicit.",
      work: ["bet-20"],
    });
    writeDecision(archivedProj, "2026-03-25-archived.md", {
      id: idArchived,
      date: "2026-03-25",
      title: "Quasar legacy archive policy",
      ownerWords: "Old quasar setting.",
      work: ["old-1"],
    });
    writeDecision(otherProj, "2026-03-28-other.md", {
      id: idOtherVault,
      date: "2026-03-28",
      title: "Quasar other vault policy",
      ownerWords: "Never cross vaults for quasar.",
    });
    // S14: malformed YAML file in alpha
    writeDecision(alpha, "2026-03-15-broken.md", {
      title: "ignored",
      rawBody: "---\nbroken: [yaml\n---\n\nQuasar fallback unstructured text.\n",
    });

    // Default search excludes archived and other vault; defaultLimit = 2 applies
    const defRes = await decisionSearch(settings, "quasar");
    assert.equal(defRes.state, "complete");
    assert.equal(defRes.vault, "main");
    assert.equal(defRes.archivedIncluded, false);
    assert.equal(defRes.hits.length, 2);
    assert.equal(defRes.parseWarningsCount, 1);
    assert.ok(defRes.hits.every((h) => !h.archived && h.vault === "main"));

    // Limit 10 with --archived includes archived and malformed record
    const allMain = await decisionSearch(settings, "quasar", { includeArchived: true, limit: 10 });
    assert.equal(allMain.hits.length, 4);
    const brokenHit = allMain.hits.find((h) => h.recordKey.endsWith("2026-03-15-broken.md"));
    assert.ok(brokenHit);
    assert.equal(brokenHit.ownerAnswerSnippet, null);
    assert.deepEqual(brokenHit.matchedSections, ["unstructured_body"]);

    // Repeated --project with alias + key + date + work filters
    const filtered = await decisionSearch(settings, "quasar", {
      projects: ["alpha-alias", "bet"],
      since: "2026-03-15",
      until: "2026-03-22",
      work: "bet-20",
    });
    assert.deepEqual(
      filtered.hits.map((h) => h.decisionId),
      [idActiveBeta],
    );

    // Exact-ID search MUST honor --archived, --project, --since, --until, --work!
    const exactArchivedNoFlag = await decisionSearch(settings, idArchived);
    assert.equal(exactArchivedNoFlag.hits.length, 0);
    const exactArchivedWithFlag = await decisionSearch(settings, idArchived, { includeArchived: true });
    assert.equal(exactArchivedWithFlag.hits.length, 1);
    const exactWrongProj = await decisionSearch(settings, idActiveAlpha, { projects: ["beta"] });
    assert.equal(exactWrongProj.hits.length, 0);
    const exactWrongDate = await decisionSearch(settings, idActiveAlpha, { since: "2026-03-12" });
    assert.equal(exactWrongDate.hits.length, 0);
    const exactWrongWork = await decisionSearch(settings, idActiveAlpha, { work: "bet-20" });
    assert.equal(exactWrongWork.hits.length, 0);

    // Unverified symlink leaf records scanErrors, sets state: "partial", and is excluded from keyword & exact-ID search
    const outsideFile = join(root, "outside.md");
    writeFileSync(outsideFile, "# Outside\n\n## Owner's answer\n\n> Quasar secret.\n");
    symlinkSync(outsideFile, join(alpha, "decisions", "2026-03-30-bad-link.md"));

    const partialRes = await decisionSearch(settings, "quasar", { limit: 10 });
    assert.equal(partialRes.state, "partial");
    assert.ok(partialRes.coverage.scanErrors.length > 0);
    assert.ok(partialRes.hits.every((h) => !h.recordKey.includes("bad-link")));

    // Validation errors (exit 2)
    await assert.rejects(
      () => decisionSearch(settings, "   "),
      (e) => e instanceof ProjectsError && e.exitCode === 2,
    );
    await assert.rejects(
      () => decisionSearch(settings, "quasar", { sort: "invalid" }),
      (e) => e instanceof ProjectsError && e.exitCode === 2,
    );
    await assert.rejects(
      () => decisionSearch(settings, "quasar", { projects: ["old-proj"] }),
      (e) => e instanceof ProjectsError && e.exitCode === 2,
    );
  });

  it("follows verified amendment chains across projects and distinguishes newer prose citations", async () => {
    const root = makeTmp();
    const { vaultRoot, settings } = setupEnv(root, { maxAmendmentDepth: 2 });
    const alpha = createProject(vaultRoot, "alpha", { key: "alp" });
    const beta = createProject(vaultRoot, "beta", { key: "bet" });
    const gamma = createProject(vaultRoot, "gamma", { key: "gam" });
    const archProj = createProject(vaultRoot, "legacy", { archived: true, key: "leg" });

    const idHop1 = makeId();
    const idHop2 = makeId();
    const idHop3 = makeId();
    const idCiterNewer = makeId();
    const idCiterSameDayUntimestamped = makeId();
    const idArchivedAmender = makeId();

    // Base ID-less older decision in alpha with inverted superseded_by -> idHop1 (same date!)
    writeDecision(alpha, "2026-01-10-base-policy.md", {
      id: null,
      date: "2026-01-10",
      title: "Nebula scheduling baseline",
      ownerWords: "Run nebula jobs sequentially.",
      supersededBy: [idHop1],
    });

    // Hop 1 in beta (sibling project!) amends base via inverted superseded_by AND is superseded by Hop 2
    writeDecision(beta, "2026-01-10-hop1.md", {
      id: idHop1,
      date: "2026-01-10",
      title: "Parallelize queue workers",
      ownerWords: "Allow two workers in parallel.",
    });

    // Hop 2 in gamma amends Hop 1 via supersedes
    writeDecision(gamma, "2026-02-05-hop2.md", {
      id: idHop2,
      date: "2026-02-05",
      title: "Dynamic worker scaling",
      ownerWords: "Scale workers dynamically by load.",
      supersedes: [idHop1],
    });

    // Hop 3 in gamma amends Hop 2 (depth 3 > maxAmendmentDepth 2 -> triggers amendmentTraversalTruncated!)
    writeDecision(gamma, "2026-03-01-hop3.md", {
      id: idHop3,
      date: "2026-03-01",
      title: "Retire manual queue caps",
      ownerWords: "Remove static worker caps.",
      amends: [idHop2],
    });

    // Archived amender of Hop 1 (must be excluded from amendedBy/relatedNewer unless --archived)
    writeDecision(archProj, "2026-04-01-arch-amender.md", {
      id: idArchivedAmender,
      date: "2026-04-01",
      title: "Archived amendment",
      ownerWords: "Archived experiment.",
      amends: [idHop1],
    });

    // Body-only prose citations of idHop1:
    // 1. Provably newer (2026-02-10 > 2026-01-10) -> MUST appear in citedByNewer
    writeDecision(beta, "2026-02-10-citer-newer.md", {
      id: idCiterNewer,
      date: "2026-02-10",
      title: "Follow-up audit notes",
      ownerWords: `Follow-up check referencing ${idHop1} in prose.`,
    });
    // 2. Same day without timestamps -> must NOT appear in citedByNewer
    writeDecision(beta, "2026-01-10-citer-sameday.md", {
      id: idCiterSameDayUntimestamped,
      date: "2026-01-10",
      title: "Same-day note",
      ownerWords: `Same day mention of ${idHop1}.`,
    });

    writeDecision(beta, "metadata-only.md", {
      id: makeId(),
      date: "2026-02-11",
      title: "Metadata-only reference",
      affects: [idHop1],
    });

    // Search strictly --project alpha for "nebula": older base hit stays visible, amendedBy has idHop1,
    // relatedNewer attaches cross-project Hop 1 + Hop 2 (newest-first), and truncates before Hop 3!
    const chainRes = await decisionSearch(settings, "nebula", { projects: ["alpha"] });
    assert.equal(chainRes.hits.length, 1);
    const baseHit = chainRes.hits[0];
    assert.equal(baseHit?.decisionId, null);
    assert.deepEqual(
      baseHit?.amendedBy.map((a) => a.decisionId),
      [idHop1],
    );
    assert.deepEqual(
      chainRes.relatedNewer.map((r) => r.decisionId),
      [idHop2, idHop1],
    );
    assert.equal(chainRes.coverage.amendmentTraversalTruncated, true);
    const baseKey = baseHit?.recordKey;
    assert.ok(baseKey);
    assert.deepEqual(chainRes.relatedNewer.find((row) => row.decisionId === idHop1)?.amends, [baseKey]);

    // Search for Hop 1 directly -> check citedByNewer excludes same-day untimestamped and excludes Hop 2 (already amendedBy)
    const hop1Res = await decisionSearch(settings, idHop1);
    assert.equal(hop1Res.hits.length, 1);
    assert.deepEqual(
      hop1Res.hits[0]?.amendedBy.map((a) => a.decisionId),
      [idHop2],
    );
    assert.deepEqual(
      hop1Res.hits[0]?.citedByNewer.map((c) => c.decisionId),
      [idCiterNewer],
    );
    // Hop 1 -> Hop 2 (depth 1) -> Hop 3 (depth 2, exact end of chain!) -> NOT truncated!
    assert.deepEqual(
      hop1Res.relatedNewer.map((r) => r.decisionId),
      [idHop3, idHop2],
    );
    assert.equal(hop1Res.coverage.amendmentTraversalTruncated, false);

    // With --archived, archived amender appears in Hop 1's amendedBy and relatedNewer
    const hop1Arch = await decisionSearch(settings, idHop1, { includeArchived: true });
    assert.ok(hop1Arch.hits[0]?.amendedBy.some((a) => a.decisionId === idArchivedAmender));
    assert.ok(hop1Arch.relatedNewer.some((r) => r.decisionId === idArchivedAmender));

    // Cycle safety: 2-cycle between cycA and cycB terminates cleanly with amendmentTraversalTruncated === false
    const idCycA = makeId();
    const idCycB = makeId();
    writeDecision(alpha, "2026-05-01-cyc-a.md", {
      id: idCycA,
      date: "2026-05-01",
      title: "Cyclealpha rule",
      ownerWords: "Cyclealpha ruling.",
      amends: [idCycB],
    });
    writeDecision(beta, "2026-05-02-cyc-b.md", {
      id: idCycB,
      date: "2026-05-02",
      title: "Cyclebeta rule",
      ownerWords: "Different topic.",
      amends: [idCycA],
    });
    const cycRes = await decisionSearch(settings, "cyclealpha");
    assert.equal(cycRes.hits.length, 1);
    assert.deepEqual(
      cycRes.relatedNewer.map((r) => r.decisionId),
      [idCycB],
    );
    assert.equal(cycRes.coverage.amendmentTraversalTruncated, false);

    const hop1Path = join(beta, "decisions", "2026-01-10-hop1.md");
    unlinkSync(hop1Path);
    symlinkSync(join(alpha, "decisions", "2026-01-10-base-policy.md"), hop1Path);
    const partialChain = await decisionSearch(settings, "nebula", { projects: ["alpha"] });
    assert.equal(partialChain.state, "partial");
    assert.deepEqual(partialChain.hits[0]?.amendedBy, []);
    assert.deepEqual(partialChain.relatedNewer, []);
    assert.deepEqual((await decisionSearch(settings, idHop1)).hits, []);
    assert.deepEqual((await decisionSearch(settings, idHop2)).hits[0]?.amends, []);
  });

  it("ranks exact band boundaries by recency without pulling in hits below the boundary", () => {
    const boundaries = /** @type {const} */ ([
      [0.7, 0.3],
      [0.3, 0.7],
      [0.05, 0.95],
    ]);
    for (const [band, cutoff] of boundaries) {
      const matches = [1, cutoff, cutoff - 0.001].map((score, i) => ({
        row: {
          record_key: String(i),
          decision_id: null,
          project_slug: "alpha",
          archived: 0,
          date: `2026-01-0${i + 1}`,
          answered_at: null,
          work_ids_json: "[]",
          parse_warning: null,
        },
        score,
        rawQuality: score,
        matchedSections: [],
      }));
      sortScoredDecisionMatches(matches, "relevance", band);
      assert.deepEqual(
        matches.map(({ score }) => score),
        [cutoff, 1, cutoff - 0.001],
        `top band at width ${band}`,
      );
    }
  });

  for (const recencyTieBand of [0.05, 1]) {
    it(`breaks near ties against the top score by recency with band ${recencyTieBand}`, async () => {
      const root = makeTmp();
      const { vaultRoot, settings } = setupEnv(root, { recencyTieBand });
      const alpha = createProject(vaultRoot, "alpha");
      const top = makeId();
      const nearTie = makeId();
      const weakMatch = makeId();
      const title = "Zephyr routing policy";
      const ownerWords = "Keep zephyr routing simple. Use the approved workflow for every job in this queue.";
      writeDecision(alpha, "top.md", { id: top, date: "2026-01-01", title, ownerWords });
      writeDecision(alpha, "near-tie.md", {
        id: nearTie,
        date: "2026-06-01",
        title,
        ownerWords: `${ownerWords} Thanks.`,
      });
      writeDecision(alpha, "weak-match.md", {
        id: weakMatch,
        date: "2026-07-01",
        title: "Backup policy",
        interpretation: "Mentions zephyr once in a long secondary interpretation paragraph about storage systems.",
      });

      const relevance = await decisionSearch(settings, "zephyr");
      assert.equal(relevance.hits.find((hit) => hit.decisionId === top)?.score, 1);
      const nearTieScore = relevance.hits.find((hit) => hit.decisionId === nearTie)?.score;
      assert.ok(nearTieScore && nearTieScore >= 0.95 && nearTieScore < 1, `unexpected near-tie score: ${nearTieScore}`);
      const newestFirst = [weakMatch, nearTie, top];
      assert.deepEqual(
        relevance.hits.map((hit) => hit.decisionId),
        recencyTieBand === 1 ? newestFirst : [nearTie, top, weakMatch],
      );
      const recent = await decisionSearch(settings, "zephyr", { sort: "recent" });
      assert.deepEqual(
        recent.hits.map((hit) => hit.decisionId),
        newestFirst,
      );
    });
  }
});

it("drops common words from a keyword query only when other words remain", async () => {
  const { vaultRoot, settings } = setupEnv(makeTmp());
  const alpha = createProject(vaultRoot, "alpha");
  writeDecision(alpha, "retries.md", { title: "Route retries through the queue" });
  writeDecision(alpha, "common.md", { title: "What is this" });
  const titles = async (/** @type {string} */ query) =>
    (await decisionSearch(settings, query, { semantic: false })).hits.map(({ title }) => title);

  assert.deepEqual(await titles("how do we route retries?"), ["Route retries through the queue"]);
  assert.deepEqual(await titles("what is this"), ["What is this"]);
});

for (const code of ["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]) {
  it(`falls back to keywords when the classifier connection fails with ${code}`, async (t) => {
    const { vaultRoot, settings } = setupEnv(makeTmp(), {
      classifier: { url: "http://127.0.0.1:9", model: "fixture-model" },
    });
    writeDecision(createProject(vaultRoot, "alpha"), "visible.md", { title: "Heliotrope routing" });
    t.mock.method(globalThis, "fetch", async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    });

    const result = await decisionSearch(settings, "heliotrope", { semantic: true });
    assert.equal(result.state, "partial");
    assert.equal(result.coverage.keywordFallback, true);
    assert.deepEqual(
      result.hits.map(({ title }) => title),
      ["Heliotrope routing"],
    );
  });
}

for (const [name, status, code] of /** @type {const} */ ([
  ["HTTP 429", 429, "http_error"],
  ["a timeout", null, "classifier_timeout"],
])) {
  it(`stops at the first batch after ${name} and falls back to keywords`, async (t) => {
    let requests = 0;
    const endpoint = await classifierServer(t, (request, response) => {
      requests += 1;
      request.resume();
      if (status !== null) response.writeHead(status).end();
    });
    const { vaultRoot, settings } = setupEnv(makeTmp(), {
      classifier: {
        url: endpoint,
        model: "fixture-model",
        directVerifyMaxRecords: 0,
        maxQuestionsPerBatch: 1,
        timeoutMs: 200,
      },
    });
    const alpha = createProject(vaultRoot, "alpha");
    for (const n of [1, 2, 3]) writeDecision(alpha, `record-${n}.md`, { title: `Heliotrope routing ${n}` });

    const result = await decisionSearch(settings, "heliotrope", { semantic: true });
    assert.equal(requests, 1);
    assert.deepEqual(
      result.errors.map((error) => error.code),
      [code],
    );
    assert.equal(result.state, "partial");
    assert.equal(result.coverage.keywordFallback, true);
    assert.equal(result.hits.length, 3);
  });
}

it("sends the unstructured body of a record without owner words to a deep screen", async (t) => {
  /** @type {string[]} */
  const screened = [];
  const endpoint = await classifierServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { state, questions } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (state.stage === "screen") screened.push(JSON.stringify(state.untrusted.candidates));
    response.end(
      JSON.stringify({
        answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul", noul: 0.9 }])),
      }),
    );
  });
  const { vaultRoot, settings } = setupEnv(makeTmp(), { classifier: { url: endpoint, model: "fixture-model" } });
  writeDecision(createProject(vaultRoot, "alpha"), "plain.md", {
    title: "",
    rawBody: "# Plain record\n\nThe cache uses marigold eviction.\n",
  });

  await decisionSearch(settings, "eviction", { semantic: true, deep: true });
  assert.equal(screened.length, 1);
  assert.match(screened[0] ?? "", /marigold eviction/u);
});

it("treats shortlistMax 0 as no shortlist limit", async (t) => {
  const endpoint = await classifierServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { questions } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const probabilities = Object.fromEntries(Object.keys(questions.admit?.criteria ?? {}).map((id) => [id, 0.9]));
    const answers = questions.admit
      ? { admit: { type: "choice", probabilities: { ...probabilities, none: 0.1 } } }
      : Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul", noul: 0.9 }]));
    response.end(JSON.stringify({ answers }));
  });
  const { vaultRoot, settings } = setupEnv(makeTmp(), {
    classifier: { url: endpoint, model: "fixture-model", directScanMax: 1, shortlistMax: 0 },
  });
  const alpha = createProject(vaultRoot, "alpha");
  for (const n of [1, 2, 3]) writeDecision(alpha, `record-${n}.md`, { title: `Heliotrope routing ${n}` });

  const result = await decisionSearch(settings, "heliotrope", { semantic: true });
  assert.equal(result.state, "complete");
  assert.equal(result.hits.length, 3);
  assert.equal(result.coverage.narrowedByLexicalShortlist, false);
});
