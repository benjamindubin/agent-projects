// What the skills tell an agent to run and to open exists in this repository.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { CLI_CAPABILITIES } from "../../lib/cli-args.mjs";
import { parseDecisionRecord } from "../../lib/decision-parser.mjs";

/** @typedef {{options: readonly string[], subcommands: Readonly<Record<string, Command>>}} Command */
const SKILLS = resolve(dirname(fileURLToPath(import.meta.url)), "../../skills");
const names = readdirSync(SKILLS);
/** Written here. Every other skill is adapted from another author's work. */
const OWN = new Set(["project"]);
const pages = readdirSync(SKILLS, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".md"))
  .map((file) => ({ file, text: readFileSync(join(SKILLS, file), "utf8") }));

/** Each command in the text's code, as its words. @param {string} text */
function commands(text) {
  const code = [...text.matchAll(/```sh\n([\s\S]*?)```|`([^`\n]+)`/g)].map((m) => m[1] ?? m[2] ?? "");
  return code
    .flatMap((part) => part.split("\n"))
    .map((line) => line.trim())
    .filter((line) => /^project(-record)? /.test(line))
    .map((line) => line.replace(/"[^"]*"|<[^>]*>/g, "VALUE").split(/\s+/));
}

it("every command and option that a skill names exists", () => {
  let checked = 0;
  for (const { file, text } of pages) {
    for (const [program = "", ...words] of commands(text)) {
      /** @type {Command | undefined} */
      let command = /** @type {Record<string, Command>} */ (CLI_CAPABILITIES)[program];
      assert.ok(command, `${file}: ${program}`);
      const shown = `${file}: ${[program, ...words].join(" ")}`;
      const options = new Set(command.options);
      while (words[0] && Object.keys(command.subcommands).length > 0) {
        command = command.subcommands[words.shift() ?? ""];
        assert.ok(command, shown);
        for (const option of command.options) options.add(option);
      }
      for (const word of words) if (word.startsWith("--")) assert.ok(options.has(word), `${shown}: ${word}`);
      checked += 1;
    }
  }
  assert.ok(checked > 20, `only ${checked} commands found`);
});

it("every link leads to a file of the same skill", () => {
  for (const { file, text } of pages) {
    const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    for (const [, target = ""] of prose.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      if (/^https?:/.test(target)) continue;
      const path = resolve(SKILLS, dirname(file), target);
      assert.ok(existsSync(path), `${file}: ${target}`);
      assert.equal(relative(SKILLS, path).split("/")[0], file.split("/")[0], `${file}: ${target}`);
    }
  }
});

it("each skill is named as its folder, and the adapted ones carry their license and source", () => {
  for (const name of names) {
    const text = readFileSync(join(SKILLS, name, "SKILL.md"), "utf8");
    assert.match(text, new RegExp(`^---\\nname: ${name}\\ndescription: "[^"]{40,1024}"\\n`));
    if (OWN.has(name)) continue;
    for (const file of ["LICENSE", "UPSTREAM.txt"]) assert.ok(existsSync(join(SKILLS, name, file)), `${name}/${file}`);
  }
});

it("a decision under the heading that the skills name shows the user's words", () => {
  const headings = new Set(
    pages.flatMap(({ text }) => [...text.matchAll(/`(## [^`]*\(verbatim\))`/g)].map((m) => m[1])),
  );
  assert.equal(headings.size, 1);
  const { ownerWords } = parseDecisionRecord(`# A decision\n\n${[...headings][0]}\n\n> Yes, do it.\n`, {
    vault: "main",
    projectSlug: "shop",
    archived: false,
    filename: "2026-12-28-a-decision.md",
  });
  assert.equal(ownerWords, "Yes, do it.");
});

it("the project skill says how to find an earlier decision, also within one project", () => {
  const text = readFileSync(join(SKILLS, "project/SKILL.md"), "utf8");
  const found = commands(text).map((words) => words.join(" "));
  assert.ok(found.includes("project decision search VALUE"), "no search by words");
  assert.ok(text.includes("`--project <id>`"), "no way to limit it to one project");
  assert.match(text, /^description: ".*earlier decision/m);
});
