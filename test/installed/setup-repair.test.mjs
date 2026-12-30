// script/setup over what is already there: publishing links, replacing and keeping settings, uninstalling, and PATH.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { assertSupportedNode, COMMAND_NAMES, runSetup } from "../../lib/setup.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../.."));
const SKILLS = readdirSync(join(REPO, "skills")).sort();

/** @param {import("node:test").TestContext} t */
function makeHome(t) {
  const temp = realpathSync(tempDir("projects-setup-repair-", t));
  const home = join(temp, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const config = join(home, ".config/projects/settings.json");
  const bin = join(home, ".local/bin");
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home };
  /** @param {string[]} args @param {{ code?: number, input?: string, env?: NodeJS.ProcessEnv, repo?: string }} [want] */
  const setup = async (args, { code = 0, input, env: extra = {}, repo = REPO } = {}) => {
    const run = await runCommand(join(repo, "script/setup"), args, { env: { ...env, ...extra }, cwd: temp, input });
    assert.equal(run.status, code, run.stdout + run.stderr);
    return run.stdout + run.stderr;
  };
  const write = (/** @type {string} */ text) => {
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, text);
  };
  return {
    temp,
    home,
    config,
    bin,
    env,
    setup,
    write,
    claude: join(home, ".claude/skills"),
    settings: () => JSON.parse(readFileSync(config, "utf8")),
  };
}

/** @param {string} folder */
const skillsIn = (folder) => (existsSync(folder) ? readdirSync(folder).sort() : []);

/** Makes process.platform and one fs function answer as on another system, for one test.
 * @param {import("node:test").TestContext} t @param {(from: string, to: string) => void} link */
function otherSystem(t, link) {
  const platform = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(process, "platform"));
  const original = fs.linkSync;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    fs.linkSync = original;
    syncBuiltinESMExports();
  });
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  fs.linkSync = /** @type {typeof fs.linkSync} */ (link);
  syncBuiltinESMExports();
}

/** link(2) on Linux links the symbolic link itself. `ln -P` does that here. @param {string} from @param {string} to */
function linuxLink(from, to) {
  if (lstatSync(to, { throwIfNoEntry: false })) throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
  execFileSync("/bin/ln", ["-P", from, to]);
}

/** @param {ReturnType<typeof makeHome>} h */
const quietSetup = (h, args = /** @type {string[]} */ ([])) =>
  runSetup(args, { env: h.env, cwd: h.temp, stdout: new PassThrough(), isTTY: false });

it("outside macOS it publishes the command links without ln", async (t) => {
  const h = makeHome(t);
  /** @type {string[]} */
  const linked = [];
  otherSystem(t, (from, to) => {
    linked.push(to);
    linuxLink(from, to);
  });
  await quietSetup(h);
  assert.deepEqual(
    linked,
    COMMAND_NAMES.map((name) => join(h.bin, name)),
  );
  for (const name of COMMAND_NAMES) assert.equal(readlinkSync(join(h.bin, name)), join(REPO, "bin", name));
});

it("shows why a command link could not be made", async (t) => {
  const h = makeHome(t);
  otherSystem(t, () => {
    throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
  });
  await assert.rejects(quietSetup(h), { message: /EPERM: operation not permitted/ });
});

it("says that a link belongs to another file when one appeared first", async (t) => {
  const h = makeHome(t);
  otherSystem(t, (_from, to) => {
    writeFileSync(to, "theirs");
    throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
  });
  await assert.rejects(quietSetup(h), { code: "setup_link_conflict" });
});

for (const [name, text, kept] of /** @type {const} */ ([
  ["is not JSON", "{ nope", undefined],
  ["has a wrong type", '{"vaults":"x","agentSkills":false}', false],
  ["has a bad skills choice", '{"agentSkills":"off"}', undefined],
])) {
  it(`--reconfigure with a backend replaces settings that ${name}`, async (t) => {
    const h = makeHome(t);
    h.write(text);
    await h.setup(["--reconfigure", "--backend", "local", "--vault-root", join(h.temp, "v")]);
    assert.equal(h.settings().vaults.default.root, join(h.temp, "v"));
    assert.equal(h.settings().agentSkills, kept);
    assert.deepEqual(skillsIn(h.claude), kept === false ? [] : SKILLS);
  });
}

for (const backend of [["local", "--vault-root", "v"], ["cwd"]]) {
  it(`--reconfigure to ${backend[0]} keeps the replaced settings file beside it and names the copy`, async (t) => {
    const h = makeHome(t);
    const before = JSON.stringify({ vaults: { a: { root: join(h.temp, "a") } }, reservedDirDenyUsers: ["nobody"] });
    h.write(before);
    const run = () => h.setup(["--reconfigure", "--backend", ...backend.map((v) => (v === "v" ? join(h.temp, v) : v))]);
    const said = await run();
    const copies = () => readdirSync(dirname(h.config)).filter((name) => name.startsWith("settings.json.before-"));
    assert.equal(copies().length, 1);
    const copy = join(dirname(h.config), String(copies()[0]));
    assert.equal(readFileSync(copy, "utf8"), before);
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    assert.ok(said.includes(copy), said);
    // The same answer again replaces nothing, so it leaves no second copy.
    await run();
    assert.equal(copies().length, 1);
  });
}

for (const [name, text, closest] of /** @type {const} */ ([
  ["an old name", '{"reserved_dir_deny_users":["nobody"]}', "reservedDirDenyUsers"],
  ["a misspelled name", '{"reservedDirDenyUser":["nobody"]}', "reservedDirDenyUsers"],
  ["a misspelled name in a group", '{"transport":{"mod":"local"}}', "mode"],
  [
    "an old name after another schema",
    '{"schema":"x.v0","reserved_dir_deny_users":["nobody"]}',
    "reservedDirDenyUsers",
  ],
  ["a misspelled name after a wrong type", '{"defaultVault":5,"classifier":{"mdoel":"x"}}', "model"],
  ["a misspelled name after a wrong path", '{"vaults":{"a":{"root":"rel"},"b":{"root":"/x","knd":"generic"}}}', "kind"],
])) {
  it(`--reconfigure stops at a setting with ${name} and changes nothing`, async (t) => {
    const h = makeHome(t);
    h.write(text);
    for (const backend of [["local", "--vault-root", join(h.temp, "v")], ["cwd"]]) {
      const said = await h.setup(["--reconfigure", "--backend", ...backend], { code: 2 });
      assert.match(said, new RegExp(`did you mean ${closest}\\?`));
      assert.equal(readFileSync(h.config, "utf8"), text);
      assert.deepEqual(readdirSync(dirname(h.config)), ["settings.json"]);
      assert.equal(existsSync(h.bin), false);
    }
  });
}

for (const [name, extra] of /** @type {const} */ ([
  ["valid settings", {}],
  ["settings with another mistake", { vaults: "x" }],
])) {
  it(`--reconfigure from ${name} keeps the accounts that may not open work folders`, async (t) => {
    const h = makeHome(t);
    h.write(
      JSON.stringify({
        transport: { mode: "ssh" },
        remote: { host: "192.0.2.10", identityFile: "/k" },
        ...extra,
        reservedDirDenyUsers: ["nobody"],
      }),
    );
    await h.setup(["--reconfigure", "--backend", "ssh", "--remote-host", "192.0.2.11", "--remote-key", "/k"]);
    assert.deepEqual(h.settings().reservedDirDenyUsers, ["nobody"]);
    await h.setup(["--reconfigure", "--backend", "local", "--vault-root", join(h.temp, "v")]);
    assert.deepEqual(h.settings().reservedDirDenyUsers, ["nobody"]);
    assert.equal(h.settings().vaults.default.root, join(h.temp, "v"));
  });
}

it("--reconfigure works when a folder above the settings cannot be listed", async (t) => {
  const h = makeHome(t);
  const before = JSON.stringify({ vaults: { a: { root: join(h.temp, "a") } } });
  h.write(before);
  chmodSync(h.temp, 0o311);
  await h.setup(["--reconfigure", "--backend", "local", "--vault-root", join(h.home, "v")]);
  const copy = readdirSync(dirname(h.config)).find((name) => name.startsWith("settings.json.before-"));
  assert.equal(readFileSync(join(dirname(h.config), String(copy)), "utf8"), before);
});

it("--reconfigure says that it takes nothing over from settings that are not JSON", async (t) => {
  const h = makeHome(t);
  h.write('{"reservedDirDenyUsers":["nobody"],}');
  const said = await h.setup(["--reconfigure", "--backend", "local", "--vault-root", join(h.temp, "v")]);
  assert.match(said, /not valid JSON, so setup took nothing over from them/);
  assert.equal(h.settings().reservedDirDenyUsers, undefined);
});

it("--reconfigure stops when it cannot read the accounts that may not open work folders", async (t) => {
  const h = makeHome(t);
  const text = '{"reservedDirDenyUsers":"nobody"}';
  h.write(text);
  const said = await h.setup(["--reconfigure", "--backend", "local", "--vault-root", join(h.temp, "v")], { code: 2 });
  assert.match(said, /reservedDirDenyUsers/);
  assert.equal(readFileSync(h.config, "utf8"), text);
});

it("--reconfigure replaces unreadable settings with the answer to its question, and not without one", async (t) => {
  const h = makeHome(t);
  h.write("{ nope");
  await h.setup(["--reconfigure"], { code: 2 });
  await h.setup(["--backend", "cwd"], { code: 2 });
  assert.equal(readFileSync(h.config, "utf8"), "{ nope");
  await h.setup(["--reconfigure"], { env: { PROJECTS_SETUP_ASK: "1" }, input: `2\n${join(h.temp, "v")}\n` });
  assert.equal(h.settings().vaults.default.root, join(h.temp, "v"));
});

it("after --skills off, the first install still takes --backend and keeps the choice", async (t) => {
  const h = makeHome(t);
  await h.setup(["--skills", "off"]);
  await h.setup(["--backend", "local", "--vault-root", join(h.temp, "v")]);
  assert.equal(h.settings().vaults.default.root, join(h.temp, "v"));
  assert.equal(h.settings().agentSkills, false);
});

it("says that commands use the current folder when the settings hold only the choice about the skills", async (t) => {
  const h = makeHome(t);
  await h.setup(["--skills", "off"]);
  assert.match(await h.setup([]), /Active backend: cwd /);
  assert.match(await h.setup(["--check"]), /Active backend: cwd /);
});

it("after --skills off, the first install still asks its question", async (t) => {
  const h = makeHome(t);
  await h.setup(["--skills", "off"]);
  const out = await h.setup([], { env: { PROJECTS_SETUP_ASK: "1" }, input: `2\n${join(h.temp, "v")}\n` });
  assert.match(out, /Your choice/);
  assert.equal(h.settings().agentSkills, false);
  assert.equal(h.settings().vaults.default.root, join(h.temp, "v"));
});

for (const dangling of [false, true])
  it(`saving the choice writes through a settings link${dangling ? " whose file is not there yet" : ""}`, async (t) => {
    const h = makeHome(t);
    const real = join(h.temp, "dotfiles/settings.json");
    mkdirSync(dirname(real));
    if (!dangling) writeFileSync(real, '{"defaultLimit":7}');
    mkdirSync(dirname(h.config), { recursive: true });
    symlinkSync(real, h.config);
    await h.setup(["--skills", "off"]);
    assert.equal(lstatSync(h.config).isSymbolicLink(), true);
    assert.equal(JSON.parse(readFileSync(real, "utf8")).agentSkills, false);
    if (!dangling) assert.equal(h.settings().defaultLimit, 7);
    if (!dangling) return;
    // The file now holds only the choice, so a first install completes it, through the link.
    await h.setup(["--backend", "local", "--vault-root", join(h.temp, "v")]);
    assert.equal(lstatSync(h.config).isSymbolicLink(), true);
    assert.equal(JSON.parse(readFileSync(real, "utf8")).vaults.default.root, join(h.temp, "v"));
  });

for (const dangling of [false, true])
  it(`writes new settings through a settings link${dangling ? " whose file is not there yet" : ""}`, async (t) => {
    const h = makeHome(t);
    const real = join(h.temp, "dotfiles/settings.json");
    mkdirSync(dirname(real));
    if (!dangling) writeFileSync(real, '{"defaultLimit":7}');
    mkdirSync(dirname(h.config), { recursive: true });
    symlinkSync(real, h.config);
    const again = dangling ? [] : ["--reconfigure"];
    await h.setup([...again, "--backend", "local", "--vault-root", join(h.temp, "v")]);
    assert.equal(lstatSync(h.config).isSymbolicLink(), true);
    assert.equal(JSON.parse(readFileSync(real, "utf8")).vaults.default.root, join(h.temp, "v"));
  });

it("--uninstall says that it removed skill links when no installation is recorded", async (t) => {
  const h = makeHome(t);
  mkdirSync(h.claude);
  for (const name of SKILLS) symlinkSync(join(REPO, "skills", name), join(h.claude, name));
  assert.match(await h.setup(["--uninstall"]), new RegExp(`Removed ${SKILLS.length} installed items`));
  assert.deepEqual(skillsIn(h.claude), []);
  assert.match(await h.setup(["--uninstall"]), /Nothing to remove/);
});

it("--uninstall counts the skill links with the command links", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  const count = COMMAND_NAMES.length + SKILLS.length + 1; // and the entry for agent-toolshed
  assert.match(await h.setup(["--uninstall"]), new RegExp(`Removed ${count} installed items`));
});

/** Gives the install record the device number that the disk had before a restart. @param {ReturnType<typeof makeHome>} h */
function restart(h) {
  const file = join(h.home, ".local/state/projects/install-manifest.json");
  const saved = JSON.parse(readFileSync(file, "utf8"), (key, value) => (key === "dev" ? value + 1 : value));
  assert.ok(saved.links[0].identity.dev !== lstatSync(saved.links[0].linkPath).dev);
  writeFileSync(file, JSON.stringify(saved));
}

for (const again of [false, true])
  it(`--uninstall removes the command links after a restart${again ? " and a second setup" : ""}`, async (t) => {
    const h = makeHome(t);
    await h.setup([]);
    restart(h);
    if (again) await h.setup([]);
    await h.setup(["--uninstall"]);
    assert.deepEqual(readdirSync(h.bin), []);
  });

it("says once how to add the command folder to PATH when it is not there", async (t) => {
  const h = makeHome(t);
  const lines = (await h.setup([])).split("\n").filter((line) => line.includes("PATH"));
  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes(`export PATH='${h.bin}':"$PATH"`), lines[0]);
  assert.doesNotMatch(await h.setup([], { env: { PATH: `${h.bin}/:${process.env.PATH}` } }), /PATH/);
});

it("without Node, script/setup exits with the code that the reference gives", async (t) => {
  const h = makeHome(t);
  const tools = join(h.temp, "tools");
  mkdirSync(tools);
  symlinkSync("/usr/bin/dirname", join(tools, "dirname"));
  const clone = join(h.temp, "clone");
  cpSync(join(REPO, "script"), join(clone, "script"), { recursive: true });
  await h.setup([], { code: 127, repo: clone, env: { PATH: tools } });
  const reference = readFileSync(join(REPO, "docs/reference.md"), "utf8");
  assert.match(reference, /`script\/setup` exits with code `127` when Node is not installed/);
});

it("refuses a Node version whose SQLite cannot search text", () => {
  for (const version of ["20.19.0", "22.13.0", "22.15.1", "23.5.0"]) {
    assert.throws(() => assertSupportedNode(version), { code: "setup_node_version", exitCode: 1 }, version);
  }
  for (const version of ["22.16.0", "24.0.0", "26.15.0"]) assertSupportedNode(version);
});

it("names the recorded folder and the way to move when --bin-dir names another one", async (t) => {
  const h = makeHome(t);
  await quietSetup(h);
  await assert.rejects(quietSetup(h, ["--bin-dir", "/elsewhere/bin"]), (/** @type {any} */ error) => {
    assert.equal(error.code, "setup_other_bin_dir");
    assert.ok(error.message.includes("/elsewhere/bin"), error.message);
    assert.match(error.message, /already installed in .+--uninstall/);
    return true;
  });
});
