import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { MANIFEST_FILENAME } from "../../lib/run-verify.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectCheck, projectNew } from "../../lib/tickets.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BIN_PROJECT = join(REPO, "bin", "project");

function setup() {
  const root = tempDir("projects-work-notes-test-");
  const configPath = join(root, "settings.json");
  const stateDir = join(root, "state");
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
    }),
  );
  return { root, configPath, stateDir, settings: loadSettings({ configPath, stateDir }) };
}

/** @param {ReturnType<typeof setup>} env @param {string[]} args */
function runProject(env, args) {
  return runCommand(BIN_PROJECT, args, {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: env.root,
      PROJECTS_CONFIG: env.configPath,
      PROJECTS_STATE_DIR: env.stateDir,
    },
  });
}

describe("what work/ and the project root hold", () => {
  it("project path --class work prints the path as before and a note on standard error", async () => {
    const env = setup();
    const p = await projectNew(env.settings, { slug: "alpha", key: "ap" });

    const work = await runProject(env, ["path", "alpha", "--class", "work"]);
    assert.equal(work.status, 0, work.stderr);
    assert.equal(work.stdout.trim(), join(p.dir, "work"));
    assert.match(work.stderr, /filed delegated runs/);
    assert.match(work.stderr, /design\/.*artifacts\/.*evidence\/.*plans\//);

    const json = await runProject(env, ["path", "alpha", "--class", "work", "--json"]);
    assert.equal(JSON.parse(json.stdout).path, join(p.dir, "work"));
    assert.match(json.stderr, /filed delegated runs/);

    const plans = await runProject(env, ["path", "alpha", "--class", "plans"]);
    assert.equal(plans.status, 0, plans.stderr);
    assert.equal(plans.stderr, "");
  });

  it("project path notes work/ however the class is spelled", async () => {
    const env = setup();
    const p = await projectNew(env.settings, { slug: "alpha", key: "ap" });

    const upper = await runProject(env, ["path", "alpha", "--class", "WORK"]);
    assert.equal(upper.status, 0, upper.stderr);
    assert.equal(upper.stdout.trim(), join(p.dir, "work"));
    assert.match(upper.stderr, /filed delegated runs/);
  });

  it("project check notes a standard name used for the wrong kind of entry", async () => {
    const env = setup();
    const p = await projectNew(env.settings, { slug: "alpha", key: "ap" });
    mkdirSync(join(p.dir, "AGENTS.md"));
    rmSync(join(p.dir, "plans"), { recursive: true, force: true });
    writeFileSync(join(p.dir, "plans"), "not a folder\n");

    const notes = projectCheck(env.settings).notes.join("\n");
    assert.match(notes, /sys\/alpha: AGENTS\.md /);
    assert.match(notes, /sys\/alpha: plans /);
  });

  it("project check notes documents in work/ and non-standard root entries without failing", async () => {
    const env = setup();
    const p = await projectNew(env.settings, { slug: "alpha", key: "ap" });
    const run = join(p.dir, "work", "2026-12-11t10-00-00z-run1");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, MANIFEST_FILENAME), "{}");
    writeFileSync(join(run, "result.md"), "# Done\n");
    writeFileSync(join(p.dir, "work", "runs-index.jsonl"), "");
    writeFileSync(join(p.dir, "work", ".DS_Store"), "");
    writeFileSync(join(p.dir, "work", "inventory-report.md"), "# Report\n");
    mkdirSync(join(p.dir, "work", "old-review"));
    writeFileSync(join(p.dir, "work", "old-review", "verdict.md"), "# Verdict\n");
    for (const signpost of ["AGENTS.md", "CONTEXT.md"]) writeFileSync(join(p.dir, signpost), "# Signpost\n");
    mkdirSync(join(p.dir, ".obsidian"));
    writeFileSync(join(p.dir, "scratch-note.md"), "# Scratch\n");
    mkdirSync(join(p.dir, "checkpoints"));

    const res = projectCheck(env.settings);
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    const notes = res.notes.join("\n");
    assert.equal(res.notes.length, 4, notes);
    assert.match(notes, /sys\/alpha: work\/inventory-report\.md /);
    assert.match(notes, /sys\/alpha: work\/old-review /);
    assert.match(notes, /sys\/alpha: scratch-note\.md /);
    assert.match(notes, /sys\/alpha: checkpoints /);

    const cli = await runProject(env, ["check"]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal((cli.stdout.match(/^NOTE: /gm) ?? []).length, 4, cli.stdout);
  });

  it("project check notes nothing in a sealed project, which cannot change", async () => {
    const env = setup();
    const p = await projectNew(env.settings, { slug: "alpha", key: "ap" });
    writeFileSync(join(p.dir, "work", "inventory-report.md"), "# Report\n");
    writeFileSync(join(p.dir, SEALED_MANIFEST_FILE), "{}");
    assert.deepEqual(projectCheck(env.settings).notes, []);
  });
});
