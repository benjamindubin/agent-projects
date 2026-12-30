import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { commitRunLocalCanonical, fileRunOrigin, verifyRunCanonical } from "../../lib/runs.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectNew } from "../../lib/tickets.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN_PROJECT = join(REPO, "bin", "project");
const SESSION = "01a26178-eefa-7585-a2f5-57cbbd7c6668";

/** Settings with a home folder mapped to its own project, as every session starts there, and one mapped code repository. */
function setup() {
  const root = tempDir("projects-session-test-");
  const homeDir = join(root, "code", "home");
  const repoDir = join(root, "code", "alpha-repo");
  const recoveryRoot = join(root, "host-recovery");
  for (const dir of [homeDir, repoDir, recoveryRoot]) mkdirSync(dir, { recursive: true });
  const configPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      hostRecoveryRoots: [recoveryRoot],
      vaults: {
        sys: {
          root: join(root, "v-sys"),
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
        per: {
          root: join(root, "v-per"),
          kind: "personal",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
      folderMap: [
        { path: homeDir, project: "home", vault: "sys" },
        { path: repoDir, project: "alpha", vault: "sys" },
      ],
    }),
  );
  const settings = loadSettings({ configPath, stateDir });
  return { root, settings, configPath, stateDir, homeDir, repoDir, recoveryRoot };
}

/** @param {ReturnType<typeof setup>} env @param {string[]} args @param {Record<string, string>} [extra] */
function runProject(env, args, extra = {}) {
  /** @type {Record<string, string>} */
  const childEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: env.root,
    PROJECTS_CONFIG: env.configPath,
    PROJECTS_STATE_DIR: env.stateDir,
    ...extra,
  };
  return runCommand(process.execPath, [BIN_PROJECT, ...args], { env: childEnv });
}

/**
 * Files one attested Background Agents run through the callback path.
 * @param {ReturnType<typeof setup>} env
 * @param {{ id: string, cwd: string, sessionFolder: string, sessionId: string | null, extraEnv?: Record<string, string>,
 *   attested?: boolean }} run `attested: false` leaves out the host's record, so neither folder is attested.
 */
async function fileRun(env, { id, cwd, sessionFolder, sessionId, extraEnv = {}, attested = true }) {
  const folder = join(env.root, "runs", `2026-12-11T10-00-00Z-${id}`);
  mkdirSync(folder, { recursive: true });
  const session = { folder: sessionFolder, id: sessionId };
  writeFileSync(
    join(folder, "run.json"),
    JSON.stringify({
      schema: "delegated-run.v1",
      id,
      producer: "background-agents",
      cwd,
      session,
      state: "succeeded",
      startedAt: "2026-12-11T10:00:00Z",
      endedAt: "2026-12-11T10:01:00Z",
    }),
  );
  writeFileSync(join(folder, "result.md"), "# Done\n");
  if (attested)
    writeFileSync(join(env.recoveryRoot, `${id}.json`), JSON.stringify({ id, folder, origin: { cwd, session } }));
  return fileRunOrigin(env.settings, {
    runFolder: folder,
    mode: "callback",
    env: {
      PI_DELEGATED_RUN_FOLDER: folder,
      PI_DELEGATED_RUN_PRODUCER: "background-agents",
      PI_DELEGATED_RUN_ID: id,
      PI_DELEGATED_RUN_STATE: "succeeded",
      PI_DELEGATED_RUN_CWD: cwd,
      PI_DELEGATED_RUN_SESSION_FOLDER: sessionFolder,
      PI_DELEGATED_RUN_SESSION_ID: sessionId ?? "",
      ...extraEnv,
    },
    commitFn: (req) => commitRunLocalCanonical(env.settings, /** @type {any} */ (req)),
    verifyFn: (req) => verifyRunCanonical(env.settings, /** @type {any} */ (req)),
  });
}

describe("the session's project", () => {
  it("project open records the opened project for the session in an owner-only state file", async () => {
    const env = setup();
    await projectNew(env.settings, { slug: "beta", key: "bt" });

    const opened = await runProject(env, ["open", "beta", "--json"], { PI_SESSION_ID: SESSION });
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(JSON.parse(opened.stdout).sessionRecorded, true);

    const record = join(env.stateDir, "sessions", `${SESSION}.json`);
    assert.equal(statSync(record).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(record)).mode & 0o777, 0o700);
    const saved = JSON.parse(readFileSync(record, "utf8"));
    assert.equal(saved.schema, "projects.session-project.v1");
    assert.equal(saved.sessionId, SESSION);
    assert.equal(saved.project, "beta");
    assert.equal(saved.vault, "sys");
    assert.ok(Number.isFinite(Date.parse(saved.openedAt)));

    // The last project opened wins.
    await projectNew(env.settings, { slug: "gamma", key: "gm" });
    assert.equal((await runProject(env, ["open", "gamma"], { PI_SESSION_ID: SESSION })).status, 0);
    assert.equal(JSON.parse(readFileSync(record, "utf8")).project, "gamma");
  });

  it("project open records nothing without a usable session id, and says so", async () => {
    const env = setup();
    await projectNew(env.settings, { slug: "beta", key: "bt" });

    const plain = await runProject(env, ["open", "beta"]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /not recorded/i);
    const json = await runProject(env, ["open", "beta", "--json"], { PI_SESSION_ID: "../escape" });
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).sessionRecorded, false);
    assert.equal(existsSync(join(env.stateDir, "sessions")), false);
  });

  it("files a run from the home folder to the project its session opened", async () => {
    const env = setup();
    for (const [slug, key] of /** @type {[string, string][]} */ ([
      ["home", "hm"],
      ["alpha", "ap"],
      ["beta", "bt"],
    ])) {
      await projectNew(env.settings, { slug, key });
    }
    assert.equal((await runProject(env, ["open", "beta"], { PI_SESSION_ID: SESSION })).status, 0);

    const fromHome = await fileRun(env, {
      id: "home-run",
      cwd: env.homeDir,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
    });
    assert.equal(fromHome.bucketType, "assigned");
    assert.match(String(fromHome.destDir), /\/projects\/beta\/work\//);

    // A scratch working folder that maps to no project files to the session's project too.
    const scratch = join(env.root, "scratch");
    mkdirSync(scratch);
    const fromScratch = await fileRun(env, {
      id: "scratch-run",
      cwd: scratch,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
    });
    assert.match(String(fromScratch.destDir), /\/projects\/beta\/work\//);

    // A working folder that names its own project keeps it.
    const fromRepo = await fileRun(env, {
      id: "repo-run",
      cwd: env.repoDir,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
    });
    assert.match(String(fromRepo.destDir), /\/projects\/alpha\/work\//);

    // A working folder inside another project's vault folder keeps that project.
    const alphaDir = join(env.root, "v-sys", "projects", "alpha", "plans");
    mkdirSync(alphaDir, { recursive: true });
    const fromVault = await fileRun(env, {
      id: "vault-run",
      cwd: alphaDir,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
    });
    assert.match(String(fromVault.destDir), /\/projects\/alpha\/work\//);

    // An explicit vault that disagrees with the recorded one turns the session's project off.
    const otherVault = await fileRun(env, {
      id: "vault-mismatch-run",
      cwd: env.homeDir,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
      extraEnv: { PI_DELEGATED_RUN_VAULT: "per" },
    });
    assert.equal(otherVault.bucketType, "unassigned");
    assert.equal(otherVault.reason, "contradictory-domain");

    // Another session, with no record, routes as before.
    const other = await fileRun(env, {
      id: "other-run",
      cwd: env.homeDir,
      sessionFolder: env.homeDir,
      sessionId: "01a26178-0000-7000-8000-000000000000",
    });
    assert.match(String(other.destDir), /\/projects\/home\/work\//);
  });

  it("an explicit project beats the session's recorded project", async () => {
    const env = setup();
    for (const [slug, key] of /** @type {[string, string][]} */ ([
      ["home", "hm"],
      ["beta", "bt"],
      ["gamma", "gm"],
    ])) {
      await projectNew(env.settings, { slug, key });
    }
    assert.equal((await runProject(env, ["open", "beta"], { PI_SESSION_ID: SESSION })).status, 0);

    const res = await fileRun(env, {
      id: "explicit-run",
      cwd: env.homeDir,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
      extraEnv: { PI_DELEGATED_RUN_PROJECT: "gamma" },
    });
    assert.equal(res.bucketType, "assigned");
    assert.match(String(res.destDir), /\/projects\/gamma\/work\//);
  });

  it("a recorded session project gives no filing target when neither folder is attested", async () => {
    const env = setup();
    await projectNew(env.settings, { slug: "home", key: "hm" });
    await projectNew(env.settings, { slug: "beta", key: "bt" });
    assert.equal((await runProject(env, ["open", "beta"], { PI_SESSION_ID: SESSION })).status, 0);

    const res = await fileRun(env, {
      id: "unattested-run",
      cwd: env.homeDir,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
      attested: false,
    });
    assert.equal(res.bucketType, "unassigned");
    assert.equal(res.reason, "unattested-origin");
    assert.match(String(res.destDir), /\/unassigned\/unknown\/runs\//);
  });

  it("a sealed recorded project follows the explicit-project rule for sealed projects", async () => {
    const env = setup();
    await projectNew(env.settings, { slug: "home", key: "hm" });
    const beta = await projectNew(env.settings, { slug: "beta", key: "bt" });
    assert.equal((await runProject(env, ["open", "beta"], { PI_SESSION_ID: SESSION })).status, 0);
    writeFileSync(join(beta.dir, SEALED_MANIFEST_FILE), "{}");

    const res = await fileRun(env, {
      id: "sealed-run",
      cwd: env.homeDir,
      sessionFolder: env.homeDir,
      sessionId: SESSION,
    });
    assert.equal(res.bucketType, "unassigned");
    assert.equal(res.reason, "sealed-project");
  });
});
