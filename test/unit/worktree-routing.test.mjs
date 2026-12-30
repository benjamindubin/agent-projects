import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveGitCommonRoot } from "../../lib/io.mjs";
import { resolveFilingTarget } from "../../lib/routing.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { tempDir } from "../helpers/temp.mjs";

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });
}

/** A mapped clone with one linked worktree outside it. */
function setup() {
  const root = realpathSync(tempDir("projects-worktree-test-"));
  const clone = join(root, "code", "alpha-repo");
  const worktree = join(root, "worktrees", "alpha-feature");
  mkdirSync(clone, { recursive: true });
  git(clone, ["init", "-q"]);
  // A system or user Git setting that signs commits must not stop the fixture before routing is tested.
  git(clone, ["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "init"]);
  git(clone, ["worktree", "add", "-q", "-b", "feature", worktree]);
  const configPath = join(root, "settings.json");
  writeFileSync(
    configPath,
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
      folderMap: [{ path: clone, project: "alpha", vault: "sys" }],
    }),
  );
  const settings = loadSettings({ configPath, stateDir: join(root, "state") });
  const projects = [
    { slug: "alpha", vault: "sys", sealed: false, aliases: [], dir: join(root, "v-sys", "projects", "alpha") },
  ];
  return { root, clone, worktree, settings, projects };
}

/** @param {ReturnType<typeof setup>} env @param {string} cwd @param {string | null} cwdGitRoot */
function route(env, cwd, cwdGitRoot) {
  return resolveFilingTarget({
    kind: "run",
    explicitVault: null,
    explicitProject: null,
    attestedCwd: cwd,
    attestedSession: null,
    attestedCwdGitRoot: cwdGitRoot,
    settings: env.settings,
    projects: env.projects,
  });
}

describe("a working folder in a git worktree", () => {
  it("files to its main clone's folderMap project when the worktree exists on this computer", () => {
    const env = setup();
    const res = route(env, join(env.worktree), null);
    assert.equal(res.bucketType, "assigned");
    assert.equal(res.project?.slug, "alpha");
    assert.equal(res.reason, "folder-map");
  });

  it("files to the main clone's project from the origin's git root when the worktree is on another computer", () => {
    const env = setup();
    // The canonical host has no such folder. The origin resolved the worktree's main clone and sent it.
    const res = route(env, join(env.root, "elsewhere", "alpha-feature"), env.clone);
    assert.equal(res.bucketType, "assigned");
    assert.equal(res.project?.slug, "alpha");
  });

  it("finds the folder's own repository when a Git hook set another one", (t) => {
    const root = tempDir("projects-hook-test-", t);
    /** The least that Git takes for a repository. @param {string} name */
    const repository = (name) => {
      const folder = join(root, name);
      for (const part of ["objects", "refs"]) mkdirSync(join(folder, ".git", part), { recursive: true });
      writeFileSync(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
      return realpathSync(folder);
    };
    const [mine, other] = [repository("mine"), repository("other")];
    const hook = {
      GIT_DIR: join(other, ".git"),
      GIT_WORK_TREE: other,
      GIT_COMMON_DIR: join(other, ".git"),
      GIT_INDEX_FILE: join(other, ".git", "index"),
    };
    const saved = { ...process.env };
    t.after(() => {
      for (const name of Object.keys(hook)) delete process.env[name];
      Object.assign(process.env, saved);
    });
    Object.assign(process.env, hook);
    assert.equal(resolveGitCommonRoot(mine), mine);
  });

  it("routes a plain folder and a folder with a broken .git file as unmapped, without error", () => {
    const env = setup();
    const plain = join(env.root, "scratch");
    mkdirSync(plain);
    const broken = join(env.root, "broken-worktree");
    mkdirSync(broken);
    writeFileSync(join(broken, ".git"), `gitdir: ${join(env.root, "missing", ".git", "worktrees", "gone")}\n`);

    assert.equal(resolveGitCommonRoot(broken), null);
    for (const folder of [plain, broken]) {
      const res = route(env, folder, resolveGitCommonRoot(folder));
      assert.equal(res.bucketType, "unassigned");
      assert.equal(res.reason, "unmapped-origin");
    }
    // The filer resolves the same main clone for the worktree.
    assert.equal(resolveGitCommonRoot(env.worktree), env.clone);
  });
});
