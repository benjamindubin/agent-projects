import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { CLI_CAPABILITIES } from "../../lib/cli-args.mjs";
import { SETTINGS_DEFAULTS } from "../../lib/settings.mjs";
import piTool from "../../pi/decision-search.mjs";

/** @typedef {{name: string, does: string, options: string[], subcommands: ManifestCommand[]}} ManifestCommand */
/** @typedef {{name: string, default: string, where: string}} Preference */
/** @typedef {{name: string, commands: ManifestCommand[], pi_tools: unknown, slash_commands: unknown, preferences: Preference[]}} Manifest */
/** @typedef {{name: string, options: readonly string[], subcommands: readonly Capability[]}} Capability */
/** @typedef {{options: readonly string[], alone?: readonly string[], subcommands: Readonly<Record<string, ParserCommand>>}} ParserCommand */

/** @type {Manifest} */
const manifest = JSON.parse(readFileSync(new URL("../../repo.json", import.meta.url), "utf8"));

/**
 * @param {Readonly<Record<string, ParserCommand>>} table
 * @returns {Capability[]}
 */
function parserCommands(table) {
  return Object.entries(table).map(([name, command]) => ({
    name,
    options: [...command.options, ...(command.alone ?? [])],
    subcommands: parserCommands(command.subcommands),
  }));
}

/** @param {string} repo @param {readonly Capability[]} commands */
function keys(repo, commands) {
  /** @type {Set<string>} */
  const result = new Set();
  /** @param {unknown[]} tuple */
  function add(tuple) {
    const key = JSON.stringify(tuple);
    assert.ok(!result.has(key), `Duplicate capability: ${key}`);
    result.add(key);
  }
  /** @param {Capability} node @param {string} cmd @param {string[]} path */
  function visit(node, cmd, path) {
    assert.match(node.name, /^[^\s\p{Cc}/]+$/u);
    const tuple = path.length ? ["cli-subcommand", repo, cmd, path] : ["cli", repo, cmd];
    add(tuple);
    assert.ok(Array.isArray(node.options), `Missing options array: ${JSON.stringify(tuple)}`);
    assert.ok(Array.isArray(node.subcommands), `Missing subcommands array: ${JSON.stringify(tuple)}`);
    for (const option of node.options) {
      assert.match(option, /^--?[^\s\p{Cc}]+$/u);
      add(["cli-option", repo, cmd, path, option]);
    }
    for (const child of node.subcommands) visit(child, cmd, [...path, child.name]);
  }
  assert.match(repo, /^[^\s\p{Cc}/]+$/u);
  for (const command of commands) visit(command, command.name, []);
  return result;
}

/** @param {ManifestCommand} command */
function assertDescription(command) {
  const { does } = command;
  assert.ok(typeof does === "string" && does.trim() && !/\p{Cc}/u.test(does), `Invalid description: ${command.name}`);
  command.subcommands.forEach(assertDescription);
}

/** @param {Manifest} repo */
function assertManifestParity(repo) {
  const declared = keys(repo.name, repo.commands);
  repo.commands.forEach(assertDescription);
  const expected = keys(repo.name, parserCommands(CLI_CAPABILITIES));
  const missing = [...expected].filter((key) => !declared.has(key)).sort();
  const extra = [...declared].filter((key) => !expected.has(key)).sort();
  if (missing.length || extra.length) {
    assert.fail(
      [
        "repo.json CLI capabilities differ from the parser",
        ...missing.map((key) => `Missing: ${key}`),
        ...extra.map((key) => `Extra: ${key}`),
      ].join("\n"),
    );
  }
}

/** @param {ManifestCommand[]} commands @param {string} name */
function findCommand(commands, name) {
  const command = commands.find((entry) => entry.name === name);
  assert.ok(command, `Fixture command not found: ${name}`);
  return command;
}

/** @param {ManifestCommand} command @param {string} option */
function removeOption(command, option) {
  const index = command.options.indexOf(option);
  assert.ok(index >= 0, `Fixture option not found: ${option}`);
  command.options.splice(index, 1);
}

describe("repository CLI capabilities", () => {
  it("matches the parser", () => {
    assertManifestParity(manifest);
  });

  it("declares --version as an option of project itself, and of nothing else", () => {
    assert.deepEqual(CLI_CAPABILITIES.project.alone, ["--version"]);
    assert.ok(!CLI_CAPABILITIES.project.options.includes("--version"));
    assert.deepEqual(
      findCommand(manifest.commands, "project").options.filter((o) => o === "--version"),
      ["--version"],
    );
  });

  it("lists every setting with its default under preferences", () => {
    // A setting left out on purpose goes here, with the reason. None is.
    const leftOut = /** @type {Record<string, string>} */ ({});
    const expected = Object.entries(SETTINGS_DEFAULTS)
      .filter(([name]) => !Object.hasOwn(leftOut, name))
      .map(([name, value]) => ({ name, default: JSON.stringify(value), where: "settings.json" }));
    const byName = (/** @type {Preference} */ a, /** @type {Preference} */ b) => a.name.localeCompare(b.name);
    assert.deepEqual([...manifest.preferences].sort(byName), expected.sort(byName));
  });

  it("declares the Pi tools that the extension registers, and no slash commands", () => {
    /** @type {string[]} */
    const tools = [];
    piTool({ events: { on() {} }, registerTool: (/** @type {{ name: string }} */ { name }) => tools.push(name) }, {});
    assert.deepEqual(
      /** @type {{ name: string }[]} */ (manifest.pi_tools).map(({ name }) => name),
      tools,
    );
    assert.deepEqual(manifest.slash_commands, []);
  });

  it("names both keys when an option moves between subcommands", () => {
    const changed = structuredClone(manifest);
    const ticket = findCommand(findCommand(changed.commands, "project").subcommands, "ticket");
    removeOption(findCommand(ticket.subcommands, "list"), "--archived");
    findCommand(ticket.subcommands, "claim").options.push("--archived");
    assert.throws(() => assertManifestParity(changed), {
      message: [
        "repo.json CLI capabilities differ from the parser",
        'Missing: ["cli-option","agent-projects","project",["ticket","list"],"--archived"]',
        'Extra: ["cli-option","agent-projects","project",["ticket","claim"],"--archived"]',
      ].join("\n"),
    });
  });

  it("names the missing keys when a subcommand and an option are omitted", () => {
    const changed = structuredClone(manifest);
    const project = findCommand(changed.commands, "project");
    const recoverRuns = findCommand(project.subcommands, "recover-runs");
    project.subcommands = project.subcommands.filter((command) => command !== recoverRuns);
    removeOption(findCommand(project.subcommands, "list"), "--archived");
    assert.throws(() => assertManifestParity(changed), {
      message: [
        "repo.json CLI capabilities differ from the parser",
        'Missing: ["cli-option","agent-projects","project",["list"],"--archived"]',
        'Missing: ["cli-subcommand","agent-projects","project",["recover-runs"]]',
      ].join("\n"),
    });
  });
});
