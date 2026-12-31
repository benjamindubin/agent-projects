// The look for decisions that a newer one replaced. Stand-ins take the place of the search program and of the model
// programs: each reads what it answers from a file, and writes down what it was asked.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as rest } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { dispatchRpcOp } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand, testSignal } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const PROJECT = fileURLToPath(new URL("../../bin/project", import.meta.url));

// Answers with every file it holds that lies in a place it was asked for.
const SEARCH = `
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
appendFileSync(join(__dirname, "search-calls.jsonl"), JSON.stringify(args) + "\\n");
const held = JSON.parse(readFileSync(join(__dirname, "search.json"), "utf8"));
if (held.exit) process.exit(held.exit);
const asked = args.flatMap((arg, i) => (args[i - 1] === "--in" ? [arg.split("/")[0]] : []));
process.stdout.write(JSON.stringify({
  state: "found", byMeaning: true, ranked: true, unavailable: [], missing: held.missing ?? [],
  passages: held.files.filter((file) => asked.includes(file.vault)).map((file, i) => ({
    vault: file.vault, companyId: null, canonicalPath: file.path, score: 0.9 - i / 100,
  })),
}));
`;

// Answers its first question with the first of its answers, and so on. The last one repeats. A list names each older
// decision by its title, and the stand-in puts in the label that the question gives it.
const MODEL = `
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const name = process.argv[2];
const calls = join(__dirname, name + "-calls.jsonl");
const nth = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\\n").length : 0;
const question = readFileSync(0, "utf8");
appendFileSync(calls, JSON.stringify({ question, cwd: process.cwd(), pid: process.pid }) + "\\n");
const answers = JSON.parse(readFileSync(join(__dirname, name + ".json"), "utf8"));
const answer = answers[Math.min(nth, answers.length - 1)];
const labelOf = (title) => question.split("<<<").find((part) => part.includes("# " + title + "\\n"))?.split(" ")[0];
if (answer.hang) setInterval(() => {}, 1000);
else if (answer.exit) {
  process.stderr.write("no credit left\\n");
  process.exit(answer.exit);
} else if (typeof answer === "string") process.stdout.write(answer);
else process.stdout.write("Here it is:\\n" + JSON.stringify({
  changed: answer.map(({ title, ...one }) => ({ older: labelOf(title), ...one })),
}) + "\\n");
`;

const OLD = "Which port does the server use?";
const NEW = "The server moves to a socket";
const OLD_WORDS = "Use port 8080, and log every request";
const NEW_WORDS = "No port any more, only the socket";

const replaced = {
  title: OLD,
  verdict: "replaced",
  old_quote: "Use port 8080",
  new_quote: "No port any more",
  why: "It says so.",
};
const part = { ...replaced, verdict: "part", falls: "the port" };

/** An invented decision ID, put together here because no file of this repository may hold a whole one. @param {number} n */
const recordId = (n) => ["dec", `70000000000${n}`].join("-");

/**
 * @param {import("node:test").TestContext} t
 * @param {{ review?: Record<string, unknown> | null, search?: boolean, judges?: [name: string, maker: string][], more?: Record<string, unknown>, zone?: string }} [opts] `zone` is the time zone of the computer.
 */
function setup(
  t,
  {
    review = {},
    search = true,
    judges = [
      ["one", "maker-a"],
      ["two", "maker-b"],
    ],
    more = {},
    zone,
  } = {},
) {
  const root = tempDir("projects-dec-review-", t);
  const programs = join(root, "programs");
  mkdirSync(programs);
  for (const [name, text] of [
    ["search.cjs", SEARCH],
    ["model.cjs", MODEL],
  ]) {
    writeFileSync(join(programs, String(name)), `#!${process.execPath}\n${text}`);
    chmodSync(join(programs, String(name)), 0o755);
  }
  const cfgPath = join(root, "settings.json");
  const programsOf = (/** @type {[name: string, maker: string][]} */ list) =>
    list.map(([name, maker]) => ({ name, maker, command: [join(programs, "model.cjs"), name] }));
  const stateDir = join(root, "state");
  /** @param {Record<string, unknown> | null} group @param {Record<string, unknown>} [rest] */
  const configure = (group, rest = {}) => {
    const own = {
      since: "2026-01-10",
      judges: programsOf(judges),
      ...group,
    };
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        vaults: { main: { root: join(root, "main") }, second: { root: join(root, "second") } },
        defaultVault: "main",
        ...(search ? { passageSearch: { command: [join(programs, "search.cjs")] } } : {}),
        ...(group ? { decisionReview: own } : {}),
        ...more,
        ...rest,
      }),
    );
    return loadSettings({ configPath: cfgPath, stateDir });
  };
  for (const vault of ["main", "second"]) mkdirSync(join(root, vault, "projects"), { recursive: true });
  const settings = configure(review);
  /** @param {string} name */
  const lines = (name) =>
    existsSync(join(programs, name))
      ? readFileSync(join(programs, name), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  /** @type {{ vault: string, path: string }[]} */
  const files = [];
  /** @param {Record<string, unknown>} [held] */
  const hold = (held = {}) => writeFileSync(join(programs, "search.json"), JSON.stringify({ files, ...held }));
  hold();
  const env = {
    root,
    zone,
    stateDir,
    settings,
    configure,
    /** @param {[name: string, maker: string][]} list */
    withJudges: (list) => configure({ ...review, judges: programsOf(list) }),
    hold,
    /** @param {string} name @param {...unknown} answers */
    answers: (name, ...answers) => writeFileSync(join(programs, `${name}.json`), JSON.stringify(answers)),
    /** @param {string} name @returns {{ question: string, cwd: string, pid: number }[]} */
    asked: (name) => lines(`${name}-calls.jsonl`),
    searches: () => lines("search-calls.jsonl"),
    /** @param {string[]} args */
    project: (...args) =>
      runCommand(PROJECT, ["--config", cfgPath, "--state-dir", stateDir, ...args], {
        env: { ...process.env, ...(env.zone ? { TZ: env.zone } : {}) },
      }),
    command: [PROJECT, "--config", cfgPath, "--state-dir", stateDir],
    /** @param {string[]} args @returns {Promise<any>} */
    async json(...args) {
      const { status, stdout, stderr } = await env.project("decision", "review", ...args, "--json");
      assert.equal(status, 0, stderr);
      return JSON.parse(stdout);
    },
    /**
     * @param {string} name `project/file`
     * @param {{ title: string, date: string, words: string, id?: string, front?: string, after?: string, vault?: string }} record
     */
    decision(name, { title, date, words, id, front = "", after = "", vault = "main" }) {
      const [slug = "", file] = name.split("/");
      const path = join("projects", slug, "decisions", `${file}.md`);
      mkdirSync(join(root, vault, dirname(path)), { recursive: true });
      writeFileSync(join(root, vault, "projects", slug, "PROJECT.md"), `# ${slug}\n`);
      const head = `---\n${id ? `decision_id: "${id}"\n` : ""}date: "${date}"\n${front}---\n\n`;
      writeFileSync(join(root, vault, path), `${head}# ${title}\n\n## Owner's answer\n\n> ${words}\n${after}`);
      if (!files.some((one) => one.vault === vault && one.path === path)) files.push({ vault, path });
      hold();
      return join(root, vault, path);
    },
    /** The usual pair: an older decision of one project, and the newer one of another. */
    pair() {
      env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS });
      return env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: NEW_WORDS });
    },
    /** @returns {Promise<any[]>} */
    proposals: async () => (await env.json("list")).groups.flatMap((/** @type {any} */ group) => group.proposals),
  };
  return env;
}

/** Every file below a folder with its text. @param {string} dir @returns {Record<string, string>} */
const snapshot = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path, readFileSync(path, "utf8")]),
  );

describe("the decisionReview settings", () => {
  it("are off as shipped, and fill in what the group leaves out", (t) => {
    assert.equal(setup(t, { review: null }).settings.decisionReview, null);
    const { settings } = setup(t, { review: { judges: undefined } });
    assert.deepEqual(settings.decisionReview, {
      since: "2026-01-10",
      judges: [],
      vaults: ["main"],
      projects: null,
      candidates: 25,
      propose: "agreed",
    });
  });

  const judge = { name: "one", maker: "a", command: ["model"] };
  for (const [what, group, message] of /** @type {[string, Record<string, unknown>, RegExp][]} */ ([
    ["an unknown key", { sinces: 1 }, /unknown key decisionReview\.sinces \(did you mean since\?\)/],
    ["no first date", { since: undefined }, /decisionReview\.since must be a date/],
    ["a day that does not exist", { since: "2026-02-31" }, /decisionReview\.since must be a date/],
    ["a judge without a maker", { judges: [{ ...judge, maker: "" }] }, /decisionReview\.judges\[0\]\.maker must be/],
    [
      "a relative command",
      { judges: [{ ...judge, command: ["./m"] }] },
      /decisionReview\.judges\[0\]\.command must be/,
    ],
    ["two judges with one name", { judges: [judge, judge] }, /decisionReview\.judges\[1\]\.name must be/],
    ["a vault that is not configured", { vaults: ["other"] }, /vault other is not configured/],
    ["no candidates", { candidates: 0 }, /decisionReview\.candidates must be/],
    ["another way to propose", { propose: "some" }, /decisionReview\.propose must be/],
  ]))
    it(`refuse ${what}`, (t) => {
      const env = setup(t);
      assert.throws(() => env.configure(group), message);
    });

  it("take no further folder away from unassignedRoot", (t) => {
    const env = setup(t);
    const unassignedRoot = join(env.stateDir, "decision-review");
    assert.equal(env.configure({}, { unassignedRoot }).unassignedRoot, unassignedRoot);
  });

  it("say how to turn the look on", async (t) => {
    const env = setup(t, { review: null });
    const { status, stderr } = await env.project("decision", "review", "run");
    assert.equal(status, 2);
    assert.match(stderr, /decisionReview/);
  });
});

describe("project decision review run", () => {
  it("proposes what two makers agree on, and changes nothing in the vaults", async (t) => {
    const env = setup(t);
    env.pair();
    env.answers("one", [replaced]);
    env.answers("two", [replaced]);
    const before = snapshot(join(env.root, "main"));
    const run = await env.json("run");
    assert.deepEqual([run.looked, run.proposed, run.refused, run.left], [1, 1, 0, 0]);
    assert.deepEqual(snapshot(join(env.root, "main")), before);

    const list = await env.json("list");
    assert.equal(list.schema, "projects.decision-review.v1");
    const [group] = list.groups;
    assert.equal(group.newer.title, NEW);
    assert.equal(group.newer.project, "ops");
    const [one] = group.proposals;
    assert.match(one.id, /^chg-[0-9a-f]{12}$/);
    assert.equal(one.order, "known");
    assert.deepEqual(
      [one.verdict, one.agreement, one.older.title, one.older.project],
      ["replaced", "agreed", OLD, "web"],
    );
    assert.deepEqual(
      one.answers.map((/** @type {any} */ answer) => [answer.judge, answer.verdict, answer.oldQuote, answer.newQuote]),
      [
        ["one", "replaced", "Use port 8080", "No port any more"],
        ["two", "replaced", "Use port 8080", "No port any more"],
      ],
    );
    const shown = (await env.project("decision", "review", "list")).stdout;
    for (const words of [OLD, NEW, "Use port 8080", "No port any more", one.id])
      assert.ok(shown.includes(words), words);
  });

  it("gives the programs the person's words apart from an agent's, in an empty folder", async (t) => {
    const env = setup(t);
    env.pair();
    env.answers("one", []);
    env.answers("two", []);
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      after: "\n## Interpretation (agent-written, not the owner's words)\n\n> The port is closed.\n",
    });
    await env.json("run");
    const [call] = env.asked("one");
    assert.ok(call);
    const own = call.question.indexOf(NEW_WORDS);
    const agent = call.question.indexOf("Written by an agent");
    assert.ok(own > 0 && agent > own && call.question.indexOf("The port is closed.") > agent);
    assert.ok(!call.cwd.startsWith(env.root) && !existsSync(call.cwd));
    // The newest question to the search is the title and the person's words.
    assert.ok(env.searches()[0][0].includes(NEW) && env.searches()[0][0].includes(NEW_WORDS));
  });

  for (const [what, one, two, verdict, agreement] of /** @type {const} */ ([
    ["one maker says replaced and the other in part", [replaced], [part], "part", "agreed"],
    ["only one of two makers finds a change", [replaced], [], "replaced", "one"],
  ]))
    it(`says so when ${what}`, async (t) => {
      const env = setup(t, { review: { propose: "all" } });
      env.pair();
      env.answers("one", one);
      env.answers("two", two);
      await env.json("run");
      const [found] = await env.proposals();
      assert.deepEqual([found.verdict, found.agreement], [verdict, agreement]);
      if (verdict === "part") assert.equal(found.falls, "the port");
    });

  it("lets the first program read all in short, and the others in full what it found", async (t) => {
    const env = setup(t);
    env.pair();
    const agent = "\n## Interpretation (agent-written, not the owner's words)\n\n> Written by an agent.\n";
    const question = "## Question\n\nWhich port?\n\n- **Port 8080**: The usual one.\n- **Port 9090**: Another one.\n";
    const path = env.decision("web/port", { title: OLD, date: "2026-01-02", words: "Port 8080", after: agent });
    writeFileSync(path, readFileSync(path, "utf8").replace("## Owner's answer", `${question}\n## Owner's answer`));
    env.decision("web/log", { title: "What do we log?", date: "2026-01-03", words: "All", after: agent });
    const finding = { ...replaced, old_quote: "Port 8080" };
    env.answers("one", [finding]);
    env.answers("two", [finding]);
    await env.json("run");
    const [first, second] = [env.asked("one")[0]?.question ?? "", env.asked("two")[0]?.question ?? ""];
    assert.ok(first.includes("What do we log?") && first.includes("The usual one."));
    assert.ok(!first.includes("Another one.") && !first.includes("Written by an agent."));
    assert.ok(!second.includes("What do we log?"));
    assert.ok(second.includes("Another one.") && second.includes("Written by an agent."));
    assert.equal((await env.proposals())[0].agreement, "agreed");
  });

  it("keeps the question of a short answer, also under a heading that it does not know", async (t) => {
    const env = setup(t);
    env.pair();
    const path = env.decision("web/port", { title: OLD, date: "2026-01-02", words: "yes" });
    const question = "## What I would like to know\n\nMay the server use port 8080?\n";
    writeFileSync(path, readFileSync(path, "utf8").replace("## Owner's answer", `${question}\n## Owner's answer`));
    env.answers("one", []);
    await env.json("run");
    assert.ok(env.asked("one")[0]?.question.includes("May the server use port 8080?"));
  });

  /** The question that the first program gets about an older decision with these words, asked with this text. */
  const shortOf = async (/** @type {any} */ t, /** @type {string} */ words, /** @type {string} */ text) => {
    const env = setup(t);
    env.pair();
    const path = env.decision("web/port", { title: "Approval", date: "2026-01-02", words });
    const question = `## Question\n\n${text}\n`;
    writeFileSync(path, readFileSync(path, "utf8").replace("## Owner's answer", `${question}\n## Owner's answer`));
    const finding = { ...replaced, title: "Approval", old_quote: "May the server open port 8080?" };
    env.answers("one", [finding]);
    env.answers("two", [finding]);
    assert.equal((await env.json("run")).proposed, 1);
    return env.asked("one")[0]?.question ?? "";
  };
  const opening = [
    "May the server open port 8080?",
    "",
    "> - **Cost**: Nothing.",
    "> - **Risk**: Small.",
    "",
    "- **Yes**: Open it today.",
    "  - **Until**: Friday.",
    "- **No**: Keep it closed.",
    "",
    "  Nobody can connect then.",
    "",
    "It is only for tests.",
  ].join("\n");

  it("keeps what was asked when the answer is an option, and leaves out only the other options", async (t) => {
    const asked = await shortOf(t, "Yes", opening);
    const all = [
      "May the server open port 8080?",
      "Nothing.",
      "Small.",
      "Open it today.",
      "Friday.",
      "It is only for tests.",
    ];
    for (const kept of all) assert.ok(asked.includes(kept), kept);
    for (const gone of ["Keep it closed.", "Nobody can connect then."]) assert.ok(!asked.includes(gone), gone);
  });

  it("keeps every option when the answer names none, also with an empty line in it", async (t) => {
    const asked = await shortOf(t, "Do as you think.\n>\n> But soon.", opening);
    for (const kept of opening.split("\n").filter(Boolean)) assert.ok(asked.includes(kept), kept);
  });

  it("takes an option as chosen only when the answer names it exactly", async (t) => {
    const env = setup(t);
    env.pair();
    const path = env.decision("web/port", { title: OLD, date: "2026-01-02", words: "All ports above 8000" });
    const question = "## Question\n\nWhich port?\n\n- **All**: Every port.\n- **One**: A single port.\n";
    writeFileSync(path, readFileSync(path, "utf8").replace("## Owner's answer", `${question}\n## Owner's answer`));
    env.answers("one", []);
    await env.json("run");
    assert.ok(env.asked("one")[0]?.question.includes("A single port."));
  });

  it("does not ask the other programs when the first finds nothing", async (t) => {
    const env = setup(t);
    env.pair();
    env.answers("one", []);
    env.answers("two", [replaced]);
    assert.equal((await env.json("run")).proposed, 0);
    assert.equal(env.asked("two").length, 0);
    assert.equal((await env.json("run")).looked, 0);
  });

  it("says for how many decisions the search offered more than were compared", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]], review: { candidates: 1 } });
    env.pair();
    env.answers("one", []);
    assert.equal((await env.json("run")).more, 0);
    env.decision("web/log", { title: "What do we log?", date: "2026-01-03", words: "All" });
    env.decision("ops/later", { title: "Something else", date: "2026-01-20", words: "Tea" });
    const { stdout } = await env.project("decision", "review", "run");
    assert.match(stdout, /For 1 of them, the search offered more/);
  });

  it("does not take two programs of one maker for two opinions", async (t) => {
    const env = setup(t, {
      judges: [
        ["one", "Maker-A"],
        ["two", "maker-a"],
      ],
    });
    env.pair();
    env.answers("one", [replaced]);
    env.answers("two", [replaced]);
    await env.json("run");
    assert.equal((await env.proposals())[0].agreement, "single");
  });

  it("lists only what the makers agree on, unless the settings say otherwise", async (t) => {
    const env = setup(t, { review: {} });
    env.pair();
    env.answers("one", [replaced]);
    env.answers("two", []);
    await env.json("run");
    const list = await env.json("list");
    assert.deepEqual([list.groups.length, list.notListed], [0, 1]);
    assert.match((await env.project("decision", "review", "list")).stdout, /decisionReview\.propose/);
    env.configure({ propose: "all" });
    assert.equal((await env.json("list")).groups.length, 1);
  });

  it("asks once more when a quotation is not exact, and keeps the finding when it is then", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.answers("one", [{ ...replaced, old_quote: "Use the port 8080" }], [replaced]);
    const run = await env.json("run");
    assert.deepEqual([env.asked("one").length, run.proposed, run.refused], [2, 1, 0]);
    assert.ok(env.asked("one")[1]?.question.includes("Use the port 8080"));
  });

  it("drops a finding whose quotation is an agent's, not the person's", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("web/port", {
      title: OLD,
      date: "2026-01-02",
      words: OLD_WORDS,
      after: "\n## Interpretation (agent-written, not the owner's words)\n\n> The port is fixed for ever.\n",
    });
    env.answers("one", [{ ...replaced, old_quote: "The port is fixed for ever." }]);
    const run = await env.json("run");
    assert.deepEqual([env.asked("one").length, run.proposed, run.refused], [2, 0, 1]);
  });

  it("tells signs that mean something from Markdown", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: "Use port **8080** when load > 5 * 3" });
    env.answers(
      "one",
      [{ ...replaced, old_quote: "when load 5 3" }],
      [{ ...replaced, old_quote: "Use port 8080 when load > 5 * 3" }],
    );
    assert.equal((await env.json("run")).proposed, 1);
    assert.equal(env.asked("one").length, 2);
    assert.equal((await env.proposals())[0].answers[0].oldQuote, "Use port 8080 when load > 5 * 3");
  });

  for (const [what, words, quote, proposed] of /** @type {[string, string, string, number][]} */ ([
    ["refuses a sign that the program added", "Refuse 5 requests", "> 5 requests", 0],
    ["refuses a sign that only marks the record's quotation", "5 requests", "> 5 requests", 0],
    ["accepts a sign that the person wrote", "Refuse > 5 requests", "> 5 requests", 1],
    ["accepts a sign that the person began with", "> 5 requests", "> 5 requests", 1],
    ["refuses emphasis that the program added", "Refuse 5 requests", "Refuse **5** requests", 0],
  ]))
    it(`${what} in a quotation`, async (t) => {
      const env = setup(t, { judges: [["one", "maker-a"]] });
      env.pair();
      env.decision("web/port", { title: OLD, date: "2026-01-02", words });
      env.answers("one", [{ ...replaced, old_quote: quote }]);
      assert.equal((await env.json("run")).proposed, proposed);
    });

  it("drops what a program takes back when it is asked again", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("web/log", { title: "What do we log?", date: "2026-01-03", words: "All" });
    const wrong = { ...replaced, title: "What do we log?", old_quote: "Everything" };
    env.answers("one", [replaced, wrong], [{ ...wrong, old_quote: "All" }]);
    await env.json("run");
    assert.deepEqual(
      (await env.proposals()).map(({ older }) => older.title),
      ["What do we log?"],
    );
  });

  it("needs the words that fall when only a part is changed", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.answers("one", [{ ...part, falls: "" }]);
    assert.equal((await env.json("run")).refused, 1);
  });

  it("asks nothing again until the person's words change", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.answers("one", [replaced]);
    await env.json("run");
    const [first] = await env.proposals();
    assert.equal((await env.json("run")).looked, 0);
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      after: "\n## Interpretation (agent-written, not the owner's words)\n\n> Ports are gone.\n",
    });
    assert.equal((await env.json("run")).looked, 0);
    assert.equal(env.asked("one").length, 1);
    assert.equal(env.searches().length, 1);

    env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: `${NEW_WORDS}, from today` });
    assert.deepEqual(await env.proposals(), []);
    assert.equal((await env.json("run")).looked, 1);
    assert.notEqual((await env.proposals())[0].id, first.id);
  });

  it("looks again when the older decision of a proposal has changed", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.answers("one", [replaced]);
    await env.json("run");
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: `${OLD_WORDS}. Use port 8080 only inside` });
    assert.deepEqual(await env.proposals(), []);
    assert.equal((await env.json("run")).looked, 1);
  });

  it("looks again when a date or a written link changes, because both can change the finding", async (t) => {
    const env = setup(t, { judges: [] });
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
    const link = (/** @type {string} */ front, date = "2026-01-12") =>
      env.decision("ops/socket", { title: NEW, date, words: NEW_WORDS, front });
    link("");
    await env.json("run");
    assert.deepEqual(await env.proposals(), []);
    link(`amends: ["${recordId(1)}"]\n`);
    assert.equal((await env.json("run")).looked, 1);
    const [part] = await env.proposals();
    link(`supersedes: ["${recordId(1)}"]\n`);
    assert.equal((await env.json("run")).looked, 1);
    const [whole] = await env.proposals();
    assert.deepEqual([part.verdict, whole.verdict], ["part", "replaced"]);
    link(`supersedes: ["${recordId(1)}"]\n`, "2026-01-13");
    assert.deepEqual(await env.proposals(), []);
    await env.json("run");
    assert.notEqual((await env.proposals())[0].id, whole.id);
  });

  for (const [what, after] of [
    ["", ""],
    [", also when the newer one only mentioned it before", `\n## Context\n\nSee ${recordId(1)}.\n`],
  ])
    it(`looks again when an older decision names what replaced it${what}`, async (t) => {
      const env = setup(t, { judges: [] });
      const older = (front = "") =>
        env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1), front });
      older();
      env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: NEW_WORDS, id: recordId(3), after });
      await env.json("run");
      assert.deepEqual(await env.proposals(), []);
      older(`superseded_by: ["${recordId(3)}"]\n`);
      assert.equal((await env.json("run")).looked, 1);
      assert.equal((await env.proposals())[0].verdict, "replaced");
      older();
      assert.deepEqual(await env.proposals(), []);
      assert.equal((await env.json("run")).looked, 1);
    });

  it("looks again when a decision gets another ID, because the list shows it", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.answers("one", [replaced]);
    await env.json("run");
    const [first] = await env.proposals();
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
    assert.deepEqual(await env.proposals(), []);
    assert.equal((await env.json("run")).looked, 1);
    const [now] = await env.proposals();
    assert.equal(now.older.decisionId, recordId(1));
    assert.notEqual(now.id, first.id);
  });

  it("looks again once a record can be read that could not be, and not before", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    const second = join(env.root, "second-name.md");
    // A file with two names is refused, because the other name may lie outside the vault.
    linkSync(join(env.root, "main/projects/web/decisions/port.md"), second);
    env.answers("one", [replaced]);
    const run = await env.json("run");
    assert.deepEqual([run.looked, run.proposed, run.scanErrors.length], [1, 0, 1]);
    const searches = env.searches().length;
    assert.equal((await env.json("run")).looked, 0);
    assert.equal(env.searches().length, searches);
    rmSync(second);
    assert.equal((await env.json("run")).proposed, 1);
    assert.equal((await env.json("run")).looked, 0);
  });

  it("asks nothing again in another time zone, unless the order of two decisions changes", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]], zone: "America/New_York" });
    // January 11 in New York, January 12 in Berlin.
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      front: 'answered_at: "2026-01-12T01:25:00Z"\n',
    });
    const older = (/** @type {string} */ date) => env.decision("web/port", { title: OLD, date, words: OLD_WORDS });
    older("2026-01-02");
    env.answers("one", [replaced]);
    await env.json("run");
    env.zone = "Europe/Berlin";
    assert.equal((await env.proposals()).length, 1);
    assert.equal((await env.json("run")).looked, 0);

    env.zone = "America/New_York";
    older("2026-01-11");
    await env.json("run");
    const orders = async () => (await env.proposals()).map(({ order }) => order);
    assert.deepEqual(await orders(), ["unclear"]);
    env.zone = "Europe/Berlin";
    assert.deepEqual(await orders(), []);
    await env.json("run");
    assert.deepEqual(await orders(), ["known"]);
  });

  it("looks again when a model program is added, also without a search by meaning", async (t) => {
    const env = setup(t, { judges: [], search: false });
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      front: `amends: ["${recordId(1)}"]\n`,
    });
    await env.json("run");
    env.withJudges([["one", "maker-a"]]);
    env.answers("one", [replaced]);
    assert.equal((await env.json("run")).looked, 1);
    assert.equal((await env.proposals())[0].agreement, "single");
  });

  it("searches again after a search with gaps, and asks the programs only about what is new", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    const missing = ["main/projects/web/decisions/port.md"];
    env.hold({ missing });
    env.answers("one", [replaced]);
    const { status, stdout, stderr } = await env.project("decision", "review", "run", "--json");
    assert.equal(status, 0);
    assert.equal(JSON.parse(stdout).gaps, 1);
    assert.match(stderr, /could not look at every/);
    assert.equal((await env.proposals()).length, 1);
    assert.equal((await env.json("run")).gaps, 1);
    assert.deepEqual([env.searches().length, env.asked("one").length], [2, 1]);

    env.decision("web/log", { title: "What do we log?", date: "2026-01-03", words: "All" });
    await env.json("run");
    assert.equal(env.asked("one").length, 2);
    assert.equal((await env.json("run")).looked, 0);
  });

  it("stops when a program fails, keeps what is finished, and goes on the next time", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("ops/later", { title: "Something else", date: "2026-01-20", words: "Tea" });
    env.answers("one", [replaced], { exit: 3 }, []);
    const failed = await env.project("decision", "review", "run");
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /one ended with exit code 3 \(no credit left\)/);
    assert.equal((await env.proposals()).length, 1);
    const run = await env.json("run");
    assert.deepEqual([run.looked, run.left], [1, 0]);
  });

  it("leaves a decision open when an answer cannot be read, and goes on with the others", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("ops/later", { title: "Something else", date: "2026-01-20", words: "Tea" });
    env.answers("one", "I would rather not", "Nothing", []);
    const { status, stdout, stderr } = await env.project("decision", "review", "run", "--json");
    assert.equal(status, 1);
    assert.match(stderr, /The server moves to a socket/);
    const run = JSON.parse(stdout);
    assert.deepEqual([run.looked, run.left], [1, 1]);
  });

  it("ends the program on Ctrl-C and saves nothing half", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.answers("one", { hang: true });
    const [file = "", ...args] = [...env.command, "decision", "review", "run"];
    const child = spawn(file, args, { signal: testSignal(), killSignal: "SIGKILL" });
    child.on("error", () => {});
    let ended = false;
    const closed = new Promise((done) => child.once("close", done)).then(() => {
      ended = true;
    });
    while (env.asked("one").length === 0) {
      assert.equal(ended, false, "the command ended before it asked the program");
      await rest(20);
    }
    child.kill("SIGINT");
    await closed;
    const { pid = 0 } = env.asked("one")[0] ?? {};
    assert.throws(() => process.kill(pid, 0));
    assert.deepEqual(await env.proposals(), []);
    env.answers("one", [replaced]);
    assert.equal((await env.json("run")).looked, 1);
  });

  it("stays inside a vault, and starts only with the projects of the settings", async (t) => {
    const env = setup(t, { review: { vaults: ["main", "second"], projects: ["ops"] }, judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("web/other", { title: "A web decision", date: "2026-01-15", words: "Coffee" });
    env.decision("ops/far", { title: "In the other vault", date: "2026-01-14", words: "Milk", vault: "second" });
    env.decision("web/far", { title: "Older there", date: "2026-01-01", words: "Sugar", vault: "second" });
    env.answers("one", []);
    assert.equal((await env.json("run")).looked, 2);
    const questions = env.asked("one").map(({ question }) => question);
    assert.ok(questions.every((question) => question.includes(OLD) !== question.includes("Older there")));
  });

  it("compares as many as the settings say, whatever a search may show at most", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]], more: { maxLimit: 1, defaultLimit: 1, listDefaultLimit: 1 } });
    env.pair();
    env.decision("web/log", { title: "What do we log?", date: "2026-01-03", words: "All" });
    env.answers("one", []);
    await env.json("run");
    const [call] = env.asked("one");
    assert.ok(call?.question.includes(OLD) && call.question.includes("What do we log?"));
  });

  it("compares a time with a day by the day it was here, and says when the order is not recorded", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]], zone: "America/New_York" });
    // Said on the evening of January 11 in New York, which is January 12 in world time.
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      front: 'answered_at: "2026-01-12T01:25:00Z"\n',
    });
    env.decision("web/port", { title: OLD, date: "2026-01-11", words: OLD_WORDS });
    env.decision("web/log", { title: "What do we log?", date: "2026-01-12", words: "All" });
    env.answers("one", [replaced]);
    await env.json("run");
    const about = env.asked("one").find(({ question }) => question.includes(`<<<NEW 2026-01-11 project ops\n# ${NEW}`));
    assert.ok(about?.question.includes(OLD) && !about.question.includes("What do we log?"));
    const found = (await env.proposals()).find(({ older }) => older.title === OLD);
    assert.equal(found.order, "unclear");
    assert.match((await env.project("decision", "review", "list")).stdout, /do not say which came first/);
  });

  it("leaves out what is newer than the decision itself", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("ops/later", { title: "Something else", date: "2026-01-20", words: "Tea" });
    env.answers("one", []);
    await env.json("run");
    assert.ok(!env.asked("one")[0]?.question.includes("Something else"));
    assert.ok(env.asked("one")[1]?.question.includes(NEW));
  });

  it("stops when the search by meaning fails, because it would miss most", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.hold({ exit: 4 });
    env.answers("one", []);
    const { status, stderr } = await env.project("decision", "review", "run");
    assert.equal(status, 1);
    assert.match(stderr, /search/i);
    assert.equal(env.asked("one").length, 0);
  });

  it("follows only links without a search by meaning, and says so", async (t) => {
    const env = setup(t, { search: false, judges: [["one", "maker-a"]] });
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
    env.decision("web/unlinked", { title: "Not named", date: "2026-01-02", words: "Water" });
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      after: `\n## Context\n\nSee ${recordId(1)}.\n`,
    });
    env.answers("one", [replaced]);
    const { status, stderr } = await env.project("decision", "review", "run");
    assert.equal(status, 0);
    assert.match(stderr, /passageSearch/);
    assert.ok(!env.asked("one")[0]?.question.includes("Not named"));
    assert.equal((await env.proposals()).length, 1);
  });

  it("proposes the written links when there is no model program", async (t) => {
    const env = setup(t, { judges: [] });
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
    env.decision("web/log", { title: "What do we log?", date: "2026-01-03", words: "All", id: recordId(2) });
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      front: `supersedes: ["${recordId(1)}"]\namends: ["${recordId(2)}"]\n`,
    });
    await env.json("run");
    const found = (await env.proposals()).map(({ older, verdict, agreement }) => [older.title, verdict, agreement]);
    assert.deepEqual(found.sort(), [
      ["What do we log?", "part", "written"],
      [OLD, "replaced", "written"],
    ]);
    assert.equal(env.searches().length, 0);
  });

  it("follows the older decision's own link, and looks again when a model program is added", async (t) => {
    const env = setup(t, { judges: [] });
    env.decision("web/port", {
      title: OLD,
      date: "2026-01-02",
      words: OLD_WORDS,
      front: `superseded_by: ["${recordId(3)}"]\n`,
    });
    env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: NEW_WORDS, id: recordId(3) });
    await env.json("run");
    const [found] = await env.proposals();
    assert.deepEqual([found.older.title, found.verdict, found.agreement], [OLD, "replaced", "written"]);

    env.withJudges([["one", "maker-a"]]);
    env.answers("one", [part]);
    assert.equal((await env.json("run")).looked, 1);
    const [now] = await env.proposals();
    assert.deepEqual([now.verdict, now.agreement], ["part", "single"]);
  });

  it("shows both decisions in the person's words, and says when a record marks none", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    const path = env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS });
    writeFileSync(path, `---\ndate: "2026-01-02"\n---\n\n# ${OLD}\n\n${OLD_WORDS}\n`);
    env.answers("one", [replaced]);
    await env.json("run");
    const [group] = (await env.json("list")).groups;
    assert.equal(group.newer.words, NEW_WORDS);
    assert.equal(group.proposals[0].older.words, null);
    assert.ok(group.proposals[0].older.text.includes(OLD_WORDS));
    const { stdout } = await env.project("decision", "review", "list");
    assert.match(stdout, /no words marked as the person's own/);
  });

  it("lists the newest first, whichever vault it is in", async (t) => {
    const env = setup(t, { review: { vaults: ["main", "second"] }, judges: [["one", "maker-a"]] });
    env.pair();
    env.decision("home/old", { title: OLD, date: "2026-01-02", words: OLD_WORDS, vault: "second" });
    env.decision("home/new", { title: "Later", date: "2026-01-15", words: NEW_WORDS, vault: "second" });
    env.answers("one", [replaced]);
    await env.json("run");
    const { groups } = await env.json("list");
    assert.deepEqual(
      groups.map((/** @type {any} */ { newer }) => newer.title),
      ["Later", NEW],
    );
  });

  it("gives the list to another computer", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.pair();
    env.answers("one", [replaced]);
    await env.json("run");
    const data = await dispatchRpcOp(env.settings, "decision.review_list", { vault: null });
    assert.equal(data.groups[0].proposals[0].older.title, OLD);
  });

  it("says how much there is to do, and starts nothing, with --dry-run", async (t) => {
    const env = setup(t);
    env.pair();
    const run = await env.json("run", "--dry-run");
    assert.deepEqual([run.looked, run.left], [0, 1]);
    assert.deepEqual([env.searches().length, env.asked("one").length], [0, 0]);
  });

  it("refuses to run away from the computer that holds the vaults", async (t) => {
    const env = setup(t);
    const config = join(env.root, "client.json");
    writeFileSync(
      config,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "ssh" },
        remote: { host: "example.invalid", identityFile: "/nowhere/key" },
      }),
    );
    const { status, stderr } = await runCommand(PROJECT, [
      "--config",
      config,
      "--state-dir",
      env.stateDir,
      "decision",
      "review",
      "run",
    ]);
    assert.equal(status, 2);
    assert.match(stderr, /computer that holds the vaults/);
  });
});
