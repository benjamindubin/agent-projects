// A documented settings key with the wrong type makes the settings invalid.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { loadSettings } from "../../lib/settings.mjs";
import { tempDir } from "../helpers/temp.mjs";

/** @param {import("node:test").TestContext} t @param {Record<string, unknown>} raw */
function load(t, raw) {
  const root = tempDir("projects-settings-types-", t);
  const configPath = join(root, "settings.json");
  writeFileSync(configPath, JSON.stringify(raw));
  return loadSettings({ configPath, stateDir: join(root, "state"), cwd: join(root, "cwd") });
}

const remote = { host: "host.invalid", identityFile: "/keys/id" };
const vault = { root: "/nowhere/vault" };
/** @type {Array<[string, Record<string, unknown>]>} */
const WRONG = [
  ["transport", { transport: "ssh" }],
  ["transport", { transport: null }],
  ["transport.mode", { transport: { mode: null } }],
  ["defaultVault", { defaultVault: 5 }],
  ["recordsVault", { recordsVault: false }],
  ["unassignedRoot", { unassignedRoot: ["/x"] }],
  ["hostRecoveryRoots", { hostRecoveryRoots: "/x" }],
  ["hostRecoveryRoots", { hostRecoveryRoots: [1] }],
  ["charterSchemas", { charterSchemas: "projects.charter.v1" }],
  ["requiredFields", { charterSchemas: [{ schema: "a", requiredFields: "kind" }] }],
  ["decisionParser", { decisionParser: null }],
  ["repositoryOwners", { repositoryOwners: null }],
  ["classifier", { classifier: "on" }],
  ["agentSkills", { agentSkills: "off" }],
  ["vaults", { vaults: "/tmp/a" }],
  ["vaults", { vaults: ["/tmp/a"] }],
  ["root", { vaults: { a: { root: 5 } } }],
  ["kind", { vaults: { a: { ...vault, kind: null } } }],
  ["projectsDir", { vaults: { a: { ...vault, projectsDir: 5 } } }],
  ["archiveDir", { vaults: { a: { ...vault, archiveDir: false } } }],
  ["recordsDir", { vaults: { a: { ...vault, recordsDir: ["r"] } } }],
  ["projectPaths", { transport: { mode: "ssh" }, remote, vaults: { a: { ...vault, projectPaths: "projects/a" } } }],
  ["folderMap", { folderMap: {} }],
  ["remote", { remote: "host.invalid" }],
  ["remote", { remote: [] }],
  ["knownHostsFile", { remote: { ...remote, knownHostsFile: 1 } }],
  ["remoteCommand", { remote: { ...remote, remoteCommand: ["project-rpc"] } }],
];

for (const [key, raw] of WRONG)
  it(`refuses the wrong type ${JSON.stringify(raw)}`, (t) => {
    assert.throws(
      () => load(t, raw),
      (/** @type {any} */ err) => err.code === "invalid_settings" && err.exitCode === 2 && err.message.includes(key),
    );
  });

it("allows the documented null values", (t) => {
  const settings = load(t, {
    recordsVault: null,
    classifier: null,
    remote: null,
    vaults: { a: vault },
  });
  assert.equal(settings.recordsVault, null);
  assert.equal(
    load(t, { remote: { ...remote, knownHostsFile: null, connectTimeoutSeconds: null } }).remote?.host,
    remote.host,
  );
});
