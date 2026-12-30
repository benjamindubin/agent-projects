// The entry for agent-toolshed names only what this program has, so that it cannot go stale unseen.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { CLI_CAPABILITIES } from "../../lib/cli-args.mjs";

/** @typedef {import("../../lib/cli-args.mjs").CliCommand} CliCommand */
const { entries } = JSON.parse(readFileSync(new URL("../../lib/toolshed-entry.json", import.meta.url), "utf8"));

it("each entry has only the fields of the format, and starts with the program's name", () => {
  for (const entry of entries) {
    assert.deepEqual(Object.keys(entry).sort(), [
      "aliases",
      "call",
      "description",
      "id",
      "interface",
      "kind",
      "name",
      "sideEffects",
    ]);
    assert.match(entry.id, /^project\b/);
    assert.equal(entry.kind, "cli");
  }
});

it("every form of a call is a command of the program with options that it has", () => {
  const forms = entries.flatMap((/** @type {{ call: string }} */ entry) => entry.call.split("; "));
  for (const form of forms) {
    const words = form
      .replace(/'[^']*'/g, "VALUE")
      .replace(/[[\]]/g, "")
      .split(" ");
    assert.equal(words.shift(), "project", form);
    /** @type {CliCommand} */
    let command = CLI_CAPABILITIES.project;
    const options = new Set(command.options);
    while (Object.keys(command.subcommands).length > 0) {
      const next = command.subcommands[words.shift() ?? ""];
      assert.ok(next, `no such command: ${form}`);
      command = next;
      for (const option of command.options) options.add(option);
    }
    let valueExpected = false;
    for (const word of words) {
      if (word.startsWith("--")) assert.ok(options.has(word), `no such option: ${word} in ${form}`);
      // Anything else stands for a value, which is in capitals, or is the value of the option before it.
      else if (!valueExpected) assert.match(word, /^[A-Z/]+$/, form);
      valueExpected = word.startsWith("--");
    }
  }
  assert.ok(forms.includes("project decision search 'WORDS' [--project SLUG]"));
});
