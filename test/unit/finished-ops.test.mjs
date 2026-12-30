// The list of finished operations saves reads, and no state of it changes what a command finds or does.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
import { crc32 } from "node:zlib";
import { newOpId, sha256 } from "../../lib/io.mjs";
import { withLock } from "../../lib/lock.mjs";
import { projectMove } from "../../lib/move.mjs";
import { listOps, readOpIntent, recoverOps, writeOpIntent } from "../../lib/ops.mjs";
import { projectRename } from "../../lib/rename.mjs";
import { fileReviewCanonical } from "../../lib/reviews.mjs";
import { commitRunLocalCanonical, fileRunOrigin, verifyRunCanonical } from "../../lib/runs.mjs";
import { projectNew, ticketNew } from "../../lib/tickets.mjs";
import { unassignedAssign } from "../../lib/unassigned.mjs";
import { snapshot } from "../helpers/move-fixtures.mjs";
import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin");
const PRODUCER = "sample-agent";
const LIST = "finished-ops.jsonl";

/** @typedef {ReturnType<typeof setupEnv> & { root: string }} Env */
/** @typedef {Record<string, unknown>} Op */

/** @returns {Promise<Env>} */
async function setup() {
  const root = makeTmp();
  const env = { root, ...setupEnv(root) };
  await projectNew(env.settings, { slug: "alpha", key: "smp", repo: "example-org/sample-app" });
  return env;
}

/** @param {Env} env */
const listPath = (env) => join(env.stateDir, LIST);
/** @param {Env} env @param {string} opId */
const opFile = (env, opId) => join(env.stateDir, "ops", `${opId}.json`);
/** @param {Op[]} ops */
const idsOf = (ops) => ops.map((op) => String(op.opId));

/** Writes an operation file the way a program that knows nothing of the list does. @param {Env} env @param {Op} record */
function putOp(env, record) {
  const opId = String(record.opId ?? newOpId());
  const file = opFile(env, opId);
  const op = { schema: "projects.op.v1", payloadDigest: sha256(opId), createdAt: "2026-02-01T00:00:00Z", ...record };
  writeFileSync(`${file}.new`, `${JSON.stringify({ ...op, opId }, null, 2)}\n`);
  renameSync(`${file}.new`, file);
  return opId;
}

/** @param {Env} env @param {number} count */
function putFinished(env, count) {
  /** @type {string[]} */
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
    const common = { status: "committed", createdAt, committedAt: createdAt, vault: "sys" };
    const run = { producer: "earlier-agent", manifestSha256: sha256(`${i}`), destDir: `/old/${i}` };
    /** @type {Op[]} */
    const kinds = [
      { ...common, ...run, op: "run.file", id: `old-${i}`, bucketType: "unassigned" },
      { ...common, ...run, op: "unassigned.assign", itemKind: "run", itemId: `old-${i}`, sourceDir: `/inbox/${i}` },
      { ...common, op: "review.file", producer: "earlier-agent", reviewId: `rev-${sha256(`${i}`).slice(0, 32)}` },
      { ...common, op: "ticket.new", ticketId: `old-${i}` },
    ];
    ids.push(putOp(env, kinds[i % kinds.length] ?? {}));
  }
  return ids;
}

/** Runs `fn` and returns the IDs of the operation files it read. @param {() => unknown} fn */
async function opReads(fn) {
  const original = fs.readFileSync;
  /** @type {string[]} */
  const reads = [];
  fs.readFileSync = /** @type {typeof fs.readFileSync} */ (
    (/** @type {any} */ path, /** @type {any} */ options) => {
      if (typeof path === "string" && basename(dirname(path)) === "ops" && path.endsWith(".json")) {
        reads.push(basename(path, ".json"));
      }
      return original(path, options);
    }
  );
  syncBuiltinESMExports();
  try {
    await fn();
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  return reads.sort();
}

/** Looks up operations as every writing command does. @param {Env} env @param {Parameters<typeof listOps>[1]} [filter] */
const lookup = (env, filter = { status: "pending" }) =>
  withLock(env.stateDir, "vault", "vault-write", () => listOps(env.stateDir, filter));

/** Every operation in the folder, read without any help. @param {Env} env @returns {Op[]} */
function truth(env) {
  const dir = join(env.stateDir, "ops");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")))
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
}

/** Checks that a lookup finds exactly what the folder holds, with and without the lock. @param {Env} env @param {string} [when] */
async function assertTruth(env, when) {
  const all = truth(env);
  const pending = all.filter((op) => op.status === "pending");
  const committed = all.filter((op) => op.status === "committed");
  assert.deepEqual(listOps(env.stateDir, { status: "pending" }), pending, when);
  assert.deepEqual(await lookup(env), pending, when);
  assert.deepEqual(await lookup(env, {}), all, when);
  assert.deepEqual(await lookup(env, { status: "committed" }), committed, when);
}

/** @param {Env} env @param {string} runFolder @param {string | null} project */
const fileRunFolder = (env, runFolder, project) =>
  fileRunOrigin(env.settings, {
    runFolder,
    mode: "callback",
    env: project ? { PI_DELEGATED_RUN_PROJECT: project, PI_DELEGATED_RUN_VAULT: "sys" } : {},
    commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(env.settings, req),
    verifyFn: (/** @type {any} */ req) => verifyRunCanonical(env.settings, req),
  });

/** Files a run into `alpha`, or without a project into the inbox. @param {Env} env @param {string} id @param {string | null} [project] */
const fileRun = (env, id, project = "alpha") =>
  fileRunFolder(env, createSampleRun(join(env.root, "src"), { id, producer: PRODUCER, cwd: env.root }), project);

/** @param {string} seed */
function review(seed) {
  const digest = sha256(seed).slice(0, 32);
  const markdown = `# Review ${seed}\n`;
  return {
    schema: "projects.review-filing.v1",
    id: `rev-${digest}`,
    producer: "sample-reviewer",
    repository: "example-org/sample-app",
    fileName: `2026-01-02-pr-1-${digest}.md`,
    markdown,
    bytes: Buffer.byteLength(markdown),
    sha256: sha256(markdown),
    pullRequest: 1,
    base: null,
    head: null,
  };
}

/** @param {Env} env */
const environment = (env) => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: env.root,
  PROJECTS_CONFIG: join(env.root, "settings.json"),
  PROJECTS_STATE_DIR: env.stateDir,
});

/**
 * Runs a command to its end. The test's signal stops it when the test times out.
 * @param {Env} env @param {AbortSignal} signal @param {string} bin @param {string[]} args
 * @param {{ input?: string, vars?: NodeJS.ProcessEnv }} [opts]
 * @returns {Promise<{ status: number | null, killed: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
const run = (env, signal, bin, args, { input = "", vars = {} } = {}) =>
  new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(BIN, bin), ...args], {
      cwd: env.root,
      env: { ...environment(env), ...vars },
      signal,
      killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", fail);
    child.on("close", (status, killed) => done({ status, killed, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

/** Runs a command that must succeed and returns its JSON. @param {Parameters<typeof run>} args @returns {Promise<any>} */
const runOk = async (...args) => {
  const { status, stdout, stderr } = await run(...args);
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
};

describe("the list of finished operations", () => {
  it("lets a pending lookup read only the files that are not committed", async () => {
    const env = await setup();
    putFinished(env, 120);
    const superseded = putOp(env, { op: "decision.file", status: "superseded" });
    await lookup(env);
    const pending = putOp(env, { op: "ticket.new", status: "pending" });
    /** @type {Op[]} */
    let found = [];
    const reads = await opReads(async () => {
      found = await lookup(env);
    });
    assert.deepEqual(reads, [pending, superseded].sort());
    assert.deepEqual(idsOf(found), [pending]);
    assert.deepEqual(await opReads(() => listOps(env.stateDir, { status: "pending" })), reads, "without the lock");
  });

  /** @type {[string, (env: Env, seed: string) => Promise<unknown>][]} */
  const filings = [
    ["a run", (env, seed) => fileRun(env, `run-${seed}`)],
    ["a run without a project", (env, seed) => fileRun(env, `run-${seed}`, null)],
    ["a review", (env, seed) => fileReviewCanonical(env.settings, { envelope: review(seed) })],
    ["a ticket", (env, seed) => ticketNew(env.settings, "alpha", { title: `Sample ${seed}` })],
  ];
  for (const [name, file] of filings) {
    it(`files ${name} with as many reads after 120 finished operations as after a few`, async () => {
      const env = await setup();
      await file(env, "warm-up");
      await lookup(env);
      const few = await opReads(() => file(env, "first"));
      const finished = new Set(putFinished(env, 120));
      await lookup(env);
      const many = await opReads(() => file(env, "second"));
      assert.equal(many.filter((opId) => finished.has(opId)).length, 0);
      assert.equal(many.length, few.length);
    });
  }

  it("gives the results of a full read for runs that were promoted, moved, and renamed", async (t) => {
    // Operation times have one-second steps, so each of these steps gets its own minute.
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 1, 2) });
    const env = await setup();
    const { settings } = env;
    await projectNew(settings, { slug: "beta", key: "be" });
    putFinished(env, 40);
    await fileRun(env, "moved");
    await fileRun(env, "renamed");
    await fileRun(env, "promoted", null);
    await fileRun(env, "inbox", null);
    t.mock.timers.tick(60_000);
    await unassignedAssign(settings, { id: "promoted", project: "alpha" });
    t.mock.timers.tick(60_000);
    await projectMove(settings, { item: "moved", to: "beta" });
    t.mock.timers.tick(60_000);
    await projectRename(settings, "alpha", "gamma");
    putOp(env, { op: "decision.file", status: "superseded" });
    putOp(env, { op: "ticket.new", status: "pending", ticketId: "zz-1" });
    await assertTruth(env);

    const filedRun = (/** @type {string} */ id) => {
      const op = truth(env).find((entry) => entry.op === "run.file" && entry.id === id);
      assert.ok(op, id);
      return op;
    };
    const verifyAll = async () => {
      /** @type {Record<string, unknown>} */
      const owners = {};
      for (const id of ["moved", "renamed", "promoted", "inbox"]) {
        const res = /** @type {any} */ (await verifyRunCanonical(settings, /** @type {any} */ (filedRun(id))));
        assert.equal(res.ok, true, `${id}: ${res.error}`);
        owners[id] = res.projectSlug;
      }
      return owners;
    };
    const owners = { moved: "beta", renamed: "gamma", promoted: "gamma", inbox: null };
    assert.deepEqual(await verifyAll(), owners);
    rmSync(listPath(env), { force: true });
    assert.deepEqual(await verifyAll(), owners);

    // Only the finished operation still knows this run, so only it can refuse the same run with other content.
    const { runsIndexPath, unassignedIndexPath, destDir } = filedRun("inbox");
    for (const path of [runsIndexPath, unassignedIndexPath, destDir, join(env.stateDir, "runs")]) {
      rmSync(String(path), { recursive: true });
    }
    const again = createSampleRun(join(env.root, "other"), { id: "inbox", producer: PRODUCER, cwd: env.root });
    writeFileSync(join(again, "result.md"), "# Different\n");
    await assert.rejects(() => fileRunFolder(env, again, null), { code: "target_conflict", exitCode: 4 });
  });

  it("finds an operation added by a program that does not know the list", async () => {
    const env = await setup();
    putFinished(env, 8);
    await lookup(env);
    const opId = putOp(env, { op: "charter.set", status: "pending" });
    assert.deepEqual(idsOf(await lookup(env)), [opId]);
    putOp(env, { opId, op: "charter.set", status: "committed" });
    putFinished(env, 4);
    await assertTruth(env);
    assert.deepEqual(await opReads(() => lookup(env)), []);
  });

  it("does not trust the list after the operations folder was restored from a copy", async () => {
    const env = await setup();
    putFinished(env, 8);
    const opId = putOp(env, { op: "ticket.new", status: "pending" });
    const ops = join(env.stateDir, "ops");
    cpSync(ops, join(env.root, "copy"), { recursive: true });
    putOp(env, { opId, op: "ticket.new", status: "committed" });
    assert.deepEqual(await lookup(env), []);
    renameSync(ops, join(env.root, "gone"));
    renameSync(join(env.root, "copy"), ops);
    assert.deepEqual(idsOf(await lookup(env)), [opId]);
    await assertTruth(env);
  });

  it("forgets an operation whose file is gone, so its ID can be used again", async () => {
    const env = await setup();
    const [opId = ""] = putFinished(env, 8);
    await lookup(env);
    rmSync(opFile(env, opId));
    await lookup(env);
    putOp(env, { opId, op: "ticket.new", status: "pending" });
    assert.deepEqual(idsOf(await lookup(env)), [opId]);
  });

  it("returns the first result for a repeated operation ID that is in the list", async () => {
    const env = await setup();
    const { settings } = env;
    const opId = newOpId();
    const first = await ticketNew(settings, "alpha", { title: "Once", opId });
    const reviewId = newOpId();
    const envelope = review("once");
    const { receipt } = await fileReviewCanonical(settings, { envelope }, { opId: reviewId });
    await lookup(env);
    assert.deepEqual(await opReads(() => lookup(env)), [], "both are in the list");
    assert.deepEqual(await ticketNew(settings, "alpha", { title: "Once", opId }), first);
    assert.deepEqual((await fileReviewCanonical(settings, { envelope }, { opId: reviewId })).receipt, receipt);
    await assert.rejects(() => ticketNew(settings, "alpha", { title: "Other", opId }), { exitCode: 4 });
    assert.equal((await ticketNew(settings, "alpha", { title: "Next" })).id, "smp-2");
  });
});

/** The list holds its header and then each committed operation once, and nothing else. @param {Env} env */
function assertSound(env) {
  const lines = readFileSync(listPath(env), "utf8").split("\n");
  assert.equal(lines.pop(), "", "the last line is complete");
  const values = lines.map((line) => {
    assert.equal(line.slice(0, 9), `${crc32(line.slice(9)).toString(16).padStart(8, "0")} `, `damaged: ${line}`);
    return JSON.parse(line.slice(9));
  });
  assert.equal(values.shift().schema, "projects.finished-ops.v1");
  const committed = truth(env).filter((op) => op.status === "committed");
  assert.deepEqual(values.map(([opId]) => opId).sort(), idsOf(committed).sort());
}

it("a damaged operation file is named by the command that it stops", async () => {
  const { settings, stateDir } = setupEnv(makeTmp());
  const opId = newOpId();
  await projectNew(settings, { slug: "alpha", key: "al" });
  const path = join(stateDir, "ops", `${opId}.json`);
  for (const text of ["", `{"schema":"projects.op.v1","opId":"${opId}`]) {
    writeFileSync(path, text);
    await assert.rejects(
      () => ticketNew(settings, "alpha", { title: "First" }),
      (/** @type {any} */ err) => err.code === "op_unreadable" && err.exitCode === 1 && err.message.includes(path),
    );
  }
});

describe("a list that cannot be trusted", () => {
  /** @param {string} path @param {string | RegExp} from @param {string} to */
  const edit = (path, from, to) => {
    const before = readFileSync(path, "utf8");
    const after = before.replace(from, to);
    assert.notEqual(after, before, `the list holds ${from}`);
    writeFileSync(path, after);
  };
  /** @type {Record<string, (path: string) => void>} */
  const states = {
    missing: (path) => rmSync(path),
    empty: (path) => writeFileSync(path, ""),
    "cut off in its last line": (path) => writeFileSync(path, readFileSync(path).subarray(0, -9)),
    "missing its last line end": (path) => writeFileSync(path, readFileSync(path).subarray(0, -1)),
    "full of other bytes": (path) => writeFileSync(path, Buffer.alloc(4096, 0xa7)),
    "holding a line of zeros": (path) => appendFileSync(path, `${"\0".repeat(80)}\n`),
    "naming another run": (path) => edit(path, "the-run", "not-run"),
    // These lines have a right checksum: one without an entry, the header once more, and an entry once more.
    "holding a line without an entry": (path) => edit(path, "\n", "\n00000000 \n"),
    "holding an entry of another shape": (path) =>
      edit(path, "\n", `\n${crc32("[7]").toString(16).padStart(8, "0")} [7]\n`),
    "repeating its first line": (path) => edit(path, /^(.*\n)/, "$1$1"),
    "repeating an entry": (path) => edit(path, /\n(.*\n)/, "\n$1$1"),
    "from another format version": (path) => edit(path, "finished-ops.v1", "finished-ops.v2"),
    "a link": (path) => {
      renameSync(path, `${path}.real`);
      symlinkSync(`${path}.real`, path);
    },
  };
  for (const [name, change] of Object.entries(states)) {
    it(`changes no result and is repaired when it is ${name}`, async () => {
      const env = await setup();
      putFinished(env, 12);
      await fileRun(env, "the-run");
      const pending = putOp(env, { op: "charter.set", status: "pending" });
      await lookup(env);
      const filed = idsOf(truth(env).filter((op) => op.id === "the-run"));
      change(listPath(env));
      assert.deepEqual(idsOf(listOps(env.stateDir, { status: "pending" })), [pending]);
      const mine = listOps(env.stateDir, { run: { producer: PRODUCER, id: "the-run" } });
      assert.deepEqual(
        idsOf(mine).filter((opId) => filed.includes(opId)),
        filed,
      );
      await lookup(env);
      assert.deepEqual(await opReads(() => lookup(env)), [pending], "one lookup repairs the list");
      assertSound(env);
      await assertTruth(env);
      assert.equal(fs.lstatSync(listPath(env)).isFile(), true);
    });
  }

  it("still files when the list can be neither written nor read", async () => {
    const env = await setup();
    putFinished(env, 12);
    await lookup(env);
    for (const mode of [0o400, 0o000]) {
      chmodSync(listPath(env), mode);
      const ticket = await ticketNew(env.settings, "alpha", { title: `Mode ${mode}` });
      assert.ok(existsSync(ticket.path));
      await assertTruth(env, `mode ${mode}`);
    }
  });

  it("still files when the list cannot be saved at all", async () => {
    const env = await setup();
    putFinished(env, 12);
    rmSync(listPath(env), { force: true });
    mkdirSync(listPath(env));
    const before = readdirSync(env.stateDir);
    const ticket = await ticketNew(env.settings, "alpha", { title: "Saved" });
    assert.ok(existsSync(ticket.path));
    await assertTruth(env);
    assert.deepEqual(readdirSync(env.stateDir), before, "no temporary file stays");
  });

  it("does not name an operation before the disk has it", async (t) => {
    const env = await setup();
    putFinished(env, 6);
    await lookup(env);
    const before = readFileSync(listPath(env), "utf8");
    const [opId = ""] = putFinished(env, 1);
    const patch = t.mock.method(fs, "fsyncSync", () => {
      throw new Error("the disk did not answer");
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await lookup(env), []);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(listPath(env), "utf8"), before);
    await lookup(env);
    assert.ok(readFileSync(listPath(env), "utf8").includes(opId));
  });

  it("is private to its owner", async () => {
    const env = await setup();
    await lookup(env);
    assert.equal(statSync(listPath(env)).mode & 0o777, 0o600);
  });
});

/**
 * Kills the command right after its Nth rename, or halfway through a write to the list.
 * @param {Env} env @param {number | "append"} step @returns {NodeJS.ProcessEnv}
 */
function crashAt(env, step) {
  const preload = join(env.root, "crash.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { renameSync, openSync, writeSync } = fs;
const die = () => { process.kill(process.pid, "SIGKILL"); for (;;); };
const at = ${JSON.stringify(step)};
let renames = 0;
let list = null;
fs.renameSync = (from, to) => { renameSync(from, to); renames += 1; if (renames === at) die(); };
fs.openSync = (path, ...rest) => {
  const fd = openSync(path, ...rest);
  if (String(path).endsWith("/${LIST}")) list = fd;
  return fd;
};
fs.writeSync = (fd, data, ...rest) => {
  if (at !== "append" || fd !== list) return writeSync(fd, data, ...rest);
  writeSync(fd, Buffer.from(data).subarray(0, 30));
  die();
};
syncBuiltinESMExports();
`,
  );
  return { NODE_OPTIONS: `--import=${preload}` };
}

describe("a crash around the list", () => {
  /** @param {Env} env @param {AbortSignal} signal @param {string} when */
  const assertRecovers = async (env, signal, when) => {
    const pending = truth(env).filter((op) => op.status === "pending").length;
    assert.equal((await runOk(env, signal, "project", ["check", "--json"])).stats.pendingOps, pending, when);
    await assertTruth(env, when);
    const { recovered, failed } = await recoverOps(env.settings);
    assert.deepEqual([recovered.length, failed.length], [pending, 0], when);
    assert.deepEqual(await lookup(env), [], when);
    await assertTruth(env, when);
  };

  for (const listed of [true, false]) {
    it(`leaves the truth to the next command after every rename, ${listed ? "with" : "without"} a list`, async (t) => {
      let step = 1;
      for (; ; step += 1) {
        const env = await setup();
        putFinished(env, 6);
        if (listed) await lookup(env);
        else rmSync(listPath(env), { force: true });
        const vars = crashAt(env, step);
        const res = await run(env, t.signal, "project", ["ticket", "new", "alpha", "--title", "Crash"], { vars });
        if (res.killed !== "SIGKILL") {
          assert.equal(res.status, 0, res.stderr);
          break;
        }
        await assertRecovers(env, t.signal, `after a crash at rename ${step}`);
        await ticketNew(env.settings, "alpha", { title: "Next" });
        const ids = truth(env).flatMap((op) => (op.op === "ticket.new" ? [op.ticketId] : []));
        assert.equal(new Set(ids).size, ids.length, "each ticket ID was given once");
      }
      assert.ok(step > 4, `crashed at ${step - 1} steps`);
    });
  }

  it("leaves the truth to the next command after a half-written line", async (t) => {
    const env = await setup();
    putFinished(env, 6);
    await lookup(env);
    putFinished(env, 2);
    const before = statSync(listPath(env), { throwIfNoEntry: false })?.size ?? 0;
    const vars = crashAt(env, "append");
    const res = await run(env, t.signal, "project", ["ticket", "new", "alpha", "--title", "Crash"], { vars });
    assert.equal(res.killed, "SIGKILL", res.stderr);
    assert.equal(statSync(listPath(env)).size, before + 30, "the crash cut a line off");
    await assertRecovers(env, t.signal, "after a crash in the list");
    assert.deepEqual(await opReads(() => lookup(env)), []);
  });
});

describe("processes that share the list", () => {
  it("files everything exactly once when filings and a recovery run at the same time", async (t) => {
    const env = await setup();
    putFinished(env, 40);
    // An interrupted ticket for the recovery to finish: its file is published and its operation is still pending.
    const first = await ticketNew(env.settings, "alpha", { title: "Interrupted" });
    const intent = truth(env).find((op) => op.ticketId === first.id);
    assert.ok(intent);
    writeOpIntent(env.stateDir, { ...intent, status: "pending" });
    await lookup(env);

    const same = JSON.stringify(review("same"));
    const [recovery, one, two, ...receipts] = await Promise.all([
      runOk(env, t.signal, "project", ["recover-ops", "--json"]),
      runOk(env, t.signal, "project", ["ticket", "new", "alpha", "--title", "One", "--json"]),
      runOk(env, t.signal, "project", ["ticket", "new", "alpha", "--title", "Two", "--json"]),
      runOk(env, t.signal, "project-file-review", [], { input: same }),
      runOk(env, t.signal, "project-file-review", [], { input: same }),
      runOk(env, t.signal, "project-file-review", [], { input: JSON.stringify(review("another")) }),
    ]);
    assert.deepEqual(recovery.failed, []);
    assert.deepEqual([one.id, two.id].sort(), ["smp-2", "smp-3"]);
    assert.deepEqual(receipts[0], receipts[1]);
    const reviews = join(env.root, "v-sys", "projects", "alpha", "evidence", "reviews");
    assert.equal(readdirSync(reviews).length, 2);
    assert.equal(readOpIntent(env.stateDir, String(intent.opId))?.status, "committed");
    assert.equal(truth(env).filter((op) => op.status !== "committed").length, 0);
    await assertTruth(env);
    assert.deepEqual(await opReads(() => lookup(env)), []);
  });
});

describe("who writes the list", () => {
  it("is no command that only reads, whether the list is missing, damaged, or behind", async (t) => {
    const env = await setup();
    putFinished(env, 6);
    const commands = [
      ["list"],
      ["show", "alpha"],
      ["path", "alpha"],
      ["check"],
      ["unassigned", "list"],
      ["ticket", "list", "alpha"],
    ];
    const behind = async () => {
      await lookup(env);
      putFinished(env, 3);
    };
    /** @type {[string, () => unknown][]} */
    const states = [
      ["missing", () => rmSync(listPath(env), { force: true })],
      ["damaged", () => writeFileSync(listPath(env), "not a list\n")],
      ["behind", behind],
    ];
    for (const [name, make] of states) {
      await make();
      const before = snapshot(env.root);
      for (const args of commands) {
        await runOk(env, t.signal, "project", [...args, "--json"]);
      }
      assert.deepEqual(snapshot(env.root), before, name);
    }
  });

  it("is only a holder of vault-write", async () => {
    const env = await setup();
    putFinished(env, 6);
    rmSync(listPath(env), { force: true });
    const elsewhere = join(env.root, "other-state");
    await withLock(env.stateDir, "index", "index-sample", () => listOps(env.stateDir));
    await withLock(elsewhere, "vault", "vault-write", () => listOps(env.stateDir));
    assert.equal(existsSync(listPath(env)), false);
    await withLock(env.stateDir, "vault", "vault-write", () =>
      withLock(env.stateDir, "index", "index-sample", () => listOps(env.stateDir)),
    );
    assert.equal(existsSync(listPath(env)), true);
  });
});
