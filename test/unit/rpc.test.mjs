import assert from "node:assert/strict";
import fs, { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough, Transform } from "node:stream";
import { describe, it } from "node:test";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { newOpId, payloadDigest, sha256, statIdentity } from "../../lib/io.mjs";
import { readOpIntent, recoverOps } from "../../lib/ops.mjs";
import { buildSshArgs, runRpcServer, streamRunOverNdjson } from "../../lib/rpc.mjs";
import { buildRunManifest, verifyCommittedRunTree } from "../../lib/run-verify.mjs";
import { commitRunLocalCanonical, runFilePayloadDigest } from "../../lib/runs.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import {
  charterSet,
  projectArchive,
  projectNew,
  ticketClaim,
  ticketClose,
  ticketList,
  ticketNew,
} from "../../lib/tickets.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTmp() {
  return tempDir("projects-rpc-test-");
}

/** @param {string} root */
function makeCanonicalSettings(root) {
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      vaults: {
        sys: {
          root: join(root, "v-sys"),
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
    }),
  );
  return loadSettings({ configPath: cfgPath, stateDir });
}

/**
 * @param {Parameters<typeof runFilePayloadDigest>[0] & { opId: string, manifest: object }} params
 */
function runInit(params) {
  return { op: "run.file", phase: "init", params: { ...params, payloadDigest: runFilePayloadDigest(params) } };
}

/** @param {ReturnType<typeof makeCanonicalSettings>} settings @param {Record<string, unknown>} frame */
async function sendUnaryFrame(settings, frame) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runRpcServer(settings, input, output).finally(() => output.end());
  input.end(`${JSON.stringify(frame)}\n`);
  const chunks = [];
  for await (const chunk of output) chunks.push(String(chunk));
  await done;
  return JSON.parse(chunks.join(""));
}

describe("SSH RPC allowlist, non-interactive flags, two-phase run.file framing, and premature EOF cleanup", () => {
  it("builds strict non-interactive SSH args with no unapproved hidden timeouts", () => {
    const args = buildSshArgs({
      host: "192.0.2.10",
      identityFile: "/keys/id_ed25519",
      knownHostsFile: null,
      remoteCommand: "project-rpc",
      connectTimeoutSeconds: null,
    });
    assert.ok(args.includes("BatchMode=yes"));
    assert.ok(args.includes("IdentitiesOnly=yes"));
    assert.ok(args.includes("IdentityAgent=none"));
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    assert.equal(
      args.some((a) => a.startsWith("ConnectTimeout=")),
      false,
      "no hidden timeout when null",
    );
  });

  it("rejects a fresh non-UUID run operation before creating local or streamed staging", async () => {
    const root = makeTmp();
    const settings = makeCanonicalSettings(root);
    const sourcePath = join(root, "run");
    mkdirSync(sourcePath);
    writeFileSync(join(sourcePath, "result.md"), "# Done\n");
    const producer = "sample-agent";
    const id = "run-id";
    const opId = "not-a-uuid";
    const manifest = buildRunManifest(sourcePath, {
      producer,
      id,
      originalBasename: "run",
      normalizedDirName: "run-id",
    });
    const request = { opId, sourcePath, producer, id, state: "succeeded", ...manifest };
    await assert.rejects(() => commitRunLocalCanonical(settings, request), { exitCode: 2 });
    const reply = await sendUnaryFrame(settings, runInit(request));
    assert.equal(reply.exitCode, 2);
    assert.equal(existsSync(join(settings.stateDir, "staging")), false);
    assert.equal(readOpIntent(settings.stateDir, opId), null);
  });

  it("preserves the bytes of equivalent legacy charter identifiers without force", async () => {
    const settings = makeCanonicalSettings(makeTmp());
    const project = await projectNew(settings, { slug: "alpha", key: "ap", projectId: "prj-abcdefghijkl" });
    const file = project.charterPath;
    const legacy = readFileSync(file, "utf8")
      .replace("key: ap", 'key: "AP"')
      .replace("prj-abcdefghijkl", "PRJ-ABCDEFGHIJKL");
    assert.match(legacy, /key: "AP"/);
    assert.match(legacy, /PRJ-ABCDEFGHIJKL/);
    writeFileSync(file, legacy);
    await charterSet(settings, project.slug, { key: "ap", projectId: "prj-abcdefghijkl" });
    assert.equal(readFileSync(file, "utf8"), legacy);
    await charterSet(settings, project.slug, {
      key: "ap",
      projectId: "prj-abcdefghijkl",
      forceKey: true,
      forceProjectId: true,
    });
    const canonical = readFileSync(file, "utf8");
    assert.match(canonical, /key: "?ap"?/);
    assert.match(canonical, /prj-abcdefghijkl/);
    assert.doesNotMatch(canonical, /PRJ-ABCDEFGHIJKL/);
  });

  it("removes unowned run staging but retains staging named by a published intent", async (t) => {
    for (const streamed of [false, true]) {
      for (const publishFirst of [false, true]) {
        const root = makeTmp();
        const settings = makeCanonicalSettings(root);
        const sourcePath = join(root, "run");
        mkdirSync(sourcePath);
        writeFileSync(join(sourcePath, "result.md"), "# Done\n");
        const producer = "sample-agent";
        const id = "run-stage";
        const opId = newOpId();
        const manifest = buildRunManifest(sourcePath, {
          producer,
          id,
          originalBasename: "run",
          normalizedDirName: "run-stage",
        });
        const request = { opId, sourcePath, producer, id, state: "succeeded", ...manifest };
        const send = async () => {
          if (!streamed) return commitRunLocalCanonical(settings, request);
          const input = new PassThrough();
          const output = new PassThrough();
          const done = runRpcServer(settings, input, output).finally(() => output.end());
          try {
            return await streamRunOverNdjson(input, output, request);
          } finally {
            input.end();
            await done;
          }
        };
        const rename = fs.renameSync;
        const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
          if (!dst.endsWith(`/${opId}.json`)) return rename(src, dst);
          if (publishFirst) rename(src, dst);
          throw new Error("interrupted run intent publication");
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(send, /interrupted run intent publication/);
        } finally {
          patch.mock.restore();
          syncBuiltinESMExports();
        }
        const staging = join(settings.stateDir, "staging");
        const intent = readOpIntent(settings.stateDir, opId);
        if (publishFirst) {
          assert.equal(intent?.status, "pending");
          assert.deepEqual(readdirSync(staging), [String(intent?.stagingDir).split("/").at(-1)]);
        } else {
          assert.equal(intent, null);
          assert.deepEqual(readdirSync(staging), []);
        }
        assert.equal((await send()).status, "committed_and_indexed");
        assert.deepEqual(readdirSync(staging), []);
      }
    }
  });

  it("does not publish a ticket until the visible intent can be synced", async (t) => {
    const settings = makeCanonicalSettings(makeTmp());
    const project = await projectNew(settings, { slug: "alpha", key: "ap" });
    const opId = newOpId();
    const target = join(project.dir, "tickets", "build");
    const opsParent = statIdentity(join(settings.stateDir, "ops"));
    const original = fs.fsyncSync;
    const patch = t.mock.method(fs, "fsyncSync", (/** @type {number} */ fd) => {
      const st = fs.fstatSync(fd);
      if (st.dev === opsParent.dev && st.ino === opsParent.ino && readOpIntent(settings.stateDir, opId)) {
        throw new Error("intent directory sync failed");
      }
      return original(fd);
    });
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 2; i++) {
        await assert.rejects(
          () => ticketNew(settings, project.slug, { title: "Pending sync", opId }),
          /intent directory sync failed/,
        );
        assert.deepEqual(readdirSync(target), []);
        assert.equal((await sendUnaryFrame(settings, { op: "op.status", params: { opId } })).result.status, "pending");
      }
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    await ticketNew(settings, project.slug, { title: "Pending sync", opId });
    assert.equal(readdirSync(target).length, 1);
  });

  it("does not acknowledge a terminal mutation while its operation directory sync is failing", async (t) => {
    const settings = makeCanonicalSettings(makeTmp());
    const project = await projectNew(settings, { slug: "alpha", key: "ap" });
    const opId = newOpId();
    const target = join(project.dir, "tickets", "build");
    const member = statIdentity(join(settings.stateDir, "ops"));
    const original = fs.fsyncSync;
    const patch = t.mock.method(fs, "fsyncSync", (/** @type {number} */ fd) => {
      const st = fs.fstatSync(fd);
      if (
        st.dev === member.dev &&
        st.ino === member.ino &&
        readOpIntent(settings.stateDir, opId)?.status === "committed"
      ) {
        throw new Error("terminal intent sync failed");
      }
      return original(fd);
    });
    const issue = () => ticketNew(settings, project.slug, { title: "No early receipt", opId });
    syncBuiltinESMExports();
    try {
      await assert.rejects(issue, /terminal intent sync failed/);
      assert.equal(readdirSync(target).length, 1);
      await assert.rejects(issue, /terminal intent sync failed/);
      assert.equal((await sendUnaryFrame(settings, { op: "op.status", params: { opId } })).result.status, "committed");
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.ok(await issue());
    assert.equal(readdirSync(target).length, 1);
  });

  it("does not bind a committed create to a sealed archived project with the same slug", async () => {
    const settings = makeCanonicalSettings(makeTmp());
    await projectNew(settings, { slug: "alpha", key: "ap" });
    const archived = await projectArchive(settings, "alpha");
    writeFileSync(join(archived.archivePath, SEALED_MANIFEST_FILE), "{}");
    const opId = newOpId();
    const create = () => projectNew(settings, { slug: "alpha", key: "na" }, { opId });
    const result = await create();
    assert.deepEqual(await create(), result);
    writeFileSync(join(result.dir, SEALED_MANIFEST_FILE), "{}");
    await assert.rejects(create, { exitCode: 3 });
  });

  it("finishes an already published project creation before archive or forced identity edits", async (t) => {
    for (const archive of [true, false]) {
      const settings = makeCanonicalSettings(makeTmp());
      assert.ok(settings.vaults.sys);
      const target = join(settings.vaults.sys.root, "projects", "alpha");
      const opId = newOpId();
      const original = fs.renameSync;
      const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
        if (dst.endsWith(`/${opId}.json`) && existsSync(target)) throw new Error("interrupted project intent");
        return original(src, dst);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(
          () => projectNew(settings, { slug: "alpha", key: "ap" }, { opId }),
          /interrupted project intent/,
        );
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(readOpIntent(settings.stateDir, opId)?.status, "pending");
      if (archive) await projectArchive(settings, "alpha");
      else await charterSet(settings, "alpha", { projectId: "prj-zyxwvutsrqpo", forceProjectId: true });
      assert.equal(readOpIntent(settings.stateDir, opId)?.status, "committed");
    }
  });

  it("refuses committed ticket and charter replays after their owning project is sealed", async () => {
    const settings = makeCanonicalSettings(makeTmp());
    const project = await projectNew(settings, { slug: "alpha", key: "ap" });
    const makeId = newOpId();
    const claimId = newOpId();
    const closeId = newOpId();
    const charterId = newOpId();
    const make = () => ticketNew(settings, project.slug, { title: "To seal", opId: makeId });
    const ticket = await make();
    const claim = () => ticketClaim(settings, ticket.id, { owner: "test-owner", opId: claimId });
    const close = () => ticketClose(settings, ticket.id, { opId: closeId });
    const charter = () => charterSet(settings, project.slug, { purpose: "To seal" }, { opId: charterId });
    await claim();
    await close();
    await charter();
    writeFileSync(join(project.dir, SEALED_MANIFEST_FILE), "{}");
    for (const repeat of [make, claim, close, charter]) {
      await assert.rejects(async () => repeat(), { exitCode: 3 });
    }
  });

  it("binds journaled single-request mutations to the caller's operation ID and request digest", async () => {
    const root = makeTmp();
    const settings = makeCanonicalSettings(root);
    const project = await projectNew(settings, { slug: "alpha", key: "ap" });
    const opId = newOpId();
    const op = "ticket.new";
    const params = { slug: project.slug, title: "Bound request" };
    /** @param {string} name @param {Record<string, unknown>} payload @param {string} digest */
    const signed = (name, payload, digest) => ({ op: name, params: { ...payload, opId, payloadDigest: digest } });
    const send = (/** @type {Record<string, unknown>} */ frame) => sendUnaryFrame(settings, frame);
    const requestDigest = payloadDigest({ op, params });
    assert.equal((await send({ op, params: { ...params, opId } })).exitCode, 2);
    assert.equal((await send(signed(op, params, "0".repeat(64)))).exitCode, 2);
    assert.deepEqual(readdirSync(join(project.dir, "tickets", "build")), []);
    assert.equal(readOpIntent(settings.stateDir, opId), null);
    const first = await send(signed(op, params, requestDigest));
    assert.equal(first.ok, true);
    assert.equal(readOpIntent(settings.stateDir, opId)?.payloadDigest, requestDigest);
    assert.deepEqual(await send(signed(op, params, requestDigest)), first);
    const changed = { ...params, title: "Bound request " };
    assert.equal((await send(signed(op, changed, payloadDigest({ op, params: changed })))).exitCode, 4);
    const otherOp = "record.error";
    const other = { title: "Another mutation" };
    assert.equal((await send(signed(otherOp, other, payloadDigest({ op: otherOp, params: other })))).exitCode, 4);
    assert.equal(readdirSync(join(project.dir, "tickets", "build")).length, 1);
  });

  it("recovers project creation across either side of publish and replays the same generated identity", async (t) => {
    for (const failAfterRename of [false, true]) {
      const settings = makeCanonicalSettings(makeTmp());
      const vault = settings.vaults.sys;
      assert.ok(vault);
      const projectsDir = join(vault.root, "projects");
      const target = join(projectsDir, "alpha");
      const op = "project.new";
      const opId = newOpId();
      const params = { slug: "alpha", key: "ap" };
      const frame = { op, params: { ...params, opId, payloadDigest: payloadDigest({ op, params }) } };
      const originalRename = fs.renameSync;
      const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
        if (dst === target) {
          if (failAfterRename) originalRename(src, dst);
          throw new Error("interrupted project publish");
        }
        return originalRename(src, dst);
      });
      syncBuiltinESMExports();
      try {
        const reply = await sendUnaryFrame(settings, frame);
        assert.equal(reply.ok, false);
        assert.match(reply.error, /interrupted project publish/);
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(existsSync(target), failAfterRename);
      const pending = readOpIntent(settings.stateDir, opId);
      assert.equal(pending?.status, "pending");
      let laterTicket;
      if (failAfterRename) {
        // Once the matching project is visible, other commands can keep working in it.
        laterTicket = await ticketNew(settings, "alpha", { title: "New work after publish" });
        await charterSet(settings, "alpha", { purpose: "Edited after publish" });
      } else {
        // Matching bytes alone do not prove that this request published the directory.
        assert.equal(typeof pending?.stageDir, "string");
        cpSync(/** @type {string} */ (pending?.stageDir), target, { recursive: true });
        const foreign = await recoverOps(settings, { opId });
        assert.equal(foreign.failed.length, 1);
        assert.equal(readOpIntent(settings.stateDir, opId)?.status, "pending");
        rmSync(target, { recursive: true });
      }
      assert.equal((await recoverOps(settings, { opId })).recovered.length, 1);
      if (laterTicket) {
        assert.ok(existsSync(laterTicket.path));
        assert.match(readFileSync(join(target, "PROJECT.md"), "utf8"), /Edited after publish/);
      }
      const inode = statIdentity(target);
      const reply = await sendUnaryFrame(settings, frame);
      assert.equal(reply.ok, true);
      assert.deepEqual(reply.result, pending?.result);
      assert.deepEqual(statIdentity(target), inode);
      assert.deepEqual(readdirSync(projectsDir), ["alpha"]);
      assert.deepEqual(readdirSync(join(target, "tickets")).sort(), ["build", "done"]);
      const changed = { ...params, purpose: "Different request" };
      const conflict = await sendUnaryFrame(settings, {
        op,
        params: { ...changed, opId, payloadDigest: payloadDigest({ op, params: changed }) },
      });
      assert.equal(conflict.exitCode, 4);
    }
  });

  it("finishes published ticket creation before changing the ticket, without resurrecting a closed copy", async (t) => {
    const settings = makeCanonicalSettings(makeTmp());
    const project = await projectNew(settings, { slug: "alpha", key: "ap" });
    const opId = newOpId();
    const starting = join(project.dir, "tickets", "build");
    const rename = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${opId}.json`) && readdirSync(starting).length) throw new Error("interrupted ticket intent");
      return rename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        () => ticketNew(settings, "alpha", { title: "Claim then close", opId }),
        /interrupted ticket intent/,
      );
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    const pending = readOpIntent(settings.stateDir, opId);
    assert.equal(pending?.status, "pending");
    await ticketClaim(settings, "ap-1", { owner: "test-owner" });
    assert.equal(readOpIntent(settings.stateDir, opId)?.status, "committed");
    await ticketClose(settings, "ap-1");
    await recoverOps(settings);
    const copies = ticketList(settings, "alpha").filter((t) => t.id === "ap-1");
    assert.deepEqual(
      copies.map((t) => t.status),
      ["done"],
    );
    assert.deepEqual(readdirSync(starting), []);
  });

  it("resumes a targeted recovery request after the target commits but before recovery records progress", async (t) => {
    const settings = makeCanonicalSettings(makeTmp());
    const op = "project.new";
    const first = newOpId();
    const second = newOpId();
    const recovery = newOpId();
    const rename = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith("/alpha") || dst.endsWith("/beta")) throw new Error("interrupted publish");
      return rename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      for (const [slug, opId] of [
        ["alpha", first],
        ["beta", second],
      ]) {
        const params = { slug };
        const reply = await sendUnaryFrame(settings, {
          op,
          params: { ...params, opId, payloadDigest: payloadDigest({ op, params }) },
        });
        assert.match(reply.error, /interrupted publish/);
      }
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    const recover = "ops.recover";
    const params = { targetOpId: first };
    const request = {
      op: recover,
      params: { ...params, opId: recovery, payloadDigest: payloadDigest({ op: recover, params }) },
    };
    const interrupted = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${recovery}.json`) && readOpIntent(settings.stateDir, first)?.status === "committed") {
        throw new Error("interrupted recovery result");
      }
      return rename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      const reply = await sendUnaryFrame(settings, request);
      assert.match(reply.error, /interrupted recovery result/);
    } finally {
      interrupted.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readOpIntent(settings.stateDir, recovery)?.status, "pending");
    assert.equal(readOpIntent(settings.stateDir, first)?.status, "committed");
    assert.equal(readOpIntent(settings.stateDir, second)?.status, "pending");
    const reply = await sendUnaryFrame(settings, request);
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.result, { recovered: [{ opId: first, op }], failed: [] });
    assert.deepEqual(await sendUnaryFrame(settings, request), reply);
    assert.equal(readOpIntent(settings.stateDir, second)?.status, "pending");
    const changed = { targetOpId: second };
    const conflict = await sendUnaryFrame(settings, {
      op: recover,
      params: { ...changed, opId: recovery, payloadDigest: payloadDigest({ op: recover, params: changed }) },
    });
    assert.equal(conflict.exitCode, 4);
  });

  it("replays charter, ticket, and record updates without rewriting their files", async () => {
    const root = makeTmp();
    const settings = makeCanonicalSettings(root);
    const project = await projectNew(settings, { slug: "alpha", key: "ap" });
    const ticket = await ticketNew(settings, project.slug, { title: "Set owner" });
    const record = await sendUnaryFrame(settings, {
      op: "record.error",
      params: {
        title: "Test record",
        id: "error-a",
        opId: newOpId(),
        payloadDigest: payloadDigest({ op: "record.error", params: { title: "Test record", id: "error-a" } }),
      },
    });
    assert.equal(record.ok, true);
    const cases = [
      { op: "charter.set", params: { slug: "alpha", patch: { purpose: "Updated" } }, path: project.charterPath },
      { op: "ticket.claim", params: { ticketId: ticket.id, owner: "test-owner" }, path: ticket.path },
      { op: "record.resolve", params: { id: "error-a", resolution: "Complete" }, path: record.result.path },
      {
        op: "run.rebuild_index",
        params: { slug: "alpha" },
        path: join(project.dir, "work", "runs-index.jsonl"),
      },
    ];
    for (const { op, params, path } of cases) {
      const opId = newOpId();
      const requestDigest = payloadDigest({ op, params });
      const response = await sendUnaryFrame(settings, {
        op,
        params: { ...params, opId, payloadDigest: requestDigest },
      });
      assert.equal(response.ok, true, JSON.stringify(response));
      assert.equal(readOpIntent(settings.stateDir, opId)?.status, "committed");
      const inode = statIdentity(path);
      const replay = await sendUnaryFrame(settings, { op, params: { ...params, opId, payloadDigest: requestDigest } });
      assert.deepEqual(replay, response);
      assert.deepEqual(statIdentity(path), inode);
    }
  });

  it("rejects disallowed ops and streams complete two-phase run.file commit + idempotent replay", async () => {
    const root = makeTmp();
    const settings = makeCanonicalSettings(root);
    const proj = await projectNew(settings, { slug: "alpha", key: "ap" });
    await projectNew(settings, { slug: "beta", key: "bt" });

    // 1. Disallowed op rejected cleanly.
    const c2s1 = new PassThrough();
    const s2c1 = new PassThrough();
    const srv1 = runRpcServer(settings, c2s1, s2c1).finally(() => s2c1.end());
    c2s1.write(`${JSON.stringify({ op: "shell.exec", params: {} })}\n`);
    c2s1.end();
    const chunks1 = [];
    for await (const c of s2c1) chunks1.push(String(c));
    await srv1;
    const errResp = JSON.parse(chunks1.join("").trim());
    assert.equal(errResp.ok, false);
    assert.equal(errResp.code, "rpc_disallowed_op");

    // 2. Full two-phase run.file commit over streams.
    const runSrc = join(root, "origin-run", "2026-11-26T05-00-00Z-rpc01");
    mkdirSync(runSrc, { recursive: true });
    writeFileSync(
      join(runSrc, "run.json"),
      JSON.stringify({ schema: "delegated-run.v1", id: "rpc01", producer: "delegated-runner", state: "succeeded" }),
    );
    writeFileSync(join(runSrc, "Big Notes.md"), "escaped over rpc stream");
    fs.chmodSync(join(runSrc, "Big Notes.md"), 0o600);
    writeFileSync(join(runSrc, "private-empty.md"), "", { mode: 0o600 });
    const { manifest, manifestSha256 } = buildRunManifest(runSrc, {
      producer: "delegated-runner",
      id: "rpc01",
      originalBasename: "2026-11-26T05-00-00Z-rpc01",
      normalizedDirName: "2026-11-26t05-00-00z-rpc01",
    });

    const opId = newOpId();
    const c2sInvalid = new PassThrough();
    const s2cInvalid = new PassThrough();
    const invalidServer = runRpcServer(settings, c2sInvalid, s2cInvalid).finally(() => s2cInvalid.end());
    const initParams = { opId, manifest, manifestSha256, producer: "delegated-runner", id: "rpc01" };
    const invalidRequests = [
      { op: "run.file", phase: "init", params: initParams },
      { op: "run.file", phase: "init", params: { ...initParams, payloadDigest: "0".repeat(64) } },
      runInit({ ...initParams, opId: "not-uuid" }),
    ];
    for (const req of invalidRequests) c2sInvalid.write(`${JSON.stringify(req)}\n`);
    c2sInvalid.end();
    const invalidChunks = [];
    for await (const chunk of s2cInvalid) invalidChunks.push(String(chunk));
    await invalidServer;
    assert.deepEqual(
      invalidChunks
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).exitCode),
      [2, 2, 2],
    );
    assert.equal(existsSync(join(settings.stateDir, "staging")), false);
    assert.equal(readOpIntent(settings.stateDir, opId), null);

    const c2s2 = new PassThrough();
    const s2c2 = new PassThrough();
    const srv2 = runRpcServer(settings, c2s2, s2c2);
    const receipt = await streamRunOverNdjson(c2s2, s2c2, {
      opId,
      sourcePath: runSrc,
      manifest,
      manifestSha256,
      producer: "delegated-runner",
      id: "rpc01",
      state: "succeeded",
      startedAt: null,
      endedAt: null,
      explicitVault: "sys",
      explicitProject: "alpha",
      attestedCwd: null,
      attestedSession: null,
      originFolderMap: [],
    });
    c2s2.end();
    await srv2;

    assert.equal(receipt.status, "committed_and_indexed");
    assert.equal(receipt.indexesVerified, true);
    assert.equal(verifyCommittedRunTree(receipt.destDir).ok, true);
    for (const file of manifest.entries) {
      if (file.type === "file" && file.mode === 0o600) {
        assert.equal(fs.statSync(join(receipt.destDir, file.stored_relpath)).mode & 0o777, 0o600);
      }
    }

    // 2b. True second committed RPC replay with identical opId + routing returns committed_and_indexed immediately!
    const c2sReplay = new PassThrough();
    const s2cReplay = new PassThrough();
    const srvReplay = runRpcServer(settings, c2sReplay, s2cReplay).finally(() => s2cReplay.end());
    const replayParams = {
      ...initParams,
      state: "succeeded",
      explicitVault: "sys",
      explicitProject: "alpha",
      originFolderMap: [],
    };
    c2sReplay.write(`${JSON.stringify(runInit(replayParams))}\n`);
    // Reusing the ID with a different request and a valid digest conflicts with the ledger.
    c2sReplay.write(`${JSON.stringify(runInit({ ...replayParams, explicitProject: "beta" }))}\n`);
    c2sReplay.end();
    const replayOut = [];
    for await (const c of s2cReplay) replayOut.push(String(c));
    await srvReplay;
    const replayReplies = replayOut
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(replayReplies[0]?.ok, true);
    assert.equal(replayReplies[0]?.phase, "committed_and_indexed");
    assert.equal(replayReplies[0]?.result?.destDir, receipt.destDir);
    assert.equal(replayReplies[1]?.ok, false);
    assert.equal(replayReplies[1]?.code, "op_id_conflict");
    assert.equal(replayReplies[1]?.exitCode, 4);

    // 3. Premature EOF after init cleans up .staging-* and commits nothing!
    const opAbort = newOpId();
    const abortManifest = { ...manifest, id: "rpc02", normalized_dirname: "2026-11-26t05-01-00z-rpc02" };
    const abortManifestSha = sha256(Buffer.from(`${JSON.stringify(abortManifest, null, 2)}\n`, "utf8"));
    const c2s3 = new PassThrough();
    const s2c3 = new PassThrough();
    const srv3 = runRpcServer(settings, c2s3, s2c3).finally(() => s2c3.end());
    const abortParams = {
      ...replayParams,
      opId: opAbort,
      manifest: abortManifest,
      manifestSha256: abortManifestSha,
      id: "rpc02",
    };
    c2s3.write(`${JSON.stringify(runInit(abortParams))}\n`);
    // Drop connection immediately without stage-verify or commit.
    c2s3.end();
    const out3 = [];
    for await (const c of s2c3) out3.push(String(c));
    await srv3;
    assert.equal(JSON.parse(out3.join("").trim()).phase, "ready");
    assert.deepEqual(readdirSync(join(settings.stateDir, "staging")), []);
    assert.equal(readOpIntent(settings.stateDir, opAbort), null);
    assert.equal(
      existsSync(join(proj.dir, "work", "2026-11-26t05-01-00z-rpc02")),
      false,
      "premature EOF committed nothing",
    );

    // 4. Rejects traversing opId on op.status and run.file init (exit 2) without touching outside files.
    const c2s4 = new PassThrough();
    const s2c4 = new PassThrough();
    const srv4 = runRpcServer(settings, c2s4, s2c4).finally(() => s2c4.end());
    c2s4.write(`${JSON.stringify({ op: "op.status", params: { opId: "../../escape" } })}\n`);
    c2s4.write(`${JSON.stringify(runInit({ ...abortParams, opId: "../bad-stage" }))}\n`);
    // 5. Rejects traversing dir stored_relpath in manifest at init BEFORE creating any directory!
    const evilManifest = {
      ...abortManifest,
      id: "rpc03",
      normalized_dirname: "2026-11-26t05-02-00z-rpc03",
      entries: [
        ...abortManifest.entries,
        { type: "dir", original_relpath: "sub", stored_relpath: "../../escaped-dir", mode: 0o755, escaped: false },
      ],
    };
    const evilManifestSha = sha256(Buffer.from(`${JSON.stringify(evilManifest, null, 2)}\n`, "utf8"));
    c2s4.write(
      `${JSON.stringify(
        runInit({
          ...abortParams,
          opId: newOpId(),
          manifest: evilManifest,
          manifestSha256: evilManifestSha,
          id: "rpc03",
        }),
      )}\n`,
    );
    c2s4.end();
    const out4 = [];
    for await (const c of s2c4) out4.push(String(c));
    await srv4;
    const replies4 = out4
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(replies4[0]?.ok, false);
    assert.equal(replies4[0]?.exitCode, 2);
    assert.equal(replies4[1]?.ok, false);
    assert.equal(replies4[1]?.exitCode, 2);
    assert.equal(replies4[2]?.ok, false);
    assert.equal(replies4[2]?.exitCode, 2);
    assert.equal(existsSync(join(root, "escaped-dir")), false, "evil manifest created no outside directory");

    // 6. Disconnects at EVERY phase (chunk + stage-verify) stage strictly outside project work/ and clean up <stateDir>/staging/!
    const stagingDirRoot = join(settings.stateDir, "staging");
    for (const dropAfter of ["chunk", "stage-verify", "commit"]) {
      const dropOp = newOpId();
      const dropSrc = join(root, `drop-${dropAfter}`, `2026-11-26T05-10-00Z-${dropAfter}`);
      mkdirSync(dropSrc, { recursive: true });
      writeFileSync(
        join(dropSrc, "run.json"),
        JSON.stringify({ schema: "delegated-run.v1", id: dropAfter, producer: "delegated-runner", state: "succeeded" }),
      );
      const builtDrop = buildRunManifest(dropSrc, {
        producer: "delegated-runner",
        id: dropAfter,
        originalBasename: `2026-11-26T05-10-00Z-${dropAfter}`,
        normalizedDirName: `2026-11-26t05-10-00z-${dropAfter}`,
      });
      const c2sD = new PassThrough();
      let droppedCommitReply = false;
      const s2cD = new Transform({
        transform(chunk, _encoding, done) {
          if (dropAfter === "commit" && JSON.parse(String(chunk)).phase === "committed_and_indexed") {
            droppedCommitReply = true;
            done();
          } else {
            done(null, chunk);
          }
        },
      });
      const srvD = runRpcServer(settings, c2sD, s2cD).finally(() => s2cD.end());
      const initRequest = `${JSON.stringify(
        runInit({
          ...replayParams,
          opId: dropOp,
          manifest: builtDrop.manifest,
          manifestSha256: builtDrop.manifestSha256,
          id: dropAfter,
        }),
      )}\n`;
      c2sD.write(initRequest);
      const runJsonBytes = Buffer.from(
        JSON.stringify({ schema: "delegated-run.v1", id: dropAfter, producer: "delegated-runner", state: "succeeded" }),
      );
      c2sD.write(
        `${JSON.stringify({
          op: "run.file",
          phase: "chunk",
          params: {
            opId: dropOp,
            stored_relpath: "run.json",
            offset: 0,
            data_b64: runJsonBytes.toString("base64"),
          },
        })}\n`,
      );
      if (dropAfter !== "chunk") {
        c2sD.write(`${JSON.stringify({ op: "run.file", phase: "stage-verify", params: { opId: dropOp } })}\n`);
      }
      if (dropAfter === "commit") {
        c2sD.write(`${JSON.stringify({ op: "run.file", phase: "commit", params: { opId: dropOp } })}\n`);
      }
      c2sD.end();
      const phaseReplies = [];
      for await (const chunk of s2cD) phaseReplies.push(String(chunk));
      await srvD;
      const phases = phaseReplies
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.ok(phases.every((reply) => reply.ok));
      assert.deepEqual(
        phases.map((reply) => reply.phase),
        dropAfter === "chunk" ? ["ready", "chunk_ack"] : ["ready", "chunk_ack", "staged"],
      );
      assert.equal(droppedCommitReply, dropAfter === "commit");
      assert.equal(
        readdirSync(join(proj.dir, "work")).some((n) => n.startsWith(".staging-")),
        false,
        "staging never created inside mutable project work/",
      );
      assert.equal(
        existsSync(stagingDirRoot) ? readdirSync(stagingDirRoot).length : 0,
        0,
        `disconnect after ${dropAfter} cleaned staging dir`,
      );
      const committedDir = join(proj.dir, "work", `2026-11-26t05-10-00z-${dropAfter}`);
      if (dropAfter === "commit") {
        assert.equal(readOpIntent(settings.stateDir, dropOp)?.status, "committed");
        assert.equal(verifyCommittedRunTree(committedDir).ok, true);
        const retryInput = new PassThrough();
        const retryOutput = new PassThrough();
        const retry = runRpcServer(settings, retryInput, retryOutput).finally(() => retryOutput.end());
        retryInput.end(initRequest);
        const retryChunks = [];
        for await (const chunk of retryOutput) retryChunks.push(String(chunk));
        await retry;
        const reply = JSON.parse(retryChunks.join("").trim());
        assert.equal(reply.phase, "committed_and_indexed");
        assert.equal(reply.result.destDir, committedDir);
      } else {
        assert.equal(readOpIntent(settings.stateDir, dropOp), null);
        assert.equal(existsSync(committedDir), false);
      }
    }

    // 7. Concurrent opId claimed between init and commit MUST fail closed exit 4 (op_id_conflict) without overwriting ledger!
    const raceOpId = newOpId();
    const raceSrc = join(root, "race-run", "2026-11-26T05-20-00Z-race01");
    mkdirSync(raceSrc, { recursive: true });
    const raceJson = JSON.stringify({
      schema: "delegated-run.v1",
      id: "race01",
      producer: "delegated-runner",
      state: "succeeded",
    });
    writeFileSync(join(raceSrc, "run.json"), raceJson);
    const builtRace = buildRunManifest(raceSrc, {
      producer: "delegated-runner",
      id: "race01",
      originalBasename: "2026-11-26T05-20-00Z-race01",
      normalizedDirName: "2026-11-26t05-20-00z-race01",
    });
    const c2sRace = new PassThrough();
    const s2cRace = new PassThrough();
    const srvRace = runRpcServer(settings, c2sRace, s2cRace).finally(() => s2cRace.end());
    /** @param {Record<string, unknown>} payload */
    const sendAndRead = (payload) =>
      new Promise((resolvePromise) => {
        const onData = (/** @type {Buffer} */ chunk) => {
          const line = String(chunk).trim();
          if (!line) return;
          s2cRace.off("data", onData);
          resolvePromise(JSON.parse(line.split("\n")[0] ?? "{}"));
        };
        s2cRace.on("data", onData);
        c2sRace.write(`${JSON.stringify(payload)}\n`);
      });
    const rInit = /** @type {any} */ (
      await sendAndRead(
        runInit({
          ...replayParams,
          opId: raceOpId,
          manifest: builtRace.manifest,
          manifestSha256: builtRace.manifestSha256,
          id: "race01",
        }),
      )
    );
    assert.equal(rInit.phase, "ready");
    await sendAndRead({
      op: "run.file",
      phase: "chunk",
      params: {
        opId: raceOpId,
        stored_relpath: "run.json",
        offset: 0,
        data_b64: Buffer.from(raceJson).toString("base64"),
      },
    });
    const rStaged = /** @type {any} */ (
      await sendAndRead({ op: "run.file", phase: "stage-verify", params: { opId: raceOpId } })
    );
    assert.equal(rStaged.phase, "staged");
    // Meanwhile another writer claims raceOpId for a ticket.new!
    await ticketNew(settings, "alpha", { title: "Intervening opId claimant", opId: raceOpId });
    const rCommit = /** @type {any} */ (
      await sendAndRead({ op: "run.file", phase: "commit", params: { opId: raceOpId } })
    );
    assert.equal(rCommit.ok, false);
    assert.equal(rCommit.code, "op_id_conflict");
    assert.equal(rCommit.exitCode, 4);
    c2sRace.end();
    await srvRace;

    // 8. decision.preview and run.preview work over RPC!
    const c2sPrev = new PassThrough();
    const s2cPrev = new PassThrough();
    const srvPrev = runRpcServer(settings, c2sPrev, s2cPrev).finally(() => s2cPrev.end());
    c2sPrev.write(
      `${JSON.stringify({ op: "run.preview", params: { explicitVault: "sys", explicitProject: "alpha" } })}\n`,
    );
    c2sPrev.write(
      `${JSON.stringify({ op: "decision.preview", params: { id: "dec-efefefefefef", explicitVault: "sys", explicitProject: "alpha" } })}\n`,
    );
    c2sPrev.end();
    const prevOut = [];
    for await (const c of s2cPrev) prevOut.push(String(c));
    await srvPrev;
    const prevReplies = prevOut
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(prevReplies[0]?.ok, true);
    assert.equal(prevReplies[0]?.result?.project, "alpha");
    assert.equal(prevReplies[1]?.ok, true);
    assert.equal(prevReplies[1]?.result?.project, "alpha");
  });
});
