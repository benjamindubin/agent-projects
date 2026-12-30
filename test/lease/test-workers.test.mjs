// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { tempDir } from "../helpers/temp.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Runs a program to its end on the test's signal and gives what it printed. A program that exits with a status other
 * than 0 fails the test, and the test's timeout stops one that hangs.
 * @param {AbortSignal} signal @param {string} file @param {string[]} args @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>}
 */
function output(signal, file, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, signal, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.once("error", reject);
    child.once("close", (code, killed) =>
      code === 0 ? resolve(out) : reject(new Error(`${file} ended with ${code ?? killed}: ${err}`)),
    );
  });
}

/**
 * What script/test-workers prints for one value of TEST_LEASE_CORES, or with it unset, and one value of
 * TEST_FILES_PER_CORE, or with it unset.
 * @param {AbortSignal} signal @param {string} [cores] @param {string} [filesPerCore]
 */
async function workers(signal, cores, filesPerCore = undefined) {
  const env = { ...process.env };
  delete env.TEST_LEASE_CORES;
  delete env.TEST_FILES_PER_CORE;
  if (cores !== undefined) env.TEST_LEASE_CORES = cores;
  if (filesPerCore !== undefined) env.TEST_FILES_PER_CORE = filesPerCore;
  return (await output(signal, join(repo, "script/test-workers"), [], env)).trim();
}

/**
 * The cores this test run itself may use: those of the lease it runs under, or undefined without one. A nested runner
 * starts no more workers than that.
 * @param {AbortSignal} signal
 */
async function enclosingLease(signal) {
  const cores = await workers(signal, process.env.TEST_LEASE_CORES);
  return cores ? Number(cores) : undefined;
}

/**
 * Starts node --test, given script/test-workers' count for a lease of `cores`, on four probe test files. Each probe
 * marks that it started, waits for a release file, then marks that it is done. A probe exits rather than wait on when
 * its runner is gone, or the process that started the runner is, so none outlives a killed runner or test. The runner
 * leads its own process group and stops on the test's signal, so the test's timeout ends it, and the test's cleanup
 * kills its group before the probes' folder is removed, pass or fail.
 * The probes get the pid of the process that started the runner, by default this test's, in TEST_WORKERS_OUTER_PID.
 * @param {import("node:test").TestContext} t @param {number} cores @param {number} [outer]
 */
async function startProbes(t, cores, outer = process.pid) {
  const count = await workers(t.signal, String(cores));
  // A count below what the case needs would leave the expected probes never all waiting: fail now, with no probes.
  assert.ok(Number(count) >= cores, `script/test-workers gives ${JSON.stringify(count)} for a ${cores}-core lease`);
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let runner;
  // Registered before the folder's removal, so it runs first.
  t.after(() => {
    try {
      if (runner?.pid) process.kill(-runner.pid, "SIGKILL");
    } catch {
      // The group has already ended.
    }
  });
  const dir = tempDir("test-workers-", t);
  const marks = join(dir, "marks");
  const release = join(dir, "release");
  mkdirSync(marks);
  const probes = [1, 2, 3, 4].map((n) => {
    const file = join(dir, `probe-${n}.test.mjs`);
    writeFileSync(
      file,
      `import { existsSync, writeFileSync } from "node:fs";
import { test } from "node:test";
const runner = process.ppid;
const outer = Number(process.env.TEST_WORKERS_OUTER_PID);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// The runner leads its own process group, so it can outlive the test that started it: watch both.
const runnerAlive = () => process.ppid === runner && alive(runner) && alive(outer);
test("probe", async () => {
  writeFileSync(${JSON.stringify(join(marks, `started-${n}`))}, "");
  while (!existsSync(${JSON.stringify(release)})) {
    if (!runnerAlive()) process.exit(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  writeFileSync(${JSON.stringify(join(marks, `done-${n}`))}, "");
});
`,
    );
    return file;
  });
  // A runner started inside a test inherits NODE_TEST_CONTEXT and would report to this one instead of running.
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, TEST_WORKERS_OUTER_PID: String(outer) };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ["--test", `--test-concurrency=${count}`, ...probes], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    signal: t.signal,
  });
  runner = child;
  /** A launch failure, kept apart from the test's own cancellation, which also arrives as an error. @type {Error | undefined} */
  let launchError;
  child.on("error", (error) => {
    if (error.name !== "AbortError") launchError ??= error;
  });
  let printed = "";
  child.stdout?.on("data", (chunk) => (printed += chunk));
  child.stderr?.on("data", (chunk) => (printed += chunk));
  /** @type {Promise<number | null>} */
  const exited = new Promise((resolve) => child.once("close", (code) => resolve(code)));
  return {
    dir,
    marks,
    release,
    runner: child,
    exited,
    /** The runner's output, and why it could not start, if it could not. */
    printed: () => (launchError ? `the runner could not start: ${launchError.message}\n${printed}` : printed),
  };
}

/**
 * The probe processes still running from a folder, leaving out the runner, whose own arguments name every probe.
 * @param {AbortSignal} signal @param {string} dir @param {number | undefined} runner
 */
async function probesRunning(signal, dir, runner) {
  const ps = await output(signal, "ps", ["-A", "-ww", "-o", "pid=,args="]);
  return ps
    .split("\n")
    .filter((line) => line.includes(join(dir, "probe-")) && Number(line.trim().split(/\s+/)[0]) !== runner).length;
}

/**
 * The most of the four probes that node --test, given script/test-workers' count for a lease of `cores`, had waiting
 * at once. Once `cores` probes wait, the test holds a moment, so a probe the count should keep out has time to start,
 * and then releases them all.
 * @param {import("node:test").TestContext} t @param {number} cores
 */
async function peakUnderLease(t, cores) {
  const { marks, release, exited, printed } = await startProbes(t, cores);
  let ended = false;
  exited.then(() => (ended = true));
  let most = 0;
  /** @type {number | undefined} */
  let reachedAt;
  try {
    while (!ended && !t.signal.aborted) {
      const names = readdirSync(marks);
      const waiting =
        names.filter((n) => n.startsWith("started-")).length - names.filter((n) => n.startsWith("done-")).length;
      most = Math.max(most, waiting);
      if (reachedAt === undefined && waiting >= cores) reachedAt = Date.now();
      if (reachedAt !== undefined && Date.now() - reachedAt >= 500) writeFileSync(release, "");
      await sleep(20);
    }
  } finally {
    // A test that fails or is stopped still lets every probe finish.
    writeFileSync(release, "");
  }
  assert.equal(await exited, 0, printed());
  // Every probe ran to its end, so a runner that leaves a file out cannot pass on its peak alone.
  const names = new Set(readdirSync(marks));
  for (const n of [1, 2, 3, 4]) assert.ok(names.has(`started-${n}`) && names.has(`done-${n}`), `probe ${n} ran`);
  return most;
}

test("script/test-workers gives the leased cores as the worker count, and nothing without a valid lease", async (t) => {
  assert.equal(await workers(t.signal, "1"), "1");
  assert.equal(await workers(t.signal, "2"), "2");
  assert.equal(await workers(t.signal, "12"), "12");
  for (const cores of [undefined, "", "0", "02", "-1", "2.5", "two", " 2"])
    assert.equal(await workers(t.signal, cores), "", `${cores}`);
});

test("TEST_FILES_PER_CORE multiplies the leased cores, counts as 1 when it is not a positive whole number, and adds nothing without a lease", async (t) => {
  assert.equal(await workers(t.signal, "8", "2"), "16");
  assert.equal(await workers(t.signal, "3", "1"), "3");
  for (const filesPerCore of ["", "0", "02", "-1", "1.5", "two"]) {
    assert.equal(
      await workers(t.signal, "8", filesPerCore),
      "8",
      `TEST_FILES_PER_CORE=${JSON.stringify(filesPerCore)}`,
    );
  }
  assert.equal(await workers(t.signal, undefined, "2"), "");
});

test("script/test runs two test files on each leased core, and its pool of checkers no more jobs than the leased cores", () => {
  const script = readFileSync(join(repo, "script/test"), "utf8");
  assert.match(script, /^TEST_FILES_PER_CORE=\$\{TEST_FILES_PER_CORE:-2\}$/m);
  assert.match(script, /^exec node "\$repo_root\/script\/test-pool\.mjs" /m);
  const plan = JSON.parse(readFileSync(join(repo, "script/test-plan.json"), "utf8"));
  const checkJobs = plan.jobs.filter(
    (/** @type {{ command?: string[] }} */ job) => Array.isArray(job.command) && job.command[0] === "script/check",
  );
  assert.ok(checkJobs.length > 0, "script/test-plan.json lists script/check jobs");
  for (const job of checkJobs) {
    assert.equal(job.checker, true, `${job.name} must set checker: true so it stays within leased cores`);
  }
});

test("with a 2-core lease, node --test given script/test-workers' count has at most 2 test files running at once", async (t) => {
  const lease = await enclosingLease(t.signal);
  if (lease !== undefined && lease < 2) {
    t.skip(`this run's lease grants ${lease} core, and the case needs 2`);
    return;
  }
  assert.equal(await peakUnderLease(t, 2), 2);
});

test("with a 1-core lease, node --test given script/test-workers' count runs one test file at a time", async (t) => {
  assert.equal(await peakUnderLease(t, 1), 1);
});

test("a probe whose runner is killed while it waits stops too", async (t) => {
  const { dir, marks, runner, exited, printed } = await startProbes(t, 1);
  let ended = false;
  exited.then(() => (ended = true));
  while (!readdirSync(marks).includes("started-1") && !t.signal.aborted) {
    // A runner that could not start, or ended before its probe did, fails the test now, with what it printed.
    if (ended) assert.fail(`the runner ended before its probe started (exit ${await exited}):\n${printed()}`);
    await sleep(20);
  }
  assert.equal(await probesRunning(t.signal, dir, runner.pid), 1, "one probe waits");
  process.kill(/** @type {number} */ (runner.pid), "SIGKILL");
  while ((await probesRunning(t.signal, dir, runner.pid)) > 0) await sleep(20);
});

/**
 * A stand-in for the test process that starts a runner: a program that waits until it is stopped, on the test's signal.
 * It resolves once the program has started, and rejects with the launch error when it cannot start.
 * @param {import("node:test").TestContext} t @param {string} [command]
 * @returns {Promise<import("node:child_process").ChildProcess>}
 */
async function outerStandIn(t, command = process.execPath) {
  const outer = spawn(command, ["-e", "process.stdin.resume()"], {
    stdio: ["pipe", "ignore", "ignore"],
    signal: t.signal,
  });
  t.after(() => outer.kill("SIGKILL"));
  // Only a started stand-in has a pid for the probes to watch. One that cannot start fails the test now, with why.
  await new Promise((resolve, reject) => {
    outer.once("spawn", resolve);
    outer.once("error", reject);
  });
  // The test's own cancellation stops it later, and arrives as an error too.
  outer.on("error", () => {});
  return outer;
}

test("a stand-in outer process that cannot start fails the test with its cause, before any probe starts", async (t) => {
  await assert.rejects(outerStandIn(t, "/nonexistent/node"), (/** @type {any} */ error) => error?.code === "ENOENT");
});

test("a probe whose outer test process is killed while it waits stops too, though its runner lives", async (t) => {
  // A stand-in for the test process that started the runner. The runner leads its own group, so it outlives it.
  const outer = await outerStandIn(t);
  const { dir, marks, runner, exited, printed } = await startProbes(t, 1, /** @type {number} */ (outer.pid));
  let ended = false;
  exited.then(() => (ended = true));
  while (!readdirSync(marks).includes("started-1") && !t.signal.aborted) {
    if (ended) assert.fail(`the runner ended before its probe started (exit ${await exited}):\n${printed()}`);
    await sleep(20);
  }
  assert.equal(await probesRunning(t.signal, dir, runner.pid), 1, "one probe waits");
  outer.kill("SIGKILL");
  // The runner lives on and starts the next probe file as each one stops, and every probe stops at once, so the runner
  // ends, with no probe left and none finished.
  assert.notEqual(await exited, 0, printed());
  assert.equal(await probesRunning(t.signal, dir, runner.pid), 0);
  assert.deepEqual(
    readdirSync(marks).filter((n) => n.startsWith("done-")),
    [],
  );
});

test("script/test hands over to the standard pool, every test group uses node-test, and this file runs alone", () => {
  const self = "test/lease/test-workers.test.mjs";
  assert.equal(fileURLToPath(import.meta.url), join(repo, self));
  const text = readFileSync(join(repo, "script/test"), "utf8");
  assert.match(text, /^exec node "\$repo_root\/script\/test-pool\.mjs" /m);
  const plan = JSON.parse(readFileSync(join(repo, "script/test-plan.json"), "utf8"));
  assert.equal(plan.schema, "test-plan.v1");
  const leaseJob = plan.jobs.find((/** @type {{ "node-test"?: string }} */ job) => job["node-test"] === self);
  assert.ok(leaseJob, "a node-test job for this file alone");
  const others = plan.jobs.filter((/** @type {{ name: string }} */ job) => job.name !== leaseJob.name);
  assert.ok(
    others.some((/** @type {{ "node-test"?: string }} */ job) => job["node-test"] === "test/unit/*.test.mjs"),
    "unit test job present",
  );
  assert.deepEqual(
    [...(leaseJob.after ?? [])].sort(),
    others.map((/** @type {{ name: string }} */ job) => job.name).sort(),
    "lease test must wait on every other job so it runs alone",
  );
  for (const job of others) {
    assert.doesNotMatch(String(job["node-test"] ?? ""), /test\/lease/, job.name);
  }
  const scripts = readdirSync(join(repo, "script"));
  assert.ok(scripts.includes("test-workers"));
  assert.ok(scripts.includes("test-pool.mjs"));
});

test("the code scan takes one file at a time under a one-core lease, two otherwise, and CHECK_SEMGREP_JOBS decides", async (t) => {
  const dir = tempDir("scan-jobs-", t);
  // The stand-in curl downloads nothing, and the stand-in Semgrep notes how it was called.
  writeFileSync(join(dir, "curl"), "#!/bin/sh\n", { mode: 0o700 });
  writeFileSync(join(dir, "semgrep"), '#!/bin/sh\necho "$*" > "$SCAN_CALL"\n', { mode: 0o700 });
  const call = join(dir, "call");
  /** @param {Record<string, string>} set */
  const jobs = async (set) => {
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, SCAN_CALL: call };
    for (const name of ["TEST_LEASE_CORES", "TEST_FILES_PER_CORE", "CHECK_SEMGREP_JOBS"]) delete env[name];
    rmSync(call, { force: true });
    await output(t.signal, join(repo, "script/check"), ["security"], { ...env, ...set });
    return /--jobs (\S+)/.exec(readFileSync(call, "utf8"))?.[1];
  };
  assert.equal(await jobs({}), "2");
  assert.equal(await jobs({ TEST_LEASE_CORES: "4" }), "2");
  assert.equal(await jobs({ TEST_LEASE_CORES: "1" }), "1");
  assert.equal(await jobs({ TEST_LEASE_CORES: "1", CHECK_SEMGREP_JOBS: "3" }), "3");
});
