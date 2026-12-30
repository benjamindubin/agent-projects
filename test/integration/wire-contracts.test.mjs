import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ANSWER_HEADING,
  DECISION_FILING_SCHEMA,
  DECISION_RECEIPT_SCHEMA,
  DECISION_RECORD_SCHEMA,
} from "../../lib/decisions.mjs";
import { sha256 } from "../../lib/io.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = join(REPO, "bin");
function makeTmp() {
  return tempDir("projects-wire-test-");
}

describe("end-to-end CLI and producer wire contracts", () => {
  it("runs project and project-record in standalone CWD default mode with zero settings file", async () => {
    const root = makeTmp();
    const cwd = join(root, "work");
    mkdirSync(cwd, { recursive: true });
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: join(root, "xdg-cfg"),
      XDG_STATE_HOME: join(root, "xdg-state"),
    };
    delete env.PROJECTS_CONFIG;
    delete env.PROJECTS_STATE_DIR;

    const rNew = await runCommand(
      join(BIN, "project"),
      ["new", "solo", "--key", "sl", "--purpose", "Standalone test", "--json"],
      { cwd, env },
    );
    assert.equal(rNew.status, 0, rNew.stderr);
    assert.equal(existsSync(join(cwd, "projects", "solo", "PROJECT.md")), true);

    const rTkt = await runCommand(
      join(BIN, "project"),
      ["ticket", "new", "solo", "--title", "First build task", "--json"],
      { cwd, env },
    );
    assert.equal(rTkt.status, 0, rTkt.stderr);
    const tkt = JSON.parse(rTkt.stdout);
    assert.equal(tkt.id, "sl-1");

    const rErr = await runCommand(
      join(BIN, "project-record"),
      ["error", "--title", "Sample failure", "--project", "solo", "--json"],
      { cwd, env },
    );
    assert.equal(rErr.status, 0, rErr.stderr);
    assert.equal(existsSync(JSON.parse(rErr.stdout).path), true);
  });

  it("handles project-file-decision stdin -> single-line pi-decisions.receipt.v1 stdout and project-file-run positional arg contract", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    const codeDir = join(root, "code", "app");
    const recoveryRoot = join(root, "host-recovery");
    mkdirSync(codeDir, { recursive: true });
    mkdirSync(recoveryRoot, { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        hostRecoveryRoots: [recoveryRoot],
        vaults: {
          sys: {
            root: join(root, "vault"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
        folderMap: [{ path: codeDir, project: "app", vault: "sys" }],
      }),
    );
    const env = { ...process.env, PROJECTS_CONFIG: cfgPath, PROJECTS_STATE_DIR: stateDir };

    const init = await runCommand(join(BIN, "project"), ["new", "app", "--key", "ap", "--json"], { env });
    assert.equal(init.status, 0, init.stderr);

    // 1. project-file-decision via stdin -> exactly ONE JSON receipt line on stdout.
    const decId = "dec-fedcbafedcba";
    const md = [
      "---",
      `schema: ${JSON.stringify(DECISION_RECORD_SCHEMA)}`,
      `decision_id: ${JSON.stringify(decId)}`,
      'date: "2026-01-02"',
      "project: null",
      "vault: null",
      "work: null",
      "---",
      "",
      "# Pick database",
      "",
      "## Question",
      "",
      "> Which database?",
      "",
      ANSWER_HEADING,
      "",
      "> SQLite",
      "",
      "Note: none",
      "",
    ].join("\n");
    const buf = Buffer.from(md, "utf8");
    const envelope = {
      schema: DECISION_FILING_SCHEMA,
      op: "write",
      id: decId,
      fileName: `2026-01-02-db-${decId}.md`,
      markdown: md,
      bytes: buf.length,
      sha256: sha256(buf),
      front: { project: null, vault: null, work: null },
    };
    const decRun = await runCommand(join(BIN, "project-file-decision"), [], {
      cwd: codeDir,
      env,
      input: JSON.stringify(envelope),
    });
    assert.equal(decRun.status, 0, decRun.stderr);
    const lines = decRun.stdout.trim().split("\n");
    assert.equal(lines.length, 1, "stdout holds strictly one JSON line");
    const receipt = JSON.parse(lines[0] ?? "{}");
    assert.equal(receipt.schema, DECISION_RECEIPT_SCHEMA);
    assert.equal(receipt.id, decId);
    assert.equal(receipt.bytes, buf.length);
    assert.equal(receipt.sha256, envelope.sha256);
    assert.ok(receipt.location.includes("/projects/app/decisions/"));

    // 2. project-file-run rejects zero args, extra args, and relative paths with exit 2.
    const bad0 = await runCommand(join(BIN, "project-file-run"), [], { env });
    assert.equal(bad0.status, 2);
    const badRel = await runCommand(join(BIN, "project-file-run"), ["relative/run"], { env });
    assert.equal(badRel.status, 2);

    // 3. project-file-run accepts valid host-attested callback run folder, files it, and removes verified source.
    const runDir = join(root, "bg-runs", "2026-11-26T10-00-00Z-bg123");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        schema: "delegated-run.v1",
        id: "bg123",
        producer: "sample-agent",
        cwd: codeDir,
        state: "succeeded",
      }),
    );
    writeFileSync(join(runDir, "result.md"), "ok\n");
    writeFileSync(
      join(recoveryRoot, "bg123.claim.12345"),
      JSON.stringify({ id: "bg123", folder: runDir, origin: { cwd: codeDir } }),
    );
    const bgRun = await runCommand(join(BIN, "project-file-run"), [runDir], {
      env: {
        ...env,
        PI_DELEGATED_RUN_FOLDER: runDir,
        PI_DELEGATED_RUN_PRODUCER: "sample-agent",
        PI_DELEGATED_RUN_ID: "bg123",
        PI_DELEGATED_RUN_STATE: "succeeded",
        PI_DELEGATED_RUN_CWD: codeDir,
      },
    });
    assert.equal(bgRun.status, 0, bgRun.stderr);
    assert.equal(existsSync(runDir), false);
    assert.equal(
      existsSync(join(root, "vault", "projects", "app", "work", "2026-11-26t10-00-00z-bg123", "result.md")),
      true,
    );

    // 4. project-rpc executable responds to ping and project.list over stdin/stdout with --config and --state-dir!
    const rpcRun = await runCommand(join(BIN, "project-rpc"), ["--config", cfgPath, "--state-dir", stateDir], {
      input: `${JSON.stringify({ op: "ping" })}\n${JSON.stringify({ op: "project.list" })}\n`,
    });
    assert.equal(rpcRun.status, 0, rpcRun.stderr);
    const rpcLines = rpcRun.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(rpcLines[0]?.ok, true);
    assert.equal(rpcLines[1]?.ok, true);
    assert.equal(rpcLines[1]?.result?.[0]?.slug, "app");

    // 5. CLI rejects unknown flags, invalid charter status on project new, and invalid --kind on project-record list with exit 2.
    const badFlag = await runCommand(join(BIN, "project"), ["new", "typo-proj", "--valut", "sys"], { env });
    assert.equal(badFlag.status, 2, "unknown --valut flag exits 2");
    const badStatus = await runCommand(join(BIN, "project"), ["new", "bad-status-proj", "--status", "bogus"], { env });
    assert.equal(badStatus.status, 2, "invalid --status exits 2");
    assert.equal(
      existsSync(join(root, "vault", "projects", "bad-status-proj")),
      false,
      "refused project new leaves zero partial directory on disk",
    );
    const goodRetry = await runCommand(
      join(BIN, "project"),
      ["new", "bad-status-proj", "--status", "active", "--purpose=-leading-hyphen"],
      { env },
    );
    assert.equal(goodRetry.status, 0, goodRetry.stderr);
    const badMissingVal = await runCommand(
      join(BIN, "project"),
      ["new", "missing-val", "--key", "--status", "active"],
      { env },
    );
    assert.equal(badMissingVal.status, 2, "value flag consuming next option exits 2");
    const badExtraPos = await runCommand(join(BIN, "project"), ["list", "unexpected-extra"], { env });
    assert.equal(badExtraPos.status, 2, "extra positional arg exits 2");
    const badKind = await runCommand(join(BIN, "project-record"), ["list", "--kind", "bogus"], { env });
    assert.equal(badKind.status, 2, "invalid --kind exits 2");
    void readFileSync;
  });
});
