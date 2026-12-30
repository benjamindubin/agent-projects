import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CLI_CAPABILITIES } from "../../lib/cli-args.mjs";
import { ALLOWED_RPC_OPS } from "../../lib/rpc.mjs";
import { FOLDER_MAP_FIELDS, REMOTE_FIELDS, SETTINGS_DEFAULTS, VAULT_FIELDS } from "../../lib/settings.mjs";
import { COMMAND_NAMES, SETUP_FLAGS } from "../../lib/setup.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * The header and rows of a table in a README section: the first one, or the one whose first header cell is `first`.
 * @param {string} readme @param {string} heading @param {string} [first]
 */
function readmeTable(readme, heading, first) {
  const section = readme.split(`\n## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";
  const lines = section.replace(/```[\s\S]*?```/g, "").split("\n");
  const start = lines.findIndex((line) => line.startsWith("|") && (!first || line.split("|")[1]?.trim() === first));
  const end = lines.findIndex((line, index) => index > start && !line.startsWith("|"));
  const [header = [], , ...rows] = lines.slice(start, end).map((line) =>
    line
      .split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );
  return { header, rows };
}

/** @typedef {import("../../lib/cli-args.mjs").CliCommand} CliCommand */

/** What differs between the command table under "Use" and the program. @param {string} readme */
function commandTableProblems(readme) {
  /** @type {Set<string>} */
  const wanted = new Set();
  /** @param {CliCommand} node @param {string} name */
  const visit = (node, name) => {
    for (const option of node.alone ?? []) wanted.add(`${name} ${option}`);
    const children = Object.entries(node.subcommands);
    if (children.length === 0) wanted.add(name);
    for (const [child, next] of children) visit(next, `${name} ${child}`);
  };
  for (const [name, node] of Object.entries(CLI_CAPABILITIES)) visit(node, name);

  /** @type {string[]} */
  const problems = [];
  const named = new Set();
  for (const [first = "", does = ""] of readmeTable(readme, "Use").rows) {
    const words = (/^`([^`]+)`$/.exec(first)?.[1] ?? first).split(" ");
    const end = words.findIndex((word) => word.startsWith("<"));
    const typed = words.slice(0, end < 0 ? words.length : end);
    // A flag after a whole command says how to call it. A flag that is a row of its own stays part of the name.
    const flag = typed.findIndex((word) => word.startsWith("-"));
    const before = typed.slice(0, flag < 0 ? typed.length : flag).join(" ");
    const name = wanted.has(typed.join(" ")) ? typed.join(" ") : before;
    if (!wanted.has(name)) problems.push(`not in the program: ${typed.join(" ")}`);
    if (!does) problems.push(`no description: ${first}`);
    named.add(name);
  }
  return [...problems, ...[...wanted].filter((name) => !named.has(name)).map((name) => `not in the table: ${name}`)];
}

describe("documentation tables, repo.json, and messages.json parity", () => {
  it("documents every settings key, vault field, folderMap field, and remote field in docs/settings.md", () => {
    const docPath = join(REPO, "docs", "settings.md");
    assert.equal(existsSync(docPath), true, "docs/settings.md exists");
    const doc = readFileSync(docPath, "utf8");
    for (const key of Object.keys(SETTINGS_DEFAULTS)) {
      assert.ok(doc.includes(`\`${key}\``), `docs/settings.md must document setting key "${key}"`);
    }
    for (const key of VAULT_FIELDS) {
      assert.ok(doc.includes(`\`${key}\``), `docs/settings.md must document vault field "${key}"`);
    }
    for (const key of FOLDER_MAP_FIELDS) {
      assert.ok(doc.includes(`\`${key}\``), `docs/settings.md must document folderMap field "${key}"`);
    }
    for (const key of REMOTE_FIELDS) {
      assert.ok(doc.includes(`\`${key}\``), `docs/settings.md must document remote field "${key}"`);
    }
  });

  it("documents every command in docs/reference.md, repo.json, and package.json", () => {
    const refDoc = readFileSync(join(REPO, "docs", "reference.md"), "utf8");
    const repoJson = JSON.parse(readFileSync(join(REPO, "repo.json"), "utf8"));
    const pkgJson = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    const repoCommands = new Set((repoJson.commands ?? []).map((/** @type {any} */ c) => c.name));
    for (const name of COMMAND_NAMES) {
      assert.ok(refDoc.includes(`\`${name}\``), `docs/reference.md must document command "${name}"`);
      assert.ok(repoCommands.has(name), `repo.json must declare command "${name}"`);
      assert.ok(Object.hasOwn(pkgJson.bin ?? {}, name), `package.json bin must declare command "${name}"`);
    }
  });

  it("documents every allowlisted RPC op in docs/for-package-authors.md", () => {
    const doc = readFileSync(join(REPO, "docs", "for-package-authors.md"), "utf8");
    for (const op of ALLOWED_RPC_OPS) {
      assert.ok(doc.includes(`\`${op}\``), `docs/for-package-authors.md must document RPC op "${op}"`);
    }
  });

  it("says in plain words how a shared computer limits the tests, with the name the scripts read", () => {
    for (const file of ["script/test", "script/check", "README.md", "docs/reference.md"]) {
      const text = readFileSync(join(REPO, file), "utf8");
      assert.doesNotMatch(text, /lease[ -]holder|lease hold/i, file);
    }
    assert.ok(readFileSync(join(REPO, "docs/reference.md"), "utf8").includes("`TEST_LEASE_CORES`"));
  });

  it("lists every command and subcommand in the README table under Use, and no other", () => {
    const readme = readFileSync(join(REPO, "README.md"), "utf8");
    assert.deepEqual(commandTableProblems(readme), []);
    assert.deepEqual(readmeTable(readme, "Use").header, ["Command or key", "What it does"]);
  });

  it("names a missing row, an unknown command and an empty description in that table", () => {
    const readme = readFileSync(join(REPO, "README.md"), "utf8");
    const changed = readme
      .replace(/\| `project ticket claim <id>`.*\n/, "")
      .replace("| `project-record list`", "| `project-record purge`")
      .replace(/(\| `project check` +\|)[^|]*\|/, "$1 |");
    assert.deepEqual(commandTableProblems(changed).sort(), [
      "no description: `project check`",
      "not in the program: project-record purge",
      "not in the table: project ticket claim",
      "not in the table: project-record list",
    ]);
  });

  it("names every option of each project and project-record command in its line of the help", () => {
    const { notices } = JSON.parse(readFileSync(join(REPO, "messages.json"), "utf8"));
    const lines = `${notices.help_project}\n${notices.decision_search_usage}\n${notices.help_project_record}`.split(
      "\n",
    );
    /** @type {string[]} */
    const missing = [];
    /** @param {CliCommand} node @param {string[]} path */
    const visit = (node, path) => {
      const children = Object.entries(node.subcommands);
      for (const [name, child] of children) visit(child, [...path, name]);
      if (children.length > 0) return;
      const line = lines.filter((text) => text.startsWith(`  ${path.join(" ")} `)).join(" ");
      const named = new Set(line.match(/--?[a-z][a-z-]*/g));
      for (const option of node.options) if (!named.has(option)) missing.push(`${path.join(" ")} ${option}`);
    };
    visit(CLI_CAPABILITIES.project, []);
    visit(CLI_CAPABILITIES["project-record"], []);
    assert.deepEqual(missing, []);
  });

  it("names every flag script/setup accepts in the README table under Install, and says what it does", () => {
    const { rows } = readmeTable(readFileSync(join(REPO, "README.md"), "utf8"), "Install", "Flag");
    const named = rows.flatMap(([cell = ""]) => [...cell.matchAll(/`(-[^ `]*)[^`]*`/g)].map((match) => match[1]));
    assert.deepEqual([...new Set(named)].sort(), [...SETUP_FLAGS].sort());
    for (const [cell, does] of rows) assert.ok(does, `no description: ${cell}`);
  });

  it("keeps every errorFromKey and msg reference backed by messages.json", () => {
    const catalog = JSON.parse(readFileSync(join(REPO, "messages.json"), "utf8"));
    const libDir = join(REPO, "lib");
    for (const file of readdirSync(libDir).filter((f) => f.endsWith(".mjs"))) {
      const src = readFileSync(join(libDir, file), "utf8");
      for (const m of src.matchAll(/errorFromKey\(\s*"([^"]+)"/g)) {
        const key = m[1] ?? "";
        assert.equal(
          typeof catalog.errors?.[key],
          "string",
          `Missing messages.json errors.${key} referenced in ${file}`,
        );
      }
      for (const m of src.matchAll(/msg\(\s*"(errors|warnings|notices)"\s*,\s*"([^"]+)"/g)) {
        const group = m[1] ?? "";
        const key = m[2] ?? "";
        assert.equal(
          typeof catalog[group]?.[key],
          "string",
          `Missing messages.json ${group}.${key} referenced in ${file}`,
        );
      }
    }
  });
});
