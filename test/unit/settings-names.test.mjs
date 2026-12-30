// A wrong name stops the command: a settings file that does not exist, an unknown key, or a relative vault root.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** @param {import("node:test").TestContext} t */
function makeHome(t) {
  const root = tempDir("projects-settings-names-", t);
  mkdirSync(join(root, "work"));
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, HOME: root };
  for (const name of [
    "PROJECTS_CONFIG",
    "PROJECTS_STATE_DIR",
    "PROJECTS_BIN_DIR",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_DATA_HOME",
    "PI_CODING_AGENT_DIR",
    "CLAUDE_CONFIG_DIR",
  ])
    delete env[name];
  /** @param {string} command @param {string[]} args @param {NodeJS.ProcessEnv} [extra] */
  const run = (command, args, extra = {}) =>
    runCommand(join(REPO, command), args, { env: { ...env, ...extra }, cwd: join(root, "work") });
  return { root, run };
}

/** @param {import("node:test").TestContext} t @param {Record<string, unknown>} raw */
function load(t, raw) {
  const { root } = makeHome(t);
  const configPath = join(root, "settings.json");
  writeFileSync(configPath, JSON.stringify(raw));
  return loadSettings({ configPath, stateDir: join(root, "state"), cwd: join(root, "work"), env: { HOME: root } });
}

/** @type {Array<[string, (path: string) => string[], (path: string) => NodeJS.ProcessEnv]>} */
const NAMED = [
  ["--config", (path) => ["list", "--config", path], () => ({})],
  ["PROJECTS_CONFIG", () => ["list"], (path) => ({ PROJECTS_CONFIG: path })],
];

for (const [how, args, extra] of NAMED)
  it(`stops when ${how} names a settings file that does not exist`, async (t) => {
    const h = makeHome(t);
    const path = join(h.root, "nosuch.json");
    const got = await h.run("bin/project", args(path), extra(path));
    assert.deepEqual([got.status, got.stdout], [2, ""], got.stderr);
    assert.ok(got.stderr.includes(path), got.stderr);
  });

it("runs in the current folder when the default settings file is missing", async (t) => {
  const h = makeHome(t);
  const got = await h.run("bin/project", ["list"]);
  assert.equal(got.status, 0, got.stderr);
});

it("lets setup create the settings file at a named path that does not exist yet", async (t) => {
  const h = makeHome(t);
  const config = join(h.root, "new/settings.json");
  const extra = { PROJECTS_CONFIG: config };
  const got = await h.run("script/setup", ["--backend", "local", "--vault-root", join(h.root, "vault")], extra);
  assert.equal(got.status, 0, got.stderr);
  assert.ok(existsSync(config));
  assert.equal((await h.run("bin/project", ["list"], extra)).status, 0);
});

it("lets setup install without a backend when the named settings file is missing", async (t) => {
  const h = makeHome(t);
  const extra = { PROJECTS_CONFIG: join(h.root, "later.json") };
  const got = await h.run("script/setup", [], extra);
  assert.equal(got.status, 0, got.stderr);
  // --check agrees with the commands, which cannot read the file.
  const check = await h.run("script/setup", ["--check"], extra);
  assert.equal(check.status, 2, check.stdout);
});

const vault = { root: "/nowhere/vault" };
const remote = { host: "host.invalid", identityFile: "/keys/id" };
/** @type {Array<[Record<string, unknown>, string, string | null]>} */
const UNKNOWN = [
  [{ folderMaps: [] }, "folderMaps", "folderMap"],
  [{ reserved_dir_deny_users: [] }, "reserved_dir_deny_users", "reservedDirDenyUsers"],
  [{ somethingElse: 1 }, "somethingElse", null],
  [{ transport: { mod: "local" } }, "transport.mod", "mode"],
  [{ vaults: { a: { ...vault, projectDir: "p" } } }, "vaults.a.projectDir", "projectsDir"],
  [{ vaults: { a: { ...vault, note: true } } }, "vaults.a.note", null],
  [{ folderMap: [{ path: "/c", project: "p", vault: "a", vualt: "a" }] }, "folderMap.vualt", "vault"],
  [{ remote: { ...remote, hots: "x" } }, "remote.hots", "host"],
  [{ classifier: { modle: "m" } }, "classifier.modle", "model"],
  [{ charterSchemas: [{ schema: "a", requiredField: {} }] }, "charterSchemas.requiredField", "requiredFields"],
  [{ defaultCharterSchema: { schema: "a", extraField: {} } }, "defaultCharterSchema.extraField", "extraFields"],
  [{ defaultCharterSchema: { schema: "a", fields: {} } }, "defaultCharterSchema.fields", null],
  [{ defaultTicketSchema: { schema: "a", feilds: {} } }, "defaultTicketSchema.feilds", "fields"],
  [{ defaultTicketSchema: { schema: "a", fields: { owners: "owner" } } }, "defaultTicketSchema.fields.owners", "owner"],
  [{ decisionParser: { questionHeading: [] } }, "decisionParser.questionHeading", "questionHeadings"],
];

for (const [raw, name, closest] of UNKNOWN)
  it(`refuses the unknown key ${name}`, (t) => {
    assert.throws(
      () => load(t, raw),
      (/** @type {any} */ err) =>
        err.code === "invalid_settings" &&
        err.exitCode === 2 &&
        err.message.includes(`unknown key ${name}`) &&
        (closest ? err.message.endsWith(`(did you mean ${closest}?).`) : !err.message.includes("did you mean")),
    );
  });

it("leaves free names free and takes every documented classifier field", (t) => {
  const classifier = {
    transport: "http",
    url: "http://localhost:1",
    model: "m",
    encryptedNetwork: false,
    apiKeyEnv: null,
    tokenFile: null,
    requirePrivateTokenFile: true,
    tokenHeader: "Authorization",
    tokenPrefix: "Bearer ",
    headers: { "x-any-name": "1" },
    debias: null,
    directScanMax: 40,
    shortlistMax: 40,
    verifyMaxRecords: 10,
    directVerifyMaxRecords: 8,
    stage1CardMaxBytes: 320,
    verifyRecordMaxBytes: 3072,
    maxRequestTokens: 12288,
    framingReserveTokens: 512,
    bytesPerTokenFloor: 2,
    maxQuestionsPerBatch: 128,
    maxConcurrency: 1,
    lexicalFallbackRows: 5,
    timeoutMs: 30000,
    stage1Threshold: 0.25,
    hitThreshold: 0.55,
  };
  const settings = load(t, {
    classifier,
    agentSkills: true,
    defaultVault: "any-name",
    recordsVault: null,
    vaults: { "any-name": { root: "~/vault" } },
    charterSchemas: [{ schema: "a", requiredFields: { anything: "x" } }],
    defaultCharterSchema: { schema: "a", extraFields: { anything: "x" } },
  });
  assert.ok(settings.vaults["any-name"]);
});

for (const root of ["vault", "./vault", "../vault", "~", "~other/vault", "$HOME/vault"])
  it(`refuses the vault root ${root}`, (t) => {
    assert.throws(
      () => load(t, { vaults: { a: { root } } }),
      (/** @type {any} */ err) => err.code === "invalid_settings" && err.exitCode === 2 && err.message.includes(root),
    );
  });
