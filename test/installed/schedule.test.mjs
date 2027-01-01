// The nightly job: script/setup installs it, changes it and removes it as decisionReview.schedule says. A stand-in takes the
// place of launchctl and systemctl, so no test touches the scheduler of this computer.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const SETUP = resolve(fileURLToPath(import.meta.url), "../../../script/setup");
const NIGHT = { time: "05:30", reportDay: "monday" };

// Knows one job. Loading writes a file, unloading deletes it, and asking for the job looks for it.
const SCHEDULER = `#!${process.execPath}
const { appendFileSync, existsSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const loaded = join(__dirname, "loaded");
appendFileSync(join(__dirname, "calls.jsonl"), JSON.stringify(args) + "\\n");
if (existsSync(join(__dirname, "refuse-" + args.filter((one) => one !== "--user")[0]))) {
  process.stderr.write("the scheduler says no\\n");
  process.exit(5);
}
if (args.includes("bootstrap") || args.includes("enable")) writeFileSync(loaded, "");
else if (args.includes("bootout") || args.includes("disable")) rmSync(loaded);
else if (args.includes("print") || args.includes("is-active")) process.exit(existsSync(loaded) ? 0 : 113);
`;

/** @param {import("node:test").TestContext} t */
function computer(t) {
  const home = tempDir("projects-schedule-", t);
  const programs = join(home, "programs");
  mkdirSync(programs);
  for (const name of ["launchctl", "systemctl"]) {
    writeFileSync(join(programs, name), SCHEDULER);
    chmodSync(join(programs, name), 0o755);
  }
  mkdirSync(join(home, "vault"));
  const config = join(home, "cfg/projects/settings.json");
  mkdirSync(join(home, "cfg/projects"), { recursive: true });
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "cfg"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_DATA_HOME: join(home, "data"),
    PROJECTS_BIN_DIR: join(home, "bin"),
    PATH: `${programs}:${process.env.PATH}`,
  };
  for (const name of ["PROJECTS_CONFIG", "PROJECTS_STATE_DIR", "PI_CODING_AGENT_DIR", "CLAUDE_CONFIG_DIR"]) {
    delete env[name];
  }
  const places = process.platform === "darwin" ? ["Library/LaunchAgents"] : ["cfg/systemd/user"];
  return {
    home,
    programs,
    /** @param {object | null} schedule @param {object} [more] */
    settings: (schedule, more = {}) =>
      writeFileSync(
        config,
        JSON.stringify({
          schema: "projects.settings.v1",
          vaults: { main: { root: join(home, "vault") } },
          defaultVault: "main",
          agentSkills: false,
          decisionReview: { since: "2026-01-10", schedule },
          ...more,
        }),
      ),
    /** @param {...string} args */
    setup: (...args) => runCommand(SETUP, args, { env }),
    /** The text of every file of the job. */
    job: () =>
      places
        .map((place) => join(home, place))
        .filter((folder) => existsSync(folder))
        .flatMap((folder) => readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"))),
    isLoaded: () => existsSync(join(programs, "loaded")),
    calls: () => {
      const path = join(programs, "calls.jsonl");
      return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
    },
  };
}

describe("the nightly look for replaced decisions", () => {
  it("is not installed as shipped, and then the scheduler is not asked", async (t) => {
    const mac = computer(t);
    mac.settings(null);
    assert.equal((await mac.setup()).status, 0);
    assert.equal((await mac.setup("--check")).status, 0);
    assert.deepEqual([mac.job(), mac.calls()], [[], []]);
  });

  it("is installed with the time of the settings, and makes its report on their day", async (t) => {
    const mac = computer(t);
    mac.settings(NIGHT);
    const { status, stdout, stderr } = await mac.setup();
    assert.equal(status, 0, stderr);
    assert.match(stdout, /every day at 05:30, with a report every monday/);
    assert.equal(mac.isLoaded(), true);
    const text = mac.job().join("\n");
    for (const word of [join(mac.home, "bin/project"), "decision", "review", "run", "--report-day", "monday"]) {
      assert.ok(text.includes(word), word);
    }
    assert.match(text, process.platform === "darwin" ? /<integer>5<[\s\S]*<integer>30</ : /\*-\*-\* 05:30:00/);
    const check = await mac.setup("--check");
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /every day at 05:30, with a report every monday/);
  });

  it("is left alone by a second setup, and replaced when the time changes", async (t) => {
    const mac = computer(t);
    mac.settings(NIGHT);
    await mac.setup();
    const before = mac.calls().filter((call) => /bootstrap|enable/.test(call)).length;
    await mac.setup();
    assert.equal(mac.calls().filter((call) => /bootstrap|enable/.test(call)).length, before);

    mac.settings({ time: "06:00" });
    const stale = await mac.setup("--check");
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /script\/setup/);
    assert.equal((await mac.setup()).status, 0);
    assert.equal((await mac.setup("--check")).status, 0);
    assert.doesNotMatch(mac.job().join("\n"), /<integer>30<|05:30/);
  });

  it("is removed once the settings name none, and by --uninstall", async (t) => {
    const mac = computer(t);
    for (const remove of [
      async () => {
        mac.settings(null);
        assert.equal((await mac.setup("--check")).status, 1);
        return mac.setup();
      },
      () => mac.setup("--uninstall"),
    ]) {
      mac.settings(NIGHT);
      await mac.setup();
      assert.equal(mac.isLoaded(), true);
      assert.equal((await remove()).status, 0);
      assert.deepEqual([mac.job(), mac.isLoaded()], [[], false]);
    }
  });

  it("is removed by --uninstall also when the record of the installation is lost", async (t) => {
    const mac = computer(t);
    mac.settings(NIGHT);
    await mac.setup();
    await runCommand("rm", [join(mac.home, "state/projects/install-manifest.json")]);
    const { status, stdout } = await mac.setup("--uninstall");
    assert.equal(status, 0);
    assert.match(stdout, /Removed 1/);
    assert.deepEqual([mac.job(), mac.isLoaded()], [[], false]);
  });

  it("is removed when the vaults are on another computer", async (t) => {
    const mac = computer(t);
    mac.settings(NIGHT);
    await mac.setup();
    mac.settings(NIGHT, {
      vaults: undefined,
      defaultVault: undefined,
      transport: { mode: "ssh" },
      remote: { host: "host.example", identityFile: join(mac.home, "key") },
    });
    const { status, stderr } = await mac.setup();
    assert.equal(status, 0, stderr);
    assert.deepEqual([mac.job(), mac.isLoaded()], [[], false]);
  });

  it("is found missing when the scheduler has lost it", async (t) => {
    const mac = computer(t);
    mac.settings(NIGHT);
    await mac.setup();
    await runCommand("rm", [join(mac.programs, "loaded")]);
    assert.equal((await mac.setup("--check")).status, 1);
    assert.equal((await mac.setup()).status, 0);
    assert.equal(mac.isLoaded(), true);
  });

  it("says why when the scheduler refuses, and keeps the files of a job that still runs", async (t) => {
    const mac = computer(t);
    mac.settings(NIGHT);
    const [load, unload] = process.platform === "darwin" ? ["bootstrap", "bootout"] : ["enable", "disable"];
    writeFileSync(join(mac.programs, `refuse-${load}`), "");
    const first = await mac.setup();
    assert.equal(first.status, 1);
    assert.match(first.stderr, /the scheduler says no/);
    await runCommand("rm", [join(mac.programs, `refuse-${load}`)]);
    assert.equal((await mac.setup()).status, 0);

    writeFileSync(join(mac.programs, `refuse-${unload}`), "");
    const second = await mac.setup("--uninstall");
    assert.equal(second.status, 1);
    assert.match(second.stderr, /the scheduler says no/);
    assert.notDeepEqual(mac.job(), []);
    assert.equal(existsSync(join(mac.home, "bin/project")), true);
  });

  it("refuses a day or a time that does not exist", async (t) => {
    const mac = computer(t);
    for (const [schedule, name] of /** @type {[object, RegExp][]} */ ([
      [{ time: "05:30", reportDay: "Sunday" }, /decisionReview\.schedule\.reportDay/],
      [{ time: "24:00" }, /decisionReview\.schedule\.time/],
      [{ time: "05:30", hour: 5 }, /decisionReview\.schedule\.hour/],
    ])) {
      mac.settings(schedule);
      const { status, stderr } = await mac.setup();
      assert.equal(status, 2);
      assert.match(stderr, name);
    }
    assert.deepEqual(mac.calls(), []);
  });
});
