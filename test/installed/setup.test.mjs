import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { newOpId, sha256 } from "../../lib/io.mjs";
import { COMMAND_NAMES, isMain, runSetup } from "../../lib/setup.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SETUP = join(REPO, "script", "setup");
function makeTmp() {
  return tempDir("projects-setup-test-");
}

/** The environment without the variables that lead setup to the caller's own Pi, Claude Code and projects. */
function ownEnv() {
  const env = { ...process.env };
  for (const name of [
    "PROJECTS_CONFIG",
    "PROJECTS_STATE_DIR",
    "PROJECTS_BIN_DIR",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_DATA_HOME",
  ])
    delete env[name];
  delete env.PI_CODING_AGENT_DIR;
  delete env.CLAUDE_CONFIG_DIR;
  return env;
}

describe("script/setup install, interactive prompt, --check backend reporting, and --uninstall exact revert", () => {
  it("installs symlinks, reports active CWD backend on --check, and reverts cleanly on --uninstall", async () => {
    const root = makeTmp();
    const binDir = join(root, "bin");
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...ownEnv(),
      HOME: root,
      XDG_CONFIG_HOME: join(root, "cfg"),
      XDG_STATE_HOME: join(root, "state"),
      PROJECTS_BIN_DIR: binDir,
    };
    delete env.PROJECTS_CONFIG;
    delete env.PROJECTS_STATE_DIR;

    const inst = await runCommand(SETUP, [], { env });
    assert.equal(inst.status, 0, inst.stderr);
    assert.match(inst.stdout, /Active backend: cwd/);
    for (const cmd of COMMAND_NAMES) {
      assert.equal(existsSync(join(binDir, cmd)), true, `installed ${cmd}`);
    }

    assert.equal(existsSync(join(binDir, "project-file-review")), true, "installed project-file-review");
    const cwd = join(root, "vault");
    mkdirSync(cwd);
    const report = "# Review\n";
    const filed = await runCommand(join(binDir, "project-file-review"), [], {
      env,
      cwd,
      input: JSON.stringify({
        schema: "projects.review-filing.v1",
        id: `rev-${"0".repeat(32)}`,
        producer: "sample-reviewer",
        repository: "example-org/sample-app",
        fileName: "2026-01-02-abc1234-00000000.md",
        markdown: report,
        bytes: report.length,
        sha256: sha256(report),
      }),
    });
    assert.equal(filed.status, 0, filed.stderr);
    assert.equal(readFileSync(JSON.parse(filed.stdout).location, "utf8"), report);

    const alias = join(root, "checkout-alias");
    symlinkSync(REPO, alias, "dir");
    const chk = await runCommand(join(alias, "script", "setup"), ["--check"], { env });
    assert.equal(chk.status, 0, chk.stderr);
    assert.match(chk.stdout, /Active backend: cwd/);

    // Put a user settings file + vault file in place and confirm --uninstall NEVER deletes them!
    const settingsPath = join(root, "cfg", "projects", "settings.json");
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ schema: "projects.settings.v1", transport: { mode: "local" } }));

    const uninst = await runCommand(SETUP, ["--uninstall"], { env });
    assert.equal(uninst.status, 0, uninst.stderr);
    for (const cmd of COMMAND_NAMES) {
      assert.equal(existsSync(join(binDir, cmd)), false, `removed ${cmd}`);
    }
    assert.equal(existsSync(join(binDir, "project-file-review")), false, "removed project-file-review");
    assert.equal(existsSync(settingsPath), true, "user settings preserved on uninstall");
  });

  it("accepts explicit operation IDs on installed mutating commands and replays their results", async () => {
    const root = makeTmp();
    const cwd = join(root, "vault");
    const binDir = join(root, "bin");
    mkdirSync(cwd);
    const env = {
      ...ownEnv(),
      HOME: root,
      XDG_CONFIG_HOME: join(root, "cfg"),
      XDG_STATE_HOME: join(root, "state"),
      PROJECTS_BIN_DIR: binDir,
      PROJECTS_CONFIG: "",
      PROJECTS_STATE_DIR: join(root, "state", "projects"),
    };
    const inst = await runCommand(SETUP, [], { env, cwd });
    assert.equal(inst.status, 0, inst.stderr);
    /** @param {string} cmd @param {string[]} args */
    async function checkReplay(cmd, args) {
      const opId = newOpId();
      const invoke = () => runCommand(join(binDir, cmd), [...args, "--op-id", opId, "--json"], { env, cwd });
      const first = await invoke();
      assert.equal(first.status, 0, first.stderr);
      const replay = await invoke();
      assert.equal(replay.status, 0, replay.stderr);
      assert.equal(replay.stdout, first.stdout);
      return JSON.parse(first.stdout);
    }
    await checkReplay("project", ["new", "sample", "--key", "sp"]);
    await checkReplay("project", ["charter", "set", "sample", "--purpose", "Installed test"]);
    const ticket = await checkReplay("project", ["ticket", "new", "sample", "--title", "Check replay"]);
    await checkReplay("project", ["ticket", "claim", ticket.id, "--owner", "writer"]);
    const record = await checkReplay("project-record", ["error", "--title", "Check record"]);
    await checkReplay("project-record", ["resolve", record.id, "--resolution", "Complete"]);
    await checkReplay("project", ["rebuild-run-index", "sample"]);
    await checkReplay("project", ["recover-ops"]);
  });

  it("says with its question how many follow each answer and how to change it", async () => {
    const said = [
      "Where should projects, tickets and records go? You can change the answer later with script/setup --reconfigure.",
      "  1) The folder you run a command in (default)",
      "  2) One folder on this computer, wherever you run a command (one more question follows)",
      "  3) Another computer, over SSH (two more questions follow)",
      "Your choice [1]: ",
    ].join("\n");
    for (const [input, followUps] of /** @type {const} */ ([
      ["1\n", []],
      ["2\n\n", ["Path of the folder: "]],
      ["3\n\n\n", ["Remote SSH host: ", "SSH private key path: "]],
    ])) {
      const root = makeTmp();
      const env = { ...ownEnv(), HOME: root, PROJECTS_BIN_DIR: join(root, "bin"), PROJECTS_SETUP_ASK: "1" };
      Object.assign(env, { PROJECTS_CONFIG: "", PROJECTS_STATE_DIR: join(root, "state") });
      const { status, stdout } = await runCommand(SETUP, [], {
        env: { ...env, XDG_CONFIG_HOME: join(root, "cfg") },
        input,
      });
      assert.ok(stdout.startsWith(said), stdout);
      const asked = stdout.split("Your choice [1]: ")[1] ?? "";
      assert.ok(asked.startsWith(followUps.join("")), stdout);
      const prompts = ["Path of the folder: ", "Remote SSH host: ", "SSH private key path: "];
      assert.deepEqual(
        prompts.filter((prompt) => asked.includes(prompt)),
        followUps,
      );
      // An empty answer to a further question stops setup.
      assert.equal(status, followUps.length > 0 ? 2 : 0, stdout);
    }
  });

  it("changes nothing when its question is closed without an answer", async () => {
    const root = makeTmp();
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...ownEnv(),
      HOME: root,
      XDG_CONFIG_HOME: join(root, "cfg"),
      XDG_STATE_HOME: join(root, "state"),
      PROJECTS_BIN_DIR: join(root, "bin"),
      PROJECTS_SETUP_ASK: "1",
    };
    delete env.PROJECTS_CONFIG;
    delete env.PROJECTS_STATE_DIR;
    const first = await runCommand(SETUP, [], { env, input: "" });
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /changed nothing/);
    assert.equal(existsSync(join(root, "bin")), false);

    const installed = await runCommand(SETUP, ["--backend", "local", "--vault-root", join(root, "vault")], { env });
    assert.equal(installed.status, 0);
    const settingsFile = join(root, "cfg", "projects", "settings.json");
    const before = readFileSync(settingsFile, "utf8");
    assert.equal((await runCommand(SETUP, ["--reconfigure"], { env, input: "" })).status, 1);
    assert.equal(readFileSync(settingsFile, "utf8"), before);
    // An empty line is an answer: the default.
    assert.equal((await runCommand(SETUP, ["--reconfigure"], { env, input: "\n" })).status, 0);
    assert.equal(existsSync(settingsFile), false);
  });

  it("supports interactive backend selection (local & ssh) and refuses overwriting foreign bin conflicts", async () => {
    const root = makeTmp();
    const binDir = join(root, "bin");
    const vaultRoot = join(root, "my-vault");
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...ownEnv(),
      HOME: root,
      XDG_CONFIG_HOME: join(root, "cfg"),
      XDG_STATE_HOME: join(root, "state"),
      PROJECTS_BIN_DIR: binDir,
      PROJECTS_SETUP_ASK: "1",
    };
    delete env.PROJECTS_CONFIG;
    delete env.PROJECTS_STATE_DIR;

    const asked = await runCommand(SETUP, [], { env, input: `2\n${vaultRoot}\n` });
    assert.equal(asked.status, 0, asked.stderr);
    assert.match(asked.stdout, /Where should projects, tickets and records go/);
    const settingsFile = join(root, "cfg", "projects", "settings.json");
    const saved = JSON.parse(readFileSync(settingsFile, "utf8"));
    assert.equal(saved.transport.mode, "local");
    assert.equal(saved.vaults.default.root, vaultRoot);

    const chk = await runCommand(SETUP, ["--check"], { env });
    assert.equal(chk.status, 0, chk.stderr);
    assert.match(chk.stdout, /Active backend: local/);

    const manifestPath = join(root, "state", "projects", "install-manifest.json");
    const originalSettings = readFileSync(settingsFile);
    const originalManifest = readFileSync(manifestPath);
    const invalid = await runCommand(SETUP, ["--reconfigure", "--backend", "local", "--vault-root", root], { env });
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.deepEqual(readFileSync(settingsFile), originalSettings);
    assert.deepEqual(readFileSync(manifestPath), originalManifest);
    const checkAfterRefusal = await runCommand(SETUP, ["--check"], { env });
    assert.equal(checkAfterRefusal.status, 0, checkAfterRefusal.stderr);
    assert.match(checkAfterRefusal.stdout, /Active backend: local/);

    // Reconfigure to ssh mode non-interactively.
    const sshRec = await runCommand(
      SETUP,
      ["--reconfigure", "--backend", "ssh", "--remote-host", "192.0.2.10", "--remote-key", join(root, "id_ed25519")],
      { env },
    );
    assert.equal(sshRec.status, 0, sshRec.stderr);
    assert.match(sshRec.stdout, /Active backend: ssh \(192\.0\.2\.10\)/);

    // Conflict protection: a foreign file at bin/project is refused and left unchanged.
    const conflictBin = join(root, "conflict-bin");
    mkdirSync(conflictBin, { recursive: true });
    writeFileSync(join(conflictBin, "project"), "#!/bin/sh\necho foreign\n");
    const conf = await runCommand(SETUP, ["--bin-dir", conflictBin, "--backend", "cwd"], { env });
    assert.notEqual(conf.status, 0);
    assert.match(readFileSync(join(conflictBin, "project"), "utf8"), /foreign/);

    // --reconfigure --backend cwd removes active settings file so CWD default takes effect!
    const toCwd = await runCommand(SETUP, ["--reconfigure", "--backend", "cwd"], { env });
    assert.equal(toCwd.status, 0, toCwd.stderr);
    assert.equal(existsSync(settingsFile), false, "--reconfigure --backend cwd removed prior settings file");
    const chkCwd = await runCommand(SETUP, ["--check"], { env });
    assert.equal(chkCwd.status, 0, chkCwd.stderr);
    assert.match(chkCwd.stdout, /Active backend: cwd/);

    // --check rejects a foreign executable replacing a symlink at binDir/project!
    rmSync(join(binDir, "project"));
    writeFileSync(join(binDir, "project"), "#!/bin/sh\necho impostor\n");
    chmodSync(join(binDir, "project"), 0o755);
    const chkForeign = await runCommand(SETUP, ["--check"], { env });
    assert.notEqual(chkForeign.status, 0, "--check refuses foreign regular executable");
  });

  it("retains only setup stages with a published ownership record", async (t) => {
    for (const publishFirst of [false, true]) {
      const root = makeTmp();
      const binDir = join(root, "bin");
      const stateDir = join(root, "state");
      const manifestPath = join(stateDir, "install-manifest.json");
      const foreign = ".projects-install-foreign";
      mkdirSync(join(binDir, foreign), { recursive: true });
      writeFileSync(join(binDir, foreign, "marker"), "foreign");
      const env = { HOME: root, PROJECTS_BIN_DIR: binDir, PROJECTS_STATE_DIR: stateDir };
      const original = fs.renameSync;
      const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
        if (to !== manifestPath) return original(from, to);
        if (publishFirst) original(from, to);
        throw new Error("interrupted first manifest publication");
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(() => runSetup([], { env, cwd: root, isTTY: false }), /interrupted first manifest/);
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(existsSync(join(binDir, "project")), false);
      if (publishFirst) {
        const retained = JSON.parse(readFileSync(manifestPath, "utf8")).stage.path;
        assert.ok(existsSync(retained));
      } else {
        assert.equal(existsSync(manifestPath), false);
        assert.deepEqual(readdirSync(binDir), [foreign]);
      }
      await runSetup([], { env, cwd: root, isTTY: false });
      await runSetup(["--uninstall"], { env, cwd: root, isTTY: false });
      assert.deepEqual(readdirSync(binDir), [foreign]);
      assert.equal(readFileSync(join(binDir, foreign, "marker"), "utf8"), "foreign");
    }
  });

  it("retains command ownership when setup stops after publishing its links", async (t) => {
    const root = makeTmp();
    const binDir = join(root, "bin");
    const manifestPath = join(root, "state", "projects", "install-manifest.json");
    const env = {
      HOME: root,
      XDG_CONFIG_HOME: join(root, "cfg"),
      XDG_STATE_HOME: join(root, "state"),
      PROJECTS_BIN_DIR: binDir,
    };
    const rename = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
      // The write that says the install is complete. The links are in place by then.
      if (to === manifestPath && existsSync(join(binDir, "project"))) throw new Error("simulated interruption");
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => runSetup([], { env, cwd: root, isTTY: false }), /simulated interruption/);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(join(binDir, "project")), true);
    const rerun = await runCommand(SETUP, [], { env: { ...ownEnv(), ...env } });
    assert.equal(rerun.status, 0, rerun.stderr);
    const uninst = await runCommand(SETUP, ["--uninstall"], { env: { ...ownEnv(), ...env } });
    assert.equal(uninst.status, 0, uninst.stderr);
    for (const name of COMMAND_NAMES) assert.equal(existsSync(join(binDir, name)), false, name);
  });

  it("keeps a legacy manifest when ownership of a matching command link is unknown", async () => {
    const root = makeTmp();
    const binDir = join(root, "bin");
    const stateDir = join(root, "state");
    const manifestPath = join(stateDir, "install-manifest.json");
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...ownEnv(), HOME: root, PROJECTS_BIN_DIR: binDir, PROJECTS_STATE_DIR: stateDir };
    delete env.PROJECTS_CONFIG;
    mkdirSync(stateDir);
    mkdirSync(binDir);
    const targetPath = join(REPO, "bin", "project");
    const linkPath = join(binDir, "project");
    symlinkSync(targetPath, linkPath);
    const legacyBytes = JSON.stringify({
      schema: "projects.install-manifest.v1",
      binDir,
      links: [{ name: "project", targetPath, linkPath }],
    });
    writeFileSync(manifestPath, legacyBytes);
    const uninst = await runCommand(SETUP, ["--uninstall"], { env });
    assert.equal(uninst.status, 1);
    assert.equal(readFileSync(manifestPath, "utf8"), legacyBytes);
    assert.equal(readlinkSync(linkPath), targetPath);
  });

  it("keeps a command link that was there before, and refuses to move the commands or an option it does not know", async () => {
    const root = makeTmp();
    const binDir = join(root, "bin");
    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...ownEnv(),
      HOME: root,
      XDG_CONFIG_HOME: join(root, "cfg"),
      XDG_STATE_HOME: join(root, "state"),
      PROJECTS_BIN_DIR: binDir,
    };
    delete env.PROJECTS_CONFIG;
    delete env.PROJECTS_STATE_DIR;
    const setup = (/** @type {string[]} */ ...args) => runCommand(SETUP, args, { env });

    const unknown = await setup("--register-dir", join(root, "registry"));
    assert.equal(unknown.status, 2, unknown.stdout);
    assert.match(unknown.stderr, /--register-dir/);
    assert.equal((await setup("--bin-dir", "--check")).status, 2, "an option without its value");
    assert.equal(existsSync(binDir), false);

    const borrowedLink = join(binDir, "project");
    mkdirSync(binDir);
    symlinkSync(join(REPO, "bin", "project"), borrowedLink);
    for (let run = 0; run < 2; run += 1) {
      const installed = await setup();
      assert.equal(installed.status, 0, installed.stderr);
    }
    assert.notEqual((await setup("--bin-dir", join(root, "second-bin"))).status, 0);
    assert.equal(existsSync(join(root, "second-bin")), false);

    const removed = await setup("--uninstall");
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(readlinkSync(borrowedLink), join(REPO, "bin", "project"));
    assert.equal(existsSync(join(binDir, "project-record")), false);
  });

  it("runs lib/setup.mjs when invoked directly through a symlinked directory or file path", async () => {
    const root = makeTmp();
    const linkedRepo = join(root, "linked-repo");
    const linkedScript = join(root, "setup-link.mjs");
    symlinkSync(REPO, linkedRepo, "dir");
    symlinkSync(join(REPO, "lib", "setup.mjs"), linkedScript);

    /** @type {NodeJS.ProcessEnv} */
    const env = {
      ...ownEnv(),
      HOME: root,
      XDG_CONFIG_HOME: join(root, "cfg"),
      XDG_STATE_HOME: join(root, "state"),
      PROJECTS_BIN_DIR: join(root, "bin"),
    };
    delete env.PROJECTS_CONFIG;
    delete env.PROJECTS_STATE_DIR;
    delete env.NODE_OPTIONS;

    const viaDirHelp = await runCommand(process.execPath, [join(linkedRepo, "lib", "setup.mjs"), "--help"], { env });
    assert.equal(viaDirHelp.status, 0, viaDirHelp.stderr);
    assert.match(viaDirHelp.stdout, /Usage: script\/setup/);

    const viaFileHelp = await runCommand(process.execPath, [linkedScript, "--help"], { env });
    assert.equal(viaFileHelp.status, 0, viaFileHelp.stderr);
    assert.match(viaFileHelp.stdout, /Usage: script\/setup/);

    const preserveSymlinksHelp = await runCommand(
      process.execPath,
      ["--preserve-symlinks-main", join(linkedRepo, "lib", "setup.mjs"), "--help"],
      { env },
    );
    assert.equal(preserveSymlinksHelp.status, 0, preserveSymlinksHelp.stderr);
    assert.match(preserveSymlinksHelp.stdout, /Usage: script\/setup/);

    // Bare -p / --print followed by -- runs the entry script rather than evaluating a print expression.
    const barePrintHelp = await runCommand(
      process.execPath,
      ["-p", "--", join(linkedRepo, "lib", "setup.mjs"), "--help"],
      { env },
    );
    assert.equal(barePrintHelp.status, 0, barePrintHelp.stderr);
    assert.match(barePrintHelp.stdout, /Usage: script\/setup/);

    // Non-installed --check through a symlinked path must actually run and fail, never exit 0 silently.
    const viaDirCheck = await runCommand(process.execPath, [join(linkedRepo, "lib", "setup.mjs"), "--check"], { env });
    assert.notEqual(viaDirCheck.status, 0, "symlinked --check must fail when commands are not installed");
    assert.match(viaDirCheck.stderr, /missing|not installed/i);

    // Importing lib/setup.mjs from another entry script must not trigger the main block.
    const setupFile = join(REPO, "lib", "setup.mjs");
    const setupUrl = pathToFileURL(setupFile).href;
    const importer = join(root, "importer.mjs");
    writeFileSync(importer, `import ${JSON.stringify(setupUrl)};\n`);
    const imported = await runCommand(process.execPath, [importer, "--help"], { env });
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout, "");

    // Importing lib/setup.mjs under Node eval/print modes must not treat argv[1] as the entry script.
    for (const args of [
      ["-e", `await import(${JSON.stringify(setupUrl)});`, setupFile, "--help"],
      [`--eval=await import(${JSON.stringify(setupUrl)});`, setupFile, "--help"],
      ["-p", `import(${JSON.stringify(setupUrl)}).then(() => "ok")`, setupFile, "--help"],
    ]) {
      const evaluated = await runCommand(process.execPath, args, { env });
      assert.equal(evaluated.status, 0, evaluated.stderr);
      assert.doesNotMatch(evaluated.stdout, /Usage: script\/setup/);
    }
  });

  it("excludes eval launches from the isMain path fallback when import.meta.main is absent", () => {
    const setupFile = join(REPO, "lib", "setup.mjs");
    const setupUrl = pathToFileURL(setupFile).href;
    assert.equal(isMain(setupUrl, setupFile, { metaMain: true, execArgv: ["-e", "noop"] }), true);
    assert.equal(isMain(setupUrl, setupFile, { metaMain: false, execArgv: [] }), false);
    assert.equal(isMain(setupUrl, setupFile, { metaMain: undefined, execArgv: [] }), true);
    for (const execArgv of [
      ["-p"],
      ["--print"],
      ["-p", "--"],
      ["--print", "--"],
      ["-p", "--preserve-symlinks-main"],
      ["--print", "--preserve-symlinks-main"],
    ]) {
      assert.equal(
        isMain(setupUrl, setupFile, { metaMain: undefined, execArgv }),
        true,
        `expected bare print flag ${JSON.stringify(execArgv)} to allow running script`,
      );
    }
    for (const execArgv of [
      ["-e", "import('./lib/setup.mjs')"],
      ["--eval", "import('./lib/setup.mjs')"],
      ["--eval=import('./lib/setup.mjs')"],
      ["-p", "import('./lib/setup.mjs')"],
      ["-p", ""],
      ["-pe", "import('./lib/setup.mjs')"],
      ["--print", "import('./lib/setup.mjs')"],
      ["--print=import('./lib/setup.mjs')"],
      ["-p", "--no-warnings", "-e", "import('./lib/setup.mjs')"],
    ]) {
      assert.equal(
        isMain(setupUrl, setupFile, { metaMain: undefined, execArgv }),
        false,
        `expected eval execArgv ${JSON.stringify(execArgv)} to suppress isMain`,
      );
    }
  });
});
