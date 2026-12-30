import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { mainProject } from "../../lib/cli.mjs";
import {
  ANSWER_HEADING,
  DECISION_FILING_SCHEMA,
  fileDecisionCanonical,
  INTERPRETATION_HEADING,
} from "../../lib/decisions.mjs";
import { newOpId, readJsonl, sha256 } from "../../lib/io.mjs";
import { listOps, readOpIntent, recoverOps, writeOpIntent, writeOpPayload } from "../../lib/ops.mjs";
import { dispatchRpcOp, identifyCanonicalRequest, RPC_SCHEMA, runRpcServer } from "../../lib/rpc.mjs";
import { extractFiledRun, MANIFEST_FILENAME, verifyCommittedRunTree } from "../../lib/run-verify.mjs";
import {
  commitRunLocalCanonical,
  DELEGATED_RUN_SCHEMA,
  fileRunOrigin,
  rebuildProjectRunIndex,
  reconcileRuns,
  recoverRunsOrigin,
  runJournalPath,
  verifyRunCanonical,
} from "../../lib/runs.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectArchive, projectCheck, projectNew, unassignedList } from "../../lib/tickets.mjs";
import { unassignedAssign } from "../../lib/unassigned.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTmp() {
  return tempDir("projects-unassigned-assign-");
}

function setupEnv() {
  const root = makeTmp();
  const vaultRoot = join(root, "vault-sys");
  const stateDir = join(root, "state");
  const configPath = join(root, "settings.json");
  mkdirSync(vaultRoot, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      vaults: {
        sys: {
          root: vaultRoot,
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
      folderMap: [],
    }),
  );
  const settings = loadSettings({ configPath, stateDir });
  return { root, vaultRoot, stateDir, configPath, settings };
}

/**
 * @param {string} parentDir
 * @param {string} id
 * @param {string} [producer]
 */
function makeRunFolder(parentDir, id, producer = "worker-alpha") {
  const runDir = join(parentDir, `2026-06-01T12-00-00Z-${id}`);
  mkdirSync(join(runDir, "sub"), { recursive: true });
  writeFileSync(
    join(runDir, "run.json"),
    JSON.stringify({
      schema: DELEGATED_RUN_SCHEMA,
      id,
      producer,
      state: "succeeded",
      started_at: "2026-06-01T12:00:00Z",
      ended_at: "2026-06-01T12:01:00Z",
    }),
  );
  writeFileSync(join(runDir, "result.md"), "# Result\nAll clear.\n", { mode: 0o644 });
  writeFileSync(join(runDir, "UPPER_Case.txt"), "needs escaping\n", { mode: 0o644 });
  symlinkSync("result.md", join(runDir, "latest.md"));
  return runDir;
}

/**
 * @param {string} id
 * @param {string | null} [project]
 * @param {"write" | "interpret"} [op]
 * @param {string} [extra]
 */
function makeDecisionEnvelope(id, project = null, op = "write", extra = "") {
  const baseMd = [
    "---",
    'schema: "pi-decisions.record.v1"',
    `decision_id: "${id}"`,
    'date: "2026-06-01"',
    `project: ${project ? JSON.stringify(project) : "null"}`,
    "vault: null",
    "---",
    "",
    "# Pick an option",
    "",
    "## Question",
    "",
    "> Choose one.",
    "",
    ANSWER_HEADING,
    "",
    "> Option A",
    "",
    "Note: recorded verbatim.",
    extra ? `\n${INTERPRETATION_HEADING}\n\n${extra}` : "",
    "",
  ].join("\n");
  const bytes = Buffer.byteLength(baseMd, "utf8");
  return {
    schema: DECISION_FILING_SCHEMA,
    op,
    id,
    fileName: `2026-06-01-pick-an-option-${id}.md`,
    markdown: baseMd,
    bytes,
    sha256: sha256(baseMd),
    front: { project, vault: null, work: null },
  };
}

describe("project unassigned assign (runs, decisions, journal/pin sync, RPC, recovery)", () => {
  it("promotes a real unassigned run into a project, updates its origin journal, and empties the inbox", async () => {
    const { root, stateDir, configPath, settings } = setupEnv();
    const proj = await projectNew(settings, { slug: "demo-app", key: "dem", purpose: "Demo project" });

    // File a run from an unmapped origin so it lands in unassigned/unknown/runs with an origin journal.
    const srcRoot = join(root, "run-sources");
    const runId = "run001aabbcc";
    const runDir = makeRunFolder(srcRoot, runId, "worker-alpha");
    const filed = await fileRunOrigin(settings, {
      runFolder: runDir,
      mode: "callback",
      env: {},
      originCwd: join(root, "unmapped-cwd"),
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    assert.equal(filed.bucketType, "unassigned");
    assert.equal(filed.unassignedBucket, "unknown");
    assert.equal(existsSync(runDir), false, "source run was cleaned after verified unassigned commit");

    // Verify unassigned inbox lists the run and origin journal points to unassigned.
    assert.equal(unassignedList(settings).items.length, 1);
    const jPath = runJournalPath(stateDir, "worker-alpha", runId);
    const beforeJournal = JSON.parse(readFileSync(jPath, "utf8"));
    assert.equal(beforeJournal.bucketType, "unassigned");
    assert.equal(beforeJournal.destDir, filed.destDir);

    // Promote via CLI (project unassigned assign) with explicit --op-id and --json.
    const opId = newOpId();
    const origWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = (/** @type {any} */ chunk) => {
      captured += String(chunk);
      return true;
    };
    let exitCode;
    try {
      exitCode = await mainProject([
        "unassigned",
        "assign",
        runId,
        "--project",
        "demo-app",
        "--op-id",
        opId,
        "--config",
        configPath,
        "--state-dir",
        stateDir,
        "--json",
      ]);
    } finally {
      process.stdout.write = origWrite;
    }
    assert.equal(exitCode, 0);
    const assigned = JSON.parse(captured);
    assert.equal(assigned.kind, "run");
    assert.equal(assigned.id, runId);
    assert.equal(assigned.vault, "sys");
    assert.equal(assigned.project, "demo-app");
    assert.equal(assigned.journalUpdated, true);
    assert.equal(existsSync(assigned.destPath), true);
    assert.equal(existsSync(String(filed.destDir)), false, "old unassigned run directory removed");

    // Verify promoted run passes strict assigned-mode tree verification, extraction, and rebuild-run-index.
    const tree = verifyCommittedRunTree(assigned.destPath, {
      bucketType: "assigned",
      expectedProducer: "worker-alpha",
      expectedId: runId,
      expectedManifestSha256: assigned.manifestSha256,
    });
    assert.equal(tree.ok, true);

    const extractedDir = join(root, "extracted");
    const extracted = extractFiledRun(assigned.destPath, extractedDir);
    assert.equal(extracted.files, 3);
    assert.equal(extracted.symlinks, 1);
    assert.equal(readFileSync(join(extractedDir, "UPPER_Case.txt"), "utf8"), "needs escaping\n");

    const workRunsRows = readJsonl(join(proj.dir, "work", "runs-index.jsonl"));
    assert.equal(workRunsRows.length, 1);
    assert.equal(workRunsRows[0]?.id, runId);
    assert.equal(workRunsRows[0]?.stored_dir, assigned.destPath);

    const rebuilt = await rebuildProjectRunIndex(settings, "demo-app");
    assert.equal(rebuilt.count, 1);

    // Inbox is now empty and project check has zero errors and zero unassigned items.
    assert.equal(unassignedList(settings).items.length, 0);
    const check = projectCheck(settings);
    assert.equal(check.ok, true);
    assert.equal(check.stats.unassignedItems, 0);

    // Origin journal followed the run into demo-app and canonical verify accepts the updated journal!
    const afterJournal = JSON.parse(readFileSync(jPath, "utf8"));
    assert.equal(afterJournal.bucketType, "assigned");
    assert.equal(afterJournal.vault, "sys");
    assert.equal(afterJournal.projectSlug, "demo-app");
    assert.equal(afterJournal.destDir, assigned.destPath);
    assert.equal(afterJournal.runsIndexPath, assigned.runsIndexPath);
    assert.equal(afterJournal.unassignedIndexPath, null);
    assert.equal(afterJournal.unassignedBucket, null);

    const verifyAfter = await verifyRunCanonical(settings, {
      opId: afterJournal.opId,
      bucketType: "assigned",
      destDir: afterJournal.destDir,
      runsIndexPath: afterJournal.runsIndexPath,
      unassignedIndexPath: null,
      producer: "worker-alpha",
      id: runId,
      manifestSha256: afterJournal.manifestSha256,
    });
    assert.equal(verifyAfter.ok, true);

    // Remote origin verification using the original unassigned run.file params still verifies the live promoted copy.
    const verifyOriginalParams = await verifyRunCanonical(settings, {
      opId: beforeJournal.opId,
      bucketType: "unassigned",
      destDir: beforeJournal.destDir,
      runsIndexPath: beforeJournal.runsIndexPath,
      unassignedIndexPath: beforeJournal.unassignedIndexPath,
      producer: "worker-alpha",
      id: runId,
      manifestSha256: beforeJournal.manifestSha256,
    });
    assert.equal(verifyOriginalParams.ok, true);

    // Idempotent replay with same opId returns identical result; different project with same opId fails exit 4.
    const replay = await unassignedAssign(settings, { id: runId, project: "demo-app" }, { opId });
    assert.deepEqual(replay, assigned);
    await assert.rejects(
      () => unassignedAssign(settings, { id: runId, project: "other-app" }, { opId }),
      (err) => /** @type {any} */ (err).code === "op_id_conflict" && /** @type {any} */ (err).exitCode === 4,
    );
  });

  it("promotes an unassigned decision, updates its pin, and routes subsequent interpretations to the assigned project", async () => {
    const { root, stateDir, settings } = setupEnv();
    const proj = await projectNew(settings, { slug: "policy-app", key: "pol", purpose: "Policy project" });
    const decId = "dec-abcdefabcdef";

    const envWrite = makeDecisionEnvelope(decId, null, "write");
    const filed = await fileDecisionCanonical(settings, {
      envelope: envWrite,
      attestedCwd: join(root, "somewhere-unmapped"),
    });
    assert.equal(filed.bucketType, "unassigned");
    assert.equal(unassignedList(settings).items.length, 1);

    const assigned = await unassignedAssign(settings, { id: decId, project: "policy-app" });
    assert.equal(assigned.kind, "decision");
    assert.equal(assigned.vault, "sys");
    assert.equal(assigned.project, "policy-app");
    assert.equal(existsSync(String(assigned.destPath)), true);
    assert.equal(existsSync(filed.receipt.location), false);
    assert.equal(unassignedList(settings).items.length, 0);

    // Pin points to assigned location in policy-app/decisions/.
    const pin = JSON.parse(readFileSync(join(stateDir, "pins", "decisions", `${decId}.json`), "utf8"));
    assert.equal(pin.bucketType, "assigned");
    assert.equal(pin.projectSlug, "policy-app");
    assert.equal(pin.path, assigned.destPath);

    // Subsequent interpret request with no explicit project follows the updated pin!
    const envInterpret = makeDecisionEnvelope(decId, null, "interpret", "We will implement Option A.");
    const interpreted = await fileDecisionCanonical(settings, {
      envelope: envInterpret,
      attestedCwd: join(root, "somewhere-unmapped"),
    });
    assert.equal(interpreted.bucketType, "assigned");
    assert.equal(interpreted.receipt.location, assigned.destPath);
    assert.ok(readFileSync(String(assigned.destPath), "utf8").includes("We will implement Option A."));
    assert.equal(unassignedList(settings).items.length, 0);
    assert.ok(String(assigned.destPath).startsWith(join(proj.dir, "decisions")));
  });

  it("refuses sealed or archived targets, handles missing/ambiguous IDs, and replays over RPC", async () => {
    const { root, settings } = setupEnv();
    const active = await projectNew(settings, { slug: "active-app", key: "act", purpose: "Active" });
    const sealed = await projectNew(settings, { slug: "sealed-app", key: "sld", purpose: "Sealed" });
    await projectNew(settings, { slug: "old-app", key: "old", purpose: "Archived" });
    await projectArchive(settings, "old-app", { reason: "done" });
    writeFileSync(join(sealed.dir, ".sealed-historical-manifest.json"), JSON.stringify({ files: [] }));

    // File two runs with the same ID under two producers so ID alone is ambiguous.
    const srcRoot = join(root, "ambig-sources");
    const sharedId = "dup999aabbcc";
    const r1 = makeRunFolder(join(srcRoot, "a"), sharedId, "prod-a");
    const r2 = makeRunFolder(join(srcRoot, "b"), sharedId, "prod-b");
    await fileRunOrigin(settings, {
      runFolder: r1,
      mode: "reconcile-copy",
      env: {},
      originCwd: join(root, "unmapped"),
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    await fileRunOrigin(settings, {
      runFolder: r2,
      mode: "reconcile-copy",
      env: {},
      originCwd: join(root, "unmapped"),
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });

    // Sealed and archived targets exit 3.
    await assert.rejects(
      () => unassignedAssign(settings, { id: sharedId, project: "sealed-app", producer: "prod-a" }),
      (err) => /** @type {any} */ (err).code === "project_sealed" && /** @type {any} */ (err).exitCode === 3,
    );
    await assert.rejects(
      () => unassignedAssign(settings, { id: sharedId, project: "old-app", producer: "prod-a" }),
      (err) => /** @type {any} */ (err).code === "project_sealed" && /** @type {any} */ (err).exitCode === 3,
    );

    // Missing ID exits 1; ambiguous ID exits 2.
    await assert.rejects(
      () => unassignedAssign(settings, { id: "no-such-id", project: "active-app" }),
      (err) => /** @type {any} */ (err).code === "unassigned_not_found" && /** @type {any} */ (err).exitCode === 1,
    );
    await assert.rejects(
      () => unassignedAssign(settings, { id: sharedId, project: "active-app" }),
      (err) => /** @type {any} */ (err).code === "unassigned_ambiguous" && /** @type {any} */ (err).exitCode === 2,
    );

    // Disambiguate prod-a via direct RPC dispatch and prod-b via NDJSON runRpcServer stream.
    const reqA = identifyCanonicalRequest("unassigned.assign", {
      id: sharedId,
      project: "active-app",
      vault: "sys",
      bucket: "unknown",
      kind: "run",
      producer: "prod-a",
    });
    const resA = await dispatchRpcOp(settings, "unassigned.assign", reqA);
    assert.equal(resA.producer, "prod-a");
    assert.equal(resA.project, "active-app");

    const reqB = identifyCanonicalRequest("unassigned.assign", {
      id: sharedId,
      project: "active-app",
      vault: "sys",
      bucket: "unknown",
      kind: "run",
      producer: "prod-b",
    });
    const input = new PassThrough();
    const output = new PassThrough();
    let outStr = "";
    output.on("data", (chunk) => {
      outStr += chunk.toString("utf8");
    });
    const serverDone = runRpcServer(settings, input, output);
    input.write(`${JSON.stringify({ schema: RPC_SCHEMA, op: "unassigned.assign", params: reqB })}\n`);
    input.end();
    await serverDone;
    const rpcReply = JSON.parse(outStr.trim());
    assert.equal(rpcReply.ok, true);
    assert.equal(rpcReply.result.producer, "prod-b");
    assert.equal(unassignedList(settings).items.length, 0);
    assert.equal(readJsonl(join(active.dir, "work", "runs-index.jsonl")).length, 2);

    // Sealing active-app afterwards causes committed opId replay to exit 3.
    writeFileSync(join(active.dir, ".sealed-historical-manifest.json"), JSON.stringify({ files: [] }));
    await assert.rejects(
      () => dispatchRpcOp(settings, "unassigned.assign", reqA),
      (err) => /** @type {any} */ (err).code === "project_sealed" && /** @type {any} */ (err).exitCode === 3,
    );
  });

  it("recovers interrupted unassigned.assign intents cleanly via ops.recover", async () => {
    const { root, stateDir, settings } = setupEnv();
    await projectNew(settings, { slug: "rec-app", key: "rec", purpose: "Recovery" });

    // File one run and one decision into unassigned/unknown.
    const runId = "recrun112233";
    const runDir = makeRunFolder(join(root, "rec-src"), runId, "worker-rec");
    await fileRunOrigin(settings, {
      runFolder: runDir,
      mode: "reconcile-copy",
      env: {},
      originCwd: join(root, "unmapped"),
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    const decId = "dec-aabbccddeeff";
    await fileDecisionCanonical(settings, {
      envelope: makeDecisionEnvelope(decId, null, "write"),
      attestedCwd: join(root, "unmapped"),
    });

    // Perform normal assigns to capture valid intents, then simulate an interrupted run at cleaning_source.
    const runOpId = newOpId();
    const assignedRun = await unassignedAssign(settings, { id: runId, project: "rec-app" }, { opId: runOpId });
    const runIntent = readOpIntent(stateDir, runOpId);
    assert.ok(runIntent);
    // Reset intent back to pending cleaning_source and verify recoverOps finishes cleanly (idempotent).
    writeOpIntent(stateDir, { ...runIntent, status: "pending", phase: "cleaning_source" });
    const decOpId = newOpId();
    await unassignedAssign(settings, { id: decId, project: "rec-app" }, { opId: decOpId });
    const decIntent = readOpIntent(stateDir, decOpId);
    assert.ok(decIntent);
    writeOpIntent(stateDir, { ...decIntent, status: "pending", phase: "publishing" });

    const rec = await recoverOps(settings);
    assert.equal(rec.failed.length, 0);
    assert.equal(rec.recovered.length, 2);
    assert.equal(readOpIntent(stateDir, runOpId)?.status, "committed");
    assert.equal(readOpIntent(stateDir, decOpId)?.status, "committed");
    assert.equal(existsSync(String(assignedRun.destPath)), true);
    assert.equal(listOps(stateDir, { status: "pending" }).length, 0);
  });

  it("protects interpretations during interrupted decision moves, skips unlocked journal sync on recovery, follows promoted runs on replay, rejects manifested journals, and cleans deterministic staging", async () => {
    const { root, stateDir, settings } = setupEnv();
    const proj = await projectNew(settings, { slug: "safe-app", key: "saf", purpose: "Safety" });

    // 1. Pending decision assign + concurrent interpret finishes the move first and preserves the interpretation.
    const decId1 = "dec-fedcbafedcba";
    const env1 = makeDecisionEnvelope(decId1, null, "write");
    const filed1 = await fileDecisionCanonical(settings, {
      envelope: env1,
      attestedCwd: join(root, "unmapped"),
    });
    const opId1 = newOpId();
    const destPath1 = join(proj.dir, "decisions", env1.fileName);
    const { realpathSync, statSync } = await import("node:fs");
    const realStateDir = realpathSync(stateDir);
    const pinFile1 = join(realStateDir, "pins", "decisions", `${decId1}.json`);
    writeOpPayload(stateDir, opId1, env1.markdown);
    const projStat = statSync(proj.dir);
    writeOpIntent(stateDir, {
      schema: "projects.op.v1",
      opId: opId1,
      op: "unassigned.assign",
      payloadDigest: sha256("test-assign-1"),
      status: "pending",
      phase: "publishing",
      itemKind: "decision",
      producer: "pi-decisions",
      itemId: decId1,
      bucket: "unknown",
      sourcePath: filed1.receipt.location,
      sourceUnassignedIndexPath: join(settings.unassignedRoot, "unknown", "unassigned-index.jsonl"),
      contentSha256: env1.sha256,
      bytes: env1.bytes,
      vault: "sys",
      projectSlug: "safe-app",
      projectDir: proj.dir,
      projectDirIdentity: { dev: projStat.dev, ino: projStat.ino },
      destPath: destPath1,
      pinFile: pinFile1,
      pin: {
        id: decId1,
        bucketType: "assigned",
        vault: "sys",
        projectSlug: "safe-app",
        unassignedBucket: null,
        path: destPath1,
        updatedAt: "2026-06-01T12:00:00Z",
      },
      createdAt: "2026-06-01T12:00:00Z",
    });

    const interp1 = makeDecisionEnvelope(decId1, null, "interpret", "Kept safely after pending assign.");
    const resInterp = await fileDecisionCanonical(settings, {
      envelope: interp1,
      attestedCwd: join(root, "unmapped"),
    });
    assert.equal(resInterp.bucketType, "assigned");
    assert.equal(resInterp.receipt.location, destPath1);
    assert.ok(readFileSync(destPath1, "utf8").includes("Kept safely after pending assign."));
    assert.equal(existsSync(filed1.receipt.location), false);
    assert.equal(readOpIntent(stateDir, opId1)?.status, "committed");

    // 2. If the inbox decision file drifted before recovery, recoverOps refuses with target_conflict and keeps the inbox file intact.
    const decId2 = "dec-abababababab";
    const env2 = makeDecisionEnvelope(decId2, null, "write");
    const filed2 = await fileDecisionCanonical(settings, {
      envelope: env2,
      attestedCwd: join(root, "unmapped"),
    });
    const opId2 = newOpId();
    const destPath2 = join(proj.dir, "decisions", env2.fileName);
    const pinFile2 = join(realStateDir, "pins", "decisions", `${decId2}.json`);
    writeOpPayload(stateDir, opId2, env2.markdown);
    writeOpIntent(stateDir, {
      schema: "projects.op.v1",
      opId: opId2,
      op: "unassigned.assign",
      payloadDigest: sha256("test-assign-2"),
      status: "pending",
      phase: "publishing",
      itemKind: "decision",
      producer: "pi-decisions",
      itemId: decId2,
      bucket: "unknown",
      sourcePath: filed2.receipt.location,
      sourceUnassignedIndexPath: join(settings.unassignedRoot, "unknown", "unassigned-index.jsonl"),
      contentSha256: env2.sha256,
      bytes: env2.bytes,
      vault: "sys",
      projectSlug: "safe-app",
      projectDir: proj.dir,
      projectDirIdentity: { dev: projStat.dev, ino: projStat.ino },
      destPath: destPath2,
      pinFile: pinFile2,
      pin: {
        id: decId2,
        bucketType: "assigned",
        vault: "sys",
        projectSlug: "safe-app",
        unassignedBucket: null,
        path: destPath2,
        updatedAt: "2026-06-01T12:00:00Z",
      },
      createdAt: "2026-06-01T12:00:00Z",
    });
    // Simulate drifted inbox file (e.g., appended content).
    writeFileSync(filed2.receipt.location, `${env2.markdown}\nExtra drifted content\n`);
    const recDrift = await recoverOps(settings, { opId: opId2 });
    assert.equal(recDrift.failed.length, 1);
    assert.equal(existsSync(filed2.receipt.location), true);
    assert.ok(readFileSync(filed2.receipt.location, "utf8").includes("Extra drifted content"));
    const pin2After = JSON.parse(readFileSync(pinFile2, "utf8"));
    assert.equal(pin2After.bucketType, "unassigned");

    // 3. Local run journal in "manifested" state blocks unassignedAssign with exit 4.
    const runId3 = "manif001aabb";
    const runDir3 = makeRunFolder(join(root, "manif-src"), runId3, "worker-manif");
    const filed3 = await fileRunOrigin(settings, {
      runFolder: runDir3,
      mode: "reconcile-copy",
      env: {},
      originCwd: join(root, "unmapped"),
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    const jPath3 = runJournalPath(stateDir, "worker-manif", runId3);
    const j3Orig = JSON.parse(readFileSync(jPath3, "utf8"));
    writeFileSync(jPath3, `${JSON.stringify({ ...j3Orig, state: "manifested" }, null, 2)}\n`);
    await assert.rejects(
      () => unassignedAssign(settings, { id: runId3, project: "safe-app" }),
      (err) => /** @type {any} */ (err).code === "unassigned_pending_op" && /** @type {any} */ (err).exitCode === 4,
    );

    // 4. Restore journal to copied_and_indexed; simulate interrupted assign with stale deterministic staging dir.
    // ops.recover commits cleanly with journalUpdated: false (never writing the journal unlocked), cleans the
    // deterministic staging dir, and both live verification and manifested commit replay still follow the promoted copy.
    writeFileSync(jPath3, `${JSON.stringify(j3Orig, null, 2)}\n`);
    const opId3 = newOpId();
    const assigned3 = await unassignedAssign(settings, { id: runId3, project: "safe-app" }, { opId: opId3 });
    const intent3 = readOpIntent(stateDir, opId3);
    assert.ok(intent3);
    // Rewind journal to old unassigned path, plant stale deterministic staging folder, and set intent pending copying.
    writeFileSync(jPath3, `${JSON.stringify(j3Orig, null, 2)}\n`);
    const staleStage = join(stateDir, "staging", `.staging-assign-${opId3}`);
    mkdirSync(staleStage, { recursive: true });
    writeFileSync(join(staleStage, "leftover.txt"), "stale");
    writeOpIntent(stateDir, { ...intent3, status: "pending", phase: "copying" });

    const recRun = await recoverOps(settings, { opId: opId3 });
    assert.equal(recRun.failed.length, 0, "ops.recover commits cleanly without requiring the run lock");
    assert.equal(recRun.recovered.length, 1);
    assert.equal(existsSync(staleStage), false, "deterministic staging dir cleaned during recovery");
    const committedIntent3 = readOpIntent(stateDir, opId3);
    assert.equal(committedIntent3?.status, "committed");
    assert.equal(/** @type {any} */ (committedIntent3?.result)?.journalUpdated, false);
    assert.equal(
      JSON.parse(readFileSync(jPath3, "utf8")).destDir,
      filed3.destDir,
      "journal untouched without run lock",
    );

    // Verify original unassigned run.file params still live-verify the promoted copy.
    const verifyAfterRec = await verifyRunCanonical(settings, {
      opId: j3Orig.opId,
      bucketType: j3Orig.bucketType,
      destDir: j3Orig.destDir,
      runsIndexPath: j3Orig.runsIndexPath,
      unassignedIndexPath: j3Orig.unassignedIndexPath,
      producer: "worker-manif",
      id: runId3,
      manifestSha256: j3Orig.manifestSha256,
    });
    assert.equal(verifyAfterRec.ok, true);

    // 5. Simulate a remote origin whose journal was stuck in "manifested" when the run was promoted:
    // replaying commitRunLocalCanonical with the original opId and routing params verifies and returns the promoted copy.
    const manifestBytes3 = readFileSync(join(String(assigned3.destPath), MANIFEST_FILENAME));
    const manifest3 = JSON.parse(manifestBytes3.toString("utf8"));
    const replayManifested = /** @type {any} */ (
      await commitRunLocalCanonical(settings, {
        opId: j3Orig.opId,
        sourcePath: runDir3,
        manifest: manifest3,
        manifestBytes: manifestBytes3,
        manifestSha256: j3Orig.manifestSha256,
        producer: "worker-manif",
        id: runId3,
        state: j3Orig.routingRequest.state,
        startedAt: j3Orig.routingRequest.startedAt,
        endedAt: j3Orig.routingRequest.endedAt,
        explicitVault: j3Orig.routingRequest.explicitVault,
        explicitProject: j3Orig.routingRequest.explicitProject,
        attestedCwd: j3Orig.routingRequest.attestedCwd,
        attestedSession: j3Orig.routingRequest.attestedSession,
        attestedCwdGitRoot: j3Orig.routingRequest.attestedCwdGitRoot,
        attestedSessionGitRoot: j3Orig.routingRequest.attestedSessionGitRoot,
        originFolderMap: j3Orig.routingRequest.originFolderMap,
      })
    );
    assert.equal(replayManifested.status, "committed_and_indexed");
    assert.equal(replayManifested.bucketType, "assigned");
    assert.equal(replayManifested.destDir, assigned3.destPath);
    assert.equal(replayManifested.reason, "unassigned-assign");

    // 6. reconcile-runs (copy-only) and recover-runs sync stale origin journal routing fields
    // from live verifyCanonical and report the promoted destination instead of the deleted inbox path.
    writeFileSync(jPath3, `${JSON.stringify(j3Orig, null, 2)}\n`);
    const recCopy = await reconcileRuns(settings, {
      sourceDir: join(root, "manif-src"),
      dryRun: false,
      deleteSource: false,
      originCwd: join(root, "unmapped"),
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    assert.equal(recCopy.failed.length, 0);
    assert.equal(recCopy.filed.length, 1);
    assert.equal(recCopy.filed[0]?.bucketType, "assigned");
    assert.equal(recCopy.filed[0]?.destDir, assigned3.destPath);
    assert.equal(recCopy.filed[0]?.reason, "unassigned-assign");
    const j3Synced = JSON.parse(readFileSync(jPath3, "utf8"));
    assert.equal(j3Synced.bucketType, "assigned");
    assert.equal(j3Synced.destDir, assigned3.destPath);

    // Rewind journal to stale delete-authorized committed_and_indexed pointing at deleted inbox,
    // then run recoverRunsOrigin: cleanup succeeds AND reports the promoted destination.
    writeFileSync(
      jPath3,
      `${JSON.stringify({ ...j3Orig, state: "committed_and_indexed", deleteAuthorized: true }, null, 2)}\n`,
    );
    const recOrig = await recoverRunsOrigin(settings, {
      commitFn: (req) => commitRunLocalCanonical(settings, req),
      verifyFn: (req) => verifyRunCanonical(settings, /** @type {any} */ (req)),
    });
    assert.equal(recOrig.failed.length, 0);
    assert.equal(recOrig.recovered.length, 1);
    assert.equal(recOrig.recovered[0]?.destDir, assigned3.destPath);
    assert.equal(recOrig.recovered[0]?.state, "cleaned");
    const j3Cleaned = JSON.parse(readFileSync(jPath3, "utf8"));
    assert.equal(j3Cleaned.bucketType, "assigned");
    assert.equal(j3Cleaned.destDir, assigned3.destPath);
    assert.equal(existsSync(runDir3), false);
  });
});
