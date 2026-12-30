import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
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
import { fileURLToPath } from "node:url";
import { copyFileDurable, readJsonl, sha256File, statIdentity, writeJsonAtomic } from "../../lib/io.mjs";
import { extractFiledRun, MANIFEST_FILENAME, verifyCommittedRunTree } from "../../lib/run-verify.mjs";
import {
  commitRunLocalCanonical,
  fileRunOrigin,
  rebuildProjectRunIndex,
  reconcileRuns,
  recoverRunsOrigin,
  runJournalPath,
  verifyRunCanonical,
} from "../../lib/runs.mjs";
import { projectArchive, projectNew } from "../../lib/tickets.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

const BIN = fileURLToPath(new URL("../../bin/", import.meta.url));
const producer = "sample-agent";

/** @param {ReturnType<typeof setupEnv>["settings"]} settings */
function localFns(settings) {
  return {
    commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
    verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
  };
}

/** @param {string} stateDir @param {string} id */
const readJournal = (stateDir, id) => JSON.parse(readFileSync(runJournalPath(stateDir, producer, id), "utf8"));

const unreachable = async () => {
  throw new Error("host unreachable");
};

/**
 * A client in `ssh` mode whose `ssh` is a script. It refuses the connection while `<root>/down` exists. Otherwise it
 * runs the real endpoint against the canonical settings.
 * @param {string} root
 */
function setupSsh(root) {
  const env = setupEnv(root);
  const bin = join(root, "fake-bin");
  const down = join(root, "down");
  mkdirSync(bin);
  const canonical = `--config '${env.settings.configPath}' --state-dir '${env.stateDir}'`;
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh\nif [ -e '${down}' ]; then echo 'sample@192.0.2.10: Permission denied (publickey).' >&2; exit 255; fi\nexec '${BIN}project-rpc' ${canonical}\n`,
    { mode: 0o755 },
  );
  const config = join(root, "client.json");
  writeFileSync(
    config,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "ssh" },
      defaultVault: "sys",
      recordsVault: "sys",
      vaults: {},
      remote: { host: "192.0.2.10", identityFile: join(root, "id_sample") },
    }),
  );
  const clientState = join(root, "client-state");
  /** @param {string} command @param {string[]} args @param {string} [path] */
  const run = (command, args, path = `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`) =>
    runCommand(join(BIN, command), args, {
      env: { PATH: path, HOME: root, PROJECTS_CONFIG: config, PROJECTS_STATE_DIR: clientState },
    });
  return { ...env, down, run, clientState };
}

describe("a run filing over SSH that cannot reach the host", () => {
  it("reports what ssh said for each run and goes on with the next one", async () => {
    const root = makeTmp();
    const { repoDir, down, run } = setupSsh(root);
    writeFileSync(down, "");
    const sourceDir = join(root, "runs");
    for (const id of ["one", "two"]) {
      const folder = createSampleRun(sourceDir, { id, producer, cwd: repoDir, extraFiles: false });
      // A manifest larger than a pipe holds, so writing to the ended connection fails too.
      for (let i = 0; i < 120; i += 1) writeFileSync(join(folder, `${"part-".repeat(40)}${i}.txt`), `${i}`);
    }
    const res = await run("project", ["reconcile-runs", "--source-dir", sourceDir, "--apply"]);
    assert.doesNotMatch(res.stderr, /node:|\n\s+at /);
    assert.equal(res.status, 1);
    const { failed } = JSON.parse(res.stdout);
    assert.deepEqual(failed.map((/** @type {any} */ f) => f.id).sort(), ["one", "two"]);
    for (const f of failed) assert.match(f.error, /Permission denied \(publickey\)/);
  });

  it("reports an ssh program that cannot start", async () => {
    const root = makeTmp();
    const { repoDir, run } = setupSsh(root);
    const folder = createSampleRun(join(root, "runs"), { id: "one", producer, cwd: repoDir });
    // A PATH with Node but without ssh.
    const nodeOnly = join(root, "node-only");
    mkdirSync(nodeOnly);
    symlinkSync(process.execPath, join(nodeOnly, "node"));
    const res = await run("project-file-run", [folder], nodeOnly);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^Remote operation run\.file failed: spawn ssh ENOENT\.\n$/);
  });

  it("files a run that changed after an attempt that never reached the host", async () => {
    const root = makeTmp();
    const { repoDir, down, run, clientState, unassignedRoot } = setupSsh(root);
    const folder = createSampleRun(join(root, "runs"), { id: "late", producer, cwd: repoDir });
    writeFileSync(down, "");
    assert.equal((await run("project-file-run", [folder])).status, 1);
    const first = readJournal(clientState, "late");
    assert.equal(first.state, "manifested");
    writeFileSync(join(folder, ".DS_Store"), "finder");
    rmSync(down);
    const res = await run("project-file-run", [folder]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(folder), false);
    const journal = readJournal(clientState, "late");
    assert.notEqual(journal.opId, first.opId);
    assert.ok(journal.destDir.includes(basename(unassignedRoot)));
    assert.equal(readFileSync(join(journal.destDir, ".DS_Store"), "utf8"), "finder");
  });
});

describe("a run that changed before the host confirmed a commit", () => {
  for (const recover of [false, true]) {
    it(`takes a new inventory when the host has no operation: ${recover ? "recover-runs" : "retry"}`, async () => {
      const root = makeTmp();
      const { settings, repoDir, stateDir } = setupEnv(root);
      await projectNew(settings, { slug: "alpha", key: "ap" });
      const runFolder = createSampleRun(join(root, "runs"), { id: "late", producer, cwd: repoDir });
      const fns = localFns(settings);
      const opts = { runFolder, mode: /** @type {const} */ ("reconcile-delete"), explicitProject: "alpha" };
      await assert.rejects(() => fileRunOrigin(settings, { ...opts, ...fns, commitFn: unreachable }), /unreachable/);
      const first = readJournal(stateDir, "late");
      writeFileSync(join(runFolder, ".DS_Store"), "finder");

      const preview = await reconcileRuns(settings, {
        sourceDir: dirname(runFolder),
        dryRun: true,
        deleteSource: false,
        ...fns,
      });
      assert.deepEqual(preview.failed, []);
      assert.equal(preview.planned?.[0]?.project, "alpha");
      assert.deepEqual(readJournal(stateDir, "late"), first);

      if (recover) assert.deepEqual((await recoverRunsOrigin(settings, fns)).failed, []);
      else await fileRunOrigin(settings, { ...opts, explicitProject: null, ...fns });
      const journal = readJournal(stateDir, "late");
      assert.equal(journal.state, "cleaned");
      assert.notEqual(journal.opId, first.opId);
      assert.equal(journal.projectSlug, "alpha", "the saved routing still applies");
      assert.equal(readFileSync(join(journal.destDir, ".DS_Store"), "utf8"), "finder");
      assert.equal(existsSync(runFolder), false);
    });
  }

  it("still refuses the changed folder when the host has the operation", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), { id: "kept", producer, cwd: repoDir });
    const fns = localFns(settings);
    const opts = { runFolder, mode: /** @type {const} */ ("reconcile-delete") };
    const lostReply = async (/** @type {any} */ req) => {
      await fns.commitFn(req);
      throw new Error("lost reply");
    };
    await assert.rejects(() => fileRunOrigin(settings, { ...opts, ...fns, commitFn: lostReply }), /lost reply/);
    const first = readJournal(stateDir, "kept");
    writeFileSync(join(runFolder, "result.md"), "changed");
    await assert.rejects(() => fileRunOrigin(settings, { ...opts, ...fns }), { code: "run_source_drifted" });
    assert.equal((await recoverRunsOrigin(settings, fns)).failed.length, 1);
    assert.deepEqual(readJournal(stateDir, "kept"), first);
    assert.equal(readFileSync(join(runFolder, "result.md"), "utf8"), "changed");
  });
});

describe("cleanup of a filed run", () => {
  it("removes a source that holds read-only folders, also after an interruption", async (t) => {
    // macOS 15 and earlier refuse to rename a folder that its owner may not write to.
    const rename = fs.renameSync;
    const refuse = t.mock.method(
      fs,
      "renameSync",
      (/** @type {import("node:fs").PathLike} */ from, /** @type {import("node:fs").PathLike} */ to) => {
        if ((fs.lstatSync(from).mode & 0o200) === 0)
          throw Object.assign(new Error("EACCES: permission denied, rename"), { code: "EACCES" });
        rename(from, to);
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      refuse.mock.restore();
      syncBuiltinESMExports();
    });
    for (const interrupted of [false, true]) {
      const root = makeTmp();
      const { settings, repoDir, stateDir } = setupEnv(root);
      const runFolder = createSampleRun(join(root, "runs"), { id: "locked", producer, cwd: repoDir });
      mkdirSync(join(runFolder, "outer", "inner"), { recursive: true });
      writeFileSync(join(runFolder, "outer", "inner", "note.md"), "x");
      chmodSync(join(runFolder, "outer", "inner"), 0o555);
      chmodSync(join(runFolder, "outer"), 0o555);
      chmodSync(runFolder, 0o555);
      const opts = { runFolder, mode: /** @type {const} */ ("callback"), env: {}, ...localFns(settings) };
      if (interrupted) {
        const unlink = fs.unlinkSync;
        const patch = t.mock.method(fs, "unlinkSync", (/** @type {string} */ path) => {
          if (path.endsWith("inner/note.md")) throw new Error("interrupted deletion");
          unlink(path);
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(() => fileRunOrigin(settings, opts), /interrupted deletion/);
        } finally {
          patch.mock.restore();
          syncBuiltinESMExports();
        }
        assert.equal(readJournal(stateDir, "locked").state, "quarantined");
        assert.deepEqual((await recoverRunsOrigin(settings, opts)).failed, []);
      } else {
        assert.equal((await fileRunOrigin(settings, opts)).status, "cleaned");
      }
      assert.deepEqual(readdirSync(join(root, "runs")), []);
    }
  });

  it("finishes the cleanup of a read-only folder when it stopped right before the rename", async (t) => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), { id: "stopped", producer, cwd: repoDir });
    chmodSync(runFolder, 0o555);
    const opts = { runFolder, mode: /** @type {const} */ ("callback"), env: {}, ...localFns(settings) };
    const rename = fs.renameSync;
    const patch = t.mock.method(
      fs,
      "renameSync",
      (/** @type {import("node:fs").PathLike} */ from, /** @type {import("node:fs").PathLike} */ to) => {
        if (String(to).includes(".projects-cleanup-")) throw new Error("stopped before the rename");
        rename(from, to);
      },
    );
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => fileRunOrigin(settings, opts), /stopped before the rename/);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual((await recoverRunsOrigin(settings, opts)).failed, []);
    assert.deepEqual(readdirSync(join(root, "runs")), []);
  });

  it("says where the files are when cleanup stops after the rename", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), { id: "moved", producer, cwd: repoDir });
    const fns = localFns(settings);
    await fileRunOrigin(settings, { runFolder, mode: "reconcile-copy", ...fns });
    const path = runJournalPath(stateDir, producer, "moved");
    const journal = readJournal(stateDir, "moved");
    const quarantinePath = join(dirname(journal.sourcePath), `.projects-cleanup-moved-${journal.opId}`);
    renameSync(runFolder, quarantinePath);
    writeFileSync(join(quarantinePath, "added.md"), "new");
    const state = { state: "quarantined", deleteAuthorized: true, quarantinePath };
    writeJsonAtomic(path, { ...journal, ...state }, { syncRoot: stateDir });
    const { failed } = await recoverRunsOrigin(settings, fns);
    assert.match(String(failed[0]?.error), new RegExp(basename(quarantinePath).replaceAll(".", "\\.")));
    assert.doesNotMatch(String(failed[0]?.error), /left in place/);
  });

  it("relies on the inode and the content when only the device number changed", async () => {
    for (const drifted of [false, true]) {
      const root = makeTmp();
      const { settings, repoDir, stateDir } = setupEnv(root);
      const fns = localFns(settings);
      for (const id of ["copied", "waiting"]) {
        const runFolder = createSampleRun(join(root, "runs"), { id, producer, cwd: repoDir });
        const opts = { runFolder, mode: /** @type {const} */ ("reconcile-delete"), ...fns };
        if (id === "copied") await fileRunOrigin(settings, { ...opts, mode: "reconcile-copy" });
        else await assert.rejects(() => fileRunOrigin(settings, { ...opts, commitFn: unreachable }), /unreachable/);
        const journal = readJournal(stateDir, id);
        const { dev, ino } = statIdentity(runFolder);
        journal.sourceDevIno = { dev: dev + 1, ino };
        writeJsonAtomic(runJournalPath(stateDir, producer, id), journal, { syncRoot: stateDir });
        if (drifted && id === "copied") writeFileSync(join(runFolder, "result.md"), "changed");
      }
      assert.deepEqual((await recoverRunsOrigin(settings, fns)).failed, []);
      const res = await reconcileRuns(settings, {
        sourceDir: join(root, "runs"),
        dryRun: false,
        deleteSource: true,
        ...fns,
      });
      assert.deepEqual([res.filed.length, res.failed.length], drifted ? [0, 1] : [1, 0]);
      assert.equal(readdirSync(join(root, "runs")).length, drifted ? 1 : 0);
    }
  });
});

describe("run contents", () => {
  it("ignores a .DS_Store that was added to a filed run, but not another file", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const runFolder = createSampleRun(join(root, "runs"), { id: "seen", producer, cwd: repoDir });
    const filed = await fileRunOrigin(settings, {
      runFolder,
      mode: "reconcile-copy",
      explicitProject: "alpha",
      ...localFns(settings),
    });
    const destDir = String(filed.destDir);
    writeFileSync(join(destDir, ".DS_Store"), "finder");
    writeFileSync(join(destDir, "payload", ".DS_Store"), "finder");
    const rebuilt = await rebuildProjectRunIndex(settings, "alpha");
    assert.deepEqual(rebuilt.skipped, []);
    assert.equal(readJsonl(rebuilt.indexPath).length, 1);
    const out = join(root, "out");
    extractFiledRun(destDir, out);
    assert.equal(existsSync(join(out, ".DS_Store")), false);
    unlinkSync(join(destDir, ".DS_Store"));
    symlinkSync("run.json", join(destDir, ".DS_Store"));
    assert.equal(verifyCommittedRunTree(destDir).ok, false);
  });

  it("stores a name with a backslash under payload/ and restores it", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), { id: "slash", producer, cwd: repoDir });
    mkdirSync(join(runFolder, ".cache", "odd\\folder"), { recursive: true });
    const names = ["a\\b.txt", join(".cache", "c\\d.txt"), join(".cache", "odd\\folder", "e.txt")];
    for (const name of names) writeFileSync(join(runFolder, name), name);
    const filed = await fileRunOrigin(settings, { runFolder, mode: "reconcile-delete", ...localFns(settings) });
    assert.equal(filed.status, "cleaned");
    const destDir = String(filed.destDir);
    const { entries } = JSON.parse(readFileSync(join(destDir, MANIFEST_FILENAME), "utf8"));
    for (const name of names) {
      const entry = entries.find((/** @type {any} */ e) => e.original_relpath === name);
      assert.match(entry.stored_relpath, /^payload\/f-\d{4}-/);
    }
    const out = join(root, "out");
    extractFiledRun(destDir, out);
    for (const name of names) assert.equal(readFileSync(join(out, name), "utf8"), name);
  });

  it("hashes and copies a file over 2 GiB", (t) => {
    const root = makeTmp();
    const big = join(root, "big.bin");
    const size = 2 ** 31 + 5;
    const fd = openSync(big, "w");
    ftruncateSync(fd, size);
    closeSync(fd);
    fs.appendFileSync(big, "end");
    // From `shasum -a 256` over the same bytes.
    const digest = "66fd029ff54852eec367d3ce36a010998ea3e20c45ebf9429057c27077e58bce";
    assert.equal(sha256File(big), digest);
    // Hash what the copy writes instead of filling the disk with it.
    const written = createHash("sha256");
    const patch = t.mock.method(
      fs,
      "writeSync",
      (
        /** @type {number} */ _fd,
        /** @type {Buffer} */ piece,
        /** @type {number} */ offset,
        /** @type {number} */ n,
      ) => {
        written.update(piece.subarray(offset, offset + n));
        return n;
      },
    );
    syncBuiltinESMExports();
    try {
      copyFileDurable(big, join(root, "copy.bin"));
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(written.digest("hex"), digest);
  });

  it("extracts twice over read-only folders and leaves their permissions as recorded", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), { id: "again", producer, cwd: repoDir });
    mkdirSync(join(runFolder, "locked", "inner"), { recursive: true });
    writeFileSync(join(runFolder, "locked", "inner", "note.md"), "x");
    symlinkSync("inner", join(runFolder, "locked", "link"));
    const folders = [join("locked", "inner"), "locked", "."];
    for (const dir of folders) chmodSync(join(runFolder, dir), 0o555);
    const filed = await fileRunOrigin(settings, { runFolder, mode: "reconcile-copy", ...localFns(settings) });
    const out = join(root, "out");
    for (let i = 0; i < 2; i += 1) {
      extractFiledRun(String(filed.destDir), out, { force: true });
      for (const dir of folders) assert.equal(statSync(join(out, dir)).mode & 0o777, 0o555, `${dir}, time ${i + 1}`);
    }
    assert.equal(readFileSync(join(out, "locked", "inner", "note.md"), "utf8"), "x");
    // Let the test's own cleanup delete them.
    for (const base of [runFolder, out]) for (const dir of [...folders].reverse()) chmodSync(join(base, dir), 0o755);
  });
});

describe("a backlog with a bad run in it", () => {
  for (const dryRun of [true, false]) {
    it(`lists the bad runs as failed and handles the others: ${dryRun ? "--dry-run" : "--apply"}`, async () => {
      const root = makeTmp();
      const { settings, repoDir } = setupEnv(root);
      const sourceDir = join(root, "runs");
      createSampleRun(sourceDir, { id: "good", producer, cwd: repoDir });
      const misnamed = createSampleRun(sourceDir, { id: "bad-name", producer, cwd: repoDir });
      renameSync(misnamed, join(sourceDir, "2026-01-01-other"));
      const unreadable = join(sourceDir, "2026-01-01-unreadable");
      mkdirSync(unreadable);
      writeFileSync(join(unreadable, "run.json"), '{"schema": "delegated-run.v1", "id"');
      const closed = join(sourceDir, "closed");
      mkdirSync(closed);
      chmodSync(closed, 0o000);
      try {
        const res = await reconcileRuns(settings, { sourceDir, dryRun, deleteSource: false, ...localFns(settings) });
        const done = dryRun ? res.planned : res.filed;
        assert.deepEqual(
          done?.map((r) => r.id),
          ["good"],
        );
        assert.deepEqual(res.failed.map((f) => basename(String(f.sourcePath))).sort(), [
          "2026-01-01-other",
          "2026-01-01-unreadable",
          "closed",
        ]);
        for (const f of res.failed) assert.ok(f.error);
      } finally {
        chmodSync(closed, 0o700);
      }
    });
  }

  it("says that the source folder does not exist and still exits with 0", async () => {
    const root = makeTmp();
    const { settings, stateDir } = setupEnv(root);
    const missing = join(root, "nowhere");
    for (const mode of ["--dry-run", "--apply"]) {
      const res = await runCommand(join(BIN, "project"), [
        "reconcile-runs",
        "--source-dir",
        missing,
        mode,
        "--config",
        settings.configPath,
        "--state-dir",
        stateDir,
      ]);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(res.stdout).scanned, 0);
      assert.match(res.stderr, /nowhere.*does not exist/);
    }
  });

  it("reads each host record once for the whole command", async (t) => {
    for (const dryRun of [true, false]) {
      const root = makeTmp();
      const { settings, repoDir, recoveryRoot } = setupEnv(root);
      await projectNew(settings, { slug: "alpha", key: "ap" });
      const sourceDir = join(root, "runs");
      for (const id of ["one", "two", "three"]) {
        const folder = createSampleRun(sourceDir, { id, producer, cwd: repoDir });
        writeFileSync(join(recoveryRoot, `${id}.json`), JSON.stringify({ id, folder, cwd: repoDir }));
      }
      let reads = 0;
      const readFile = fs.readFileSync;
      const patch = t.mock.method(fs, "readFileSync", (/** @type {any} */ path, /** @type {any} */ opts) => {
        if (String(path).startsWith(recoveryRoot)) reads += 1;
        return readFile(path, opts);
      });
      syncBuiltinESMExports();
      try {
        const res = await reconcileRuns(settings, { sourceDir, dryRun, deleteSource: false, ...localFns(settings) });
        const done = (dryRun ? res.planned : res.filed) ?? [];
        assert.deepEqual(
          done.map((r) => r.bucketType),
          ["assigned", "assigned", "assigned"],
        );
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(reads, 3);
    }
  });
});

describe("run journals", () => {
  it("keeps apart two runs whose producer and ID join to the same text", async () => {
    const root = makeTmp();
    const { settings, repoDir } = setupEnv(root);
    for (const [who, id] of [
      ["acme", "r-1"],
      ["acme-r", "1"],
    ]) {
      const runFolder = createSampleRun(join(root, String(who)), {
        id: String(id),
        producer: String(who),
        cwd: repoDir,
      });
      const res = await fileRunOrigin(settings, { runFolder, mode: "reconcile-delete", ...localFns(settings) });
      assert.equal(res.status, "cleaned");
    }
  });

  it("finds a journal that has the earlier name", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const runFolder = createSampleRun(join(root, "runs"), { id: "r-1", producer: "acme", cwd: repoDir });
    const opts = { runFolder, ...localFns(settings) };
    await fileRunOrigin(settings, { ...opts, mode: "reconcile-copy" });
    const former = join(stateDir, "runs", "acme-r-1.json");
    const current = runJournalPath(stateDir, "acme", "r-1");
    assert.notEqual(current, former);
    renameSync(current, former);
    assert.equal(runJournalPath(stateDir, "acme", "r-1"), former);
    assert.notEqual(runJournalPath(stateDir, "acme-r", "1"), former);
    const { opId } = JSON.parse(readFileSync(former, "utf8"));
    await fileRunOrigin(settings, { ...opts, mode: "reconcile-delete" });
    assert.deepEqual(readdirSync(dirname(former)), ["acme-r-1.json"]);
    const journal = JSON.parse(readFileSync(former, "utf8"));
    assert.deepEqual([journal.opId, journal.state], [opId, "cleaned"]);
  });

  it("says that an archived project is archived when its index cannot be rebuilt", async () => {
    const root = makeTmp();
    const { settings } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "ap" });
    await projectArchive(settings, "alpha");
    await assert.rejects(() => rebuildProjectRunIndex(settings, "alpha"), { exitCode: 3, message: /archived/ });
  });
});
