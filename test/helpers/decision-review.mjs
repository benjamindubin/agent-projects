// Stand-ins for the look for replaced decisions. They take the place of the search program and of the model programs:
// each reads what it answers from a file, and writes down what it was asked.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand } from "./run-command.mjs";
import { tempDir } from "./temp.mjs";

export const PROJECT = fileURLToPath(new URL("../../bin/project", import.meta.url));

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

export const OLD = "Which port does the server use?";
export const NEW = "The server moves to a socket";
export const OLD_WORDS = "Use port 8080, and log every request";
export const NEW_WORDS = "No port any more, only the socket";

export const replaced = {
  title: OLD,
  verdict: "replaced",
  old_quote: "Use port 8080",
  new_quote: "No port any more",
  why: "It says so.",
};
export const part = { ...replaced, verdict: "part", falls: "the port" };

/** An invented decision ID, put together here because no file of this repository may hold a whole one. @param {number} n */
export const recordId = (n) => ["dec", `70000000000${n}`].join("-");

/**
 * @param {import("node:test").TestContext} t
 * @param {{ review?: Record<string, unknown> | null, search?: boolean, judges?: [name: string, maker: string][], more?: Record<string, unknown>, zone?: string }} [opts] `zone` is the time zone of the computer.
 */
export function setup(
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
      // Most tests are about what the person is asked. Undefined leaves the setting as it ships.
      labelParts: false,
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
  /** The finished lines: a program may be between making the file and writing into it. @param {string} name */
  const lines = (name) =>
    existsSync(join(programs, name))
      ? readFileSync(join(programs, name), "utf8")
          .split("\n")
          .slice(0, -1)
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
export const snapshot = (dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path, readFileSync(path, "utf8")]),
  );
