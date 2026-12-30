import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { payloadDigest, sha256 } from "../../lib/io.mjs";
import { recoverOps } from "../../lib/ops.mjs";
import { recordCreate, recordList, recordResolve } from "../../lib/records.mjs";
import { dispatchRpcOp } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin");

function makeTmp() {
  return tempDir("projects-records-test-");
}

describe("operational errors and carries logger", () => {
  it("logs, lists, resolves, and deduplicates operational records with exit 4 conflict detection", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        vaults: {
          sys: {
            root: join(root, "vault"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir: join(root, "state") });

    const records = join(root, "vault", "records");
    const other = join(root, "vault", "projects", "sibling", "work");
    const otherErrors = join(other, "errors");
    mkdirSync(otherErrors, { recursive: true });
    symlinkSync(other, records, "dir");
    await assert.rejects(() => recordCreate(settings, "error", { title: "Wrong owner" }), { code: "path_escape" });
    assert.deepEqual(readdirSync(otherErrors), []);
    unlinkSync(records);

    const op1 = "aaaa1111-1111-4111-8111-111111111111";
    const e1 = await recordCreate(settings, "error", {
      title: "Hook timeout on startup",
      project: "demo",
      severity: "high",
      opId: op1,
    });
    assert.equal(existsSync(e1.path), true);
    assert.ok(e1.path.includes("/records/errors/"));

    // Idempotent retry with same opId returns exact same record.
    const e1Retry = await recordCreate(settings, "error", {
      title: "Hook timeout on startup",
      project: "demo",
      severity: "high",
      opId: op1,
    });
    assert.equal(e1Retry.id, e1.id);
    assert.equal(e1Retry.path, e1.path);

    // Conflicting payload with same opId fails closed exit 4.
    await assert.rejects(
      () => recordCreate(settings, "error", { title: "Different fault", project: "demo", severity: "high", opId: op1 }),
      (err) => /** @type {any} */ (err).code === "op_id_conflict" && /** @type {any} */ (err).exitCode === 4,
    );

    const c1 = await recordCreate(settings, "carry", { title: "Minor doc link gap", project: "demo" });
    assert.ok(c1.path.includes("/records/carries/"));

    await assert.rejects(() => recordCreate(settings, "carry", { title: "Duplicate id", id: e1.id }), {
      code: "target_conflict",
    });
    const secondPath = join(dirname(c1.path), "duplicate.md");
    const recordBytes = readFileSync(e1.path);
    writeFileSync(secondPath, recordBytes);
    await assert.rejects(() => recordResolve(settings, e1.id), { code: "target_conflict" });
    assert.deepEqual(readFileSync(secondPath), recordBytes);
    assert.deepEqual(readFileSync(e1.path), recordBytes);
    rmSync(secondPath);

    const all = recordList(settings);
    assert.equal(all.length, 2);
    const errs = recordList(settings, { kind: "error", status: "open" });
    assert.equal(errs.length, 1);

    const resolved = await recordResolve(settings, e1.id, { resolution: "fixed timeout root cause" });
    assert.equal(resolved.status, "fixed");
    assert.match(readFileSync(e1.path, "utf8"), /status: fixed/);
    assert.equal(recordList(settings, { kind: "error", status: "open" }).length, 0);
  });

  it("deduplicates carries by dedup_key across fresh opIds and carry closure", async () => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const dedupKey = sha256('host-a\0path_executable\0["path","/usr/local/bin/example"]');

    const first = await recordCreate(settings, "carry", {
      title: "Uncataloged CLI binary",
      body: "Observed on host-a.",
      project: "demo",
      dedupKey,
    });
    assert.equal(existsSync(first.path), true);
    assert.equal(first.dedupKey, dedupKey);
    assert.match(readFileSync(first.path, "utf8"), new RegExp(`dedup_key: ${dedupKey}`));

    // Replay with a brand-new opId returns the exact recorded carry without duplicating.
    const replayOpen = await recordCreate(settings, "carry", {
      title: "Uncataloged CLI binary",
      body: "Observed on host-a.",
      project: "demo",
      dedupKey,
    });
    assert.equal(replayOpen.id, first.id);
    assert.equal(replayOpen.path, first.path);
    assert.equal(readdirSync(join(root, "vault", "records", "carries")).length, 1);

    // Resolve and even remove the carry file; the durable dedup ledger still suppresses duplicates.
    await recordResolve(settings, first.id, { resolution: "cataloged" });
    rmSync(first.path);
    const replayClosed = await recordCreate(settings, "carry", {
      title: "Uncataloged CLI binary",
      body: "Replayed after closure.",
      project: "demo",
      dedupKey,
    });
    assert.equal(replayClosed.id, first.id);
    assert.equal(replayClosed.path, first.path);
    assert.equal(readdirSync(join(root, "vault", "records", "carries")).length, 0);

    // Invalid dedupKey values fail closed with exit 2.
    await assert.rejects(() => recordCreate(settings, "carry", { title: "Bad key", dedupKey: "   " }), {
      code: "invalid_argument",
      exitCode: 2,
    });
    await assert.rejects(() => recordCreate(settings, "carry", { title: "Bad key", dedupKey: "bad\nkey" }), {
      code: "invalid_argument",
      exitCode: 2,
    });
  });

  it("recovers dedup_key carries cleanly when interrupted at both crash boundaries under a stable lock file", async (t) => {
    const root = makeTmp();
    const stateDir = join(root, "state");
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir,
    });
    const carriesDir = join(root, "vault", "records", "carries");

    // Seed the lock once so we can verify its inode stays stable (never unlinked or replaced).
    const seed = await recordCreate(settings, "carry", { title: "Seed carry" });
    assert.equal(existsSync(seed.path), true);
    const lockFile = join(stateDir, "locks", "vault-write.lock.sqlite");
    const lockInodeBefore = statSync(lockFile).ino;

    // Boundary 1: interrupt immediately after persisting "reserved", before publishing carry file.
    const key1 = sha256("host-a\0pi_package\0pkg-one");
    const ledger1 = join(stateDir, "dedup", "carries", `${sha256(key1)}.json`);
    const origRename = fs.renameSync;
    const patchBoundary1 = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.includes("/records/carries/")) throw new Error("interrupted after reserved");
      return origRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => recordCreate(settings, "carry", { title: "Boundary 1 gap", dedupKey: key1 }),
        /interrupted after reserved/,
      );
    } finally {
      patchBoundary1.mock.restore();
      syncBuiltinESMExports();
    }

    const reserved1 = JSON.parse(readFileSync(ledger1, "utf8"));
    assert.equal(reserved1.status, "reserved");
    assert.equal(existsSync(reserved1.targetPath), false);

    // Re-invoke with a fresh opId -> recovers, publishes exactly one carry, commits ledger.
    const recovered1 = await recordCreate(settings, "carry", { title: "Boundary 1 gap", dedupKey: key1 });
    assert.equal(recovered1.id, reserved1.recordId);
    assert.equal(recovered1.path, reserved1.targetPath);
    assert.equal(existsSync(recovered1.path), true);
    const committed1 = JSON.parse(readFileSync(ledger1, "utf8"));
    assert.equal(committed1.status, "committed");

    // Boundary 2: interrupt immediately after publishing carry file, before committing ledger.
    const key2 = sha256("host-a\0pi_registration\0tool-two");
    const ledger2Name = `${sha256(key2)}.json`;
    const ledger2 = join(stateDir, "dedup", "carries", ledger2Name);
    let ledger2Renames = 0;
    const patchBoundary2 = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${ledger2Name}`)) {
        ledger2Renames++;
        if (ledger2Renames === 2) throw new Error("interrupted before committed");
      }
      return origRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => recordCreate(settings, "carry", { title: "Boundary 2 gap", dedupKey: key2 }),
        /interrupted before committed/,
      );
    } finally {
      patchBoundary2.mock.restore();
      syncBuiltinESMExports();
    }

    const reserved2 = JSON.parse(readFileSync(ledger2, "utf8"));
    assert.equal(reserved2.status, "reserved");
    assert.equal(existsSync(reserved2.targetPath), true);

    // Re-invoke with a fresh opId -> verifies/fsyncs existing file, commits ledger, zero duplicates.
    const recovered2 = await recordCreate(settings, "carry", { title: "Boundary 2 gap", dedupKey: key2 });
    assert.equal(recovered2.id, reserved2.recordId);
    assert.equal(recovered2.path, reserved2.targetPath);
    const committed2 = JSON.parse(readFileSync(ledger2, "utf8"));
    assert.equal(committed2.status, "committed");
    assert.equal(readdirSync(carriesDir).length, 3);

    // Replay after closure still produces zero duplicates.
    await recordResolve(settings, recovered2.id, { resolution: "fixed" });
    const replay2 = await recordCreate(settings, "carry", { title: "Boundary 2 gap", dedupKey: key2 });
    assert.equal(replay2.id, recovered2.id);
    assert.equal(readdirSync(carriesDir).length, 3);

    // Stable lock file inode never changed.
    assert.equal(statSync(lockFile).ino, lockInodeBefore);
  });

  it("wires --dedup-key through project-record CLI and record.carry RPC and rejects it on error", async () => {
    const root = makeTmp();
    const stateDir = join(root, "state");
    const cwd = join(root, "vault");
    mkdirSync(cwd, { recursive: true });
    const env = {
      ...process.env,
      PROJECTS_CONFIG: "",
      XDG_CONFIG_HOME: join(root, "cfg"),
      PROJECTS_STATE_DIR: stateDir,
    };
    const key = sha256("host-b\0path_executable\0cli-gap");

    const r1 = await runCommand(
      join(BIN_DIR, "project-record"),
      ["carry", "--title", "CLI dedup gap", "--dedup-key", key, "--json"],
      { cwd, env },
    );
    assert.equal(r1.status, 0, r1.stderr);
    const d1 = JSON.parse(r1.stdout);

    const r2 = await runCommand(
      join(BIN_DIR, "project-record"),
      ["carry", "--title", "CLI dedup gap", "--dedup-key", key, "--json"],
      { cwd, env },
    );
    assert.equal(r2.status, 0, r2.stderr);
    const d2 = JSON.parse(r2.stdout);
    assert.equal(d2.id, d1.id);
    assert.equal(d2.path, d1.path);

    // RPC round-trip with the same dedupKey also returns the same carry ID.
    const settings = loadSettings({ cwd, env: { HOME: root }, stateDir });
    const rpcArgs = { title: "CLI dedup gap", dedupKey: key };
    const rpcRes = await dispatchRpcOp(settings, "record.carry", {
      ...rpcArgs,
      opId: "bbbb2222-2222-4222-8222-222222222222",
      payloadDigest: payloadDigest({ op: "record.carry", params: rpcArgs }),
    });
    assert.equal(rpcRes.id, d1.id);

    // project-record error rejects --dedup-key with exit 2.
    const badErr = await runCommand(
      join(BIN_DIR, "project-record"),
      ["error", "--title", "Wrong kind", "--dedup-key", key],
      { cwd, env },
    );
    assert.equal(badErr.status, 2);
  });

  it("enforces op_id_conflict on interrupted dedup carry, blocks reserved ID reuse, and survives resolve before ledger commit", async (t) => {
    const root = makeTmp();
    const stateDir = join(root, "state");
    const cwd = join(root, "vault");
    mkdirSync(cwd, { recursive: true });
    const settings = loadSettings({ cwd, env: { HOME: root }, stateDir });
    const carriesDir = join(cwd, "records", "carries");
    const origRename = fs.renameSync;

    // 1. Interrupt after carry publish before op-intent commit: retrying same opId with a different payload/key must fail op_id_conflict.
    const opId1 = "cccc3333-3333-4333-8333-333333333333";
    const key1 = sha256("host-c\0pi_package\0opid-conflict");
    const ledger1Name = `${sha256(key1)}.json`;
    let ledger1Renames = 0;
    const patch1 = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${ledger1Name}`)) {
        ledger1Renames++;
        if (ledger1Renames === 2) throw new Error("interrupted before ledger commit");
      }
      return origRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => recordCreate(settings, "carry", { title: "Op conflict gap", dedupKey: key1, opId: opId1 }),
        /interrupted before ledger commit/,
      );
    } finally {
      patch1.mock.restore();
      syncBuiltinESMExports();
    }

    await assert.rejects(
      () =>
        recordCreate(settings, "carry", {
          title: "Different payload",
          dedupKey: sha256("host-c\0pi_package\0other-key"),
          opId: opId1,
        }),
      (err) => /** @type {any} */ (err).code === "op_id_conflict",
    );

    // 2. While a dedup carry is published with ledger still "reserved", recordResolve resolves it cleanly
    //    and a subsequent retry with the same dedupKey commits the ledger without target_conflict.
    const ledger1 = join(stateDir, "dedup", "carries", ledger1Name);
    const reserved1 = JSON.parse(readFileSync(ledger1, "utf8"));
    assert.equal(reserved1.status, "reserved");
    await recordResolve(settings, reserved1.recordId, { resolution: "resolved before ledger commit" });
    const replayAfterResolve = await recordCreate(settings, "carry", { title: "Op conflict gap", dedupKey: key1 });
    assert.equal(replayAfterResolve.id, reserved1.recordId);
    assert.equal(JSON.parse(readFileSync(ledger1, "utf8")).status, "committed");

    // 3. While a dedup carry is reserved BEFORE carry publication, another create cannot steal its recordId,
    //    and recoverOps can finish the pending dedup carry cleanly.
    const key2 = sha256("host-c\0pi_package\0reserved-id-guard");
    const customId = "cry-reserved-id-guard";
    const patch2 = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.startsWith(carriesDir)) throw new Error("interrupted before publish");
      return origRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => recordCreate(settings, "carry", { title: "Reserved ID", dedupKey: key2, id: customId }),
        /interrupted before publish/,
      );
    } finally {
      patch2.mock.restore();
      syncBuiltinESMExports();
    }

    await assert.rejects(
      () => recordCreate(settings, "carry", { title: "Conflicting plain carry", id: customId }),
      (err) => /** @type {any} */ (err).code === "target_conflict" && /** @type {any} */ (err).exitCode === 4,
    );

    const recovered = await recoverOps(settings);
    assert.equal(recovered.failed.length, 0);
    const ledger2 = join(stateDir, "dedup", "carries", `${sha256(key2)}.json`);
    assert.equal(JSON.parse(readFileSync(ledger2, "utf8")).status, "committed");
    const finalRows = recordList(settings, { kind: "carry" }).filter((r) => r.id === customId);
    assert.equal(finalRows.length, 1);

    // 4. Interrupt right after writing pending op intent, BEFORE writing the dedup ledger:
    //    a fresh-opId retry with the same dedupKey (even with a different explicit --id)
    //    must recover the original intent instead of conflicting or overwriting its payload.
    const key3 = sha256("host-c\0pi_package\0pending-intent-before-ledger");
    const ledger3Name = `${sha256(key3)}.json`;
    const patch3 = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${ledger3Name}`)) throw new Error("interrupted before ledger reservation");
      return origRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => recordCreate(settings, "carry", { title: "Before ledger", dedupKey: key3, id: "cry-before-ledger-a" }),
        /interrupted before ledger reservation/,
      );
    } finally {
      patch3.mock.restore();
      syncBuiltinESMExports();
    }

    const replayBeforeLedger = await recordCreate(settings, "carry", {
      title: "Before ledger retry",
      dedupKey: key3,
      id: "cry-before-ledger-b",
    });
    assert.equal(replayBeforeLedger.id, "cry-before-ledger-a");
    assert.equal(JSON.parse(readFileSync(join(stateDir, "dedup", "carries", ledger3Name), "utf8")).status, "committed");

    // 5. If committing a reserved dedup ledger fails during recordResolve, recordResolve propagates the error.
    const key4 = sha256("host-c\0pi_package\0resolve-ledger-fail");
    const ledger4Name = `${sha256(key4)}.json`;
    let ledger4Renames = 0;
    const patch4 = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${ledger4Name}`)) {
        ledger4Renames++;
        if (ledger4Renames === 2) throw new Error("interrupted before ledger4 commit");
      }
      return origRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => recordCreate(settings, "carry", { title: "Resolve ledger fail", dedupKey: key4, id: "cry-resolve-fail" }),
        /interrupted before ledger4 commit/,
      );
    } finally {
      patch4.mock.restore();
      syncBuiltinESMExports();
    }

    const patch5 = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${ledger4Name}`)) throw new Error("ledger commit disk error");
      return origRename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => recordResolve(settings, "cry-resolve-fail", { resolution: "must not swallow" }),
        /ledger commit disk error/,
      );
    } finally {
      patch5.mock.restore();
      syncBuiltinESMExports();
    }
    // 6. Resolving a carry whose dedup ledger is already committed syncs the ledger cleanly.
    const resolvedCommitted = await recordResolve(settings, "cry-before-ledger-a", {
      resolution: "sync committed ledger",
    });
    assert.equal(resolvedCommitted.status, "resolved");
  });
});
