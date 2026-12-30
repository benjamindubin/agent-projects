import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { newOpId, readJsonl, sha256File, statIdentity, writeJsonAtomic, writeJsonlAtomic } from "../../lib/io.mjs";
import { readOpIntent, recoverOps } from "../../lib/ops.mjs";
import {
  buildRunManifest,
  extractFiledRun,
  MANIFEST_FILENAME,
  validateRunManifest,
  verifyCommittedRunTree,
} from "../../lib/run-verify.mjs";
import {
  commitRunLocalCanonical,
  fileRunOrigin,
  findHostOwnedRunAttestation,
  rebuildProjectRunIndex,
  reconcileRuns,
  recoverRunsOrigin,
  runJournalPath,
  verifyRunCanonical,
} from "../../lib/runs.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectNew } from "../../lib/tickets.mjs";
import { runCommand } from "../helpers/run-command.mjs";

import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

describe("delegated-run filing, reserved escaping, no-follow verification, and extract-run", () => {
  it("does not grant or recover cleanup of a source in a sealed project", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const sealed = await projectNew(settings, { slug: "alpha", key: "ap" });
    writeFileSync(join(sealed.dir, SEALED_MANIFEST_FILE), "{}");
    const producer = "sample-agent";
    const id = "sealed-source";
    const runFolder = createSampleRun(join(sealed.dir, "work"), { id, producer, cwd: repoDir });
    /** @param {Record<string, unknown>} req */
    const commitFn = (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req));
    /** @param {Record<string, unknown>} req */
    const verifyFn = (req) => verifyRunCanonical(settings, /** @type {any} */ (req));
    const copy = await fileRunOrigin(settings, {
      runFolder,
      mode: "callback",
      env: { PI_DELEGATED_RUN_PROJECT: "alpha", PI_DELEGATED_RUN_VAULT: "sys" },
      commitFn,
      verifyFn,
    });
    assert.equal(copy.bucketType, "unassigned");
    assert.equal(copy.status, "copied_and_indexed");
    assert.equal(existsSync(runFolder), true);

    // Represent a previously authorized journal from before source confinement was enforced.
    const path = runJournalPath(stateDir, producer, id);
    const journal = JSON.parse(readFileSync(path, "utf8"));
    writeJsonAtomic(
      path,
      { ...journal, state: "committed_and_indexed", deleteAuthorized: true },
      { syncRoot: stateDir },
    );
    const recovery = await recoverRunsOrigin(settings, { commitFn, verifyFn });
    assert.equal(recovery.recovered.length, 0);
    assert.equal(recovery.failed.length, 1);
    assert.match(`${recovery.failed[0]?.error}`, /sealed/);
    assert.equal(existsSync(runFolder), true);
  });

  it("files a copy without removing a physically sealed source when the origin has no canonical vaults", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    const sealed = await projectNew(settings, { slug: "alpha", key: "ap" });
    writeFileSync(join(sealed.dir, SEALED_MANIFEST_FILE), "{}");
    const producer = "sample-agent";
    const id = "split-source";
    const runFolder = createSampleRun(join(sealed.dir, "work"), { id, producer, cwd: repoDir });
    const originState = join(root, "origin-state");
    const origin = { ...settings, vaults: {}, stateDir: originState, unassignedRoot: join(originState, "unassigned") };
    const opts = {
      runFolder,
      env: { PI_DELEGATED_RUN_PROJECT: "alpha", PI_DELEGATED_RUN_VAULT: "sys" },
      commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    };
    const receipt = await fileRunOrigin(origin, { ...opts, mode: "callback" });
    assert.equal(receipt.status, "copied_and_indexed");
    assert.equal(receipt.reason, "sealed-project");
    assert.ok(existsSync(runFolder));
    const path = runJournalPath(originState, producer, id);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).deleteAuthorized, false);
    await assert.rejects(() => fileRunOrigin(origin, { ...opts, mode: "reconcile-delete" }), { exitCode: 3 });
    const out = join(sealed.dir, "artifacts", "no-writes", "extracted");
    assert.throws(() => extractFiledRun(String(receipt.destDir), out), { exitCode: 3 });
    assert.equal(existsSync(dirname(out)), false);
  });

  it("preserves a nested seal during run callback and recovery with split origin settings", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    const producer = "sample-agent";
    const id = "nested-source";
    const runFolder = createSampleRun(join(root, "runs"), { id, producer, cwd: repoDir, extraFiles: false });
    const nested = join(runFolder, "nested", "sealed-project");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, SEALED_MANIFEST_FILE), "{}");
    writeFileSync(join(nested, "history.md"), "keep me");
    const originState = join(root, "origin-state");
    const origin = { ...settings, vaults: {}, stateDir: originState, unassignedRoot: join(originState, "unassigned") };
    const opts = {
      runFolder,
      env: {},
      commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    };
    const copy = await fileRunOrigin(origin, { ...opts, mode: "callback" });
    assert.equal(copy.status, "copied_and_indexed");
    const path = runJournalPath(originState, producer, id);
    const journal = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(journal.deleteAuthorized, false);
    await assert.rejects(() => fileRunOrigin(origin, { ...opts, mode: "reconcile-delete" }), { exitCode: 3 });
    writeJsonAtomic(
      path,
      { ...journal, state: "committed_and_indexed", deleteAuthorized: true },
      { syncRoot: originState },
    );
    const recoveredSource = await recoverRunsOrigin(origin, opts);
    assert.equal(recoveredSource.recovered.length, 0);
    assert.match(String(recoveredSource.failed[0]?.error), /sealed/);
    assert.equal(readFileSync(join(nested, "history.md"), "utf8"), "keep me");

    const quarantinePath = join(dirname(runFolder), `.projects-cleanup-${id}-${journal.opId}`);
    renameSync(runFolder, quarantinePath);
    writeJsonAtomic(
      path,
      { ...journal, state: "quarantined", deleteAuthorized: true, quarantinePath },
      { syncRoot: originState },
    );
    const recoveredQuarantine = await recoverRunsOrigin(origin, opts);
    assert.equal(recoveredQuarantine.recovered.length, 0);
    assert.match(String(recoveredQuarantine.failed[0]?.error), /sealed/);
    assert.equal(readFileSync(join(quarantinePath, "nested", "sealed-project", "history.md"), "utf8"), "keep me");
    assert.equal(readFileSync(join(quarantinePath, "result.md"), "utf8"), "# Done\n");
  });

  for (const phase of ["quarantine_planned", "quarantined", "quarantine_unlink_planned"]) {
    it(`stops run cleanup when a seal arrives at ${phase}`, async (t) => {
      const root = makeTmp();
      const { settings, repoDir, stateDir } = setupEnv(root);
      const id = "late-seal";
      const producer = "sample-agent";
      const runFolder = createSampleRun(join(fs.realpathSync(root), "runs"), {
        id,
        producer,
        cwd: repoDir,
        extraFiles: false,
      });
      const jPath = runJournalPath(stateDir, producer, id);
      const seal = join(dirname(runFolder), SEALED_MANIFEST_FILE);
      const rename = fs.renameSync;
      const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
        rename(src, dst);
        if (dst === jPath && JSON.parse(readFileSync(jPath, "utf8")).state === phase) writeFileSync(seal, "{}");
      });
      const opts = {
        runFolder,
        mode: /** @type {const} */ ("callback"),
        env: {},
        commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
        verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(() => fileRunOrigin(settings, opts), { exitCode: 3 });
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      const journal = JSON.parse(readFileSync(jPath, "utf8"));
      assert.equal(journal.state, phase);
      assert.equal(existsSync(runFolder), phase === "quarantine_planned");
      assert.equal(existsSync(journal.quarantinePath), phase !== "quarantine_planned");
      if (phase === "quarantine_unlink_planned") {
        assert.deepEqual(readdirSync(journal.quarantinePath), []);
      } else {
        const kept = phase === "quarantine_planned" ? runFolder : journal.quarantinePath;
        assert.equal(readFileSync(join(kept, "result.md"), "utf8"), "# Done\n");
        assert.ok(existsSync(join(kept, "run.json")));
      }
      rmSync(seal);
      const recovered = await recoverRunsOrigin(settings, opts);
      assert.deepEqual(recovered.failed, []);
      assert.equal(recovered.recovered[0]?.state, "cleaned");
      assert.equal(existsSync(journal.quarantinePath), false);
    });
  }

  for (const stage of ["before-rename", "after-rename"]) {
    it(`keeps quarantine_planned pending when the source drifts ${stage}`, async (t) => {
      const root = makeTmp();
      const { settings, repoDir, stateDir } = setupEnv(root);
      const id = `plan-drift-${stage}`;
      const producer = "sample-agent";
      const runFolder = createSampleRun(join(fs.realpathSync(root), "runs"), {
        id,
        producer,
        cwd: repoDir,
        extraFiles: false,
      });
      const jPath = runJournalPath(stateDir, producer, id);
      const rename = fs.renameSync;
      const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
        rename(src, dst);
        if (
          stage === "before-rename" &&
          dst === jPath &&
          JSON.parse(readFileSync(jPath, "utf8")).state === "quarantine_planned"
        ) {
          rmSync(join(runFolder, "result.md"));
        } else if (stage === "after-rename" && src === runFolder) {
          rmSync(join(dst, "result.md"));
        }
      });
      const opts = {
        runFolder,
        mode: /** @type {const} */ ("callback"),
        env: {},
        commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
        verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(() => fileRunOrigin(settings, opts), { code: "run_source_drifted", exitCode: 1 });
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      const journal = JSON.parse(readFileSync(jPath, "utf8"));
      assert.equal(journal.state, "quarantine_planned");
      const kept = stage === "before-rename" ? runFolder : journal.quarantinePath;
      assert.equal(existsSync(runFolder), stage === "before-rename");
      assert.equal(existsSync(journal.quarantinePath), stage === "after-rename");
      assert.ok(existsSync(join(kept, "run.json")));
      const recovered = await recoverRunsOrigin(settings, opts);
      assert.equal(recovered.recovered.length, 0);
      assert.equal(recovered.failed.length, 1);
      assert.equal(JSON.parse(readFileSync(jPath, "utf8")).state, "quarantine_planned");
      assert.ok(existsSync(join(kept, "run.json")));
    });
  }

  it("preflights every forced extraction destination before creating anything", async () => {
    const root = makeTmp();
    const { settings, repoDir, unassignedRoot } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), {
      id: "nested-seal",
      producer: "sample-agent",
      cwd: repoDir,
    });
    mkdirSync(join(runFolder, "kept", "artifacts"), { recursive: true });
    writeFileSync(join(runFolder, "kept", "artifacts", "edit.md"), "replacement");
    const run = await fileRunOrigin(settings, {
      runFolder,
      mode: "reconcile-copy",
      commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    });
    assert.ok(run.destDir?.startsWith(unassignedRoot));
    const kept = await projectNew(settings, { slug: "kept", key: "kp" });
    const output = dirname(kept.dir);
    writeFileSync(join(kept.dir, SEALED_MANIFEST_FILE), "{}");
    writeFileSync(join(kept.dir, "artifacts", "edit.md"), "original");
    assert.throws(() => extractFiledRun(String(run.destDir), kept.dir), { exitCode: 3 });
    assert.throws(() => extractFiledRun(String(run.destDir), output, { force: true }), { exitCode: 3 });
    assert.equal(readFileSync(join(kept.dir, "artifacts", "edit.md"), "utf8"), "original");
    assert.deepEqual(readdirSync(output), ["kept"]);
  });

  it("does not hand a visible manifested run to the canonical host before its journal sync succeeds", async (t) => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const id = "manifest-sync";
    const producer = "sample-agent";
    const runFolder = createSampleRun(join(root, "runs"), { id, producer, cwd: repoDir, extraFiles: false });
    const path = runJournalPath(stateDir, producer, id);
    const journalDir = dirname(path);
    mkdirSync(journalDir, { recursive: true });
    const identity = statIdentity(journalDir);
    let calls = 0;
    const opts = {
      runFolder,
      mode: /** @type {const} */ ("callback"),
      env: {},
      commitFn: (/** @type {any} */ req) => {
        calls++;
        return commitRunLocalCanonical(settings, req);
      },
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    };
    const original = fs.fsyncSync;
    const patch = t.mock.method(fs, "fsyncSync", (/** @type {number} */ fd) => {
      const st = fs.fstatSync(fd);
      if (st.dev === identity.dev && st.ino === identity.ino && existsSync(path)) {
        throw new Error("origin journal sync failed");
      }
      return original(fd);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => fileRunOrigin(settings, opts), /origin journal sync failed/);
      await assert.rejects(() => fileRunOrigin(settings, opts), /origin journal sync failed/);
      assert.equal((await recoverRunsOrigin(settings, opts)).failed.length, 1);
      assert.equal(calls, 0);
      assert.equal(existsSync(runFolder), true);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await fileRunOrigin(settings, opts)).deleted, true);
    assert.equal(calls, 1);
  });

  it("refuses cleanup when a filed private file has broader stored permissions", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), {
      id: "private-drift",
      producer: "sample-agent",
      cwd: repoDir,
    });
    chmodSync(join(runFolder, "result.md"), 0o600);
    const opts = {
      runFolder,
      commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    };
    const filed = await fileRunOrigin(settings, { ...opts, mode: "reconcile-copy" });
    const stored = join(String(filed.destDir), "result.md");
    chmodSync(stored, 0o644);
    await assert.rejects(() => fileRunOrigin(settings, { ...opts, mode: "reconcile-delete" }), {
      code: "run_verify_failed",
    });
    assert.equal(existsSync(runFolder), true);
    assert.equal(statSync(stored).mode & 0o777, 0o644);
  });

  it("does not publish indexes for a pending canonical copy with excess permissions", async (t) => {
    const root = makeTmp();
    const { settings, repoDir, unassignedRoot } = setupEnv(root);
    const id = "pending-mode";
    const producer = "sample-agent";
    const sourcePath = createSampleRun(join(root, "runs"), { id, producer, cwd: repoDir, extraFiles: false });
    chmodSync(join(sourcePath, "result.md"), 0o600);
    const destDir = join(unassignedRoot, "unknown", "runs", id);
    const index = join(dirname(destDir), "runs-index.jsonl");
    const opId = newOpId();
    const manifest = buildRunManifest(sourcePath, {
      producer,
      id,
      originalBasename: basename(sourcePath),
      normalizedDirName: id,
    });
    const request = { opId, sourcePath, producer, id, state: "succeeded", ...manifest };
    const original = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${opId}.json`) && existsSync(destDir)) throw new Error("interrupted canonical publication");
      return original(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => commitRunLocalCanonical(settings, request), /interrupted canonical publication/);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readOpIntent(settings.stateDir, opId)?.phase, "renaming");
    const filed = join(destDir, "result.md");
    chmodSync(filed, 0o644);
    await assert.rejects(() => commitRunLocalCanonical(settings, request), { code: "run_verify_failed" });
    assert.equal(existsSync(index), false);
    assert.equal(statSync(filed).mode & 0o777, 0o644);
    chmodSync(filed, 0o600);
    const accepted = await commitRunLocalCanonical(settings, request);
    assert.equal("status" in accepted && accepted.status, "committed_and_indexed");
  });

  for (const [fault, phase] of [
    ["permissions", "fresh"],
    ["permissions", "pending"],
    ["permissions", "published"],
    ["duplicates", "pending"],
    ["duplicates", "published"],
    ["omitted", "pending"],
    ["omitted", "published"],
  ]) {
    it(`checks ${fault} during project index rebuild: ${phase}`, async (t) => {
      const root = makeTmp();
      const { settings, repoDir } = setupEnv(root);
      await projectNew(settings, { slug: "alpha", key: "ap" });
      const runFolder = createSampleRun(join(root, "runs"), {
        id: "rebuild-mode",
        producer: "sample-agent",
        cwd: repoDir,
        extraFiles: false,
      });
      chmodSync(join(runFolder, "result.md"), 0o644);
      const committed = await fileRunOrigin(settings, {
        runFolder,
        mode: "reconcile-copy",
        explicitProject: "alpha",
        explicitVault: "sys",
        commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
        verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
      });
      assert.equal(committed.bucketType, "assigned");
      const index = join(dirname(String(committed.destDir)), "runs-index.jsonl");
      const stored = join(String(committed.destDir), "result.md");
      rmSync(index);
      if (phase === "fresh") {
        chmodSync(stored, 0o664);
        const rebuild = await rebuildProjectRunIndex(settings, "alpha");
        assert.equal(rebuild.count, 0);
        assert.equal(rebuild.skipped.length, 1);
        assert.deepEqual(readJsonl(index), []);
      } else {
        if (fault === "omitted") chmodSync(stored, 0o664);
        const opId = newOpId();
        const rename = fs.renameSync;
        const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
          if (phase === "pending" ? dst === index : dst.endsWith(`/${opId}.json`) && existsSync(index)) {
            throw new Error("interrupted rebuild publication");
          }
          return rename(src, dst);
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            () => rebuildProjectRunIndex(settings, "alpha", { opId }),
            /interrupted rebuild publication/,
          );
        } finally {
          patch.mock.restore();
          syncBuiltinESMExports();
        }
        assert.equal(readOpIntent(settings.stateDir, opId)?.status, "pending");
        const before = phase === "published" ? readFileSync(index) : null;
        const duplicate = join(dirname(index), "copied-run");
        if (fault === "duplicates") {
          fs.cpSync(String(committed.destDir), duplicate, { recursive: true });
          await assert.rejects(() => rebuildProjectRunIndex(settings, "alpha"), { code: "target_conflict" });
        } else if (fault === "omitted") {
          chmodSync(stored, 0o644);
        } else {
          chmodSync(stored, 0o664);
        }
        const recovered = await recoverOps(settings, { opId });
        assert.equal(recovered.recovered.length, 0);
        assert.equal(recovered.failed.length, 1);
        assert.equal(readOpIntent(settings.stateDir, opId)?.status, "pending");
        assert.deepEqual(existsSync(index) ? readFileSync(index) : null, before);
        await assert.rejects(() => rebuildProjectRunIndex(settings, "alpha", { opId }), {
          code: fault === "permissions" ? "run_verify_failed" : "target_conflict",
        });
        if (fault === "omitted") {
          const fresh = await rebuildProjectRunIndex(settings, "alpha");
          assert.equal(fresh.count, 1);
          assert.equal(readJsonl(index).length, 1);
        } else {
          if (fault === "duplicates") rmSync(duplicate, { recursive: true });
          else chmodSync(stored, 0o644);
          assert.equal((await rebuildProjectRunIndex(settings, "alpha", { opId })).count, 1);
          assert.equal(readJsonl(index).length, 1);
        }
      }
    });
  }

  it("binds process-run attestation only to consistent run-folder fields", () => {
    const root = makeTmp();
    const { repoDir, recoveryRoot } = setupEnv(root);
    const id = "process-binding";
    const runFolder = createSampleRun(join(root, "runs"), { id, producer: "sample-agent", cwd: repoDir });
    const runJson = { id, cwd: repoDir };
    const record = join(recoveryRoot, `${id}.json`);
    const other = join(root, "other-run");
    const write = (/** @type {Record<string, unknown>} */ fields) => {
      writeJsonAtomic(record, { schema: "process-run.v1", id, cwd: repoDir, ...fields }, { syncRoot: recoveryRoot });
      return findHostOwnedRunAttestation(runFolder, runJson, [recoveryRoot]);
    };
    const unrelated = { label: "Output folder", value: runFolder };
    const expected = { label: "Run folder", value: runFolder };
    assert.equal(write({ facts: [{ label: "Run folder", value: other }, unrelated] }).attestedCwd, null);
    assert.equal(write({ facts: [unrelated] }).attestedCwd, null);
    assert.equal(write({ folder: other, facts: [expected] }).attestedCwd, null);
    assert.equal(write({ facts: [expected, { label: "Output folder", value: other }] }).attestedCwd, repoDir);
    assert.equal(write({ schema: null, links: { folder: other } }).attestedCwd, null);
    assert.equal(write({ schema: null, links: { folder: runFolder } }).attestedCwd, repoDir);
  });

  it("normalizes names, escapes reserved/non-compliant entries losslessly, verifies no-follow tree, and round-trips via extract-run", async () => {
    const root = makeTmp();
    const { settings, repoDir, recoveryRoot } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });

    const runDir = createSampleRun(join(root, "runs"), {
      id: "abcd1234",
      producer: "sample-agent",
      cwd: repoDir,
    });
    const runMetadataPath = join(runDir, "run.json");
    const metadata = JSON.parse(readFileSync(runMetadataPath, "utf8"));
    const endedAt = metadata.endedAt;
    delete metadata.endedAt;
    writeJsonAtomic(
      runMetadataPath,
      { ...metadata, started_at: "unused-legacy-time", ended_at: endedAt },
      { syncRoot: dirname(runMetadataPath) },
    );
    // Host-owned claim record with nested origin.{cwd} attests the run cleanly!
    writeFileSync(
      join(recoveryRoot, "abcd1234.claim.9999"),
      JSON.stringify({ id: "abcd1234", folder: runDir, origin: { cwd: repoDir } }),
    );

    const res = await fileRunOrigin(settings, {
      runFolder: runDir,
      mode: "callback",
      env: {
        PI_DELEGATED_RUN_FOLDER: runDir,
        PI_DELEGATED_RUN_PRODUCER: "sample-agent",
        PI_DELEGATED_RUN_ID: "abcd1234",
        PI_DELEGATED_RUN_STATE: "succeeded",
        PI_DELEGATED_RUN_CWD: repoDir,
      },
      commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });

    assert.equal(res.status, "cleaned");
    assert.equal(res.bucketType, "assigned");
    assert.equal(existsSync(runDir), false, "verified source cleaned after commit");
    assert.ok(res.destDir && existsSync(res.destDir));
    const index = readJsonl(join(dirname(res.destDir), "runs-index.jsonl"));
    assert.equal(index[0]?.started_at, metadata.startedAt, "the primary timestamp takes precedence");
    assert.equal(index[0]?.ended_at, endedAt, "initial filing accepts snake-case timestamps");
    // Dotted directory name cache.v1 was escaped out of the project tree (not created raw).
    assert.equal(existsSync(join(res.destDir, "cache.v1")), false);

    // Verify complete no-follow tree passes cleanly.
    const vOk = verifyCommittedRunTree(res.destDir);
    assert.equal(vOk.ok, true);

    // Extract back and prove 100% lossless restoration of EVERY escaped file, empty dir, dir mode, cache.v1/, reserved collision, and internal symlink!
    const outDir = join(root, "extracted");
    const ext = extractFiledRun(res.destDir, outDir);
    assert.equal(ext.files >= 6, true);
    assert.equal(ext.symlinks, 1);
    assert.equal(readFileSync(join(outDir, "UpperCase Report.TXT"), "utf8"), "hello uppercase");
    assert.equal(readFileSync(join(outDir, "payload", "nested", "inner.txt"), "utf8"), "inside source payload");
    assert.equal(readFileSync(join(outDir, MANIFEST_FILENAME), "utf8"), "source-owned manifest collision");
    assert.equal(existsSync(join(outDir, "EmptyBadDir")), true);
    assert.equal(statSync(join(outDir, "EmptyBadDir")).mode & 0o777, 0o700, "restored directory mode");
    assert.equal(readFileSync(join(outDir, "cache.v1", "entry.bin"), "utf8"), "dot-in-dir-name");
    assert.equal(readlinkSync(join(outDir, "latest-link.md")), "result.md");

    const archived = await projectNew(settings, { slug: "kept", key: "kp" });
    writeFileSync(join(archived.dir, SEALED_MANIFEST_FILE), "{}");
    const forbidden = join(archived.dir, "artifacts", "no-writes", "output");
    const cli = fileURLToPath(new URL("../../bin/project", import.meta.url));
    const result = await runCommand(cli, [
      "extract-run",
      res.destDir,
      "--to",
      forbidden,
      "--force",
      "--config",
      settings.configPath,
      "--state-dir",
      settings.stateDir,
    ]);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /sealed/);
    assert.equal(existsSync(dirname(forbidden)), false);

    // extract-run refuses input/output overlap even with force: true!
    const destDir = String(res.destDir);
    assert.throws(
      () => extractFiledRun(destDir, join(destDir, "nested-out"), { force: true }),
      (err) => /** @type {any} */ (err).code === "run_overlap" && /** @type {any} */ (err).exitCode === 2,
    );

    // extract-run --force refuses following symlinked output leaf or ancestor directory and leaves outside file untouched!
    const outsideVictim = join(root, "outside-victim.txt");
    writeFileSync(outsideVictim, "precious-outside-data");
    const symOut = join(root, "sym-out");
    mkdirSync(symOut, { recursive: true });
    symlinkSync(outsideVictim, join(symOut, "result.md"));
    assert.throws(
      () => extractFiledRun(destDir, symOut, { force: true }),
      (err) => /** @type {any} */ (err).exitCode === 2,
    );
    assert.equal(readFileSync(outsideVictim, "utf8"), "precious-outside-data", "symlink leaf attack blocked");

    // Injected foreign file or symlink inside committed run dir MUST fail verifyCommittedRunTree!
    writeFileSync(join(res.destDir, "intruder.txt"), "bad");
    const vBad = verifyCommittedRunTree(res.destDir);
    assert.equal(vBad.ok, false);
    rmSync(join(res.destDir, "intruder.txt"));

    // rebuild-run-index deterministically regenerates runs-index.jsonl.
    const rebuilt = await rebuildProjectRunIndex(settings, "alpha");
    assert.equal(rebuilt.count, 1);
    const rows = readJsonl(rebuilt.indexPath);
    assert.equal(rows.length, 1);
    writeJsonlAtomic(
      rebuilt.indexPath,
      rows.map((row) => ({ ...row, filed_at: "2026-01-01T08:00:00Z" })),
      { syncRoot: dirname(rebuilt.indexPath) },
    );
    await rebuildProjectRunIndex(settings, "alpha");
    assert.equal(readJsonl(rebuilt.indexPath)[0]?.filed_at, "2026-01-01T08:00:00Z");
    const firstRebuild = readFileSync(rebuilt.indexPath);
    await rebuildProjectRunIndex(settings, "alpha");
    assert.deepEqual(readFileSync(rebuilt.indexPath), firstRebuild);
  });

  it("does not overwrite one restored name with another on a case-folding output volume", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const folder = createSampleRun(join(root, "sources"), {
      id: "case-alias",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: false,
    });
    writeFileSync(join(folder, "Aote.txt"), "upper");
    writeFileSync(join(folder, "Bote.txt"), "mixed");
    const receipt = await fileRunOrigin(settings, {
      runFolder: folder,
      mode: "reconcile-copy",
      explicitProject: "alpha",
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    });
    const filed = String(receipt.destDir);
    const manifestPath = join(filed, MANIFEST_FILENAME);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    // Model an archive copied from a case-sensitive source volume. Both bodies are already escaped.
    manifest.entries[0].original_relpath = "NOTE.txt";
    manifest.entries[1].original_relpath = "Note.txt";
    writeJsonAtomic(manifestPath, manifest, { syncRoot: dirname(manifestPath) });
    assert.equal(verifyCommittedRunTree(filed).ok, true);
    const marker = join(root, "CaseProbe");
    writeFileSync(marker, "probe");
    const output = join(root, "restore");
    mkdirSync(output);
    if (existsSync(join(root, "caseprobe"))) {
      assert.throws(() => extractFiledRun(filed, output, { force: true }), { code: "invalid_argument" });
      assert.deepEqual(readdirSync(output), []);
    } else {
      assert.equal(extractFiledRun(filed, output, { force: true }).files, 4);
      assert.equal(readFileSync(join(output, "NOTE.txt"), "utf8"), "upper");
      assert.equal(readFileSync(join(output, "Note.txt"), "utf8"), "mixed");
    }
  });

  it("previews the canonical destination after a commit acknowledgement is lost", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const sourceDir = join(root, "sources");
    const folder = createSampleRun(sourceDir, {
      producer: "delegated-runner",
      id: "lost-ack",
      cwd: repoDir,
      extraFiles: false,
    });
    const commitFn = (/** @type {Record<string, unknown>} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    let canonicalDest;
    await assert.rejects(
      () =>
        fileRunOrigin(settings, {
          runFolder: folder,
          mode: "reconcile-copy",
          explicitProject: "later",
          explicitVault: "sys",
          commitFn: async (req) => {
            const res = await commitFn(req);
            assert.ok("destDir" in res && "bucketType" in res);
            canonicalDest = res.destDir;
            assert.equal(res.bucketType, "unassigned");
            throw new Error("lost reply after commit");
          },
          verifyFn,
        }),
      /lost reply after commit/,
    );
    const journalPath = runJournalPath(stateDir, "delegated-runner", "lost-ack");
    const before = readFileSync(journalPath);
    assert.equal(JSON.parse(String(before)).state, "manifested");
    await projectNew(settings, { slug: "later", key: "lt" });
    const preview = await reconcileRuns(settings, {
      sourceDir,
      dryRun: true,
      deleteSource: false,
      commitFn,
      verifyFn,
    });
    assert.deepEqual(preview.failed, []);
    assert.equal(preview.planned?.[0]?.bucketType, "unassigned");
    assert.equal(preview.planned?.[0]?.destDir, canonicalDest);
    assert.deepEqual(readFileSync(journalPath), before);
    const applied = await reconcileRuns(settings, {
      sourceDir,
      dryRun: false,
      deleteSource: false,
      commitFn,
      verifyFn,
    });
    assert.equal(applied.filed?.[0]?.destDir, canonicalDest);
    assert.equal(existsSync(folder), true);
  });

  it("rejects a second origin changing a committed run's bytes or destination", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const beta = await projectNew(settings, { slug: "beta", key: "bp" });
    const sample = { producer: "delegated-runner", id: "global-id", cwd: repoDir, extraFiles: false };
    const source = createSampleRun(join(root, "origin-1"), sample);
    const commitFn = (/** @type {Record<string, unknown>} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const first = await fileRunOrigin(settings, {
      runFolder: source,
      mode: "reconcile-copy",
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    const firstDir = String(first.destDir);
    const firstIndex = join(dirname(firstDir), "runs-index.jsonl");
    const firstIndexBytes = readFileSync(firstIndex);
    for (const [i, variant] of ["bytes", "route"].entries()) {
      const folder = createSampleRun(join(root, `other-origin-${i}`), sample);
      if (variant === "bytes") writeFileSync(join(folder, "result.md"), "different content");
      const otherState = join(root, `other-state-${i}`);
      const otherSettings = loadSettings({ configPath: settings.configPath, stateDir: otherState });
      await assert.rejects(
        () =>
          fileRunOrigin(otherSettings, {
            runFolder: folder,
            mode: "reconcile-delete",
            explicitProject: variant === "bytes" ? "alpha" : "beta",
            commitFn,
            verifyFn,
          }),
        { code: "target_conflict" },
      );
      assert.equal(existsSync(folder), true);
      assert.deepEqual(readFileSync(firstIndex), firstIndexBytes);
      assert.deepEqual(readdirSync(dirname(firstDir)).sort(), [basename(firstDir), "runs-index.jsonl"].sort());
      assert.deepEqual(readdirSync(join(beta.dir, "work")), []);
    }
  });

  it("keeps ledger-owned staging after publication fails and recovers the same run", async (t) => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const folder = createSampleRun(join(root, "runs"), {
      id: "stage01",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: false,
    });
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const rename = fs.renameSync;
    const staged = join(stateDir, "staging");
    const patch = t.mock.method(fs, "renameSync", (/** @type {any} */ from, /** @type {any} */ to) => {
      if (dirname(String(from)) === staged && basename(String(from)).startsWith(".staging-")) {
        throw Object.assign(new Error("simulated publish I/O error"), { code: "EIO" });
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () =>
          fileRunOrigin(settings, {
            runFolder: folder,
            mode: "reconcile-delete",
            explicitProject: "alpha",
            commitFn,
            verifyFn,
          }),
        /simulated publish I\/O error/,
      );
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(folder), true);
    const stageEntries = readdirSync(staged);
    assert.equal(stageEntries.length, 1);
    assert.equal(existsSync(join(staged, stageEntries[0] ?? "missing", MANIFEST_FILENAME)), true);
    const recovered = await recoverRunsOrigin(settings, { commitFn, verifyFn });
    assert.equal(recovered.failed.length, 0);
    assert.equal(recovered.recovered.length, 1);
    assert.equal(existsSync(folder), false);
    assert.deepEqual(readdirSync(staged), []);
  });

  it("refuses escaping symlinks in source run and unconditionally refuses traversal in extract-run even with --force", async () => {
    const root = makeTmp();
    const { settings, repoDir, recoveryRoot } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });

    const outsideSecret = join(root, "secret.txt");
    writeFileSync(outsideSecret, "secret");
    const badRun = createSampleRun(join(root, "runs"), {
      id: "evil0001",
      producer: "sample-agent",
      cwd: repoDir,
      extraFiles: false,
    });
    writeFileSync(
      join(recoveryRoot, "evil0001.claim.1"),
      JSON.stringify({ id: "evil0001", folder: badRun, origin: { cwd: repoDir } }),
    );
    symlinkSync("../../secret.txt", join(badRun, "escape.txt"));

    await assert.rejects(
      () =>
        fileRunOrigin(settings, {
          runFolder: badRun,
          mode: "callback",
          env: {
            PI_DELEGATED_RUN_FOLDER: badRun,
            PI_DELEGATED_RUN_PRODUCER: "sample-agent",
            PI_DELEGATED_RUN_ID: "evil0001",
            PI_DELEGATED_RUN_STATE: "succeeded",
            PI_DELEGATED_RUN_CWD: repoDir,
          },
          commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
          verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
        }),
      (err) => /** @type {any} */ (err).code === "run_disallowed_entry",
    );
    assert.equal(existsSync(badRun), true, "failed run source left untouched");

    // validateRunManifest rejects malformed tree (file as ancestor), invalid mode, mismatched escaped, and chained symlink escape!
    const validSha = "a".repeat(64);
    assert.throws(() =>
      validateRunManifest({
        schema: "projects.run-manifest.v1",
        producer: "p",
        id: "1",
        original_basename: "1",
        normalized_dirname: "1",
        entries: [
          {
            type: "file",
            original_relpath: "foo",
            stored_relpath: "foo",
            size: 1,
            sha256: validSha,
            mode: 0o644,
            escaped: false,
          },
          {
            type: "file",
            original_relpath: "foo/bar.txt",
            stored_relpath: "payload/f-0001-aaaaaaaaaaaa.bin",
            size: 1,
            sha256: validSha,
            mode: 0o644,
            escaped: true,
          },
        ],
      }),
    );
    assert.throws(() =>
      validateRunManifest({
        schema: "projects.run-manifest.v1",
        producer: "p",
        id: "1",
        original_basename: "1",
        normalized_dirname: "1",
        entries: [
          {
            type: "file",
            original_relpath: "a.txt",
            stored_relpath: "a.txt",
            size: 1,
            sha256: validSha,
            mode: -1,
            escaped: false,
          },
        ],
      }),
    );
    assert.throws(() =>
      validateRunManifest({
        schema: "projects.run-manifest.v1",
        producer: "p",
        id: "1",
        original_basename: "1",
        normalized_dirname: "1",
        entries: [
          { type: "dir", original_relpath: "sub", stored_relpath: "sub", mode: 0o755, escaped: false },
          { type: "symlink", original_relpath: "sub/hop1", stored_relpath: null, target: "../hop2", escaped: true },
          { type: "symlink", original_relpath: "hop2", stored_relpath: null, target: "../outside", escaped: true },
        ],
      }),
    );

    const validFile = {
      type: "file",
      original_relpath: "parent/a.txt",
      stored_relpath: "parent/a.txt",
      size: 1,
      sha256: validSha,
      mode: 0o644,
      escaped: false,
    };
    const manifestBase = {
      schema: "projects.run-manifest.v1",
      producer: "p",
      id: "1",
      original_basename: "1",
      normalized_dirname: "1",
    };
    assert.throws(() => validateRunManifest({ ...manifestBase, entries: [validFile] }), /ancestor/);
    assert.throws(
      () =>
        validateRunManifest({
          ...manifestBase,
          entries: [{ ...validFile, original_relpath: "Bad.txt", stored_relpath: "payload/wrong.bin", escaped: true }],
        }),
      /escaped file mapping/,
    );
    assert.throws(
      () =>
        validateRunManifest({
          ...manifestBase,
          entries: [{ ...validFile, original_relpath: "a.txt", stored_relpath: "a.txt", mode: 0o4755 }],
        }),
      /file mode/,
    );

    const filed = join(root, "valid-filed");
    const out = join(root, "out-with-alias");
    mkdirSync(filed);
    mkdirSync(out);
    writeFileSync(
      join(filed, MANIFEST_FILENAME),
      JSON.stringify({
        ...manifestBase,
        entries: [
          { type: "symlink", original_relpath: "link.txt", stored_relpath: null, target: "alias.txt", escaped: true },
        ],
      }),
    );
    symlinkSync(outsideSecret, join(out, "alias.txt"));
    assert.throws(() => extractFiledRun(filed, out, { force: true }), { code: "path_escape" });
    assert.deepEqual(readdirSync(out), ["alias.txt"]);
    assert.equal(readFileSync(outsideSecret, "utf8"), "secret");

    // Craft a malicious manifest with path traversal and verify extractFiledRun refuses EVEN WITH force: true!
    const malDir = join(root, "mal-filed");
    mkdirSync(malDir, { recursive: true });
    writeFileSync(join(malDir, "a.txt"), "hi");
    const aSha = sha256File(join(malDir, "a.txt"));
    writeFileSync(
      join(malDir, MANIFEST_FILENAME),
      JSON.stringify({
        schema: "projects.run-manifest.v1",
        producer: "delegated-runner",
        id: "mal",
        original_basename: "mal",
        normalized_dirname: "mal",
        entries: [
          {
            type: "file",
            original_relpath: "../escape.txt",
            stored_relpath: "a.txt",
            size: 2,
            sha256: aSha,
            mode: 0o644,
            escaped: false,
          },
        ],
      }),
    );
    assert.throws(
      () => extractFiledRun(malDir, join(root, "out-mal"), { force: true }),
      (err) => /** @type {any} */ (err).code === "path_escape",
    );
  });
});
