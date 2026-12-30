// The commands run in whatever folder is open, which may come from an archive or a shared drive. These tests put
// stand-ins for git, ssh, and python3 in that folder and run the real commands there: none of the stand-ins may run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { sha256 } from "../../lib/io.mjs";
import { decisionText, makeMoveEnv, sshClientEnv } from "../helpers/move-fixtures.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

// The fixtures make their own repositories, so a caller's repository or Git settings must not reach them.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
delete process.env.PYTHONPATH;

const REPO = fileURLToPath(new URL("../../", import.meta.url));

const FILED_ID = ["dec", "00000000a001"].join("-");
const SEARCHED_ID = ["dec", "00000000a002"].join("-");

/** The installed program, as an absolute path. @param {string} name */
function installed(name) {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // Not in this folder.
    }
  }
  throw new Error(`these tests need ${name}`);
}

/** @param {string} path @param {string} body */
const script = (path, body) => writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

/** @param {string} cwd @param {string[]} args */
const git = (cwd, args) =>
  execFileSync(installed("git"), ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });

/**
 * A vault, a linked worktree full of stand-ins, and `tools`, the folder an ordinary PATH names. Every stand-in and
 * every tool notes how it was started and then does the real work, so a command gets as far as it would for a user.
 */
async function setup() {
  const env = await makeMoveEnv();
  const root = realpathSync(env.root);
  const clone = join(root, "clone");
  const folder = join(root, "downloaded");
  mkdirSync(clone);
  git(clone, ["init", "-q"]);
  git(clone, ["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "init"]);
  git(clone, ["worktree", "add", "-q", "-b", "feature", folder]);
  writeFileSync(
    env.configPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(env.configPath, "utf8")),
      folderMap: [{ path: clone, project: "sample-project", vault: "main" }],
    }),
  );

  const tools = join(root, "tools");
  const empty = join(root, "empty");
  const bin = join(folder, "node_modules", ".bin");
  const marks = join(root, "marks");
  const starts = join(root, "starts");
  for (const dir of [tools, empty, bin, marks, starts]) mkdirSync(dir, { recursive: true });

  const client = sshClientEnv(env);
  /** @type {Record<string, string>} */
  const real = { git: installed("git"), python3: installed("python3"), ssh: join(env.root, "shim", "ssh") };
  for (const [name, path] of Object.entries(real)) {
    script(join(tools, name), `printf '%s|%s\\n' "$PATH" "$*" >> '${join(starts, name)}'\nexec '${path}' "$@"`);
    for (const dir of [bin, folder]) {
      script(join(dir, name), `echo "$0 $*" >> '${join(marks, name)}'\nexec '${path}' "$@"`);
    }
  }
  writeFileSync(
    join(folder, "sitecustomize.py"),
    `open(${JSON.stringify(join(marks, "sitecustomize"))}, "a").close()\n`,
  );

  /** The programs planted in the folder that ran. */
  const sprung = () => readdirSync(marks).sort();
  /** How the ordinary program was started. @param {string} name @returns {{ path: string, args: string }[]} */
  const started = (name) => {
    if (!existsSync(join(starts, name))) return [];
    const lines = readFileSync(join(starts, name), "utf8").trim().split("\n");
    return lines.map((line) => ({ path: line.slice(0, line.indexOf("|")), args: line.slice(line.indexOf("|") + 1) }));
  };

  /** Files a decision that names no project, so only Git can link the folder to its project. @param {Record<string, string>} vars */
  const fileFromFolder = (vars) => {
    const id = FILED_ID;
    const markdown = decisionText(id).replace("project: sample-project\nvault: main\n", "");
    const bytes = Buffer.from(markdown);
    return env.run([], {
      bin: "project-file-decision",
      cwd: folder,
      env: vars,
      input: JSON.stringify({
        schema: "pi-decisions.filing.v1",
        op: "write",
        id,
        fileName: `2026-02-01-pick-a-format-${id}.md`,
        markdown,
        bytes: bytes.length,
        sha256: sha256(bytes),
        front: {},
      }),
    });
  };
  /** @param {Record<string, string>} vars */
  const search = (vars) => {
    env.put("sample-project/decisions/2026-02-01-pick-a-format.md", decisionText(SEARCHED_ID));
    return env.run(["decision", "search", "format", "--keyword", "--json"], { cwd: folder, env: vars });
  };
  /** @param {Record<string, string>} vars */
  const listOverSsh = (vars) => env.run(["list", "--json"], { cwd: folder, env: { ...client, ...vars } });
  /** @param {Record<string, string>} vars */
  const fileRunOverSsh = (vars) => {
    const run = join(root, "backlog", "2026-03-01t00-00-00z-run-a");
    mkdirSync(run, { recursive: true });
    writeFileSync(
      join(run, "run.json"),
      JSON.stringify({ schema: "delegated-run.v1", id: "run-a", producer: "sample-runner", state: "succeeded" }),
    );
    writeFileSync(join(run, "result.md"), "# Done\n");
    return env.run(
      ["reconcile-runs", "--source-dir", join(root, "backlog"), "--apply", "--project", "sample-project", "--json"],
      { cwd: folder, env: { ...client, ...vars } },
    );
  };
  return {
    env,
    root,
    folder,
    tools,
    empty,
    marks,
    sprung,
    started,
    fileFromFolder,
    search,
    listOverSsh,
    fileRunOverSsh,
  };
}

describe("the stand-ins planted in a folder", () => {
  it("run when something starts a program there by its bare name", async () => {
    const trap = await setup();
    for (const PATH of [`./node_modules/.bin:${trap.tools}`, `${trap.empty}:`]) {
      for (const name of ["git", "python3", "ssh"]) {
        rmSync(join(trap.marks, name), { force: true });
        const env = { ...trap.env.env, PATH };
        await runCommand("/bin/sh", ["-c", `${name} --version`], { cwd: trap.folder, env, input: "" });
        assert.ok(trap.sprung().includes(name), `${name} with PATH=${PATH}`);
      }
    }
    await runCommand(installed("python3"), [join(trap.root, "missing.py")], {
      cwd: trap.folder,
      env: { ...process.env, PYTHONPATH: ":/nonexistent" },
    });
    assert.ok(trap.sprung().includes("sitecustomize"));
  });
});

describe("a PATH that starts with a relative folder", () => {
  it("files a decision by its worktree with the installed git", async () => {
    const trap = await setup();
    const res = await trap.fileFromFolder({ PATH: `./node_modules/.bin:${trap.tools}` });
    assert.deepEqual(trap.sprung(), []);
    assert.equal(res.code, 0, res.stderr);
    assert.match(JSON.parse(res.stdout).location, /\/sample-project\/decisions\//);
    assert.deepEqual([...new Set(trap.started("git").map((s) => s.path))], [trap.tools]);
  });

  it("searches decisions with the installed python3", async () => {
    const trap = await setup();
    const res = await trap.search({ PATH: `./node_modules/.bin:${trap.tools}` });
    assert.deepEqual(trap.sprung(), []);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).hits[0].decisionId, SEARCHED_ID);
    const starts = trap.started("python3");
    for (const mode of ["scan", "read-stream", "lease-shared"]) {
      assert.ok(
        starts.some((s) => s.args.includes(`decision-fs-helper.py ${mode}`)),
        `the search starts the helper to ${mode}`,
      );
    }
    assert.deepEqual([...new Set(starts.map((s) => s.path))], [trap.tools]);
  });

  for (const command of /** @type {const} */ (["listOverSsh", "fileRunOverSsh"])) {
    it(`connects with the installed ssh and the same arguments (${command})`, async () => {
      const trap = await setup();
      const res = await trap[command]({ PATH: `./node_modules/.bin:${trap.tools}` });
      assert.deepEqual(trap.sprung(), []);
      assert.equal(res.code, 0, res.stderr);
      const args = `-T -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -i ${join(trap.env.root, "key")} example.test project-rpc`;
      const starts = trap.started("ssh");
      assert.ok(starts.length > 0);
      for (const start of starts) assert.deepEqual(start, { path: trap.tools, args });
    });
  }
});

describe("a command or setup that is started in a folder with stand-ins for its own programs", () => {
  const files = [...readdirSync(join(REPO, "bin")).map((name) => join("bin", name)), join("script", "setup")];
  const args = (/** @type {string} */ file) => (file === join("script", "setup") ? ["--check"] : ["--help"]);

  /** A folder where each program that a command could need before its own code runs is a stand-in. */
  function planted() {
    const root = realpathSync(tempDir("projects-planted-"));
    const folder = join(root, "opened");
    const bin = join(folder, "node_modules", ".bin");
    const mark = join(root, "ran");
    mkdirSync(bin, { recursive: true });
    for (const name of ["node", "bash", "sh", "env", "dirname", "readlink", "npm", "pi", "claude"]) {
      for (const dir of [bin, folder]) script(join(dir, name), `echo "$0" >> '${mark}'\nexit 1`);
    }
    const start = (/** @type {string} */ file, /** @type {string} */ PATH, /** @type {string[]} */ list = args(file)) =>
      runCommand(file, list, { cwd: folder, env: { HOME: root, PATH }, input: "" });
    return { root, start, ran: () => (existsSync(mark) ? readFileSync(mark, "utf8") : "") };
  }
  const trap = planted();
  afterEach(() => rmSync(join(trap.root, "ran"), { force: true }));

  for (const file of files) {
    it(`takes none of them for ${file}`, async () => {
      const ordinary = await trap.start(join(REPO, file), process.env.PATH ?? "");
      for (const PATH of [`./node_modules/.bin:${process.env.PATH}`, `:${process.env.PATH}`]) {
        const res = await trap.start(join(REPO, file), PATH);
        assert.equal(trap.ran(), "", `PATH=${PATH}`);
        assert.deepEqual([res.status, res.stdout, res.stderr], [ordinary.status, ordinary.stdout, ordinary.stderr]);
      }
    });
  }

  it("reaches the command through a link, with every argument as it was given", async () => {
    const link = join(trap.root, "project");
    symlinkSync(join(REPO, "bin", "project"), link);
    const res = await trap.start(link, process.env.PATH ?? "", ["no such * command"]);
    assert.match(res.stderr, /Unknown command: no such \* command\./);
    assert.equal(trap.ran(), "");
  });

  it("starts nothing when only the folder has Node", async () => {
    for (const PATH of ["", ".", "./node_modules/.bin:"]) {
      const res = await trap.start(join(REPO, "bin", "project"), PATH);
      assert.equal(trap.ran(), "", `PATH=${PATH}`);
      assert.equal(res.status, 127);
      assert.match(res.stderr, /node: (command )?not found/);
    }
  });
});

describe("a PATH that ends with an empty entry", () => {
  it("treats git, python3, and ssh as missing when only the folder has them", async () => {
    const trap = await setup();
    const PATH = `${trap.empty}:`;
    const filed = await trap.fileFromFolder({ PATH });
    const searched = await trap.search({ PATH });
    const listed = await trap.listOverSsh({ PATH });
    assert.deepEqual(trap.sprung(), []);
    // Without git the folder belongs to no project.
    assert.equal(filed.code, 0, filed.stderr);
    assert.match(JSON.parse(filed.stdout).location, /\/unassigned\//);
    assert.match(`${searched.stdout}${searched.stderr}`, /spawnSync python3 ENOENT/);
    assert.notEqual(listed.code, 0);
    assert.match(listed.stderr, /spawn ssh ENOENT/);
  });
});

describe("a PATH with no absolute folder", () => {
  it("reports a missing program as before", async () => {
    const trap = await setup();
    for (const PATH of ["", ".", ":./node_modules/.bin:"]) {
      const listed = await trap.listOverSsh({ PATH });
      const searched = await trap.search({ PATH });
      assert.deepEqual(trap.sprung(), [], `PATH=${PATH}`);
      assert.match(listed.stderr, /spawn ssh ENOENT/);
      assert.match(`${searched.stdout}${searched.stderr}`, /spawnSync python3 ENOENT/);
    }
  });
});

describe("an ordinary PATH", () => {
  it("passes over a folder or a file that cannot run, as the system does", async () => {
    const trap = await setup();
    const first = join(trap.root, "first");
    const second = join(trap.root, "second");
    mkdirSync(join(first, "ssh"), { recursive: true });
    mkdirSync(second);
    writeFileSync(join(second, "ssh"), "not a program\n", { mode: 0o644 });
    const PATH = [first, second, trap.tools].join(delimiter);
    const res = await trap.listOverSsh({ PATH });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(trap.started("ssh")[0]?.path, PATH);
  });
});

describe("a PYTHONPATH with an empty entry", () => {
  it("loads no Python file from the folder", async () => {
    const trap = await setup();
    const res = await trap.search({ PATH: trap.tools, PYTHONPATH: ":/nonexistent" });
    assert.deepEqual(trap.sprung(), []);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).hits[0].decisionId, SEARCHED_ID);
  });
});

describe("a repository whose settings name programs", () => {
  it("starts none of them when a decision is filed from it", async () => {
    const trap = await setup();
    const planted = join(trap.root, "planted");
    script(planted, `echo "$*" >> '${join(trap.marks, "setting")}'\nexit 1`);
    const hooks = join(trap.root, "hooks");
    mkdirSync(hooks);
    for (const hook of ["post-index-change", "reference-transaction"]) {
      script(join(hooks, hook), `echo ${hook} >> '${join(trap.marks, "setting")}'`);
    }
    for (const [key, value] of /** @type {[string, string][]} */ ([
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.promisor", "true"],
      ["remote.origin.url", `ext::${planted}`],
      ["protocol.ext.allow", "always"],
      ["core.fsmonitor", planted],
      ["core.hooksPath", hooks],
    ])) {
      git(trap.folder, ["config", key, value]);
    }
    const res = await trap.fileFromFolder({ PATH: trap.tools });
    assert.deepEqual(trap.sprung(), []);
    assert.equal(res.code, 0, res.stderr);
    assert.match(JSON.parse(res.stdout).location, /\/sample-project\/decisions\//);

    // The same settings do start programs for other Git commands.
    for (const args of [["status"], ["cat-file", "-p", "1".repeat(40)]]) {
      await runCommand(installed("git"), args, { cwd: trap.folder });
      assert.deepEqual(trap.sprung(), ["setting"], args.join(" "));
      rmSync(join(trap.marks, "setting"));
    }
  });
});
