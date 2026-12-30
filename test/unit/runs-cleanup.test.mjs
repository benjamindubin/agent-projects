import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  fsyncDirAncestors,
  mkdirDurable,
  readJsonl,
  resetSyncedDirCache,
  sha256,
  statIdentity,
  writeJsonAtomic,
  writeJsonlAtomic,
} from "../../lib/io.mjs";
import { extractFiledRun } from "../../lib/run-verify.mjs";
import {
  commitRunLocalCanonical,
  fileRunOrigin,
  findHostOwnedRunAttestation,
  previewRunRouteCanonical,
  RUN_JOURNAL_SCHEMA,
  reconcileRuns,
  recoverRunsOrigin,
  runJournalPath,
  verifyRunCanonical,
} from "../../lib/runs.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectNew } from "../../lib/tickets.mjs";

import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

describe("delegated-run attestation, dual-gated cleanup, recovery journals, and callback durability", () => {
  it("quarantines unattested delegated runs to unassigned/unknown while honoring host-owned process-run.v1 attestation", async () => {
    const root = makeTmp();
    const { settings, repoDir, recoveryRoot, unassignedRoot } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });

    // Unattested delegated run (no host record in hostRecoveryRoots) MUST route to unassigned/unknown even though run.json claims cwd=repoDir!
    const rUnatt = createSampleRun(join(root, "runs"), {
      id: "run111",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: false,
    });
    const resUnatt = await fileRunOrigin(settings, {
      runFolder: rUnatt,
      mode: "callback",
      env: {
        PI_DELEGATED_RUN_FOLDER: rUnatt,
        PI_DELEGATED_RUN_PRODUCER: "delegated-runner",
        PI_DELEGATED_RUN_ID: "run111",
        PI_DELEGATED_RUN_STATE: "succeeded",
        PI_DELEGATED_RUN_CWD: repoDir,
      },
      commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    assert.equal(resUnatt.bucketType, "unassigned");
    assert.equal(resUnatt.unassignedBucket, "unknown");
    assert.equal(resUnatt.reason, "unattested-origin");
    assert.equal(readJsonl(join(unassignedRoot, "unknown", "unassigned-index.jsonl")).length, 1);

    // Attested delegated run with matching host-owned process-run.v1 record routes cleanly to alpha!
    const rAtt = createSampleRun(join(root, "runs"), {
      id: "run222",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: false,
    });
    writeFileSync(
      join(recoveryRoot, "rec-run222.json"),
      JSON.stringify({
        schema: "process-run.v1",
        id: "rec-run222",
        cwd: repoDir,
        facts: [{ label: "Run folder", value: rAtt }],
      }),
    );
    const resAtt = await fileRunOrigin(settings, {
      runFolder: rAtt,
      mode: "callback",
      env: {
        PI_DELEGATED_RUN_FOLDER: rAtt,
        PI_DELEGATED_RUN_PRODUCER: "delegated-runner",
        PI_DELEGATED_RUN_ID: "run222",
        PI_DELEGATED_RUN_STATE: "succeeded",
        PI_DELEGATED_RUN_CWD: repoDir,
      },
      commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    assert.equal(resAtt.bucketType, "assigned");
    assert.ok(resAtt.destDir?.includes("/projects/alpha/work/"));
  });

  it("enforces dual-gated deletion: copy-only never deletes even with deleteAuthorized journal, recover-runs skips copy-only, and explicit promotion cleans", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });

    const backlogDir = join(root, "backlog");
    const run1 = createSampleRun(backlogDir, {
      id: "rec001",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: false,
    });

    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);

    // 1. Copy-only reconcile leaves source intact and journal in copied_and_indexed (deleteAuthorized: false).
    const copyRes = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: false,
      deleteSource: false,
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    assert.equal(copyRes.filed.length, 1);
    assert.equal(existsSync(run1), true);

    // 2. recover-runs MUST skip copied_and_indexed journals and leave source untouched!
    const recSkip = await recoverRunsOrigin(settings, { commitFn, verifyFn });
    assert.equal(recSkip.skipped.length, 1);
    assert.equal(recSkip.recovered.length, 0);
    assert.equal(existsSync(run1), true);

    // 3. Even if an earlier crashed journal had deleteAuthorized: true + committed_and_indexed,
    //    reconcile-runs --apply (WITHOUT --delete-source) MUST STILL perform ZERO deletions!
    const jPath = runJournalPath(stateDir, "delegated-runner", "rec001");
    const jData = JSON.parse(readFileSync(jPath, "utf8"));
    const rows = readJsonl(jData.runsIndexPath);
    writeJsonlAtomic(
      jData.runsIndexPath,
      rows.map((row) => ({ ...row, stored_dir: join(root, "different-run") })),
      { syncRoot: dirname(jData.runsIndexPath) },
    );
    const wrongIndex = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: false,
      deleteSource: true,
      commitFn,
      verifyFn,
    });
    assert.equal(wrongIndex.failed.length, 1);
    assert.equal(existsSync(run1), true);
    writeJsonlAtomic(jData.runsIndexPath, rows, { syncRoot: dirname(jData.runsIndexPath) });
    const fakeOp = await verifyFn({ ...jData, opId: "no-run-operation" });
    assert.equal(fakeOp.ok, false);
    writeJsonAtomic(
      jPath,
      {
        ...jData,
        schema: RUN_JOURNAL_SCHEMA,
        deleteAuthorized: true,
        state: "committed_and_indexed",
        sourceDevIno: statIdentity(run1),
      },
      { syncRoot: stateDir },
    );
    const copyAgain = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: false,
      deleteSource: false,
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    assert.equal(copyAgain.filed.length, 1);
    assert.equal(existsSync(run1), true, "copy-only mode NEVER deletes even when journal had deleteAuthorized: true");

    const preview = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: true,
      deleteSource: true,
      explicitProject: "different-project",
      commitFn,
      verifyFn,
    });
    assert.equal(preview.planned?.[0]?.destDir, jData.destDir);
    assert.equal(preview.planned?.[0]?.project, "alpha");

    // 4. Now reset journal to copied_and_indexed (deleteAuthorized: false) and run explicit --apply --delete-source promotion!
    writeJsonAtomic(jPath, { ...jData, deleteAuthorized: false, state: "copied_and_indexed" }, { syncRoot: stateDir });
    const sourceFile = join(run1, "result.md");
    const originalMode = statSync(sourceFile).mode & 0o777;
    chmodSync(sourceFile, originalMode ^ 0o100);
    const refusedModeDrift = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: false,
      deleteSource: true,
      commitFn,
      verifyFn,
    });
    assert.equal(refusedModeDrift.failed.length, 1);
    assert.equal(statSync(sourceFile).mode & 0o777, originalMode ^ 0o100);
    chmodSync(sourceFile, originalMode);
    const delRes = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: false,
      deleteSource: true,
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    assert.equal(delRes.filed.length, 1);
    assert.equal(existsSync(run1), false, "explicit --apply --delete-source cleaned verified source");
  });

  it("preserves the run root mode in new extractions and refuses to promote root mode drift", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const sample = { id: "root-mode", producer: "sample-agent", cwd: repoDir, extraFiles: false };
    const runFolder = createSampleRun(join(root, "runs"), sample);
    chmodSync(runFolder, 0o700);
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const opts = { runFolder, commitFn, verifyFn };
    const filed = await fileRunOrigin(settings, { ...opts, mode: "reconcile-copy" });
    const out = join(root, "restored");
    extractFiledRun(String(filed.destDir), out);
    assert.equal(statSync(out).mode & 0o777, 0o700);
    const existing = join(root, "existing");
    mkdirSync(existing);
    chmodSync(existing, 0o750);
    extractFiledRun(String(filed.destDir), existing);
    assert.equal(statSync(existing).mode & 0o777, 0o750);
    chmodSync(runFolder, 0o750);
    await assert.rejects(() => fileRunOrigin(settings, { ...opts, mode: "reconcile-delete" }), {
      code: "run_source_drifted",
    });
    assert.equal(statSync(runFolder).mode & 0o777, 0o750);
    assert.equal(
      JSON.parse(readFileSync(runJournalPath(stateDir, sample.producer, sample.id), "utf8")).deleteAuthorized,
      false,
    );
    chmodSync(runFolder, 0o700);
    assert.equal((await fileRunOrigin(settings, { ...opts, mode: "reconcile-delete" })).deleted, true);
  });

  it("can copy and extract a legacy run but cannot authorize cleanup without a recorded root mode", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const sample = { id: "old-root-mode", producer: "sample-agent", cwd: repoDir, extraFiles: false };
    const runFolder = createSampleRun(join(root, "runs"), sample);
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const copy = { runFolder, mode: /** @type {const} */ ("reconcile-copy"), commitFn, verifyFn };
    await assert.rejects(
      () =>
        fileRunOrigin(settings, {
          ...copy,
          commitFn: async () => {
            throw new Error("interrupted commit");
          },
        }),
      /interrupted commit/,
    );
    const journalPath = runJournalPath(stateDir, sample.producer, sample.id);
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    delete journal.manifest.root_mode;
    journal.manifestSha256 = sha256(`${JSON.stringify(journal.manifest, null, 2)}\n`);
    writeJsonAtomic(journalPath, journal, { syncRoot: stateDir });
    const filed = await fileRunOrigin(settings, copy);
    const out = join(root, "legacy-extracted");
    extractFiledRun(String(filed.destDir), out);
    assert.equal(readFileSync(join(out, "result.md"), "utf8"), "# Done\n");
    await assert.rejects(() => fileRunOrigin(settings, { ...copy, mode: "reconcile-delete" }), {
      code: "run_source_drifted",
    });
    assert.equal(existsSync(runFolder), true);
    assert.equal(JSON.parse(readFileSync(journalPath, "utf8")).deleteAuthorized, false);
  });

  it("refuses to promote an unassigned copy with invalid index ownership", async () => {
    const root = makeTmp();
    const { settings, repoDir, unassignedRoot, stateDir } = setupEnv(root);
    const sample = { id: "index-owner", producer: "sample-agent", cwd: repoDir, extraFiles: false };
    const runFolder = createSampleRun(join(root, "runs"), sample);
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const opts = { runFolder, commitFn, verifyFn };
    await fileRunOrigin(settings, { ...opts, mode: "reconcile-copy" });
    const index = join(unassignedRoot, "unknown", "unassigned-index.jsonl");
    const rows = readJsonl(index);
    assert.equal(rows.length, 1);
    for (const change of [{ schema: "not-an-index" }, { bucket: "elsewhere" }]) {
      writeJsonlAtomic(index, [{ ...rows[0], ...change }], { syncRoot: dirname(index) });
      await assert.rejects(() => fileRunOrigin(settings, { ...opts, mode: "reconcile-delete" }), {
        code: "run_verify_failed",
      });
      assert.equal(existsSync(runFolder), true);
      assert.equal(
        JSON.parse(readFileSync(runJournalPath(stateDir, sample.producer, sample.id), "utf8")).deleteAuthorized,
        false,
      );
    }
    writeJsonlAtomic(index, rows, { syncRoot: dirname(index) });
    assert.equal((await fileRunOrigin(settings, { ...opts, mode: "reconcile-delete" })).deleted, true);
  });

  it("resumes a recorded quarantine rename but rejects unexplained absence and replacement sources", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const sample = { id: "recover01", producer: "delegated-runner", cwd: repoDir, extraFiles: false };
    const runs = join(root, "runs");
    const folder = createSampleRun(runs, sample);
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    await fileRunOrigin(settings, {
      runFolder: folder,
      mode: "reconcile-copy",
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    const path = runJournalPath(stateDir, sample.producer, sample.id);
    const journal = JSON.parse(readFileSync(path, "utf8"));
    const parked = join(root, "parked-run");
    renameSync(folder, parked);
    writeJsonAtomic(
      path,
      { ...journal, state: "committed_and_indexed", deleteAuthorized: true },
      { syncRoot: stateDir },
    );
    const drift = await recoverRunsOrigin(settings, { commitFn, verifyFn });
    assert.equal(drift.failed.length, 1);
    assert.equal(existsSync(parked), true);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).state, "committed_and_indexed");

    const quarantine = join(dirname(journal.sourcePath), `.projects-cleanup-${sample.id}-${journal.opId}`);
    writeJsonAtomic(
      path,
      {
        ...journal,
        state: "quarantine_planned",
        deleteAuthorized: true,
        quarantinePath: quarantine,
      },
      { syncRoot: stateDir },
    );
    renameSync(parked, quarantine);
    const missing = join(quarantine, "result.md");
    const saved = readFileSync(missing);
    const savedMode = statSync(missing).mode & 0o777;
    rmSync(missing);
    const partial = await recoverRunsOrigin(settings, { commitFn, verifyFn });
    assert.equal(partial.failed.length, 1);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).state, "quarantine_planned");
    assert.equal(existsSync(join(quarantine, "run.json")), true);
    writeFileSync(missing, saved, { mode: savedMode });
    chmodSync(missing, savedMode);
    const retry = () =>
      fileRunOrigin(settings, {
        runFolder: folder,
        mode: "callback",
        commitFn,
        verifyFn,
        env: { PI_DELEGATED_RUN_ID: sample.id, PI_DELEGATED_RUN_PRODUCER: sample.producer },
      });
    assert.equal((await retry()).status, "cleaned");
    assert.equal(existsSync(quarantine), false);
    createSampleRun(runs, sample);
    await assert.rejects(retry, { code: "run_source_drifted" });
    assert.equal(existsSync(folder), true);
  });

  it("rejects a recovery journal whose filename, inventory, or path does not match its commit", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const meta = { producer: "delegated-runner", id: "journal-binding", cwd: repoDir, extraFiles: false };
    const folder = createSampleRun(join(root, "sources"), meta);
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const recover = () => recoverRunsOrigin(settings, { commitFn, verifyFn });
    await fileRunOrigin(settings, {
      runFolder: folder,
      mode: "reconcile-copy",
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    const path = runJournalPath(stateDir, meta.producer, meta.id);
    const journal = {
      ...JSON.parse(readFileSync(path, "utf8")),
      deleteAuthorized: true,
      state: "committed_and_indexed",
    };
    writeJsonAtomic(path, journal, { syncRoot: stateDir });
    const wrongPath = join(dirname(path), "other.json");
    renameSync(path, wrongPath);
    assert.equal((await recover()).failed.length, 1);
    assert.equal(existsSync(folder), true);
    renameSync(wrongPath, path);

    const removed = join(folder, "result.md");
    const bytes = readFileSync(removed);
    const mode = statSync(removed).mode & 0o777;
    rmSync(removed);
    writeJsonAtomic(
      path,
      {
        ...journal,
        manifest: {
          ...journal.manifest,
          entries: journal.manifest.entries.filter(
            (/** @type {{ original_relpath: string }} */ entry) => entry.original_relpath !== "result.md",
          ),
        },
      },
      { syncRoot: stateDir },
    );
    assert.equal((await recover()).failed.length, 1);
    assert.equal(existsSync(folder), true);
    assert.equal(existsSync(join(folder, "run.json")), true);
    writeFileSync(removed, bytes, { mode });
    chmodSync(removed, mode);
    writeJsonAtomic(path, journal, { syncRoot: stateDir });

    const movedJournals = join(root, "moved-journals");
    renameSync(dirname(path), movedJournals);
    symlinkSync(movedJournals, dirname(path), "dir");
    assert.equal((await recover()).failed.length, 1);
    assert.equal(existsSync(folder), true);
    assert.equal(JSON.parse(readFileSync(join(movedJournals, basename(path)), "utf8")).state, "committed_and_indexed");
    unlinkSync(dirname(path));
    renameSync(movedJournals, dirname(path));
    assert.equal((await recover()).recovered.length, 1);
    assert.equal(existsSync(folder), false);
  });

  it("refuses source cleanup when an internal symlink target drifts and attests UUID-prefix process-run.v1 records", async () => {
    const root = makeTmp();
    const { settings, repoDir, recoveryRoot, stateDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });

    // A. UUID-prefix process-run.v1 record (short 8-char id matching full UUID links.record) attests cleanly!
    const rUuid = createSampleRun(join(root, "runs"), {
      id: "uuidrun1",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: false,
    });
    writeFileSync(
      join(rUuid, "run.json"),
      JSON.stringify({
        schema: "delegated-run.v1",
        id: "uuidrun1",
        producer: "delegated-runner",
        cwd: repoDir,
        state: "succeeded",
        links: {
          reviewId: "abcdefab-1234-4567-89ab-cdefabcdefab",
          record: "abcdefab-1234-4567-89ab-cdefabcdefab",
        },
      }),
    );
    writeFileSync(
      join(recoveryRoot, "abcdefab.json"),
      JSON.stringify({
        schema: "process-run.v1",
        id: "abcdefab",
        cwd: repoDir,
        facts: [{ label: "Run folder", value: rUuid }],
      }),
    );
    const resUuid = await fileRunOrigin(settings, {
      runFolder: rUuid,
      mode: "callback",
      env: {
        PI_DELEGATED_RUN_FOLDER: rUuid,
        PI_DELEGATED_RUN_PRODUCER: "delegated-runner",
        PI_DELEGATED_RUN_ID: "uuidrun1",
        PI_DELEGATED_RUN_STATE: "succeeded",
        PI_DELEGATED_RUN_CWD: repoDir,
      },
      commitFn: (req) => commitRunLocalCanonical(settings, /** @type {any} */ (req)),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    assert.equal(resUuid.bucketType, "assigned");
    assert.equal(existsSync(rUuid), false);

    // B. Retargeting an inventoried internal symlink in source triggers run_source_drifted and preserves source!
    const backlogDir = join(root, "sym-backlog");
    const symRun = createSampleRun(backlogDir, {
      id: "symdrift1",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: true,
    });
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const copied = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: false,
      deleteSource: false,
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    assert.equal(copied.filed.length, 1);
    assert.equal(existsSync(symRun), true);

    // Retarget internal symlink from result.md -> run.json after commit!
    unlinkSync(join(symRun, "latest-link.md"));
    symlinkSync("run.json", join(symRun, "latest-link.md"));

    const promote = await reconcileRuns(settings, {
      sourceDir: backlogDir,
      dryRun: false,
      deleteSource: true,
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    assert.equal(promote.failed.length, 1);
    assert.equal(existsSync(symRun), true, "drifted symlink source MUST NOT be deleted");
    void stateDir;
  });

  it("enforces journal sourcePath binding, dev/ino identity checks, manifested retry drift, persisted routing recovery, and SSH dry-run preview", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);

    // 1. Journal sourcePath binding: a DIFFERENT folder with same (producer, id) MUST fail exit 4 (run_journal_conflict) without deleting folder A!
    const dirA = join(root, "slot-a");
    const dirB = join(root, "slot-b");
    const runA = createSampleRun(dirA, { id: "dup99", producer: "delegated-runner", cwd: repoDir, extraFiles: false });
    const runB = createSampleRun(dirB, { id: "dup99", producer: "delegated-runner", cwd: repoDir, extraFiles: false });
    await fileRunOrigin(settings, {
      runFolder: runA,
      mode: "reconcile-copy",
      explicitProject: "alpha",
      commitFn,
      verifyFn,
    });
    await assert.rejects(
      () =>
        fileRunOrigin(settings, {
          runFolder: runB,
          mode: "callback",
          env: {
            PI_DELEGATED_RUN_FOLDER: runB,
            PI_DELEGATED_RUN_PRODUCER: "delegated-runner",
            PI_DELEGATED_RUN_ID: "dup99",
            PI_DELEGATED_RUN_STATE: "succeeded",
          },
          commitFn,
          verifyFn,
        }),
      (err) => /** @type {any} */ (err).code === "run_journal_conflict" && /** @type {any} */ (err).exitCode === 2,
    );
    assert.equal(existsSync(runA), true, "original runA untouched after conflicting runB invocation");

    // 2. Callback validation STILL rejects mismatched PI_DELEGATED_RUN_STATE even on replay of existing journal!
    await assert.rejects(
      () =>
        fileRunOrigin(settings, {
          runFolder: runA,
          mode: "callback",
          env: {
            PI_DELEGATED_RUN_FOLDER: runA,
            PI_DELEGATED_RUN_PRODUCER: "delegated-runner",
            PI_DELEGATED_RUN_ID: "dup99",
            PI_DELEGATED_RUN_STATE: "failed",
          },
          commitFn,
          verifyFn,
        }),
      (err) => /** @type {any} */ (err).code === "run_invalid_invocation" && /** @type {any} */ (err).exitCode === 2,
    );

    // 3. Promotion compares recorded sourceDevIno instead of overwriting it: replacing folder with a fresh inode at same path fails drift!
    const tmpSave = join(root, "runA-copy");
    // Keep the old inode allocated so the filesystem cannot reuse it for the replacement.
    renameSync(runA, tmpSave);
    mkdirSync(runA, { recursive: true });
    assert.notDeepEqual(statIdentity(runA), statIdentity(tmpSave));
    writeFileSync(join(runA, "run.json"), readFileSync(join(tmpSave, "run.json")));
    writeFileSync(join(runA, "result.md"), readFileSync(join(tmpSave, "result.md")));
    await assert.rejects(
      () =>
        fileRunOrigin(settings, {
          runFolder: runA,
          mode: "reconcile-delete",
          explicitProject: "alpha",
          commitFn,
          verifyFn,
        }),
      (err) => /** @type {any} */ (err).code === "run_source_drifted",
    );
    assert.equal(existsSync(runA), true, "replaced-inode folder preserved on drift refusal");

    // 4. Crash after manifested journal: an intact source recovers using persisted routingRequest!
    // run-filing-failures.test.mjs covers a source that changed before the retry.
    const crashRun = createSampleRun(join(root, "crash-runs"), {
      id: "crash01",
      producer: "delegated-runner",
      cwd: repoDir,
      extraFiles: false,
    });
    await assert.rejects(
      () =>
        fileRunOrigin(settings, {
          runFolder: crashRun,
          mode: "reconcile-delete",
          explicitProject: "alpha",
          explicitVault: "sys",
          commitFn: async () => {
            throw new Error("simulated network drop before commit");
          },
          verifyFn,
        }),
      /simulated network drop/,
    );
    // An intact source does not authorize guessing a legacy journal's routing.
    const crashJournal = runJournalPath(stateDir, "delegated-runner", "crash01");
    const journal = JSON.parse(readFileSync(crashJournal, "utf8"));
    const { routingRequest, ...legacy } = journal;
    writeJsonAtomic(crashJournal, legacy, { syncRoot: stateDir });
    const legacyRecovery = await recoverRunsOrigin(settings, { commitFn, verifyFn });
    assert.equal(legacyRecovery.failed.length, 1);
    assert.equal(existsSync(crashRun), true);
    writeJsonAtomic(crashJournal, { ...legacy, routingRequest }, { syncRoot: stateDir });
    const rec = await recoverRunsOrigin(settings, { commitFn, verifyFn });
    assert.equal(rec.failed.length, 0);
    assert.equal(rec.recovered.length, 1);
    assert.equal(existsSync(crashRun), false, "recovered run cleaned verified source");
    assert.equal(
      existsSync(join(root, "v-sys", "projects", "alpha", "work", "2026-11-26t04-05-25z-crash01", "result.md")),
      true,
      "recovered run landed in persisted explicit project alpha/sys",
    );

    // 5. SSH-style dry-run reconcileRuns with origin vaults: {} uses previewFn to show true canonical destination!
    const sshCfg = join(root, "ssh-origin.json");
    writeFileSync(
      sshCfg,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "ssh" },
        defaultVault: "sys",
        recordsVault: "sys",
        vaults: {},
        remote: { host: "192.0.2.10", identityFile: join(root, "id_ed25519") },
      }),
    );
    const sshOrigin = loadSettings({ configPath: sshCfg, stateDir: join(root, "ssh-state") });
    const sshBacklog = join(root, "ssh-backlog");
    createSampleRun(sshBacklog, { id: "sshprev1", producer: "delegated-runner", cwd: repoDir, extraFiles: false });
    const drySsh = await reconcileRuns(sshOrigin, {
      sourceDir: sshBacklog,
      dryRun: true,
      deleteSource: false,
      explicitProject: "alpha",
      explicitVault: "sys",
      commitFn,
      verifyFn,
      previewFn: async (req) => previewRunRouteCanonical(settings, req),
    });
    assert.equal(drySsh.planned?.length, 1);
    assert.equal(drySsh.planned?.[0]?.bucketType, "assigned");
    assert.equal(drySsh.planned?.[0]?.project, "alpha");
    assert.equal(drySsh.planned?.[0]?.vault, "sys");
    void stateDir;
  });

  it("preserves callback source run folder while hostPid is alive and cleans up once parent exits", async () => {
    const root = makeTmp();
    const { settings, stateDir, repoDir, recoveryRoot } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "alp", purpose: "Alpha" });
    const runRoot = join(root, "live-host-runs");
    const runId = "livehost01";
    const runDir = createSampleRun(runRoot, { id: runId, producer: "delegated-runner", cwd: repoDir });
    writeFileSync(join(runDir, "handback.patch"), "diff --git a/a b/a\n");
    writeFileSync(join(runDir, "uncommitted.patch"), "diff --git a/b b/b\n");

    // 1. Live parent hostPid in host recovery claim keeps callback copy-only so parent can read returned paths.
    const claimPath = join(recoveryRoot, `${runId}.claim.${process.pid}`);
    writeFileSync(
      claimPath,
      JSON.stringify({
        id: runId,
        path: runDir,
        hostPid: process.pid,
        origin: { cwd: repoDir },
      }),
    );

    const commitFn = (/** @type {any} */ req) => commitRunLocalCanonical(settings, req);
    const verifyFn = (/** @type {any} */ req) => verifyRunCanonical(settings, req);
    const env = {
      PI_DELEGATED_RUN_FOLDER: runDir,
      PI_DELEGATED_RUN_PRODUCER: "delegated-runner",
      PI_DELEGATED_RUN_ID: runId,
      PI_DELEGATED_RUN_STATE: "succeeded",
      PI_DELEGATED_RUN_CWD: repoDir,
    };

    const liveRes = await fileRunOrigin(settings, {
      runFolder: runDir,
      mode: "callback",
      env,
      commitFn,
      verifyFn,
    });
    assert.equal(liveRes.bucketType, "assigned");
    assert.equal(liveRes.status, "copied_and_indexed");
    assert.equal(liveRes.deleted, false);
    assert.equal(
      existsSync(join(runDir, "handback.patch")),
      true,
      "source handback.patch stays readable for live host",
    );
    assert.equal(existsSync(join(runDir, "uncommitted.patch")), true, "source uncommitted.patch stays readable");
    assert.equal(existsSync(join(String(liveRes.destDir), "handback.patch")), true, "canonical copy filed immediately");

    const jPath = runJournalPath(stateDir, "delegated-runner", runId);
    const jLive = JSON.parse(readFileSync(jPath, "utf8"));
    assert.equal(jLive.state, "copied_and_indexed");
    assert.equal(jLive.deleteAuthorized, false);

    // 2. Crash retry from manifested while hostPid is still alive also stays copy-only and leaves source intact.
    writeFileSync(jPath, `${JSON.stringify({ ...jLive, state: "manifested", deleteAuthorized: true }, null, 2)}\n`);
    const retryLive = await fileRunOrigin(settings, {
      runFolder: runDir,
      mode: "callback",
      env,
      commitFn,
      verifyFn,
    });
    assert.equal(retryLive.status, "copied_and_indexed");
    assert.equal(retryLive.deleted, false);
    assert.equal(existsSync(join(runDir, "handback.patch")), true);

    // 3. Invalid hostPid values (<= 1 or non-integer) and dead hostPid values do NOT count as live,
    // and a later callback promotes the copy-only journal and cleans up the verified source.
    for (const badHostPid of [0, -1, 1, 1.5, "99999"]) {
      const checkAtt = findHostOwnedRunAttestation(runDir, { id: runId }, [recoveryRoot]);
      assert.equal(checkAtt.activeHostPid, process.pid);
      writeFileSync(
        claimPath,
        JSON.stringify({ id: runId, path: runDir, hostPid: badHostPid, origin: { cwd: repoDir } }),
      );
      const badAtt = findHostOwnedRunAttestation(runDir, { id: runId }, [recoveryRoot]);
      assert.equal(badAtt.activeHostPid, null, `hostPid=${String(badHostPid)} must not count as alive`);
      writeFileSync(
        claimPath,
        JSON.stringify({ id: runId, path: runDir, hostPid: process.pid, origin: { cwd: repoDir } }),
      );
    }

    // Replace hostPid with a non-existent (dead) PID while keeping the claim record on disk.
    const deadPid = 2147483640;
    writeFileSync(claimPath, JSON.stringify({ id: runId, path: runDir, hostPid: deadPid, origin: { cwd: repoDir } }));
    assert.equal(findHostOwnedRunAttestation(runDir, { id: runId }, [recoveryRoot]).activeHostPid, null);

    // A later callback call promotes copied_and_indexed and removes the verified source.
    const cbCleaned = await fileRunOrigin(settings, {
      runFolder: runDir,
      mode: "callback",
      env,
      commitFn,
      verifyFn,
    });
    assert.equal(cbCleaned.status, "cleaned");
    assert.equal(cbCleaned.deleted, true);
    assert.equal(existsSync(runDir), false, "later callback cleaned source once parent exited");
    assert.equal(JSON.parse(readFileSync(jPath, "utf8")).state, "cleaned");
    rmSync(claimPath);

    // 4. Separate live-host run cleaned later by explicit reconcile-runs --apply --delete-source.
    const runId2 = "livehost02";
    const runDir2 = createSampleRun(runRoot, { id: runId2, producer: "delegated-runner", cwd: repoDir });
    const claimPath2 = join(recoveryRoot, `${runId2}.claim.${process.pid}`);
    writeFileSync(
      claimPath2,
      JSON.stringify({ id: runId2, path: runDir2, hostPid: process.pid, origin: { cwd: repoDir } }),
    );
    const liveRes2 = await fileRunOrigin(settings, {
      runFolder: runDir2,
      mode: "callback",
      env: {
        PI_DELEGATED_RUN_FOLDER: runDir2,
        PI_DELEGATED_RUN_PRODUCER: "delegated-runner",
        PI_DELEGATED_RUN_ID: runId2,
        PI_DELEGATED_RUN_STATE: "succeeded",
        PI_DELEGATED_RUN_CWD: repoDir,
      },
      commitFn,
      verifyFn,
    });
    assert.equal(liveRes2.status, "copied_and_indexed");
    assert.equal(existsSync(runDir2), true);
    rmSync(claimPath2);
    const cleanedRes = await reconcileRuns(settings, {
      sourceDir: runRoot,
      dryRun: false,
      deleteSource: true,
      commitFn,
      verifyFn,
    });
    assert.equal(cleanedRes.failed.length, 0);
    assert.equal(cleanedRes.filed.length, 1);
    assert.equal(cleanedRes.filed[0]?.deleted, true);
    assert.equal(existsSync(runDir2), false, "reconcile-runs --delete-source cleaned copy-only run");
    assert.equal(
      JSON.parse(readFileSync(runJournalPath(stateDir, "delegated-runner", runId2), "utf8")).state,
      "cleaned",
    );
  });

  it("bounds durability fsyncs to the operation root, preserves retry ancestor syncs, and isolates callback fixtures from outer PI_DELEGATED_RUN env", async () => {
    const root = makeTmp();
    // 1a. Retry durability & multi-level best-effort walk above stopAt:
    // When nested directories already exist before a retry (as after a prior crash), mkdirDurable and
    // writeJsonAtomic with syncRoot strictly sync every ancestor through syncRoot AND continue best-effort
    // across multiple higher accessible ancestors (e.g. ~/.local/state -> ~/.local -> ~) until a mount or
    // permission boundary, while non-permission errors and errors inside syncRoot still throw.
    const retryGrandparent = join(root, "retry-grandparent");
    const retryParent = join(retryGrandparent, "retry-parent");
    const retryRoot = join(retryParent, "op-root");
    const retryNested = join(retryRoot, "a", "b");
    mkdirSync(retryNested, { recursive: true, mode: 0o755 });
    const realRoot = fs.realpathSync(root);
    const realRetryGrandparent = fs.realpathSync(retryGrandparent);
    const realRetryParent = fs.realpathSync(retryParent);
    const realRetryRoot = fs.realpathSync(retryRoot);
    const realRetryA = fs.realpathSync(join(retryRoot, "a"));
    const realRetryB = fs.realpathSync(retryNested);

    const origOpenSync = fs.openSync;
    const origLstatSync = fs.lstatSync;
    const realRootParent = dirname(realRoot);
    const realRootDev = origLstatSync(realRoot).dev;
    const realRootDevBig = origLstatSync(realRoot, { bigint: true }).dev;
    /** @type {string[]} */
    const openedReadDirs = [];
    /** @type {string | null} */
    let failWithEio = null;
    fs.openSync = /** @type {typeof fs.openSync} */ (
      (/** @type {any} */ p, /** @type {any} */ flags, ...rest) => {
        if (flags === "r" && typeof p === "string") {
          if (failWithEio !== null && p === failWithEio) {
            throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
          }
          openedReadDirs.push(p);
        }
        return origOpenSync(p, flags, ...rest);
      }
    );
    /** @type {any} */ (fs).lstatSync = (/** @type {any} */ p, /** @type {any} */ opts) => {
      const st = origLstatSync(p, opts);
      if (st && typeof p === "string" && p === realRootParent) {
        const fakeDev = opts?.bigint ? realRootDevBig + 1n : realRootDev + 1;
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: fakeDev });
      }
      return st;
    };
    syncBuiltinESMExports();
    try {
      const expectedFullChain = [
        realRetryB,
        realRetryA,
        realRetryRoot,
        realRetryParent,
        realRetryGrandparent,
        realRoot,
      ];
      resetSyncedDirCache();
      mkdirDurable(retryNested, 0o755, retryRoot);
      assert.deepEqual(openedReadDirs, expectedFullChain);

      resetSyncedDirCache();
      openedReadDirs.length = 0;
      writeJsonAtomic(join(retryNested, "retry.json"), { ok: true }, { syncRoot: retryRoot });
      for (const expectedDir of expectedFullChain) {
        assert.ok(openedReadDirs.includes(expectedDir), `expected ${expectedDir} to be fsynced`);
      }

      // Non-permission errors (e.g. EIO) above stopAt are never swallowed.
      resetSyncedDirCache();
      failWithEio = realRetryGrandparent;
      assert.throws(() => fsyncDirAncestors(retryNested, retryRoot), { code: "EIO" });
      failWithEio = null;

      // Without stopAt, mkdirDurable restores full strict ancestor syncing up to the filesystem mount boundary.
      resetSyncedDirCache();
      openedReadDirs.length = 0;
      mkdirDurable(retryNested, 0o755);
      assert.deepEqual(openedReadDirs, expectedFullChain);
    } finally {
      fs.openSync = origOpenSync;
      /** @type {any} */ (fs).lstatSync = origLstatSync;
      syncBuiltinESMExports();
    }

    // 1b. Multi-level accessible parents under an execute-only (0o111) outer directory:
    // Every accessible ancestor above opRoot is synced, then the walk stops cleanly at the 0o111 boundary.
    // By contrast, an unreadable directory strictly inside opRoot still throws EACCES.
    const sealedOuter = join(root, "unreadable-outer");
    const accessibleMid = join(sealedOuter, "mid");
    const opRoot = join(accessibleMid, "op-root");
    const nested = join(opRoot, "a", "b");
    mkdirSync(opRoot, { recursive: true, mode: 0o755 });
    const realAccessibleMid = fs.realpathSync(accessibleMid);
    const realOpRoot = fs.realpathSync(opRoot);
    chmodSync(sealedOuter, 0o111);
    try {
      const syncedBelowSealed = /** @type {string[]} */ ([]);
      fs.openSync = /** @type {typeof fs.openSync} */ (
        (/** @type {any} */ p, /** @type {any} */ flags, ...rest) => {
          const fd = origOpenSync(p, flags, ...rest);
          if (flags === "r" && typeof p === "string") syncedBelowSealed.push(p);
          return fd;
        }
      );
      syncBuiltinESMExports();
      try {
        mkdirDurable(nested, 0o755, opRoot);
        assert.deepEqual(syncedBelowSealed, [
          fs.realpathSync(nested),
          fs.realpathSync(join(opRoot, "a")),
          realOpRoot,
          realAccessibleMid,
        ]);
      } finally {
        fs.openSync = origOpenSync;
        syncBuiltinESMExports();
      }
      fsyncDirAncestors(nested, opRoot);
      writeJsonAtomic(join(nested, "ok.json"), { ok: true }, { syncRoot: opRoot });
      assert.equal(existsSync(join(nested, "ok.json")), true);

      chmodSync(join(opRoot, "a"), 0o111);
      try {
        assert.throws(() => fsyncDirAncestors(nested, opRoot), { code: "EACCES" });
      } finally {
        chmodSync(join(opRoot, "a"), 0o755);
      }
    } finally {
      chmodSync(sealedOuter, 0o755);
    }

    // 2. Callback fixtures with explicit isolated env ignore outer process.env PI_DELEGATED_RUN_* variables,
    // while omitting env still reads live process.env as required by real callbacks.
    const { settings, repoDir, recoveryRoot } = setupEnv(join(root, "env-case"));
    await projectNew(settings, { slug: "alpha", key: "alp", purpose: "Alpha" });
    const runRoot = join(root, "env-runs");
    const runDir = createSampleRun(runRoot, { id: "envrun01", producer: "delegated-runner", cwd: repoDir });
    writeFileSync(
      join(recoveryRoot, "envrun01.claim.9999"),
      JSON.stringify({ id: "envrun01", path: runDir, origin: { cwd: repoDir } }),
    );
    const savedId = process.env.PI_DELEGATED_RUN_ID;
    const savedFolder = process.env.PI_DELEGATED_RUN_FOLDER;
    process.env.PI_DELEGATED_RUN_ID = "unrelated-outer-run";
    process.env.PI_DELEGATED_RUN_FOLDER = join(root, "unrelated-outer-folder");
    try {
      // Omitting env picks up live process.env and rejects the mismatch (exit 2).
      await assert.rejects(
        () =>
          fileRunOrigin(settings, {
            runFolder: runDir,
            mode: "callback",
            commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
            verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
          }),
        { code: "run_invalid_invocation", exitCode: 2 },
      );
      // Passing explicit isolated env: {} succeeds cleanly even while outer PI_DELEGATED_RUN_* vars are set.
      const res = await fileRunOrigin(settings, {
        runFolder: runDir,
        mode: "callback",
        env: {},
        commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
        verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
      });
      assert.equal(res.status, "cleaned");
      assert.equal(res.bucketType, "assigned");
    } finally {
      if (savedId === undefined) delete process.env.PI_DELEGATED_RUN_ID;
      else process.env.PI_DELEGATED_RUN_ID = savedId;
      if (savedFolder === undefined) delete process.env.PI_DELEGATED_RUN_FOLDER;
      else process.env.PI_DELEGATED_RUN_FOLDER = savedFolder;
    }
  });
});
