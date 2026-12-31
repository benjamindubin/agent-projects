// script/setup and the skills: their links for Pi and Claude Code, and the saved choice.
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { pathWithoutPi } from "../helpers/path-without-pi.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILLS = readdirSync(join(REPO, "skills")).sort();
const ONE = "project";

/** @param {import("node:test").TestContext} t @param {string[]} [programs] */
function makeHome(t, programs = [".pi/agent", ".claude"]) {
  const temp = tempDir("projects-skills-test-", t);
  const home = join(temp, "a home");
  mkdirSync(home);
  for (const folder of programs) mkdirSync(join(home, folder), { recursive: true });
  const config = join(home, ".config/projects/settings.json");
  const PATH = pathWithoutPi(join(temp, "programs"));
  /** @param {string[]} args @param {{ code?: number, env?: NodeJS.ProcessEnv }} [want] */
  const setup = async (args, { code = 0, env = {} } = {}) => {
    /** @type {NodeJS.ProcessEnv} */
    const clean = { PATH, TMPDIR: process.env.TMPDIR, HOME: home, ...env };
    const run = await runCommand(join(REPO, "script/setup"), args, { env: clean, cwd: temp });
    assert.equal(run.status, code, run.stdout + run.stderr);
    return run.stdout + run.stderr;
  };
  return {
    home,
    temp,
    config,
    PATH,
    setup,
    pi: join(home, ".pi/agent/skills"),
    claude: join(home, ".claude/skills"),
    settings: () => JSON.parse(readFileSync(config, "utf8")),
  };
}

/** The skills of this repository that a folder links to. @param {string} folder */
function linked(folder) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => SKILLS.includes(name) && lstatSync(join(folder, name)).isSymbolicLink())
    .filter((name) => realpathSync(join(folder, name)) === realpathSync(join(REPO, "skills", name)))
    .sort();
}

/** @param {string} folder @param {string} name */
function theirSkill(folder, name) {
  mkdirSync(join(folder, name), { recursive: true });
  writeFileSync(join(folder, name, "SKILL.md"), "theirs");
  return join(folder, name, "SKILL.md");
}

it("an install links every skill in both programs, and a second one changes nothing", async (t) => {
  const h = makeHome(t);
  assert.ok(SKILLS.length > 0);
  for (let i = 0; i < 2; i += 1) {
    await h.setup([]);
    assert.deepEqual(linked(h.pi), SKILLS);
    assert.deepEqual(linked(h.claude), SKILLS);
    assert.equal(existsSync(h.config), false);
  }
  await h.setup(["--check"]);
});

it("--skills off removes the links, keeps the other settings, and lasts through later installs", async (t) => {
  const h = makeHome(t);
  await h.setup(["--backend", "local", "--vault-root", join(h.temp, "vault")]);
  const before = h.settings();
  await h.setup(["--skills", "off"]);
  assert.deepEqual(h.settings(), { ...before, agentSkills: false });
  await h.setup([]);
  assert.match(await h.setup(["--check"]), /skills and the Pi tool are off/);
  assert.deepEqual([linked(h.pi), linked(h.claude)], [[], []]);
  await h.setup(["--skills", "on"]);
  assert.deepEqual([linked(h.pi), linked(h.claude)], [SKILLS, SKILLS]);
});

for (const backend of [["cwd"], ["local", "--vault-root", "/nowhere/vault"]])
  it(`--reconfigure to ${backend[0]} keeps the choice`, async (t) => {
    const h = makeHome(t);
    await h.setup(["--skills", "off"]);
    await h.setup(["--reconfigure", "--backend", ...backend]);
    assert.equal(h.settings().agentSkills, false);
    assert.deepEqual(linked(h.pi), []);
  });

it("a choice alone leaves the commands in the current folder", async (t) => {
  const h = makeHome(t);
  await h.setup(["--skills", "off"]);
  assert.match(await h.setup([]), /Active backend: (cwd|local \(default=)/);
});

it("a program that is not there gets no folder", async (t) => {
  const h = makeHome(t, [".claude"]);
  await h.setup(["--skills", "on"]);
  assert.deepEqual(linked(h.claude), SKILLS);
  assert.equal(existsSync(join(h.home, ".pi")), false);
});

it("follows the folders that the programs' own variables name", async (t) => {
  const h = makeHome(t);
  const env = { PI_CODING_AGENT_DIR: join(h.temp, "pi"), CLAUDE_CONFIG_DIR: join(h.temp, "claude") };
  mkdirSync(env.PI_CODING_AGENT_DIR);
  mkdirSync(env.CLAUDE_CONFIG_DIR);
  await h.setup(["--skills", "on"], { env });
  assert.deepEqual(linked(join(h.temp, "pi/skills")), SKILLS);
  assert.deepEqual(linked(join(h.temp, "claude/skills")), SKILLS);
  assert.deepEqual([linked(h.pi), linked(h.claude)], [[], []]);
});

for (const place of ["a linked folder", "the shared folder", "Pi's settings"])
  it(`leaves out a skill that Pi already has from ${place}, and links the others`, async (t) => {
    const h = makeHome(t);
    const other = place === "the shared folder" ? join(h.home, ".agents/skills") : join(h.home, "other/skills");
    const file = theirSkill(other, ONE);
    if (place === "a linked folder") {
      mkdirSync(h.pi);
      symlinkSync(other, join(h.pi, "theirs"));
    } else if (place === "Pi's settings") {
      writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ skills: ["~/other/skills"] }));
    }
    const output = await h.setup(["--skills", "on"]);
    assert.deepEqual(
      linked(h.pi),
      SKILLS.filter((name) => name !== ONE),
    );
    assert.deepEqual(linked(h.claude), SKILLS);
    assert.ok(output.includes(place === "a linked folder" ? join(h.pi, "theirs", ONE, "SKILL.md") : file), output);
  });

it("steps back when another copy appears later", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  assert.equal(linked(h.pi).includes(ONE), true);
  theirSkill(join(h.pi, "theirs"), ONE);
  await h.setup([]);
  assert.equal(linked(h.pi).includes(ONE), false);
});

it("a hidden folder is no second copy, because Pi skips it", async (t) => {
  const h = makeHome(t);
  theirSkill(join(h.pi, "theirs/.off"), ONE);
  await h.setup(["--skills", "on"]);
  assert.deepEqual(linked(h.pi), SKILLS);
});

it("names an entry that is not its own, and never changes it", async (t) => {
  const h = makeHome(t);
  const theirs = theirSkill(h.claude, ONE);
  mkdirSync(h.pi);
  writeFileSync(join(h.pi, ONE), "a file");
  const output = await h.setup([]);
  assert.ok(output.includes(theirs) && output.includes(join(h.pi, ONE)), output);
  await h.setup(["--skills", "off"]);
  await h.setup(["--uninstall"]);
  assert.equal(readFileSync(theirs, "utf8"), "theirs");
  assert.equal(readFileSync(join(h.pi, ONE), "utf8"), "a file");
});

it("--check fails when a wanted link is missing, and changes nothing", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  unlinkSync(join(h.pi, ONE));
  assert.ok((await h.setup(["--check"], { code: 1 })).includes(ONE));
  assert.equal(existsSync(join(h.pi, ONE)), false);
});

it("removes its own link to a skill that is no longer shipped", async (t) => {
  const h = makeHome(t);
  mkdirSync(h.pi);
  symlinkSync(join(REPO, "skills/gone"), join(h.pi, "gone"));
  symlinkSync(join(h.temp, "elsewhere"), join(h.pi, "not-ours"));
  await h.setup([]);
  assert.deepEqual(readdirSync(h.pi).sort(), ["not-ours", ...SKILLS].sort());
});

it("--uninstall removes only the own links and keeps the choice", async (t) => {
  const h = makeHome(t);
  await h.setup(["--skills", "on"]);
  mkdirSync(join(h.claude, "neighbor"));
  await h.setup(["--uninstall"]);
  assert.deepEqual(readdirSync(h.claude), ["neighbor"]);
  assert.deepEqual(readdirSync(h.pi), []);
  assert.equal(h.settings().agentSkills, true);
});

it("settings that cannot be read stop it before a change", async (t) => {
  const h = makeHome(t);
  mkdirSync(dirname(h.config), { recursive: true });
  for (const text of ["{not json", '{"agentSkills": "no"}']) {
    writeFileSync(h.config, text);
    assert.ok((await h.setup(["--skills", "on"], { code: 2 })).includes(h.config));
    assert.equal(readFileSync(h.config, "utf8"), text);
    assert.deepEqual(linked(h.pi), []);
  }
});

it("refuses another word than on or off", async (t) => {
  const h = makeHome(t);
  assert.match(await h.setup(["--skills", "maybe"], { code: 2 }), /on or off/);
  await h.setup(["--skills"], { code: 2 });
  assert.equal(existsSync(h.config), false);
});

it("--skills off beside other options does the whole install and keeps the choice", async (t) => {
  const h = makeHome(t);
  const vault = join(h.temp, "vault");
  await h.setup(["--skills", "off", "--backend", "local", "--vault-root", vault]);
  assert.equal(existsSync(join(h.home, ".local/bin/project")), true);
  assert.equal(h.settings().vaults.default.root, vault);
  assert.equal(h.settings().agentSkills, false);
  await h.setup(["--skills", "on", "--reconfigure", "--backend", "local", "--vault-root", join(h.temp, "second")]);
  assert.equal(h.settings().vaults.default.root, join(h.temp, "second"));
  assert.equal(h.settings().agentSkills, true);
  assert.deepEqual(linked(h.pi), SKILLS);
});

it("--check stays read-only beside --skills off", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  await h.setup(["--check", "--skills", "off"]);
  assert.deepEqual(linked(h.pi), SKILLS);
  assert.equal(existsSync(h.config), false);
});

it("an uninstall that stops removes no skill either", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  const manifest = join(h.home, ".local/state/projects/install-manifest.json");
  const old = JSON.parse(readFileSync(manifest, "utf8"));
  for (const link of old.links) delete link.identity;
  writeFileSync(manifest, JSON.stringify(old));
  await h.setup(["--uninstall"], { code: 1 });
  assert.deepEqual(linked(h.pi), SKILLS);
});

it("a link to the wrong skill of this clone is reported by --check and repaired by an install", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  for (const target of ["gone", "handoff"]) {
    unlinkSync(join(h.pi, ONE));
    symlinkSync(join(REPO, "skills", target), join(h.pi, ONE));
    assert.ok((await h.setup(["--check"], { code: 1 })).includes(join(h.pi, ONE)));
    assert.equal(basename(readlinkSync(join(h.pi, ONE))), target);
    await h.setup([]);
    assert.deepEqual(linked(h.pi), SKILLS);
  }
});

/** A skill whose page names it, in a folder that may have another name. @param {string} folder @param {string} name */
function namedSkill(folder, name) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: "Theirs."\n---\n`);
}

// What Pi 1.11 loads for each of these settings, from asking Pi itself. A copy that it leaves out does not count.
for (const [folder, entries, counts] of /** @type {[string, string[], boolean][]} */ ([
  [`named/${ONE}`, [`~/named/${ONE}/SKILL.md`], true],
  [`named/${ONE}`, ["+~/named"], false],
  [`named/${ONE}`, ["~/named", "-~/named"], true],
  [`named/${ONE}`, ["~/named", `-~/named/${ONE}`], false],
  [`named/${ONE}`, ["~/named", `!~/named/${ONE}`], false],
  ["named/other-folder", ["~/named"], true],
  ["named/other-folder", ["~/named", `!${ONE}`], true],
  ["named/other-folder", ["~/named", "!other-folder"], false],
  ["named/other-folder", ["~/named", "!SKILL.md"], false],
  [`.agents/skills/${ONE}`, [`-skills/${ONE}`], false],
  [`.agents/skills/${ONE}`, [`-~/.agents/skills/${ONE}/SKILL.md`], false],
  [`.agents/skills/${ONE}`, [`-${ONE}`], true],
  [`.agents/skills/${ONE}`, [`!${ONE}`], false],
  [`.agents/skills/${ONE}`, [`!${ONE}`, `+skills/${ONE}`], true],
  [`.pi/agent/skills/theirs/${ONE}`, [`-./skills/theirs/${ONE}`], false],
  [`.pi/agent/skills/theirs/${ONE}`, ["!skills/theirs"], true],
]))
  it(`with ${entries.join(" and ")} in Pi's settings, a copy in ${folder} ${counts ? "counts" : "does not count"}`, async (t) => {
    const h = makeHome(t);
    namedSkill(join(h.home, folder), ONE);
    writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ skills: entries }));
    await h.setup([]);
    assert.deepEqual(
      linked(h.pi),
      SKILLS.filter((name) => !counts || name !== ONE),
    );
  });

it("a page with an empty name goes by its folder", async (t) => {
  const h = makeHome(t);
  const page = theirSkill(join(h.home, ".agents/skills"), ONE);
  writeFileSync(page, "---\nname:\nmetadata:\n  a: b\n---\n");
  assert.ok((await h.setup([])).includes(page));
});

it("a second copy counts when Pi leaves out the first one in the same folder", async (t) => {
  const h = makeHome(t);
  namedSkill(join(h.home, "named/a", ONE), ONE);
  namedSkill(join(h.home, "named/b", ONE), ONE);
  const skills = ["~/named", `-~/named/a/${ONE}`];
  writeFileSync(join(h.home, ".pi/agent/settings.json"), JSON.stringify({ skills }));
  assert.ok((await h.setup([])).includes(join(h.home, "named/b", ONE, "SKILL.md")));
  assert.equal(linked(h.pi).includes(ONE), false);
});

it("--check fails when a link is still there although the skills are off", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  await h.setup(["--skills", "off"]);
  mkdirSync(h.pi, { recursive: true });
  const link = join(h.pi, ONE);
  symlinkSync(join(REPO, "skills", ONE), link);
  assert.ok((await h.setup(["--check"], { code: 1 })).includes(link));
  assert.ok(lstatSync(link).isSymbolicLink());
  await h.setup([]);
  await h.setup(["--check"]);
});

it("--check fails when another copy came after setup, until setup runs again", async (t) => {
  const h = makeHome(t);
  await h.setup([]);
  namedSkill(join(h.home, ".agents/skills", ONE), ONE);
  assert.ok((await h.setup(["--check"], { code: 1 })).includes(join(h.home, ".agents/skills", ONE)));
  assert.equal(linked(h.pi).includes(ONE), true);
  await h.setup([]);
  await h.setup(["--check"]);
});

it("help, a check and an uninstall work in a clone before its packages are there", async (t) => {
  const h = makeHome(t);
  const clone = join(h.temp, "clone");
  for (const name of [
    "bin",
    "lib",
    "script",
    "skills",
    "messages.json",
    "package.json",
    "package-lock.json",
    "repo.json",
  ])
    cpSync(join(REPO, name), join(clone, name), { recursive: true });
  for (const [option, code, words] of /** @type {const} */ ([
    ["--help", 0, /^Usage: script\/setup/],
    ["--check", 1, /^Missing: /],
    ["--uninstall", 0, /^Nothing to remove/],
  ])) {
    const env = { PATH: process.env.PATH, HOME: h.home };
    const run = await runCommand(join(clone, "script/setup"), [option], { env, cwd: h.temp });
    assert.match(run.stdout + run.stderr, words);
    assert.equal(run.status, code);
    assert.equal(existsSync(join(clone, "node_modules")), false);
  }
});

it("repairs and removes links that a moved or renamed clone left dangling", async (t) => {
  const h = makeHome(t);
  mkdirSync(h.claude, { recursive: true });
  for (const name of SKILLS) symlinkSync(join(h.temp, "old-clone/skills", name), join(h.claude, name));
  // A dangling link of another kind is not one of ours.
  mkdirSync(h.pi, { recursive: true });
  symlinkSync(join(h.temp, "gone/notes"), join(h.pi, "notes"));
  // Neither is a link that someone made under another name.
  symlinkSync(join(h.temp, "gone/skills", ONE), join(h.pi, "my-own"));
  await h.setup(["--skills", "on"]);
  assert.deepEqual(linked(h.claude), SKILLS);
  unlinkSync(join(h.claude, ONE));
  symlinkSync(join(h.temp, "old-clone/skills", ONE), join(h.claude, ONE));
  await h.setup(["--uninstall"]);
  assert.deepEqual([readdirSync(h.claude), readdirSync(h.pi)], [[], ["my-own", "notes"]]);
});

it("takes over the links it recorded, even while the folder they point into is still there", async (t) => {
  const h = makeHome(t);
  const old = join(h.temp, "old-clone");
  for (const part of ["script", "lib", "skills", "messages.json", "package.json"])
    cpSync(join(REPO, part), join(old, part), { recursive: true });
  symlinkSync(join(REPO, "node_modules"), join(old, "node_modules"));
  const first = await runCommand(join(old, "script/setup"), ["--skills", "on"], {
    env: { PATH: h.PATH, HOME: h.home },
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(realpathSync(join(h.claude, ONE)), realpathSync(join(old, "skills", ONE)));
  await h.setup(["--skills", "on"]);
  assert.deepEqual([linked(h.pi), linked(h.claude)], [SKILLS, SKILLS]);
  await h.setup(["--check"], { code: 1 }); // The commands were never linked; the skills themselves are in order.
  await h.setup(["--uninstall"]);
  assert.deepEqual([readdirSync(h.pi), readdirSync(h.claude)], [[], []]);
});
