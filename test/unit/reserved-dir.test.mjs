import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { newOpId } from "../../lib/io.mjs";
import { holdsLock } from "../../lib/lock.mjs";
import { msg } from "../../lib/messages.mjs";
import { projectMove } from "../../lib/move.mjs";
import { recoverOps } from "../../lib/ops.mjs";
import { ensurePrivateReservedDir } from "../../lib/reserved-dir.mjs";
import { runRpcServer, streamRunOverNdjson } from "../../lib/rpc.mjs";
import { buildRunManifest, MANIFEST_FILENAME } from "../../lib/run-verify.mjs";
import {
  commitRunLocalCanonical,
  DELEGATED_RUN_SCHEMA,
  fileRunOrigin,
  rebuildProjectRunIndex,
  verifyRunCanonical,
} from "../../lib/runs.mjs";
import { loadSettings, SETTINGS_DEFAULTS } from "../../lib/settings.mjs";
import { projectArchive, projectNew } from "../../lib/tickets.mjs";
import { unassignedAssign } from "../../lib/unassigned.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTmp() {
  return tempDir("projects-reserved-dir-test-");
}

/**
 * @param {string} root
 * @param {Record<string, unknown>} [extra]
 */
function writeConfig(root, extra = {}) {
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  const vaultRoot = join(root, "vault");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "main",
      recordsVault: "main",
      vaults: { main: { root: vaultRoot, kind: "generic" } },
      ...extra,
    }),
  );
  return { cfgPath, stateDir, vaultRoot };
}

describe("reservedDirDenyUsers setting", () => {
  it("defaults to an empty array standalone and when omitted from settings.json", () => {
    const root = makeTmp();
    assert.deepEqual(SETTINGS_DEFAULTS.reservedDirDenyUsers, []);

    const cwdSettings = loadSettings({
      env: { HOME: root },
      stateDir: join(root, "state-cwd"),
      cwd: join(root, "workspace"),
    });
    assert.deepEqual(cwdSettings.reservedDirDenyUsers, []);

    const { cfgPath, stateDir } = writeConfig(root);
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    assert.deepEqual(settings.reservedDirDenyUsers, []);
  });

  it("accepts valid user names and deduplicates repeated entries", () => {
    const root = makeTmp();
    const { cfgPath, stateDir } = writeConfig(root, {
      reservedDirDenyUsers: ["nobody", "_worker", "nobody"],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    assert.deepEqual(settings.reservedDirDenyUsers, ["nobody", "_worker"]);
  });

  it("rejects malformed reservedDirDenyUsers values with exit code 2", () => {
    const invalidValues = ["nobody", [123], [""], ["   "], ["bad user"], ["user:nobody"], ["a\nb"], ["-flag"]];
    for (const bad of invalidValues) {
      const root = makeTmp();
      const { cfgPath, stateDir } = writeConfig(root, { reservedDirDenyUsers: bad });
      assert.throws(
        () => loadSettings({ configPath: cfgPath, stateDir }),
        (err) => /** @type {any} */ (err)?.code === "invalid_settings" && /** @type {any} */ (err)?.exitCode === 2,
        `expected invalid_settings for ${JSON.stringify(bad)}`,
      );
    }
  });
});

const EXPECTED_DIR_DENY_RIGHTS = new Set([
  "list",
  "add_file",
  "search",
  "delete",
  "add_subdirectory",
  "delete_child",
  "readattr",
  "writeattr",
  "readextattr",
  "writeextattr",
  "readsecurity",
  "writesecurity",
  "chown",
  "file_inherit",
  "directory_inherit",
]);
const EXPECTED_FILE_DENY_RIGHTS = new Set([
  "read",
  "write",
  "execute",
  "delete",
  "append",
  "readattr",
  "writeattr",
  "readextattr",
  "writeextattr",
  "readsecurity",
  "writesecurity",
  "chown",
]);

/**
 * Parses `/bin/ls -lde` output into structured ACE tokens.
 * @param {string} targetPath
 * @returns {{ raw: string, aces: { index: number, principal: string, inherited: boolean, action: "allow" | "deny", rights: Set<string> }[] }}
 */
function parseAcl(targetPath) {
  const raw = execFileSync("/bin/ls", ["-lde", "-q", "--", targetPath], { encoding: "utf8" });
  const aceLines = raw
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => /^\d+:/.test(line));
  const aces = aceLines.map((line) => {
    const match = /^(\d+):\s+(.+?)\s+(?:(inherited)\s+)?(allow|deny)\s+(.+)$/.exec(line);
    assert.ok(
      match?.[1] && match[2] && match[4] && match[5],
      `expected parseable ACE line for ${targetPath}, saw: ${line}`,
    );
    return {
      index: Number(match[1]),
      principal: match[2],
      inherited: match[3] === "inherited",
      action: /** @type {"allow" | "deny"} */ (match[4]),
      rights: new Set(
        match[5]
          .split(",")
          .map((token) => token.trim())
          .filter(Boolean),
      ),
    };
  });
  return { raw, aces };
}

/**
 * Asserts that index 0 of `targetPath`'s ACL is the exact canonical deny ACE for `user`.
 * @param {string} targetPath
 * @param {{ user: string, isDir: boolean, inherited?: boolean }} opts
 */
function assertLeadingDenyAce(targetPath, { user, isDir, inherited = false }) {
  const parsed = parseAcl(targetPath);
  const first = parsed.aces[0];
  assert.ok(first, `expected index 0 ACE on ${targetPath}, saw:\n${parsed.raw}`);
  assert.equal(first.index, 0);
  assert.equal(first.principal, `user:${user}`);
  assert.equal(first.action, "deny");
  assert.equal(first.inherited, inherited);
  assert.deepEqual(first.rights, isDir ? EXPECTED_DIR_DENY_RIGHTS : EXPECTED_FILE_DENY_RIGHTS);
  return parsed;
}

const TEST_ACL_USER = process.env.PROJECTS_TEST_ACL_USER || "nobody";

describe("private reserved work/ staging on project new", () => {
  it("stages work/ at mode 0700 with entry-0 inherited deny ACL and zero inherited allow ACL on macOS", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const projectsRoot = join(vaultRoot, "projects");
    mkdirSync(projectsRoot, { recursive: true, mode: 0o755 });
    // Simulate a readable vault tree with an inherited allow ACL for TEST_ACL_USER.
    execFileSync("/bin/chmod", [
      "+a",
      `user:${TEST_ACL_USER} allow list,search,read,readattr,readextattr,readsecurity,file_inherit,directory_inherit`,
      projectsRoot,
    ]);

    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "alpha", key: "al", purpose: "Alpha project" });
    const workDir = join(created.dir, "work");
    const workStat = lstatSync(workDir);
    assert.equal(workStat.mode & 0o777, 0o700, "work/ must be mode 0700");

    const workAcl = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(
      workAcl.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.action === "allow"),
      false,
      "work/ must carry zero inherited allow ACLs from the readable vault tree",
    );

    // Newly created child file inherits entry-0 deny automatically with zero allow ACEs.
    const childFile = join(workDir, "trace.txt");
    writeFileSync(childFile, "private run output\n", { mode: 0o644 });
    const childAcl = assertLeadingDenyAce(childFile, { user: TEST_ACL_USER, isDir: false, inherited: true });
    assert.equal(
      childAcl.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.action === "allow"),
      false,
    );

    // Non-reserved sibling directory still inherits normal vault access.
    const plansAcl = parseAcl(join(created.dir, "plans"));
    assert.equal(
      plansAcl.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.inherited && ace.action === "allow"),
      true,
    );

    // Staging root must leave no stray work-stage directories behind.
    const stagingDir = join(stateDir, "staging");
    const leftovers = existsSync(stagingDir) ? readdirSync(stagingDir).filter((n) => n.startsWith(".work-stage-")) : [];
    assert.deepEqual(leftovers, []);
  });

  it("leaves project new work/ unchanged when reservedDirDenyUsers is the shipped default []", async () => {
    const root = makeTmp();
    const { cfgPath, stateDir } = writeConfig(root);
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "plain", key: "pl", purpose: "Plain project" });
    const workDir = join(created.dir, "work");
    assert.equal(lstatSync(workDir).isDirectory(), true);
    assert.notEqual(lstatSync(workDir).mode & 0o777, 0o700);
    if (process.platform === "darwin") {
      const { aces } = parseAcl(workDir);
      assert.equal(
        aces.some((ace) => ace.action === "deny"),
        false,
      );
    }
  });

  it("fails closed without creating an exposed work/ directory when staging and target are on different devices", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const targetParent = join(vaultRoot, "projects", "cross-dev");
    mkdirSync(targetParent, { recursive: true, mode: 0o755 });
    const targetWork = join(targetParent, "work");

    assert.throws(
      () =>
        ensurePrivateReservedDir(targetWork, settings, {
          getDeviceId: (p) => (p.startsWith(stateDir) ? 1001 : 2002),
        }),
      (err) => {
        const e = /** @type {any} */ (err);
        if (e?.code !== "reserved_dir_cross_device" || e?.exitCode !== 1) return false;
        const text = String(e.message ?? "");
        const cliIdx = text.indexOf("--state-dir");
        const envIdx = text.indexOf("PROJECTS_STATE_DIR");
        const xdgIdx = text.indexOf("XDG_STATE_HOME");
        return (
          cliIdx >= 0 &&
          envIdx > cliIdx &&
          xdgIdx > envIdx &&
          /--state-dir[^.]*commands that accept/i.test(text) &&
          /without that flag[^.]*PROJECTS_STATE_DIR/i.test(text) &&
          /XDG_STATE_HOME[^.]*PROJECTS_STATE_DIR is unset/i.test(text) &&
          !/\bstateDir\b/.test(text) &&
          text.includes("reservedDirDenyUsers") &&
          !/clear\s+reservedDirDenyUsers/i.test(text)
        );
      },
    );
    assert.equal(existsSync(targetWork), false, "must never fall back to creating work/ in place");

    const aclFailedMsg = msg("errors", "reserved_dir_acl_failed", {
      path: targetWork,
      user: TEST_ACL_USER,
      detail: "chmod failed",
    });
    assert.match(aclFailedMsg, /reservedDirDenyUsers/);
    assert.ok(aclFailedMsg.includes(targetWork));
    assert.ok(aclFailedMsg.includes(TEST_ACL_USER));
    assert.ok(aclFailedMsg.includes("chmod failed"));
    assert.match(aclFailedMsg, /account exists/i);
    assert.doesNotMatch(aclFailedMsg, /clear\s+reservedDirDenyUsers|\[\]/i);

    const invalidListingMsg = msg("errors", "reserved_dir_acl_invalid_listing", {
      path: targetWork,
      detail: "bad line",
    });
    assert.match(invalidListingMsg, /reservedDirDenyUsers/);
    assert.ok(invalidListingMsg.includes(targetWork));
    assert.ok(invalidListingMsg.includes("bad line"));
    assert.match(invalidListingMsg, /\/bin\/ls -lde -q/);
    assert.doesNotMatch(invalidListingMsg, /clear\s+reservedDirDenyUsers|\[\]/i);

    const unsupportedMsg = msg("errors", "reserved_dir_acl_unsupported", { platform: "linux" });
    assert.match(unsupportedMsg, /macOS/);
    assert.match(unsupportedMsg, /\[\]/);
    assert.match(unsupportedMsg, /not needed/i);
  });

  it("replaces a partial delete-only inherited deny ACE with the full deny ACE at index 0", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "partial-deny", "work");
    const childFile = join(workDir, "trace.txt");
    mkdirSync(workDir, { recursive: true, mode: 0o755 });
    writeFileSync(childFile, "sensitive trace\n", { mode: 0o644 });
    // Install a partial delete-only inherited deny ACE on work/ and delete-only deny on childFile.
    execFileSync("/bin/chmod", [
      "+a#",
      "0",
      `user:${TEST_ACL_USER} deny delete,file_inherit,directory_inherit`,
      workDir,
    ]);
    execFileSync("/bin/chmod", ["+a#", "0", `user:${TEST_ACL_USER} deny delete`, childFile]);

    ensurePrivateReservedDir(workDir, settings);

    assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assertLeadingDenyAce(childFile, { user: TEST_ACL_USER, isDir: false, inherited: false });
  });

  it("places the canonical deny at index 0 ahead of an earlier group:staff allow and removes the older duplicate deny", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "group-allow-ahead", "work");
    const childFile = join(workDir, "trace.txt");
    mkdirSync(workDir, { recursive: true, mode: 0o755 });
    writeFileSync(childFile, "sensitive trace\n", { mode: 0o644 });

    const fullDirDeny = [...EXPECTED_DIR_DENY_RIGHTS].join(",");
    const fullFileDeny = [...EXPECTED_FILE_DENY_RIGHTS].join(",");
    execFileSync("/bin/chmod", ["+a#", "0", `user:${TEST_ACL_USER} deny ${fullDirDeny}`, workDir]);
    execFileSync("/bin/chmod", ["+a#", "0", "group:staff allow list,search", workDir]);
    execFileSync("/bin/chmod", ["+a#", "0", `user:${TEST_ACL_USER} deny ${fullFileDeny}`, childFile]);
    execFileSync("/bin/chmod", ["+a#", "0", "group:staff allow read", childFile]);

    ensurePrivateReservedDir(workDir, settings);

    const workAcl = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(workAcl.aces.length, 2, `older duplicate canonical deny must be removed; saw:\n${workAcl.raw}`);
    assert.equal(workAcl.aces[1]?.principal, "group:staff");
    assert.equal(workAcl.aces[1]?.action, "allow");

    const childAcl = assertLeadingDenyAce(childFile, { user: TEST_ACL_USER, isDir: false, inherited: false });
    assert.equal(childAcl.aces.length, 2, `older duplicate canonical deny must be removed; saw:\n${childAcl.raw}`);
    assert.equal(childAcl.aces[1]?.principal, "group:staff");
    assert.equal(childAcl.aces[1]?.action, "allow");

    // Second run is a pure no-op with the exact same ACL text.
    ensurePrivateReservedDir(workDir, settings);
    assert.equal(parseAcl(workDir).raw, workAcl.raw);
    assert.equal(parseAcl(childFile).raw, childAcl.raw);
  });

  it("prepends an applicable direct deny ahead of an existing only_inherit user deny and stays idempotent on repeat", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "only-inherit-deny", "work");
    mkdirSync(workDir, { recursive: true, mode: 0o755 });

    const onlyInheritDirDeny = `${[...EXPECTED_DIR_DENY_RIGHTS].join(",")},only_inherit`;
    execFileSync("/bin/chmod", ["+a#", "0", `user:${TEST_ACL_USER} deny ${onlyInheritDirDeny}`, workDir]);

    ensurePrivateReservedDir(workDir, settings);

    const afterFirst = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(afterFirst.aces[0]?.rights.has("only_inherit"), false);
    assert.equal(afterFirst.aces[1]?.rights.has("only_inherit"), true);

    ensurePrivateReservedDir(workDir, settings);
    assert.equal(parseAcl(workDir).raw, afterFirst.raw);
  });

  it("escapes newline-injected fake ACE filenames under work/ and preserves another user's deny ACE", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "newline-ace-name", "work");
    const badDir = join(workDir, `d\n 0: user:${TEST_ACL_USER} allow list`);
    const badFile = join(workDir, `x\n 0: user:${TEST_ACL_USER} allow read`);
    mkdirSync(badDir, { recursive: true, mode: 0o755 });
    writeFileSync(badFile, "sensitive\n", { mode: 0o644 });

    // Place another local user's genuine deny ACE on the parent work/ and both newline-named descendants,
    // plus an older canonical duplicate on badDir to exercise safe duplicate removal too.
    const fullDirDeny = [...EXPECTED_DIR_DENY_RIGHTS].join(",");
    execFileSync("/bin/chmod", ["+a#", "0", "user:daemon deny list,search", workDir]);
    execFileSync("/bin/chmod", ["+a#", "0", `user:${TEST_ACL_USER} deny ${fullDirDeny}`, badDir]);
    execFileSync("/bin/chmod", ["+a#", "0", "user:daemon deny list,search", badDir]);
    execFileSync("/bin/chmod", ["+a#", "0", "user:daemon deny read", badFile]);

    ensurePrivateReservedDir(workDir, settings);

    // Parent work/ keeps user:daemon's genuine deny ACE untouched after our index-0 canonical deny.
    const workAcl = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.deepEqual(
      workAcl.aces.map((ace) => ace.index),
      [0, 1],
    );
    assert.equal(workAcl.aces[1]?.principal, "user:daemon");
    assert.equal(workAcl.aces[1]?.action, "deny");
    assert.deepEqual(workAcl.aces[1]?.rights, new Set(["list", "search"]));

    // Newline-named child directory keeps user:daemon's deny ACE at index 1 and removes only the older canonical copy.
    const badDirAcl = assertLeadingDenyAce(badDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.deepEqual(
      badDirAcl.aces.map((ace) => ace.index),
      [0, 1],
    );
    assert.equal(badDirAcl.aces[1]?.principal, "user:daemon");
    assert.equal(badDirAcl.aces[1]?.action, "deny");
    assert.deepEqual(badDirAcl.aces[1]?.rights, new Set(["list", "search"]));

    // Newline-named child file keeps user:daemon's deny ACE at index 1 completely intact.
    const badFileAcl = assertLeadingDenyAce(badFile, { user: TEST_ACL_USER, isDir: false, inherited: false });
    assert.deepEqual(
      badFileAcl.aces.map((ace) => ace.index),
      [0, 1],
    );
    assert.equal(badFileAcl.aces[1]?.principal, "user:daemon");
    assert.equal(badFileAcl.aces[1]?.action, "deny");
    assert.deepEqual(badFileAcl.aces[1]?.rights, new Set(["read"]));
  });

  it("checks only the work/ folder itself once it is protected, however many files it holds", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "many-runs", "work");
    for (const run of ["run-a", "run-b", "run-c"]) {
      mkdirSync(join(workDir, run), { recursive: true, mode: 0o755 });
      writeFileSync(join(workDir, run, "trace.txt"), "sensitive trace\n", { mode: 0o644 });
    }
    /** @type {string[]} */
    const read = [];
    const readAclOutput = (/** @type {string} */ path) => {
      read.push(path);
      return execFileSync("/bin/ls", ["-lde", "-q", "--", path], { encoding: "utf8" });
    };

    let lookups = 0;
    const resolveUserIdentity = (/** @type {string} */ user) => {
      lookups += 1;
      return execFileSync("/usr/bin/id", ["-u", "--", user], { encoding: "utf8" });
    };
    ensurePrivateReservedDir(workDir, settings, { readAclOutput, resolveUserIdentity });
    assert.equal(lookups, 1, "one lookup for the account, not one for each run");
    for (const path of [workDir, join(workDir, "run-c")]) {
      assertLeadingDenyAce(path, { user: TEST_ACL_USER, isDir: true, inherited: false });
    }
    assertLeadingDenyAce(join(workDir, "run-c", "trace.txt"), { user: TEST_ACL_USER, isDir: false, inherited: false });

    read.length = 0;
    ensurePrivateReservedDir(workDir, settings, { readAclOutput });
    assert.deepEqual(read, [workDir]);
  });

  it("closes the work/ folder itself first, so an interrupted first run leaves nothing open", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "interrupted", "work");
    mkdirSync(workDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(workDir, "trace.txt"), "sensitive trace\n", { mode: 0o644 });

    const stopAtTheFile = (/** @type {string} */ path) => {
      if (basename(path) === "trace.txt") throw new Error("stopped here");
      return execFileSync("/bin/ls", ["-lde", "-q", "--", path], { encoding: "utf8" });
    };
    assert.throws(() => ensurePrivateReservedDir(workDir, settings, { readAclOutput: stopAtTheFile }), /stopped here/);
    assert.equal(lstatSync(workDir).mode & 0o777, 0o700);
    assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
  });

  it("fails closed without deleting any ACE when the ACL listing has gapped, duplicate, or unparsable indices", (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "bad-acl-index", "work");
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    execFileSync("/bin/chmod", ["+a#", "0", "user:daemon deny list,search", workDir]);
    const beforeAcl = parseAcl(workDir);

    const fullDirDeny = [...EXPECTED_DIR_DENY_RIGHTS].join(",");
    const badListings = [
      // Gap in reported indices (0, 2)
      `drwx------+ 2 owner staff 64 Jan 1 00:00 ${workDir}\n 0: user:daemon deny list,search\n 2: user:${TEST_ACL_USER} deny ${fullDirDeny}\n`,
      // Duplicate reported index (0, 0)
      `drwx------+ 2 owner staff 64 Jan 1 00:00 ${workDir}\n 0: user:daemon deny list,search\n 0: user:${TEST_ACL_USER} deny ${fullDirDeny}\n`,
      // Unparsable trailing line
      `drwx------+ 2 owner staff 64 Jan 1 00:00 ${workDir}\n 0: user:daemon deny list,search\n garbage-line\n`,
    ];

    for (const listing of badListings) {
      assert.throws(
        () =>
          ensurePrivateReservedDir(workDir, settings, {
            readAclOutput: () => listing,
          }),
        (err) => {
          const e = /** @type {any} */ (err);
          return e?.code === "reserved_dir_acl_invalid_listing" && e?.exitCode === 1 && e.message.includes(workDir);
        },
      );
      assert.deepEqual(
        parseAcl(workDir).aces,
        beforeAcl.aces,
        "failed ACL index validation must not modify or delete any ACE",
      );
      assert.equal(parseAcl(workDir).raw, beforeAcl.raw);
    }

    // Also prove failure during post-insert duplicate cleanup deletes zero ACEs (including user:daemon).
    let calls = 0;
    assert.throws(
      () =>
        ensurePrivateReservedDir(workDir, settings, {
          readAclOutput: (p) => {
            calls += 1;
            if (calls === 1) return parseAcl(p).raw;
            return `drwx------+ 2 owner staff 64 Jan 1 00:00 ${p}\n 0: user:${TEST_ACL_USER} deny ${fullDirDeny}\n 2: user:daemon deny list,search\n`;
          },
        }),
      (err) => {
        const e = /** @type {any} */ (err);
        return e?.code === "reserved_dir_acl_invalid_listing" && e?.exitCode === 1 && e.message.includes(workDir);
      },
    );
    const afterPostInsertFail = parseAcl(workDir);
    assert.equal(afterPostInsertFail.aces.length, 2);
    assert.equal(afterPostInsertFail.aces[1]?.principal, "user:daemon");
    assert.equal(afterPostInsertFail.aces[1]?.action, "deny");
    assert.deepEqual(afterPostInsertFail.aces[1]?.rights, new Set(["list", "search"]));
  });

  it("hardens an existing work/ tree and descendants when reservedDirDenyUsers names an account alias", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const aliasUser = "www";
    const uidProbe = await runCommand("/usr/bin/id", ["-u", "--", aliasUser]);
    if (uidProbe.status !== 0) {
      t.skip(`account alias ${aliasUser} not present on this host`);
      return;
    }
    const primaryProbe = await runCommand("/usr/bin/id", ["-un", "--", uidProbe.stdout.trim()]);
    const primaryUser = primaryProbe.stdout.trim();
    if (primaryProbe.status !== 0 || !primaryUser || primaryUser === aliasUser) {
      t.skip(`account ${aliasUser} does not resolve to a distinct primary name on this host`);
      return;
    }

    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [aliasUser],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const workDir = join(vaultRoot, "projects", "alias-hardening", "work");
    const subDir = join(workDir, "nested");
    const childFile = join(subDir, "trace.txt");
    mkdirSync(subDir, { recursive: true, mode: 0o755 });
    writeFileSync(childFile, "private output\n", { mode: 0o644 });

    // Place an older canonical deny behind an unrelated group allow and another user's deny on work/.
    const fullDirDeny = [...EXPECTED_DIR_DENY_RIGHTS].join(",");
    execFileSync("/bin/chmod", ["+a#", "0", `user:${primaryUser} deny ${fullDirDeny}`, workDir]);
    execFileSync("/bin/chmod", ["+a#", "0", "user:daemon deny list,search", workDir]);
    execFileSync("/bin/chmod", ["+a#", "0", "group:staff allow list,search", workDir]);

    ensurePrivateReservedDir(workDir, settings);

    const workAcl = assertLeadingDenyAce(workDir, { user: primaryUser, isDir: true, inherited: false });
    assert.equal(workAcl.aces.length, 3, `older duplicate alias deny must be removed; saw:\n${workAcl.raw}`);
    assert.equal(workAcl.aces[1]?.principal, "group:staff");
    assert.equal(workAcl.aces[2]?.principal, "user:daemon");

    const subAcl = assertLeadingDenyAce(subDir, { user: primaryUser, isDir: true, inherited: false });
    const childAcl = assertLeadingDenyAce(childFile, { user: primaryUser, isDir: false, inherited: false });

    // Repeat run stays idempotent when configured by alias.
    ensurePrivateReservedDir(workDir, settings);
    assert.equal(parseAcl(workDir).raw, workAcl.raw);
    assert.equal(parseAcl(subDir).raw, subAcl.raw);
    assert.equal(parseAcl(childFile).raw, childAcl.raw);

    // Listing both the alias and the primary name deduplicates to one canonical deny entry.
    const bothCfg = writeConfig(makeTmp(), {
      reservedDirDenyUsers: [aliasUser, primaryUser],
    });
    const bothSettings = loadSettings({ configPath: bothCfg.cfgPath, stateDir: bothCfg.stateDir });
    const bothWork = join(bothCfg.vaultRoot, "projects", "alias-dedup", "work");
    const bothChild = join(bothWork, "note.txt");
    mkdirSync(bothWork, { recursive: true, mode: 0o755 });
    writeFileSync(bothChild, "note\n", { mode: 0o644 });

    ensurePrivateReservedDir(bothWork, bothSettings);
    const bothWorkAcl = assertLeadingDenyAce(bothWork, { user: primaryUser, isDir: true, inherited: false });
    assert.equal(bothWorkAcl.aces.length, 1, `alias + primary must produce one deny ACE; saw:\n${bothWorkAcl.raw}`);
    const bothChildAcl = assertLeadingDenyAce(bothChild, { user: primaryUser, isDir: false, inherited: false });
    assert.equal(bothChildAcl.aces.length, 1, `alias + primary must produce one file ACE; saw:\n${bothChildAcl.raw}`);

    ensurePrivateReservedDir(bothWork, bothSettings);
    assert.equal(parseAcl(bothWork).raw, bothWorkAcl.raw);
    assert.equal(parseAcl(bothChild).raw, bothChildAcl.raw);
  });

  it("fails closed on mismatched, non-user, unresolvable, or unparsable principal listings", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const aliasUser = "www";
    const uidProbe = await runCommand("/usr/bin/id", ["-u", "--", aliasUser]);
    if (uidProbe.status !== 0) {
      t.skip(`account alias ${aliasUser} not present on this host`);
      return;
    }
    const primaryProbe = await runCommand("/usr/bin/id", ["-un", "--", uidProbe.stdout.trim()]);
    const primaryUser = primaryProbe.stdout.trim();
    if (primaryProbe.status !== 0 || !primaryUser || primaryUser === aliasUser) {
      t.skip(`account ${aliasUser} does not resolve to a distinct primary name on this host`);
      return;
    }

    const fullDirDeny = [...EXPECTED_DIR_DENY_RIGHTS].join(",");
    const cases = [
      {
        label: "different user principal",
        postInsertListing: (/** @type {string} */ p) =>
          `drwx------+ 2 owner staff 64 Jan 1 00:00 ${p}\n 0: user:daemon deny ${fullDirDeny}\n 1: user:daemon deny list,search\n`,
      },
      {
        label: "group principal with matching name",
        postInsertListing: (/** @type {string} */ p) =>
          `drwx------+ 2 owner staff 64 Jan 1 00:00 ${p}\n 0: group:${primaryUser} deny ${fullDirDeny}\n 1: user:daemon deny list,search\n`,
      },
      {
        label: "unresolvable user principal",
        postInsertListing: (/** @type {string} */ p) =>
          `drwx------+ 2 owner staff 64 Jan 1 00:00 ${p}\n 0: user:no_such_user_zz9999 deny ${fullDirDeny}\n 1: user:daemon deny list,search\n`,
      },
      {
        label: "unparsable ACL line",
        postInsertListing: (/** @type {string} */ p) =>
          `drwx------+ 2 owner staff 64 Jan 1 00:00 ${p}\n not-an-ace-line\n`,
      },
    ];

    for (const tc of cases) {
      const root = makeTmp();
      const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
        reservedDirDenyUsers: [aliasUser],
      });
      const settings = loadSettings({ configPath: cfgPath, stateDir });
      const workDir = join(vaultRoot, "projects", "mismatch-check", "work");
      const childFile = join(workDir, "child.txt");
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      writeFileSync(childFile, "data\n", { mode: 0o644 });
      execFileSync("/bin/chmod", ["+a#", "0", "user:daemon deny list,search", workDir]);

      let calls = 0;
      assert.throws(
        () =>
          ensurePrivateReservedDir(workDir, settings, {
            readAclOutput: (p) => {
              calls += 1;
              if (calls === 1) return parseAcl(p).raw;
              return tc.postInsertListing(p);
            },
          }),
        (err) => {
          const e = /** @type {any} */ (err);
          return e?.code === "reserved_dir_acl_invalid_listing" && e?.exitCode === 1 && e.message.includes(workDir);
        },
        `expected fail-closed invalid listing for ${tc.label}`,
      );

      // Must stop before walking descendants and must not delete existing user:daemon ACE.
      assert.deepEqual(parseAcl(childFile).aces, [], `${tc.label}: must not walk descendants after mismatch`);
      assert.equal(
        parseAcl(workDir).aces.some((ace) => ace.principal === "user:daemon" && ace.action === "deny"),
        true,
        `${tc.label}: existing user:daemon ACE must remain intact`,
      );
    }
  });

  it("fails closed when chmod cannot apply a deny ACL for an unknown user and cleans up staging", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: ["no_such_user_zz9999"],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    await assert.rejects(
      () => projectNew(settings, { slug: "bad-acl", key: "ba", purpose: "Bad ACL user" }),
      (err) => /** @type {any} */ (err)?.code === "reserved_dir_acl_failed" && /** @type {any} */ (err)?.exitCode === 1,
    );
    assert.equal(existsSync(join(vaultRoot, "projects", "bad-acl")), false);
    const stagingDir = join(stateDir, "staging");
    const leftovers = existsSync(stagingDir) ? readdirSync(stagingDir).filter((n) => n.startsWith(".work-stage-")) : [];
    assert.deepEqual(leftovers, []);
  });

  it("denies a real second user immediate access to work/ and newly created child files when runnable", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    // A host that does not let sudo start at all skips the test too.
    const probe = await runCommand("/usr/bin/sudo", ["-n", "-u", TEST_ACL_USER, "/usr/bin/true"]).catch(() => ({
      status: null,
    }));
    if (probe.status !== 0) {
      t.skip(
        `No non-interactive second-user execution available for ${TEST_ACL_USER} (sudo -n -u exited ${String(probe.status)}); verify on a multi-account host with a second user`,
      );
      return;
    }
    // Use a traversable 0755 root under /private/tmp with an inherited allow ACL so the probe user
    // genuinely reaches the project folder; prove control-file readability BEFORE asserting work/ denials.
    const root = tempDir("/private/tmp/projects-reserved-dir-live-");
    chmodSync(root, 0o755);
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    mkdirSync(vaultRoot, { recursive: true, mode: 0o755 });
    chmodSync(vaultRoot, 0o755);
    grantVaultInheritedAllow(join(vaultRoot, "projects"));
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "live-deny", key: "ld", purpose: "Live deny check" });
    chmodSync(created.dir, 0o755);
    const controlFile = join(created.dir, "PROJECT.md");
    chmodSync(controlFile, 0o644);
    const controlRes = await runCommand("/usr/bin/sudo", ["-n", "-u", TEST_ACL_USER, "/bin/cat", controlFile]);
    assert.equal(
      controlRes.status,
      0,
      `probe user must traverse fixture root and read control file first (stderr: ${controlRes.stderr})`,
    );
    assert.match(controlRes.stdout, /live-deny/);

    const child = join(created.dir, "work", "secret.txt");
    writeFileSync(child, "private\n", { mode: 0o644 });

    const listRes = await runCommand("/usr/bin/sudo", [
      "-n",
      "-u",
      TEST_ACL_USER,
      "/bin/ls",
      join(created.dir, "work"),
    ]);
    assert.notEqual(listRes.status, 0);
    assert.match(listRes.stderr, /Permission denied|Operation not permitted/i);

    const readRes = await runCommand("/usr/bin/sudo", ["-n", "-u", TEST_ACL_USER, "/bin/cat", child]);
    assert.notEqual(readRes.status, 0);
    assert.match(readRes.stderr, /Permission denied|Operation not permitted/i);
  });
});

/**
 * @param {string} parentDir
 * @param {{ id: string, producer?: string, cwd?: string }} opts
 */
function createTestRunFolder(parentDir, { id, producer = "worker-alpha", cwd }) {
  const folder = join(parentDir, `2026-12-10T12-00-00Z-${id}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "run.json"),
    JSON.stringify({
      schema: DELEGATED_RUN_SCHEMA,
      id,
      producer,
      state: "succeeded",
      started_at: "2026-12-10T12:00:00Z",
      ended_at: "2026-12-10T12:01:00Z",
      ...(cwd ? { cwd } : {}),
    }),
  );
  writeFileSync(join(folder, "result.md"), "# Run output\nPrivate trace.\n", { mode: 0o644 });
  return folder;
}

/** @param {string} dirPath */
function grantVaultInheritedAllow(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: 0o755 });
  execFileSync("/bin/chmod", [
    "+a",
    `user:${TEST_ACL_USER} allow list,search,read,readattr,readextattr,readsecurity,file_inherit,directory_inherit`,
    dirPath,
  ]);
}

describe("private reserved work/ staging across archive, file-run, unassigned assign, and rebuild-run-index", () => {
  it("stages or hardens work/ privately on project archive before moving into archive/", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    const projectsRoot = join(vaultRoot, "projects");
    const archiveRoot = join(vaultRoot, "archive", "projects");
    grantVaultInheritedAllow(projectsRoot);
    grantVaultInheritedAllow(archiveRoot);

    const settings = loadSettings({ configPath: cfgPath, stateDir });
    // Case A: project whose work/ was removed (simulating legacy project without work/).
    const alpha = await projectNew(settings, { slug: "arc-missing", key: "am", purpose: "Archive missing work" });
    rmSync(join(alpha.dir, "work"), { recursive: true, force: true });
    assert.equal(existsSync(join(alpha.dir, "work")), false);

    const archivedA = await projectArchive(settings, "arc-missing", { reason: "done" });
    const workA = join(archivedA.archivePath, "work");
    assert.equal(lstatSync(workA).mode & 0o777, 0o700);
    const aclA = assertLeadingDenyAce(workA, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(
      aclA.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.action === "allow"),
      false,
    );

    // Case B: project whose existing work/ had unprotected mode 0755 and an existing file.
    const beta = await projectNew(settings, { slug: "arc-existing", key: "ae", purpose: "Archive existing work" });
    rmSync(join(beta.dir, "work"), { recursive: true, force: true });
    mkdirSync(join(beta.dir, "work"), { mode: 0o755 });
    writeFileSync(join(beta.dir, "work", "legacy.txt"), "legacy private note\n", { mode: 0o644 });

    const archivedB = await projectArchive(settings, "arc-existing", { reason: "done" });
    const workB = join(archivedB.archivePath, "work");
    assert.equal(lstatSync(workB).mode & 0o777, 0o700);
    assertLeadingDenyAce(workB, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assertLeadingDenyAce(join(workB, "legacy.txt"), { user: TEST_ACL_USER, isDir: false, inherited: false });
  });

  it("stages work/ privately and applies deny ACLs to filed run files on local project-file-run", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const repoDir = join(root, "code", "beta-repo");
    const recoveryRoot = join(root, "recovery");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(recoveryRoot, { recursive: true });
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
      hostRecoveryRoots: [recoveryRoot],
      folderMap: [{ path: repoDir, project: "beta", vault: "main" }],
    });
    grantVaultInheritedAllow(join(vaultRoot, "projects"));

    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "beta", key: "bt", purpose: "Run filing test" });
    // Remove work/ to exercise private creation by project-file-run.
    rmSync(join(created.dir, "work"), { recursive: true, force: true });

    const srcRun = createTestRunFolder(recoveryRoot, { id: "run-local-01", cwd: repoDir });
    const filed = await fileRunOrigin(settings, {
      runFolder: srcRun,
      mode: "reconcile-copy",
      explicitProject: "beta",
      explicitVault: "main",
      commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });

    const workDir = join(created.dir, "work");
    assert.equal(lstatSync(workDir).mode & 0o777, 0o700);
    const workAcl = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(
      workAcl.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.action === "allow"),
      false,
    );

    assertLeadingDenyAce(String(filed.destDir), { user: TEST_ACL_USER, isDir: true, inherited: false });
    assertLeadingDenyAce(join(String(filed.destDir), "result.md"), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: false,
    });
    assertLeadingDenyAce(join(String(filed.destDir), MANIFEST_FILENAME), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: false,
    });
    assertLeadingDenyAce(join(workDir, "runs-index.jsonl"), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: true,
    });
  });

  it("gives a run its deny entries before the lock for all writes, many files at a time", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const recoveryRoot = join(root, "recovery");
    mkdirSync(recoveryRoot, { recursive: true });
    const users = [TEST_ACL_USER, "daemon"];
    const { cfgPath, stateDir } = writeConfig(root, {
      reservedDirDenyUsers: users,
      hostRecoveryRoots: [recoveryRoot],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    await projectNew(settings, { slug: "beta", key: "bt" });
    const runFolder = createTestRunFolder(recoveryRoot, { id: "run-many", cwd: root });
    mkdirSync(join(runFolder, "parts"));
    const files = Array.from({ length: 30 }, (_, i) => join("parts", `part-${i}.txt`));
    for (const file of files) writeFileSync(join(runFolder, file), file);

    const original = childProcess.execFileSync;
    const calls = { all: 0, underLock: 0 };
    const spy = t.mock.method(childProcess, "execFileSync", (/** @type {any[]} */ ...args) => {
      if (args[0] === "/bin/chmod") {
        calls.all += 1;
        if (holdsLock(stateDir, "vault-write")) calls.underLock += 1;
      }
      return original(.../** @type {[any]} */ (args));
    });
    syncBuiltinESMExports();
    /** @type {any} */
    let filed;
    try {
      filed = await fileRunOrigin(settings, {
        runFolder,
        mode: "reconcile-copy",
        explicitProject: "beta",
        explicitVault: "main",
        commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
        verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
      });
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
    // One call for the files and one for the folders, for each user.
    assert.deepEqual(calls, { all: 2 * users.length, underLock: 0 });
    for (const [path, isDir] of /** @type {[string, boolean][]} */ ([
      ["", true],
      ["parts", true],
      ...files.map((file) => [file, false]),
      [MANIFEST_FILENAME, false],
    ])) {
      const { aces } = assertLeadingDenyAce(join(filed.destDir, path), { user: TEST_ACL_USER, isDir });
      assert.deepEqual(
        aces.map((ace) => ace.principal),
        users.map((user) => `user:${user}`),
        path,
      );
    }
  });

  it("gives an interrupted run its deny entries when the list was set only afterwards", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const recoveryRoot = join(root, "recovery");
    mkdirSync(recoveryRoot, { recursive: true });
    const before = writeConfig(root, { hostRecoveryRoots: [recoveryRoot] });
    const open = loadSettings({ configPath: before.cfgPath, stateDir: before.stateDir });
    const { dir } = await projectNew(open, { slug: "beta", key: "bt" });
    const rename = fs.renameSync;
    const stop = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      if (String(to).startsWith(join(dir, "work", "2"))) throw new Error("stopped before the move");
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () =>
          fileRunOrigin(open, {
            runFolder: createTestRunFolder(recoveryRoot, { id: "run-stopped", cwd: root }),
            mode: "reconcile-copy",
            explicitProject: "beta",
            explicitVault: "main",
            commitFn: (req) => commitRunLocalCanonical(open, /** @type {any} */ (req)),
            verifyFn: (req) => verifyRunCanonical(open, /** @type {any} */ (req)),
          }),
        /stopped before the move/,
      );
    } finally {
      stop.mock.restore();
      syncBuiltinESMExports();
    }
    const { cfgPath, stateDir } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
      hostRecoveryRoots: [recoveryRoot],
    });
    const { recovered, failed } = await recoverOps(loadSettings({ configPath: cfgPath, stateDir }));
    assert.deepEqual([recovered.length, failed], [1, []]);
    const [name] = readdirSync(join(dir, "work")).filter((entry) => entry.includes("run-stopped"));
    assert.ok(name);
    assertLeadingDenyAce(join(dir, "work", name), { user: TEST_ACL_USER, isDir: true });
    assertLeadingDenyAce(join(dir, "work", name, "result.md"), { user: TEST_ACL_USER, isDir: false });
  });

  it("applies deny ACLs to an older run without them when it moves to another project", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const recoveryRoot = join(root, "recovery");
    mkdirSync(recoveryRoot, { recursive: true });
    const before = writeConfig(root, { hostRecoveryRoots: [recoveryRoot] });
    const open = loadSettings({ configPath: before.cfgPath, stateDir: before.stateDir });
    await projectNew(open, { slug: "beta", key: "bt" });
    await projectNew(open, { slug: "gamma", key: "ga" });
    const filed = await fileRunOrigin(open, {
      runFolder: createTestRunFolder(recoveryRoot, { id: "run-older", cwd: root }),
      mode: "reconcile-copy",
      explicitProject: "beta",
      explicitVault: "main",
      commitFn: (req) => commitRunLocalCanonical(open, /** @type {any} */ (req)),
      verifyFn: (req) => verifyRunCanonical(open, /** @type {any} */ (req)),
    });
    assert.equal(parseAcl(String(filed.destDir)).aces.length, 0);

    const { cfgPath, stateDir } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
      hostRecoveryRoots: [recoveryRoot],
    });
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const { path } = await projectMove(settings, { item: "run-older", to: "gamma" });
    assertLeadingDenyAce(path, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assertLeadingDenyAce(join(path, "result.md"), { user: TEST_ACL_USER, isDir: false, inherited: false });
  });

  it("stages work/ privately and applies deny ACLs to filed run files over project-rpc", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const recoveryRoot = join(root, "recovery");
    mkdirSync(recoveryRoot, { recursive: true });
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    grantVaultInheritedAllow(join(vaultRoot, "projects"));

    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "gamma", key: "gm", purpose: "RPC run filing test" });
    rmSync(join(created.dir, "work"), { recursive: true, force: true });

    const srcRun = createTestRunFolder(recoveryRoot, { id: "run-rpc-01" });
    const origBase = basename(srcRun);
    const { manifest, manifestSha256 } = buildRunManifest(srcRun, {
      id: "run-rpc-01",
      producer: "worker-alpha",
      originalBasename: origBase,
      normalizedDirName: origBase.toLowerCase(),
    });
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const serverDone = runRpcServer(settings, clientToServer, serverToClient);

    const result = await streamRunOverNdjson(clientToServer, serverToClient, {
      opId: newOpId(),
      sourcePath: srcRun,
      manifest,
      manifestSha256,
      producer: "worker-alpha",
      id: "run-rpc-01",
      state: "succeeded",
      startedAt: null,
      endedAt: null,
      explicitVault: "main",
      explicitProject: "gamma",
      attestedCwd: null,
      attestedSession: null,
      originFolderMap: [],
    });
    clientToServer.end();
    await serverDone;

    const workDir = join(created.dir, "work");
    assert.equal(lstatSync(workDir).mode & 0o777, 0o700);
    const workAcl = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(
      workAcl.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.action === "allow"),
      false,
    );

    assertLeadingDenyAce(String(result.destDir), { user: TEST_ACL_USER, isDir: true, inherited: false });
    assertLeadingDenyAce(join(String(result.destDir), "result.md"), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: false,
    });
    assertLeadingDenyAce(join(workDir, "runs-index.jsonl"), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: true,
    });
  });

  it("stages work/ privately and applies deny ACLs when assigning an unassigned run to a project", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const recoveryRoot = join(root, "recovery");
    mkdirSync(recoveryRoot, { recursive: true });
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
      hostRecoveryRoots: [recoveryRoot],
    });
    grantVaultInheritedAllow(join(vaultRoot, "projects"));

    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "delta", key: "dl", purpose: "Assign target" });
    rmSync(join(created.dir, "work"), { recursive: true, force: true });

    const srcRun = createTestRunFolder(recoveryRoot, { id: "run-unassigned-01" });
    await fileRunOrigin(settings, {
      runFolder: srcRun,
      mode: "reconcile-copy",
      commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    const assigned = await unassignedAssign(settings, {
      id: "run-unassigned-01",
      project: "delta",
      vault: "main",
      kind: "run",
      producer: "worker-alpha",
    });

    const workDir = join(created.dir, "work");
    assert.equal(lstatSync(workDir).mode & 0o777, 0o700);
    const workAcl = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(
      workAcl.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.action === "allow"),
      false,
    );

    assertLeadingDenyAce(String(assigned.destPath), { user: TEST_ACL_USER, isDir: true, inherited: false });
    assertLeadingDenyAce(join(String(assigned.destPath), "result.md"), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: false,
    });
  });

  it("stages work/ privately on project rebuild-run-index when work/ is absent", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    grantVaultInheritedAllow(join(vaultRoot, "projects"));

    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "epsilon", key: "ep", purpose: "Rebuild index test" });
    rmSync(join(created.dir, "work"), { recursive: true, force: true });

    await rebuildProjectRunIndex(settings, "epsilon", { vault: "main" });

    const workDir = join(created.dir, "work");
    assert.equal(lstatSync(workDir).mode & 0o777, 0o700);
    const workAcl = assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assert.equal(
      workAcl.aces.some((ace) => ace.principal === `user:${TEST_ACL_USER}` && ace.action === "allow"),
      false,
    );
    assertLeadingDenyAce(join(workDir, "runs-index.jsonl"), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: true,
    });
  });

  it("hardens an existing legacy work/ directory on rebuild-run-index even when runs-index.jsonl bytes already match", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("macOS inherited ACLs require darwin");
      return;
    }
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = writeConfig(root, {
      reservedDirDenyUsers: [TEST_ACL_USER],
    });
    grantVaultInheritedAllow(join(vaultRoot, "projects"));

    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const created = await projectNew(settings, { slug: "zeta", key: "zt", purpose: "Legacy matching index test" });
    const workDir = join(created.dir, "work");
    // Replace work/ with a legacy 0755 directory inheriting allow ACL and an already-matching empty runs-index.jsonl.
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(workDir, "runs-index.jsonl"), "", { mode: 0o644 });
    assert.equal(lstatSync(workDir).mode & 0o777, 0o755);

    await rebuildProjectRunIndex(settings, "zeta", { vault: "main" });

    assert.equal(lstatSync(workDir).mode & 0o777, 0o700);
    assertLeadingDenyAce(workDir, { user: TEST_ACL_USER, isDir: true, inherited: false });
    assertLeadingDenyAce(join(workDir, "runs-index.jsonl"), {
      user: TEST_ACL_USER,
      isDir: false,
      inherited: false,
    });
  });
});
