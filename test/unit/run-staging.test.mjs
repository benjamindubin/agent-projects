import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { newOpId, readJsonl } from "../../lib/io.mjs";
import { holdsLock } from "../../lib/lock.mjs";
import { listOps, recoverOps } from "../../lib/ops.mjs";
import { runRpcServer, streamRunOverNdjson } from "../../lib/rpc.mjs";
import { buildRunManifest, MANIFEST_FILENAME, verifyCommittedRunTree } from "../../lib/run-verify.mjs";
import {
  commitRunLocalCanonical,
  fileRunOrigin,
  recoverRunsOrigin,
  runJournalPath,
  verifyRunCanonical,
} from "../../lib/runs.mjs";
import { projectNew } from "../../lib/tickets.mjs";
import { runCommand, testSignal } from "../helpers/run-command.mjs";
import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

const BIN = fileURLToPath(new URL("../../bin/", import.meta.url));
const producer = "sample-agent";
const PARTS = 5;

/** @param {ReturnType<typeof setupEnv>["settings"]} settings */
function localFns(settings) {
  return {
    commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
    verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
  };
}

/** Runs `fn` with some functions of `node:fs` replaced. @param {Record<string, Function>} fakes @param {() => Promise<void>} fn */
async function withFs(fakes, fn) {
  const target = /** @type {any} */ (fs);
  const saved = Object.fromEntries(Object.keys(fakes).map((name) => [name, target[name]]));
  Object.assign(target, fakes);
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    Object.assign(target, saved);
    syncBuiltinESMExports();
  }
}

/** @param {string} parent @param {string} id @param {string} cwd */
function runWithParts(parent, id, cwd) {
  const folder = createSampleRun(parent, { id, producer, cwd, extraFiles: false });
  for (let i = 0; i < PARTS; i += 1) writeFileSync(join(folder, `part-${i}.txt`), `part ${i}`);
  return folder;
}

/** Sends a run through the endpoint that SSH starts. @param {any} settings @param {Record<string, unknown>} req */
async function commitStreamed(settings, req) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runRpcServer(settings, input, output).finally(() => output.end());
  try {
    return await streamRunOverNdjson(input, output, req);
  } finally {
    input.end();
    await done;
  }
}

describe("copying a run into storage", () => {
  for (const streamed of [false, true]) {
    it(`leaves the vault-write lock free and handles each file once: ${streamed ? "streamed" : "local"}`, async () => {
      const root = makeTmp();
      const { settings, repoDir, stateDir } = setupEnv(root);
      await projectNew(settings, { slug: "alpha", key: "ap" });
      const runFolder = runWithParts(join(root, "runs"), "once", repoDir);
      const { openSync, readSync, readFileSync: readWhole, closeSync, fsyncSync, writeSync } = fs;
      /** @type {Map<number, string>} */
      const parts = new Map();
      const counts = { source: 0, staged: 0, filed: 0, hidden: 0, syncs: 0, writesUnderLock: 0, checksUnderLock: 0 };
      const place = (/** @type {string} */ path) =>
        path.includes("/staging/")
          ? "staged"
          : path.includes("/v-sys/")
            ? "filed"
            : path.includes(".projects-cleanup-")
              ? "hidden"
              : "source";
      const isPart = (/** @type {unknown} */ path) => typeof path === "string" && /\/part-\d+\.txt$/.test(path);
      const count = (/** @type {string} */ path) => {
        counts[place(path)] += 1;
        if (place(path) === "staged" && holdsLock(stateDir, "vault-write")) counts.checksUnderLock += 1;
      };
      const fakes = {
        openSync: (/** @type {any} */ path, /** @type {any[]} */ ...rest) => {
          const fd = openSync(path, .../** @type {[any]} */ (rest));
          if (isPart(path)) parts.set(fd, path);
          return fd;
        },
        closeSync: (/** @type {number} */ fd) => {
          parts.delete(fd);
          closeSync(fd);
        },
        readSync: (/** @type {number} */ fd, /** @type {any[]} */ ...rest) => {
          const n = readSync(fd, .../** @type {[any]} */ (rest));
          const path = parts.get(fd);
          if (path && n > 0) count(path);
          return n;
        },
        readFileSync: (/** @type {any} */ path, /** @type {any} */ opts) => {
          if (isPart(path)) count(path);
          return readWhole(path, opts);
        },
        writeSync: (/** @type {number} */ fd, /** @type {any[]} */ ...rest) => {
          if (parts.has(fd) && holdsLock(stateDir, "vault-write")) counts.writesUnderLock += 1;
          return writeSync(fd, .../** @type {[any]} */ (rest));
        },
        fsyncSync: (/** @type {number} */ fd) => {
          if (parts.has(fd)) counts.syncs += 1;
          fsyncSync(fd);
        },
      };
      await withFs(fakes, async () => {
        const res = await fileRunOrigin(settings, {
          runFolder,
          mode: "reconcile-delete",
          explicitProject: "alpha",
          ...localFns(settings),
          ...(streamed ? { commitFn: (/** @type {any} */ req) => commitStreamed(settings, req) } : {}),
        });
        assert.equal(res.status, "cleaned");
      });
      assert.deepEqual(counts, {
        // The inventory, the copy, and the check just before the rename.
        source: 3 * PARTS,
        // The check just after the rename.
        hidden: PARTS,
        staged: PARTS,
        // The check of the published copy, and the live check that must come before any deletion.
        filed: 2 * PARTS,
        syncs: PARTS,
        writesUnderLock: 0,
        checksUnderLock: 0,
      });
    });

    it(`files to where the run belongs when it is published: ${streamed ? "streamed" : "local"}`, async () => {
      for (const sealedFirst of [false, true]) {
        const root = makeTmp();
        const { settings, repoDir } = setupEnv(root);
        const alpha = await projectNew(settings, { slug: "alpha", key: "ap" });
        const seal = join(alpha.dir, SEALED_MANIFEST_FILE);
        if (sealedFirst) writeFileSync(seal, "{}");
        const sourcePath = createSampleRun(join(root, "runs"), { id: "turn", producer, cwd: repoDir });
        chmodSync(join(sourcePath, "result.md"), 0o644);
        const request = {
          opId: newOpId(),
          sourcePath,
          producer,
          id: "turn",
          state: "succeeded",
          explicitProject: "alpha",
          explicitVault: "sys",
          ...buildRunManifest(sourcePath, {
            producer,
            id: "turn",
            originalBasename: basename(sourcePath),
            normalizedDirName: "turn",
          }),
        };
        const { renameSync } = fs;
        let turned = false;
        const fakes = {
          // The manifest is the last file of the copy.
          renameSync: (/** @type {string} */ from, /** @type {string} */ to) => {
            renameSync(from, to);
            if (turned || basename(to) !== MANIFEST_FILENAME) return;
            turned = true;
            if (sealedFirst) rmSync(seal);
            else writeFileSync(seal, "{}");
          },
        };
        await withFs(fakes, async () => {
          const res = streamed
            ? await commitStreamed(settings, request)
            : /** @type {any} */ (await commitRunLocalCanonical(settings, request));
          assert.equal(res.bucketType, sealedFirst ? "assigned" : "unassigned");
          assert.equal(res.reason, sealedFirst ? "explicit-project" : "sealed-project");
          const [folder, file] = sealedFirst ? [0o755, 0o644] : [0o700, 0o600];
          assert.equal(statSync(res.destDir).mode & 0o777, folder);
          assert.equal(statSync(join(res.destDir, "result.md")).mode & 0o777, file);
          assert.equal(statSync(join(res.destDir, MANIFEST_FILENAME)).mode & 0o777, file);
        });
        assert.equal(turned, true);
        assert.equal(readdirSync(join(alpha.dir, "work")).length, sealedFirst ? 2 : 0);
      }
    });
  }

  it("keeps the source when the published copy is damaged", async () => {
    const root = makeTmp();
    const { settings, repoDir, stateDir } = setupEnv(root);
    const runFolder = runWithParts(join(root, "runs"), "damaged", repoDir);
    const { renameSync } = fs;
    const fakes = {
      renameSync: (/** @type {string} */ from, /** @type {string} */ to) => {
        renameSync(from, to);
        if (basename(from).startsWith(".staging-")) writeFileSync(join(to, "part-1.txt"), "bad!!!");
      },
    };
    const opts = { runFolder, mode: /** @type {const} */ ("callback"), env: {}, ...localFns(settings) };
    await withFs(fakes, async () => {
      await assert.rejects(() => fileRunOrigin(settings, opts), { code: "run_verify_failed" });
    });
    assert.equal(readdirSync(runFolder).length, PARTS + 2);
    assert.equal(existsSync(join(stateDir, "unassigned", "unknown", "runs", "runs-index.jsonl")), false);
  });
});

/**
 * A preload that kills the command right after its Nth rename, or during its Nth write of a part.
 * @param {string} root @param {"rename" | "part"} what @param {number} at
 */
function killAt(root, what, at) {
  const preload = join(root, "kill.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { renameSync, openSync } = fs;
let left = ${at};
const step = () => { left -= 1; if (left === 0) { process.kill(process.pid, "SIGKILL"); for (;;); } };
fs.renameSync = (from, to) => { renameSync(from, to); if (${what === "rename"}) step(); };
fs.openSync = (path, ...rest) => {
  const fd = openSync(path, ...rest);
  if (${what === "part"} && /staging.*part-\\d+\\.txt$/.test(String(path)) && rest[0] === "wx") step();
  return fd;
};
syncBuiltinESMExports();
`,
  );
  return { NODE_OPTIONS: `--import=${preload}` };
}

/** @param {ReturnType<typeof setupEnv>} env @param {string} root @param {string} folder @param {NodeJS.ProcessEnv} [vars] */
function fileRunCommand(env, root, folder, vars = {}) {
  return runCommand(join(BIN, "project-file-run"), [folder], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      PROJECTS_CONFIG: env.settings.configPath,
      PROJECTS_STATE_DIR: env.stateDir,
      PI_DELEGATED_RUN_PRODUCER: producer,
      PI_DELEGATED_RUN_ID: basename(folder).split("Z-")[1],
      ...vars,
    },
  });
}

describe("a filing that is killed", () => {
  it("finishes after a kill at every rename, with one filed copy and nothing left over", async () => {
    let step = 1;
    for (; ; step += 1) {
      const root = makeTmp();
      const env = setupEnv(root);
      const folder = createSampleRun(join(root, "runs"), { id: "cut", producer, cwd: env.repoDir, extraFiles: false });
      const res = await fileRunCommand(env, root, folder, killAt(root, "rename", step));
      if (res.signal !== "SIGKILL") {
        assert.equal(res.status, 0, res.stderr);
        break;
      }
      const when = `killed at rename ${step}`;
      const { failed } = await recoverOps(env.settings);
      assert.deepEqual(failed, [], when);
      const again = await fileRunCommand(env, root, folder);
      assert.equal(again.status, 0, `${when}: ${again.stderr}`);
      assert.deepEqual(readdirSync(join(root, "runs")), [], when);
      const runs = join(env.unassignedRoot, "unknown", "runs");
      const rows = readJsonl(join(runs, "runs-index.jsonl"));
      assert.equal(rows.length, 1, when);
      assert.equal(verifyCommittedRunTree(String(rows[0]?.stored_dir)).ok, true, when);
      assert.equal(readdirSync(runs).length, 2, when);
      assert.deepEqual(readdirSync(join(env.stateDir, "staging")), [], when);
    }
    assert.ok(step > 8, `killed at ${step - 1} steps`);
  });

  for (const streamed of [false, true]) {
    it(`has its half-made copy removed by the next filing: ${streamed ? "streamed" : "local"}`, async () => {
      const root = makeTmp();
      const env = setupEnv(root);
      const { settings, stateDir, repoDir } = env;
      const staging = join(stateDir, "staging");
      const cut = runWithParts(join(root, "runs"), "cut", repoDir);
      assert.equal((await fileRunCommand(env, root, cut, killAt(root, "part", 3))).signal, "SIGKILL");
      assert.equal(readdirSync(staging).length, 1, "the kill left a copy behind");

      // A copy that a running process fills, one of this process that no filing here has open, and other operations' own.
      const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
        signal: testSignal(),
      });
      const live = `.staging-${newOpId()}-${other.pid}`;
      const kept = [live, `.staging-assign-${newOpId()}`, ".work-stage-abc"];
      for (const name of [...kept, `.staging-${newOpId()}-${process.pid}`]) mkdirSync(join(staging, name));
      try {
        const next = runWithParts(join(root, "runs"), "next", repoDir);
        await fileRunOrigin(settings, {
          runFolder: next,
          mode: "reconcile-copy",
          ...localFns(settings),
          ...(streamed ? { commitFn: (/** @type {any} */ req) => commitStreamed(settings, req) } : {}),
        });
        assert.deepEqual(readdirSync(staging).sort(), kept.sort());
      } finally {
        const gone = new Promise((done) => other.once("exit", done));
        other.kill();
        await gone;
      }
      const third = runWithParts(join(root, "runs"), "third", repoDir);
      await fileRunOrigin(settings, { runFolder: third, mode: "reconcile-copy", ...localFns(settings) });
      assert.equal(readdirSync(staging).includes(live), false, "its process has ended");
      assert.deepEqual((await recoverRunsOrigin(settings, localFns(settings))).failed, []);
      assert.equal(existsSync(cut), false);
    });
  }

  it("keeps the copy that a pending intent names", async () => {
    const root = makeTmp();
    const env = setupEnv(root);
    const { settings, stateDir, repoDir } = env;
    const cut = runWithParts(join(root, "runs"), "cut", repoDir);
    // Kill the command at the rename that publishes the intent.
    for (let step = 1; listOps(stateDir, { status: "pending" }).length === 0; step += 1) {
      assert.equal((await fileRunCommand(env, root, cut, killAt(root, "rename", step))).signal, "SIGKILL");
    }
    const [stage = ""] = readdirSync(join(stateDir, "staging"));
    const { opId } = JSON.parse(readFileSync(runJournalPath(stateDir, producer, "cut"), "utf8"));
    assert.ok(stage.startsWith(`.staging-${opId}-`));
    const next = runWithParts(join(root, "runs"), "next", repoDir);
    await fileRunOrigin(settings, { runFolder: next, mode: "reconcile-copy", ...localFns(settings) });
    assert.deepEqual(readdirSync(join(stateDir, "staging")), [stage]);
    assert.equal((await recoverOps(settings)).recovered.length, 1);
    assert.deepEqual(readdirSync(join(stateDir, "staging")), []);
    assert.deepEqual((await recoverRunsOrigin(settings, localFns(settings))).failed, []);
    assert.equal(existsSync(cut), false);
  });
});
