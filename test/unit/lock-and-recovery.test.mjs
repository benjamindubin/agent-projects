import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, {
  cpSync,
  existsSync,
  fstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { payloadDigest, readJsonl, sha256, statIdentity, writeFileAtomic } from "../../lib/io.mjs";
import { withLock } from "../../lib/lock.mjs";
import {
  OP_INTENT_SCHEMA,
  opPayloadPath,
  readOpIntent,
  recoverOps,
  writeOpIntent,
  writeOpPayload,
} from "../../lib/ops.mjs";
import { UNASSIGNED_INDEX_SCHEMA } from "../../lib/routing.mjs";
import { buildRunManifest, MANIFEST_FILENAME, RUN_INDEX_SCHEMA } from "../../lib/run-verify.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectArchive, projectNew, ticketClose, ticketNew } from "../../lib/tickets.mjs";
import { testSignal } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
function makeTmp() {
  return tempDir("projects-lock-test-");
}

describe("OS-released SQLite locks, lock order, and durable intent recovery", () => {
  it("removes only its own temp file after a failed atomic publication", (t) => {
    for (const publishFirst of [false, true]) {
      const root = makeTmp();
      const target = join(root, "record.md");
      const foreign = join(root, ".tmp-unrelated");
      writeFileSync(target, "original");
      writeFileSync(foreign, "unrelated");
      const original = fs.renameSync;
      const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
        if (publishFirst) original(from, to);
        throw new Error("interrupted atomic rename");
      });
      syncBuiltinESMExports();
      try {
        assert.throws(
          () => writeFileAtomic(target, "replacement", { syncRoot: dirname(target) }),
          /interrupted atomic rename/,
        );
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      assert.deepEqual(readdirSync(root).sort(), [".tmp-unrelated", "record.md"]);
      assert.equal(readFileSync(foreign, "utf8"), "unrelated");
      assert.equal(readFileSync(target, "utf8"), publishFirst ? "replacement" : "original");
    }
  });

  it("releases SQLite lock immediately upon SIGKILL of a child lock holder without unlinking", async () => {
    const root = makeTmp();
    const stateDir = join(root, "state");
    const lockModule = join(REPO_ROOT, "lib", "lock.mjs");

    const childScript = `
      import { withLock } from ${JSON.stringify(lockModule)};
      await withLock(${JSON.stringify(stateDir)}, "vault", "vault-write", () => new Promise(() => {
        process.stdout.write("LOCKED\\n");
        setInterval(() => {}, 10000);
      }));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
      signal: testSignal(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolvePromise, rejectPromise) => {
      child.stdout.on("data", (d) => {
        if (String(d).includes("LOCKED")) resolvePromise(undefined);
      });
      child.on("exit", (code) => rejectPromise(new Error(`Child exited early: ${code}`)));
    });

    // While the child holds the lock, another holder waits.
    let entered = false;
    const waiting = withLock(stateDir, "vault", "vault-write", () => {
      entered = true;
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    assert.equal(entered, false);

    // SIGKILL child — OS kernel releases SQLite lock immediately!
    child.kill("SIGKILL");
    await new Promise((resolvePromise) => child.once("exit", resolvePromise));

    await waiting;
    assert.equal(entered, true, "lock acquired after SIGKILL");
  });

  it("enforces strict universal lock order (1 run -> 2 vault -> 3 decision -> 4 index) including equal-rank rejection", async () => {
    const root = makeTmp();
    const stateDir = join(root, "state");
    await withLock(stateDir, "vault", "vault-write", async () => {
      await assert.rejects(() => withLock(stateDir, "run", "run-p-1", async () => {}), /Lock order violation/);
      await assert.rejects(() => withLock(stateDir, "vault", "vault-write-2", async () => {}), /Lock order violation/);
      await withLock(stateDir, "decision", "dec-aaaaaaaaaaaa", async () => {
        await assert.rejects(
          () => withLock(stateDir, "decision", "dec-bbbbbbbbbbbb", async () => {}),
          /Lock order violation/,
        );
        await withLock(stateDir, "index", "idx-1", async () => {
          await assert.rejects(() => withLock(stateDir, "index", "idx-2", async () => {}), /Lock order violation/);
        });
      });
    });
  });

  it("does not treat independent asynchronous lock chains as nested", async () => {
    const stateDir = join(makeTmp(), "state");
    let start = () => {};
    let finish = () => {};
    const started = new Promise((resolve) => {
      start = () => resolve(undefined);
    });
    const finished = new Promise((resolve) => {
      finish = () => resolve(undefined);
    });
    const first = withLock(stateDir, "index", "first", async () => {
      start();
      await finished;
    });
    try {
      await started;
      assert.equal(await withLock(stateDir, "vault", "vault-write", () => "independent"), "independent");
    } finally {
      finish();
      await first;
    }
  });

  it("reserves pending ticket IDs, recovers ticket.new from durable payload, and rejects op_id conflicts (exit 4)", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "main",
        recordsVault: "main",
        vaults: {
          main: {
            root: join(root, "vault"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const demo = await projectNew(settings, { slug: "demo", key: "dm" });

    // Simulate a crashed ticket.new intent for dm-1 BEFORE targetPath was published!
    const op1 = "11111111-1111-4111-8111-111111111111";
    const target1 = join(root, "vault", "projects", "demo", "tickets", "build", "dm-1-crashed.md");
    const content1 =
      "---\nschema: projects.ticket.v1\nid: dm-1\nproject: demo\nstatus: open\ntitle: Crashed\n---\n# dm-1\n";
    const { payloadFile, contentSha256 } = writeOpPayload(stateDir, op1, content1);
    writeOpIntent(stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: op1,
      op: "ticket.new",
      payloadDigest: payloadDigest({ test: 1 }),
      status: "pending",
      vault: "main",
      projectSlug: "demo",
      projectDir: demo.dir,
      projectDirIdentity: statIdentity(demo.dir),
      ticketId: "dm-1",
      targetPath: target1,
      contentSha256,
      payloadFile,
      createdAt: "2026-01-01T00:00:00Z",
      result: { id: "dm-1", path: target1 },
    });

    // A concurrent writer MUST NOT allocate dm-1 — it must skip to dm-2!
    const t2 = await ticketNew(settings, "demo", {
      title: "Second ticket",
      opId: "22222222-2222-4222-8222-222222222222",
    });
    assert.equal(t2.id, "dm-2");

    // Reusing opId 2222... with a DIFFERENT payload MUST fail closed exit 4.
    await assert.rejects(
      () => ticketNew(settings, "demo", { title: "Different title", opId: "22222222-2222-4222-8222-222222222222" }),
      (err) => /** @type {any} */ (err).code === "op_id_conflict" && /** @type {any} */ (err).exitCode === 4,
    );

    const savedDemo = join(root, "original-demo");
    renameSync(demo.dir, savedDemo);
    cpSync(savedDemo, demo.dir, { recursive: true });
    const replacement = await recoverOps(settings);
    assert.equal(replacement.failed.length, 1);
    assert.equal(existsSync(target1), false);
    rmSync(demo.dir, { recursive: true });
    renameSync(savedDemo, demo.dir);

    // Now run recoverOps -> publishes dm-1 from durable .payload and marks committed!
    const rec = await recoverOps(settings);
    assert.equal(rec.recovered.length, 1);
    assert.equal(rec.failed.length, 0);
    assert.equal(existsSync(target1), true);
    assert.equal(sha256(readFileSync(target1)), contentSha256);
    assert.equal(existsSync(payloadFile), false, "payload removed after commit");
  });

  it("recovers interrupted unassigned run.file intent repairing BOTH runs-index.jsonl and unassigned-index.jsonl", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    const unassignedRoot = join(stateDir, "unassigned");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "main",
        recordsVault: "main",
        unassignedRoot,
        vaults: {
          main: {
            root: join(root, "vault"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir });

    // Create an already-renamed unassigned run directory whose process died before updating indexes.
    const srcRun = join(root, "src-run");
    mkdirSync(srcRun, { recursive: true });
    writeFileSync(
      join(srcRun, "run.json"),
      JSON.stringify({ schema: "delegated-run.v1", id: "r99", producer: "delegated-runner", state: "succeeded" }),
    );
    const { manifest, manifestBytes, manifestSha256 } = buildRunManifest(srcRun, {
      producer: "delegated-runner",
      id: "r99",
      originalBasename: "2026-01-01t00-00-00z-r99",
      normalizedDirName: "2026-01-01t00-00-00z-r99",
    });

    const destDir = join(unassignedRoot, "unknown", "runs", "2026-01-01t00-00-00z-r99");
    mkdirSync(destDir, { recursive: true });
    writeFileAtomic(join(destDir, "run.json"), readFileSync(join(srcRun, "run.json")), {
      mode: 0o600,
      syncRoot: unassignedRoot,
    });
    writeFileAtomic(join(destDir, MANIFEST_FILENAME), manifestBytes, { mode: 0o600, syncRoot: unassignedRoot });

    const runsIndexPath = join(unassignedRoot, "unknown", "runs", "runs-index.jsonl");
    const unassignedIndexPath = join(unassignedRoot, "unknown", "unassigned-index.jsonl");
    const opId = "33333333-3333-4333-8333-333333333333";
    writeOpIntent(stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId,
      op: "run.file",
      payloadDigest: payloadDigest({ op: "run.file", producer: "delegated-runner", id: "r99", manifestSha256 }),
      status: "pending",
      phase: "indexing",
      bucketType: "unassigned",
      unassignedBucket: "unknown",
      reason: "unattested-origin",
      stagingDir: join(unassignedRoot, "unknown", "runs", ".staging-old"),
      destDir,
      runsIndexPath,
      runsIndexEntry: {
        schema: RUN_INDEX_SCHEMA,
        producer: "delegated-runner",
        id: "r99",
        state: "succeeded",
        normalized_dirname: "2026-01-01t00-00-00z-r99",
        stored_dir: destDir,
        manifest_sha256: manifestSha256,
        entries_count: manifest.entries.length,
        started_at: null,
        ended_at: null,
        filed_at: "2026-01-01T00:00:00Z",
      },
      unassignedIndexPath,
      unassignedIndexEntry: {
        schema: UNASSIGNED_INDEX_SCHEMA,
        producer: "delegated-runner",
        id: "r99",
        kind: "run",
        bucket: "unknown",
        reason: "unattested-origin",
        manifest_sha256: manifestSha256,
        original_project: null,
        original_vault: null,
        origin_cwd: null,
        origin_session_folder: null,
        stored_path: destDir,
        filed_at: "2026-01-01T00:00:00Z",
      },
      manifestSha256,
      producer: "delegated-runner",
      id: "r99",
      createdAt: "2026-01-01T00:00:00Z",
    });

    const rec = await recoverOps(settings);
    assert.equal(rec.recovered.length, 1);
    assert.equal(rec.failed.length, 0);
    assert.equal(readJsonl(runsIndexPath).length, 1);
    assert.equal(readJsonl(unassignedIndexPath).length, 1);
    assert.equal(readJsonl(unassignedIndexPath)[0]?.manifest_sha256, manifestSha256);
  });

  it("retries the archived charter directory sync before retiring its operation payload", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const project = await projectNew(settings, { slug: "archive-sync", key: "as" });
    const dir = statIdentity(project.dir);
    const previous = readFileSync(project.charterPath, "utf8");
    const opId = "88888888-8888-4888-8888-888888888888";
    const payload = opPayloadPath(settings.stateDir, opId);
    const originalSync = fs.fsyncSync;
    let injected = 0;
    const patch = t.mock.method(fs, "fsyncSync", (/** @type {number} */ fd) => {
      const st = fstatSync(fd);
      if (st.dev === dir.dev && st.ino === dir.ino) {
        const intent = readOpIntent(settings.stateDir, opId);
        if (
          intent?.phase === "updating_charter" &&
          readFileSync(join(String(intent.archivePath), "PROJECT.md"), "utf8") !== previous
        ) {
          injected += 1;
          throw Object.assign(new Error("simulated EIO after archived charter publication"), { code: "EIO" });
        }
      }
      return originalSync(fd);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => projectArchive(settings, project.slug, { opId }), /simulated EIO/);
      assert.equal(existsSync(payload), true);
      assert.equal((await recoverOps(settings, { opId })).failed.length, 1);
      assert.equal(injected, 2);
      assert.equal(readOpIntent(settings.stateDir, opId)?.status, "pending");
      assert.equal(existsSync(payload), true);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await recoverOps(settings, { opId })).recovered.length, 1);
    assert.equal(readOpIntent(settings.stateDir, opId)?.status, "committed");
    assert.equal(existsSync(payload), false);
  });

  it("retry syncs the published ticket and its parent before unlinking the source", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const project = await projectNew(settings, { slug: "sync-test", key: "sy" });
    const ticket = await ticketNew(settings, project.slug, { title: "Check sync order" });
    const targetPath = join(project.dir, "tickets", "done", basename(ticket.path));
    const targetParent = statIdentity(dirname(targetPath));
    const opId = "99999999-9999-4999-8999-999999999999";
    const originalSync = fs.fsyncSync;
    let injected = 0;
    const patch = t.mock.method(fs, "fsyncSync", (/** @type {number} */ fd) => {
      const st = fstatSync(fd);
      if (st.dev === targetParent.dev && st.ino === targetParent.ino && existsSync(targetPath)) {
        injected += 1;
        throw Object.assign(new Error("simulated EIO after destination publish"), { code: "EIO" });
      }
      return originalSync(fd);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => ticketClose(settings, ticket.id, { opId }), /simulated EIO/);
      assert.equal(existsSync(targetPath), true);
      assert.equal(existsSync(ticket.path), true);
      const pending = await recoverOps(settings, { opId });
      assert.equal(pending.failed.length, 1);
      assert.equal(injected, 2);
      assert.equal(existsSync(ticket.path), true, "retry must not unlink before the destination sync succeeds");
      assert.equal(readOpIntent(settings.stateDir, opId)?.status, "pending");
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await recoverOps(settings, { opId })).recovered.length, 1);
    assert.equal(existsSync(ticket.path), false);
    assert.equal(existsSync(targetPath), true);
  });

  it("handles 12 parallel ticket allocators without duplicate IDs and recovers interrupted ticket.close, project.archive, assigned run.file, and conflict/seal guards", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "main",
        recordsVault: "main",
        vaults: {
          main: {
            root: join(root, "vault"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const proj = await projectNew(settings, { slug: "race-proj", key: "rc" });

    // 1. 12 parallel child processes allocating tickets simultaneously MUST produce 12 distinct IDs rc-1..rc-12!
    const binProject = join(REPO_ROOT, "bin", "project");
    const workers = Array.from({ length: 12 }, (_, idx) => {
      return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(
          binProject,
          ["ticket", "new", "race-proj", "--title", `Parallel task ${idx + 1}`, "--json"],
          {
            env: { ...process.env, PROJECTS_CONFIG: cfgPath, PROJECTS_STATE_DIR: stateDir },
            signal: testSignal(),
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => {
          out += String(d);
        });
        child.stderr.on("data", (d) => {
          err += String(d);
        });
        child.on("exit", (code) => {
          if (code !== 0) rejectPromise(new Error(`Worker ${idx} exited ${code}: ${err}`));
          else resolvePromise(JSON.parse(out));
        });
      });
    });
    const created = /** @type {Array<{ id: string, path: string }>} */ (await Promise.all(workers));
    const ids = new Set(created.map((t) => t.id));
    assert.equal(ids.size, 12, "all 12 parallel ticket allocations produced unique IDs");
    for (let n = 1; n <= 12; n += 1) {
      assert.equal(ids.has(`rc-${n}`), true, `allocated rc-${n}`);
    }
    for (const t of created) {
      assert.equal(existsSync(t.path), true);
    }

    // 2. Interrupted ticket.close intent recovers cleanly, leaving strictly one copy in tickets/done/!
    const tCloseTarget = created[0];
    assert.ok(tCloseTarget);
    const donePath = join(proj.dir, "tickets", "done", `${tCloseTarget.id}-parallel-task-1.md`);
    const beforeClose = readFileSync(tCloseTarget.path, "utf8");
    const closedBody = beforeClose.replace("status: open", "status: done");
    const closeOpId = "44444444-4444-4444-8444-444444444444";
    const closePayload = writeOpPayload(stateDir, closeOpId, closedBody);
    writeOpIntent(stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: closeOpId,
      op: "ticket.close",
      payloadDigest: payloadDigest({ op: "ticket.close", ticketId: tCloseTarget.id }),
      status: "pending",
      vault: "main",
      projectSlug: "race-proj",
      projectDir: proj.dir,
      projectDirIdentity: statIdentity(proj.dir),
      ticketId: tCloseTarget.id,
      srcPath: tCloseTarget.path,
      targetPath: donePath,
      sourceSha256: sha256(beforeClose),
      contentSha256: closePayload.contentSha256,
      payloadFile: closePayload.payloadFile,
      createdAt: "2026-01-01T00:00:00Z",
      result: { id: tCloseTarget.id, status: "done", path: donePath },
    });
    const editedTicket = `${beforeClose}\nAn edit arrived after the close intent.\n`;
    writeFileSync(tCloseTarget.path, editedTicket);
    writeFileSync(donePath, closedBody);
    const conflictClose = await recoverOps(settings);
    assert.equal(conflictClose.failed.length, 1);
    assert.equal(readFileSync(tCloseTarget.path, "utf8"), editedTicket);
    assert.equal(readFileSync(donePath, "utf8"), closedBody);

    writeFileSync(tCloseTarget.path, beforeClose);
    const recClose = await recoverOps(settings);
    assert.equal(recClose.recovered.length, 1);
    assert.equal(recClose.failed.length, 0);
    assert.equal(existsSync(donePath), true);
    assert.equal(existsSync(tCloseTarget.path), false, "source ticket removed after close recovery");

    // 3. Interrupted assigned run.file intent (after rename, before index update) repairs work/runs-index.jsonl!
    const srcAssigned = join(root, "src-assigned");
    mkdirSync(srcAssigned, { recursive: true });
    writeFileSync(
      join(srcAssigned, "run.json"),
      JSON.stringify({ schema: "delegated-run.v1", id: "asg01", producer: "delegated-runner", state: "succeeded" }),
    );
    const builtAsg = buildRunManifest(srcAssigned, {
      producer: "delegated-runner",
      id: "asg01",
      originalBasename: "2026-01-01t01-00-00z-asg01",
      normalizedDirName: "2026-01-01t01-00-00z-asg01",
    });
    const asgDest = join(proj.dir, "work", "2026-01-01t01-00-00z-asg01");
    mkdirSync(asgDest, { recursive: true });
    writeFileAtomic(join(asgDest, "run.json"), readFileSync(join(srcAssigned, "run.json")), { syncRoot: proj.dir });
    writeFileAtomic(join(asgDest, MANIFEST_FILENAME), builtAsg.manifestBytes, { syncRoot: proj.dir });
    const asgIndex = join(proj.dir, "work", "runs-index.jsonl");
    const asgOpId = "55555555-5555-4555-8555-555555555555";
    writeOpIntent(stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: asgOpId,
      op: "run.file",
      payloadDigest: payloadDigest({ op: "run.file", id: "asg01" }),
      status: "pending",
      phase: "indexing",
      bucketType: "assigned",
      vault: "main",
      projectSlug: "race-proj",
      projectDirIdentity: statIdentity(proj.dir),
      destDir: asgDest,
      runsIndexPath: asgIndex,
      runsIndexEntry: {
        schema: RUN_INDEX_SCHEMA,
        producer: "delegated-runner",
        id: "asg01",
        state: "succeeded",
        normalized_dirname: "2026-01-01t01-00-00z-asg01",
        stored_dir: asgDest,
        manifest_sha256: builtAsg.manifestSha256,
        entries_count: builtAsg.manifest.entries.length,
        started_at: null,
        ended_at: null,
        filed_at: "2026-01-01T01:00:00Z",
      },
      unassignedIndexPath: null,
      unassignedIndexEntry: null,
      manifestSha256: builtAsg.manifestSha256,
      producer: "delegated-runner",
      id: "asg01",
      createdAt: "2026-01-01T01:00:00Z",
    });
    const recAsg = await recoverOps(settings);
    assert.equal(recAsg.recovered.length, 1);
    assert.equal(recAsg.failed.length, 0);
    assert.equal(readJsonl(asgIndex).length, 1);

    // 4. Interrupted ticket.new with conflicting existing target refuses overwrite (target_conflict) and keeps existing bytes!
    const conflictTarget = join(proj.dir, "tickets", "build", "rc-99-conflict.md");
    writeFileSync(conflictTarget, "existing independent file\n");
    const confOpId = "66666666-6666-4666-8666-666666666666";
    const confPayload = writeOpPayload(stateDir, confOpId, "different pending payload\n");
    writeOpIntent(stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: confOpId,
      op: "ticket.new",
      payloadDigest: payloadDigest({ conf: 1 }),
      status: "pending",
      vault: "main",
      projectSlug: "race-proj",
      projectDir: proj.dir,
      projectDirIdentity: statIdentity(proj.dir),
      ticketId: "rc-99",
      targetPath: conflictTarget,
      contentSha256: confPayload.contentSha256,
      payloadFile: confPayload.payloadFile,
      createdAt: "2026-01-01T00:00:00Z",
      result: { id: "rc-99", path: conflictTarget },
    });
    const recConf = await recoverOps(settings);
    assert.equal(recConf.failed.length, 1);
    assert.equal(readFileSync(conflictTarget, "utf8"), "existing independent file\n");
    rmSync(join(stateDir, "ops", `${confOpId}.json`), { force: true });

    // 5. Interrupted project.archive (after folder move, before status: archived charter patch) finishes cleanly!
    const archProj = await projectNew(settings, { slug: "arch-mid", key: "am" });
    const archDest = join(root, "vault", "archive", "projects", "arch-mid");
    mkdirSync(join(root, "vault", "archive", "projects"), { recursive: true });
    // Simulate move already finished, charter still has status: active.
    const archOpId = "77777777-7777-4777-8777-777777777777";
    const activeCharter = readFileSync(archProj.charterPath);
    await projectArchive(settings, "arch-mid", { reason: "seed", opId: archOpId });
    const archivedIntent = readOpIntent(stateDir, archOpId);
    assert.ok(archivedIntent);
    const archCharter = join(archDest, "PROJECT.md");
    writeOpPayload(stateDir, archOpId, readFileSync(archCharter));
    writeFileSync(archCharter, activeCharter);
    writeOpIntent(stateDir, { ...archivedIntent, status: "pending", phase: "moving" });

    cpSync(archDest, archProj.dir, { recursive: true });
    const ambiguous = await recoverOps(settings);
    assert.equal(ambiguous.failed.length, 1);
    assert.deepEqual(readFileSync(archCharter), activeCharter);
    assert.deepEqual(readFileSync(archProj.charterPath), activeCharter);
    rmSync(archProj.dir, { recursive: true });
    const recArch = await recoverOps(settings);
    assert.equal(recArch.recovered.length, 1);
    assert.equal(recArch.failed.length, 0);
    assert.match(readFileSync(archCharter, "utf8"), /status: archived/);

    // 6. Pending ticket.new against a project that was later SEALED or ARCHIVED MUST fail closed and NEVER write inside sealed or recreate archived!
    const sealedProj = await projectNew(settings, { slug: "later-sealed", key: "ls" });
    const sealedTicketTarget = join(sealedProj.dir, "tickets", "build", "ls-1-sneaky.md");
    const sealOpId = "88888888-8888-4888-8888-888888888888";
    const sealPayload = writeOpPayload(stateDir, sealOpId, "---\nstatus: open\n---\n# Sneaky\n");
    writeOpIntent(stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: sealOpId,
      op: "ticket.new",
      payloadDigest: payloadDigest({ seal: 1 }),
      status: "pending",
      vault: "main",
      projectSlug: "later-sealed",
      projectDir: sealedProj.dir,
      projectDirIdentity: statIdentity(sealedProj.dir),
      ticketId: "ls-1",
      targetPath: sealedTicketTarget,
      contentSha256: sealPayload.contentSha256,
      payloadFile: sealPayload.payloadFile,
      createdAt: "2026-01-01T00:00:00Z",
      result: { id: "ls-1", path: sealedTicketTarget },
    });
    // Seal the project before recoverOps runs.
    writeFileSync(join(sealedProj.dir, SEALED_MANIFEST_FILE), JSON.stringify({ file_count: 0, files: [] }));
    const recSealed = await recoverOps(settings);
    assert.equal(recSealed.failed.length, 1);
    assert.equal(existsSync(sealedTicketTarget), false, "recoverOps refused to write inside sealed project");
    void ticketClose;
  });
});
