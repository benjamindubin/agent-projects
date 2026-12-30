// Shared setup for the `project move` tests: a throwaway vault driven through the real `bin/project`.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../lib/io.mjs";
import { runCommand } from "./run-command.mjs";
import { tempDir } from "./temp.mjs";

export const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../../bin");

/** @typedef {{ code: number | null, stdout: string, stderr: string }} Outcome */

/** Creates two active projects, `sample-project` (key `smp`) and `other-project` (key `oth`), in one vault. */
export async function makeMoveEnv() {
  const root = tempDir("projects-move-test-");
  const vault = join(root, "vault");
  const stateDir = join(root, "state");
  const configPath = join(root, "settings.json");
  mkdirSync(join(vault, "projects"), { recursive: true });
  const vaultConfig = {
    kind: "system",
    projectsDir: "projects",
    archiveDir: "archive/projects",
    recordsDir: "records",
  };
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "main",
      recordsVault: "main",
      unassignedRoot: join(root, "unassigned"),
      vaults: {
        main: { ...vaultConfig, root: vault },
        second: { ...vaultConfig, root: join(root, "vault-second") },
      },
    }),
  );
  const env = {
    ...process.env,
    HOME: root,
    PROJECTS_CONFIG: configPath,
    PROJECTS_STATE_DIR: stateDir,
    PROJECTS_RELAY_MODE: "",
    PI_SESSION_ID: "",
  };

  /** @param {string[]} args @param {{ env?: Record<string, string>, cwd?: string, bin?: string, input?: string }} [opts] @returns {Promise<Outcome>} */
  const run = async (args, opts = {}) => {
    const res = await runCommand(process.execPath, [join(BIN, opts.bin ?? "project"), ...args], {
      cwd: opts.cwd ?? root,
      env: { ...env, ...opts.env },
      input: opts.input ?? "",
    });
    return { code: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  /** Runs a command that must succeed and returns its JSON. @param {string[]} args @param {Parameters<typeof run>[1]} [opts] @returns {Promise<any>} */
  const json = async (args, opts) => {
    const res = await run([...args, "--json"], opts);
    assert.equal(res.code, 0, `${args.join(" ")}: ${res.stderr}${res.stdout}`);
    return JSON.parse(res.stdout);
  };
  /** @param {string} rel Path under the vault's `projects/`. */
  const at = (rel) => join(vault, "projects", ...rel.split("/"));
  /** @param {string} rel @param {string | Buffer} content */
  const put = (rel, content) => {
    mkdirSync(dirname(at(rel)), { recursive: true });
    writeFileSync(at(rel), content);
    return at(rel);
  };
  /** @param {string} rel */
  const read = (rel) => readFileSync(at(rel), "utf8");

  await json(["new", "sample-project", "--key", "smp"]);
  await json(["new", "other-project", "--key", "oth"]);
  return { root, vault, stateDir, configPath, env, run, json, at, put, read };
}

/** @typedef {Awaited<ReturnType<typeof makeMoveEnv>>} MoveEnv */

/**
 * Every file under a folder with its content, for before-and-after comparisons.
 * @param {string} dir
 * @returns {Record<string, string>}
 */
export function snapshot(dir) {
  /** @type {Record<string, string>} */
  const files = {};
  const walk = (/** @type {string} */ cur) => {
    if (!existsSync(cur)) return;
    for (const name of readdirSync(cur).sort()) {
      const path = join(cur, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        files[`${relative(dir, path)}/`] = "folder";
        walk(path);
      } else files[relative(dir, path)] = readFileSync(path).toString("base64");
    }
  };
  walk(dir);
  return files;
}

/** Seals a project the way a historical import does. @param {MoveEnv} env @param {string} slug */
export function seal(env, slug) {
  const files = Object.entries(snapshot(env.at(slug)))
    .filter(([, content]) => content !== "folder")
    .map(([relpath, content]) => {
      const bytes = Buffer.from(content, "base64");
      return { relpath, size: bytes.length, sha256: sha256(bytes) };
    });
  env.put(`${slug}/.sealed-historical-manifest.json`, JSON.stringify({ file_count: files.length, files }));
}

/** The text of a filed owner decision. @param {string} id @param {string} [question] */
export function decisionText(id, question = "Which format?") {
  return [
    "---",
    "schema: pi-decisions.record.v1",
    `decision_id: ${id}`,
    "date: 2026-02-01",
    "project: sample-project",
    "vault: main",
    "---",
    "",
    "# Pick a format",
    "",
    "## Question",
    "",
    question,
    "",
    "## Owner's answer (verbatim, captured)",
    "",
    "> Plain files",
    "",
    "Note: none",
    "",
  ].join("\n");
}

/** Files a decision through the real callback command. @param {MoveEnv} env @param {string} id @param {string} markdown @param {"write" | "interpret"} [op] */
export function fileDecision(env, id, markdown, op = "write") {
  const bytes = Buffer.from(markdown);
  return env.run([], {
    bin: "project-file-decision",
    input: JSON.stringify({
      schema: "pi-decisions.filing.v1",
      op,
      id,
      fileName: `2026-02-01-pick-a-format-${id}.md`,
      markdown,
      bytes: bytes.length,
      sha256: sha256(bytes),
      front: { project: "sample-project", vault: "main" },
    }),
  });
}

/** Files one finished run into `sample-project`. @param {MoveEnv} env @param {string} id @param {string} [result] */
export async function fileRun(env, id, result = "# Done\n") {
  const backlog = join(env.root, `backlog-${id}`);
  const folder = join(backlog, `2026-03-01t00-00-00z-${id}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "run.json"),
    JSON.stringify({ schema: "delegated-run.v1", id, producer: "sample-runner", state: "succeeded" }),
  );
  writeFileSync(join(folder, "result.md"), result);
  await env.json([
    "reconcile-runs",
    "--source-dir",
    backlog,
    "--apply",
    "--project",
    "sample-project",
    "--vault",
    "main",
  ]);
  return { name: `2026-03-01t00-00-00z-${id}`, folder, backlog };
}

/** Puts a stand-in `ssh` on PATH that runs the real `project-rpc` against this vault. @param {MoveEnv} env */
export function sshClientEnv(env) {
  const bin = join(env.root, "shim");
  mkdirSync(bin);
  const shim = join(bin, "ssh");
  writeFileSync(
    shim,
    `#!/bin/sh\nPROJECTS_CONFIG='${env.configPath}' PROJECTS_STATE_DIR='${env.stateDir}' exec '${process.execPath}' '${join(BIN, "project-rpc")}'\n`,
  );
  chmodSync(shim, 0o755);
  const config = join(env.root, "client.json");
  writeFileSync(
    config,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "ssh" },
      remote: { host: "example.test", identityFile: join(env.root, "key") },
    }),
  );
  return {
    PATH: `${bin}:${process.env.PATH}`,
    PROJECTS_CONFIG: config,
    PROJECTS_STATE_DIR: join(env.root, "client-state"),
  };
}
