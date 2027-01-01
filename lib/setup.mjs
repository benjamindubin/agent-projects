// Package installation, backend choice setup, read-only --check, and exact-revert --uninstall.
import { execFileSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  expandHome,
  fsyncDir,
  hasSavedIdentity,
  isPathInside,
  nowIsoUtc,
  readJsonOr,
  resolveWithExistingRealpath,
  statIdentity,
  writeFileAtomic,
  writeJsonAtomic,
} from "./io.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import { inPi, installPiTool, piHere, piProblem, removePiTool, stillOurs } from "./pi-tool.mjs";
import { applySchedule, removeSchedule, scheduleState } from "./schedule.mjs";
import {
  describeActiveBackend,
  loadSettings,
  requireKnownNames,
  resolveConfigPath,
  resolveStateDir,
  SETTINGS_SCHEMA,
} from "./settings.mjs";
import {
  installSkills,
  recordedLinks,
  removeSkills,
  skillLinks,
  skillRecords,
  skillsReport,
  skillsWanted,
} from "./skills.mjs";
import { entryPath, entryState, installEntry, keptLine, recordedEntries, removeEntries } from "./toolshed.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const INSTALL_MANIFEST_SCHEMA = "projects.install-manifest.v1";
export const COMMAND_NAMES = [
  "project",
  "project-record",
  "project-file-decision",
  "project-file-run",
  "project-file-review",
  "project-rpc",
];

/**
 * Checks for a Node version whose built-in SQLite has FTS5, which the decision index needs. No release of
 * version 23 has it.
 * @param {string} [version]
 */
export function assertSupportedNode(version = process.versions.node) {
  const [maj = 0, min = 0] = version.split(".").map((n) => Number.parseInt(n, 10));
  if (maj < 22 || (maj === 22 && min < 16) || maj === 23) {
    throw errorFromKey("setup_node_version", {}, 1);
  }
}

/** The flags setup accepts, each with the field it sets. A switch turns it on, the others take a value. */
const SETUP_SWITCHES = /** @type {const} */ ({
  "--check": "check",
  "--uninstall": "uninstall",
  "--reconfigure": "reconfigure",
  "--help": "help",
  "-h": "help",
});
const SETUP_VALUES = /** @type {const} */ ({
  "--bin-dir": "binDir",
  "--backend": "backend",
  "--vault-root": "vaultRoot",
  "--vault-name": "vaultName",
  "--vault-kind": "vaultKind",
  "--remote-host": "remoteHost",
  "--remote-key": "remoteKey",
  "--remote-command": "remoteCommand",
  "--known-hosts": "knownHosts",
  "--skills": "skills",
});
export const SETUP_FLAGS = Object.freeze([...Object.keys(SETUP_SWITCHES), ...Object.keys(SETUP_VALUES)]);

/**
 * @param {string[]} argv
 */
function parseSetupArgs(argv) {
  const out = {
    check: false,
    uninstall: false,
    reconfigure: false,
    binDir: /** @type {string | null} */ (null),
    backend: /** @type {string | null} */ (null),
    vaultRoot: /** @type {string | null} */ (null),
    vaultName: "default",
    vaultKind: "generic",
    remoteHost: /** @type {string | null} */ (null),
    remoteKey: /** @type {string | null} */ (null),
    remoteCommand: "project-rpc",
    knownHosts: /** @type {string | null} */ (null),
    skills: /** @type {string | null} */ (null),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    const next = () => {
      i += 1;
      const value = argv[i];
      if (!value || value.startsWith("--")) throw errorFromKey("missing_argument", { name: a }, 2);
      return value;
    };
    if (Object.hasOwn(SETUP_SWITCHES, a)) out[SETUP_SWITCHES[/** @type {keyof typeof SETUP_SWITCHES} */ (a)]] = true;
    else if (Object.hasOwn(SETUP_VALUES, a)) out[SETUP_VALUES[/** @type {keyof typeof SETUP_VALUES} */ (a)]] = next();
    else throw errorFromKey("invalid_argument", { name: a, detail: "unknown setup option" }, 2);
  }
  return out;
}

/**
 * Resolves the target bin directory honoring --bin-dir, PROJECTS_BIN_DIR, or ~/.local/bin.
 * @param {string | null} explicit
 * @param {NodeJS.ProcessEnv} env
 * @param {string} home
 */
function resolveBinDir(explicit, env, home) {
  if (explicit?.trim()) return expandHome(explicit.trim(), home);
  if (env.PROJECTS_BIN_DIR?.trim()) return expandHome(env.PROJECTS_BIN_DIR.trim(), home);
  return join(home, ".local", "bin");
}

/**
 * @param {string} stateDir
 */
function manifestPathOf(stateDir) {
  return join(stateDir, "install-manifest.json");
}

/**
 * Verifies executable access for a path.
 * @param {string} p
 * @returns {boolean}
 */
function isExecutable(p) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Interactive backend prompt: one choice, then its follow-up questions (TTY or PROJECTS_SETUP_ASK=1 in tests).
 * @param {NodeJS.ReadableStream} input
 * @param {NodeJS.WritableStream} output
 */
async function promptBackendChoice(input, output) {
  const rl = createInterface({ input, output });
  const lines = rl[Symbol.asyncIterator]();
  /** @param {string} prompt */
  const ask = async (prompt) => {
    output.write(prompt);
    const next = await lines.next();
    // Ctrl-C and a closed input are no answer. Only an empty line takes the default.
    if (next.done) throw errorFromKey("setup_not_answered", {}, 1);
    return String(next.value);
  };
  try {
    output.write(msg("notices", "setup_question"));
    const pick = (await ask(msg("notices", "setup_choice_prompt"))).trim() || "1";
    if (pick === "1" || pick.toLowerCase() === "cwd") {
      return { backend: "cwd" };
    }
    if (pick === "2" || pick.toLowerCase() === "local") {
      const vaultRoot = (await ask(msg("notices", "setup_folder_prompt"))).trim();
      if (!vaultRoot) throw errorFromKey("missing_argument", { name: "--vault-root" }, 2);
      return { backend: "local", vaultRoot };
    }
    if (pick === "3" || pick.toLowerCase() === "ssh") {
      const remoteHost = (await ask(msg("notices", "setup_host_prompt"))).trim();
      const remoteKey = (await ask(msg("notices", "setup_key_prompt"))).trim();
      if (!remoteHost) throw errorFromKey("missing_argument", { name: "--remote-host" }, 2);
      if (!remoteKey) throw errorFromKey("missing_argument", { name: "--remote-key" }, 2);
      return { backend: "ssh", remoteHost, remoteKey };
    }
    throw errorFromKey("invalid_argument", { name: "choice", detail: `unexpected selection ${pick}` }, 2);
  } finally {
    rl.close();
  }
}

/** @typedef {{ dev: number, ino: number }} InstallIdentity */
/** @typedef {{ name: string, linkPath: string, targetPath: string, identity: InstallIdentity | null }} InstalledLink */
/** @typedef {{ path: string, identity: InstallIdentity }} InstallStage */

/** @param {string} path @param {string} target */
function pointsTo(path, target) {
  return (
    lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
    resolve(dirname(path), readlinkSync(path)) === resolve(target)
  );
}

/** @param {unknown} links @param {string} manifestFile */
function requireKnownLinkOwnership(links, manifestFile) {
  if (!Array.isArray(links)) return;
  for (const item of links) {
    if (
      item &&
      !Object.hasOwn(item, "identity") &&
      typeof item.linkPath === "string" &&
      typeof item.targetPath === "string" &&
      pointsTo(item.linkPath, item.targetPath)
    ) {
      throw errorFromKey("setup_ownership_unknown", { link: item.linkPath, manifest: manifestFile }, 1);
    }
  }
}

/** @param {InstallStage | null | undefined} stage @param {string} binDir */
function installedStage(stage, binDir) {
  if (!stage) return null;
  if (dirname(stage.path) !== binDir || !basename(stage.path).startsWith(".projects-install-")) {
    throw errorFromKey("setup_link_conflict", { path: stage.path }, 1);
  }
  const st = lstatSync(stage.path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory() || !hasSavedIdentity(st, stage.identity)) {
    throw errorFromKey("setup_link_conflict", { path: stage.path }, 1);
  }
  return stage;
}

/** @param {InstallStage} stage */
function finishSetupStage(stage) {
  const staged = readdirSync(stage.path).map((name) => ({ name, path: join(stage.path, name) }));
  for (const { name, path } of staged) {
    if (!COMMAND_NAMES.includes(name) || !pointsTo(path, join(REPO_ROOT, "bin", name))) {
      throw errorFromKey("setup_link_conflict", { path }, 1);
    }
  }
  for (const { path } of staged) unlinkSync(path);
  rmdirSync(stage.path);
  fsyncDir(dirname(stage.path));
}

/**
 * The file a settings path stands for. A write there leaves a symbolic link in place.
 * @param {string} path
 */
function linkedFile(path) {
  let file = path;
  const seen = new Set();
  while (!seen.has(file) && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    seen.add(file);
    file = resolve(resolveWithExistingRealpath(dirname(file)), readlinkSync(file));
  }
  return file;
}

/** Whether a settings file holds nothing but the choice about the skills. @param {Record<string, unknown> | null} saved */
function onlySkillsChoice(saved) {
  return (
    saved !== null &&
    Object.hasOwn(saved, "agentSkills") &&
    Object.keys(saved).every((key) => key === "schema" || key === "agentSkills")
  );
}

/** What a settings file that may be invalid holds. Undefined when it is not JSON. @param {string} configPath */
function readableSettings(configPath) {
  try {
    return JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Publishes one staged command link without replacing anything at its destination.
 * @param {string} staged
 * @param {string} binDir
 */
function publishLink(staged, binDir) {
  const linkPath = join(binDir, basename(staged));
  try {
    // Both link the symlink itself. macOS link(2) follows it, so there ln -P does that, with the directory as the
    // operand so that a racing directory at linkPath is not taken for the destination. BusyBox ln has no -P.
    if (process.platform === "darwin") execFileSync("/bin/ln", ["-P", staged, binDir], { stdio: "pipe" });
    else linkSync(staged, linkPath);
  } catch (error) {
    if (lstatSync(linkPath, { throwIfNoEntry: false })) {
      throw errorFromKey("setup_link_conflict", { path: linkPath }, 1);
    }
    const { stderr, message } = /** @type {Error & { stderr?: Buffer }} */ (error);
    throw errorFromKey("setup_link_failed", { path: linkPath, detail: String(stderr ?? "").trim() || message }, 1);
  }
}

/**
 * Main entry point for `script/setup`.
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, stdin?: NodeJS.ReadableStream, stdout?: NodeJS.WritableStream, isTTY?: boolean }} [io]
 */
export async function runSetup(argv, io = {}) {
  assertSupportedNode();
  const env = io.env ?? process.env;
  const home = env.HOME ?? homedir();
  const cwd = io.cwd ?? process.cwd();
  const stdout = io.stdout ?? process.stdout;
  const stdin = io.stdin ?? process.stdin;
  const args = parseSetupArgs(argv);

  if (args.help) {
    stdout.write(msg("notices", "setup_usage"));
    return 0;
  }

  const stateDir = resolveStateDir({ env, home });
  const configPath = resolveConfigPath({ env, home });
  let binDir = resolveBinDir(args.binDir, env, home);
  const manifestFile = manifestPathOf(stateDir);
  const place = { env, home, recorded: recordedLinks(readJsonOr(manifestFile, null)) };
  const realHome = resolveWithExistingRealpath(home);
  const setupSyncRoot = (/** @type {string} */ targetPath, /** @type {string} */ fallback) => {
    const resolved = resolveWithExistingRealpath(targetPath);
    return isPathInside(realHome, resolved) ? realHome : fallback;
  };
  const manifestMode = () => ({ mode: 0o600, dirMode: 0o700, syncRoot: setupSyncRoot(manifestFile, stateDir) });
  const savedSettings = () => {
    if (!existsSync(configPath)) return null;
    loadSettings({ env, home, cwd });
    return JSON.parse(readFileSync(configPath, "utf8"));
  };
  /** @param {string[]} lines */
  const say = (lines) => stdout.write(lines.map((line) => `${line}\n`).join(""));

  if (args.skills !== null && args.skills !== "on" && args.skills !== "off") {
    throw errorFromKey("invalid_argument", { name: "--skills", detail: msg("errors", "skills_option_detail") }, 2);
  }
  const saveSkillsChoice = () => {
    const file = linkedFile(configPath);
    writeJsonAtomic(
      file,
      { ...(savedSettings() ?? { schema: SETTINGS_SCHEMA }), agentSkills: args.skills === "on" },
      { mode: 0o600, dirMode: 0o700, syncRoot: dirname(file) },
    );
  };
  /** Keeps the settings file that --reconfigure replaces, beside the new one. @param {Record<string, unknown> | null} next */
  const keepReplacedSettings = (next) => {
    const old = readableSettings(configPath);
    if (next && isDeepStrictEqual(old, JSON.parse(JSON.stringify(next)))) return;
    const copy = `${linkedFile(configPath)}.before-${new Date().toISOString().replace(/[-:.Z]/g, "")}`;
    writeFileAtomic(copy, readFileSync(configPath), {
      mode: 0o600,
      syncRoot: setupSyncRoot(copy, dirname(copy)),
    });
    say([msg("notices", old === undefined ? "setup_settings_kept_unread" : "setup_settings_kept", { path: copy })]);
  };
  /** @param {boolean} wanted */
  const applyPiTool = (wanted) => {
    const recorded = readJsonOr(manifestFile, null)?.piPackage ?? null;
    let added = null;
    if (wanted) {
      const done = installPiTool({ env, home }, recorded);
      added = done.added;
      say(done.lines);
    } else removePiTool({ env, home }, recorded);
    if (isDeepStrictEqual(added, recorded)) return;
    const { piPackage: _, ...manifest } = readJsonOr(manifestFile, null) ?? { schema: INSTALL_MANIFEST_SCHEMA };
    writeJsonAtomic(manifestFile, { ...manifest, ...(added ? { piPackage: added } : {}) }, manifestMode());
  };
  /** @param {boolean} wanted */
  const applySkills = (wanted) => {
    if (!wanted) removeSkills(place);
    say(wanted ? installSkills(place) : [msg("notices", "skills_off")]);
    applyPiTool(wanted);
    // Keep what setup linked, so that a later run knows its own links after the clone moves.
    const manifest = readJsonOr(manifestFile, null);
    const records = skillRecords(place);
    if (JSON.stringify(manifest?.skillLinks ?? []) === JSON.stringify(records)) return;
    writeJsonAtomic(
      manifestFile,
      { ...(manifest ?? { schema: INSTALL_MANIFEST_SCHEMA }), skillLinks: records },
      manifestMode(),
    );
  };

  const writeEntry = () => {
    const path = entryPath(env, home);
    const manifest = readJsonOr(manifestFile, null);
    say(
      installEntry(path, setupSyncRoot(path, dirname(path)), recordedEntries(manifest), (toolshedEntries) =>
        writeJsonAtomic(manifestFile, { ...manifest, toolshedEntries }, manifestMode()),
      ),
    );
  };

  const scheduler = (/** @type {string} */ folder) => ({ env, home, binDir: folder });

  if (args.check) {
    const manifest = readJsonOr(manifestFile, null);
    const checkBinDir = typeof manifest?.binDir === "string" && !args.binDir ? manifest.binDir : binDir;
    /** @type {string[]} */
    const missing = [];
    for (const name of COMMAND_NAMES) {
      const linkPath = join(checkBinDir, name);
      const expectedTarget = resolve(join(REPO_ROOT, "bin", name));
      let okLink = false;
      try {
        const st = lstatSync(linkPath);
        if (
          st.isSymbolicLink() &&
          resolve(dirname(linkPath), readlinkSync(linkPath)) === expectedTarget &&
          isExecutable(linkPath)
        ) {
          okLink = true;
        }
      } catch {
        okLink = false;
      }
      if (!okLink) {
        missing.push(linkPath);
      }
    }
    if (missing.length > 0) {
      throw errorFromKey("setup_missing_link", { path: missing.join(", ") }, 1);
    }
    const settings = loadSettings({ env, home, cwd });
    const backend = describeActiveBackend(settings);
    stdout.write(`${msg("notices", "setup_checked", { binDir: checkBinDir, backend })}\n`);
    const wanted = skillsWanted(savedSettings(), configPath);
    const report = wanted
      ? skillsReport(place)
      : { lines: [msg("notices", "skills_off")], missing: [], extra: skillLinks(place) };
    say(report.lines);
    if (report.missing.length > 0) throw errorFromKey("setup_missing_link", { path: report.missing.join(", ") }, 1);
    if (report.extra.length > 0) throw errorFromKey("setup_extra_link", { path: report.extra.join(", ") }, 1);
    if (wanted && piHere({ env, home }) && !inPi({ env, home })) {
      const problem = piProblem({ env, home });
      if (problem === null) throw errorFromKey("setup_missing_pi_tool", {}, 1);
      say([problem]);
    }
    if (!wanted && stillOurs({ env, home }, manifest?.piPackage)) throw errorFromKey("setup_extra_pi_tool", {}, 1);
    const path = entryPath(env, home);
    const state = entryState(path, recordedEntries(manifest));
    if (state === "missing") throw errorFromKey("setup_missing_link", { path }, 1);
    if (state === "outdated") throw errorFromKey("setup_old_entry", { path }, 1);
    say([state === "current" ? msg("notices", "toolshed_current", { path }) : keptLine(path)]);
    const weekly = scheduleState(settings, scheduler(checkBinDir));
    if (weekly === "missing" || weekly === "extra") throw errorFromKey(`schedule_${weekly}`, {}, 1);
    const when = settings.decisionReview?.schedule;
    if (weekly !== "off" && when) say([msg("notices", `schedule_${weekly}`, when)]);
    return 0;
  }

  if (args.uninstall) {
    const manifest = readJsonOr(manifestFile, null);
    if (!manifest || manifest.schema !== INSTALL_MANIFEST_SCHEMA) {
      const count = (removeSchedule(scheduler(binDir)) ? 1 : 0) + removeSkills(place);
      say([count ? msg("notices", "setup_uninstalled", { count }) : msg("notices", "setup_nothing_to_uninstall")]);
      return 0;
    }
    const links = Array.isArray(manifest.links) ? manifest.links : [];
    requireKnownLinkOwnership(links, manifestFile);
    const stage = installedStage(manifest.stage, manifest.binDir);
    // The weekly job and Pi first, because their commands can fail, and then no link is gone yet.
    let removed = removeSchedule(scheduler(manifest.binDir)) ? 1 : 0;
    removed += (removePiTool({ env, home }, manifest.piPackage) ? 1 : 0) + removeSkills(place);
    if (stage) finishSetupStage(stage);
    for (const item of links) {
      if (!item || typeof item.linkPath !== "string" || typeof item.targetPath !== "string") continue;
      const st = lstatSync(item.linkPath, { throwIfNoEntry: false });
      if (st?.isSymbolicLink() && hasSavedIdentity(st, item.identity) && pointsTo(item.linkPath, item.targetPath)) {
        unlinkSync(item.linkPath);
        fsyncDir(dirname(item.linkPath));
        removed += 1;
      }
    }
    const entries = removeEntries(recordedEntries(manifest));
    removed += entries.count;
    say(entries.lines);
    if (existsSync(manifestFile)) {
      unlinkSync(manifestFile);
    }
    stdout.write(`${msg("notices", "setup_uninstalled", { count: removed })}\n`);
    return 0;
  }

  // Install flow.
  // --reconfigure with a backend replaces the settings file, so an invalid one must not stop it first. A key with a wrong
  // name does, because what the person set with it would be lost, such as the accounts kept out of the work folders.
  /** @type {Record<string, unknown> | null} */
  let saved = null;
  let savedChoice = true;
  /** @type {unknown} */
  let invalid = null;
  try {
    saved = savedSettings();
    savedChoice = skillsWanted(saved, configPath);
  } catch (error) {
    if (!args.reconfigure) throw error;
    requireKnownNames(readableSettings(configPath), configPath);
    invalid = error;
    savedChoice = readableSettings(configPath)?.agentSkills !== false;
  }
  // A file that holds only the choice about the skills is no settings yet.
  const choiceOnly = onlySkillsChoice(saved);
  const unset = !existsSync(configPath) || choiceOnly;
  const wantSkills = args.skills === null ? savedChoice : args.skills === "on";
  // Alone, --skills changes the skills and nothing else.
  if (args.skills !== null && !args.reconfigure && !args.backend && !args.binDir) {
    saveSkillsChoice();
    applySkills(wantSkills);
    return 0;
  }
  const prevManifest = readJsonOr(manifestFile, null);
  requireKnownLinkOwnership(prevManifest?.links, manifestFile);
  if (typeof prevManifest?.binDir === "string") {
    if (!args.binDir && !env.PROJECTS_BIN_DIR?.trim()) binDir = prevManifest.binDir;
    if (binDir !== prevManifest.binDir)
      throw errorFromKey("setup_other_bin_dir", { recorded: prevManifest.binDir, wanted: binDir }, 1);
  }
  const canAsk = (io.isTTY ?? Boolean(process.stdin.isTTY)) || env.PROJECTS_SETUP_ASK === "1";
  let backend = args.backend;
  let vaultRoot = args.vaultRoot;
  let remoteHost = args.remoteHost;
  let remoteKey = args.remoteKey;

  if (!backend && canAsk && (unset || args.reconfigure)) {
    const answered = await promptBackendChoice(stdin, stdout);
    backend = answered.backend;
    vaultRoot = answered.vaultRoot ?? null;
    remoteHost = answered.remoteHost ?? null;
    remoteKey = answered.remoteKey ?? null;
  }
  if (invalid && !backend) throw invalid;

  // Preflight command links BEFORE writing any files!
  for (const name of COMMAND_NAMES) {
    const targetPath = join(REPO_ROOT, "bin", name);
    const linkPath = join(binDir, name);
    const st = lstatSync(linkPath, { throwIfNoEntry: false });
    if (st && !(st.isSymbolicLink() && resolve(dirname(linkPath), readlinkSync(linkPath)) === resolve(targetPath))) {
      throw errorFromKey("setup_link_conflict", { path: linkPath }, 1);
    }
  }

  /** @type {Record<string, unknown> | null | undefined} */
  let proposed;
  if (backend && (unset || args.reconfigure)) {
    if (backend === "cwd") {
      // A file with only the choice about the skills already means the current folder.
      proposed = choiceOnly ? undefined : null;
    } else if (backend === "local") {
      if (!vaultRoot?.trim()) throw errorFromKey("missing_argument", { name: "--vault-root" }, 2);
      proposed = {
        schema: SETTINGS_SCHEMA,
        transport: { mode: "local" },
        defaultVault: args.vaultName,
        recordsVault: args.vaultName,
        vaults: {
          [args.vaultName]: {
            root: expandHome(vaultRoot.trim(), home),
            kind: args.vaultKind,
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
        folderMap: [],
        remote: null,
      };
    } else if (backend === "ssh") {
      if (!remoteHost?.trim()) throw errorFromKey("missing_argument", { name: "--remote-host" }, 2);
      if (!remoteKey?.trim()) throw errorFromKey("missing_argument", { name: "--remote-key" }, 2);
      proposed = {
        schema: SETTINGS_SCHEMA,
        transport: { mode: "ssh" },
        defaultVault: args.vaultName,
        recordsVault: args.vaultName,
        vaults: {},
        folderMap: [],
        remote: {
          host: remoteHost.trim(),
          identityFile: expandHome(remoteKey.trim(), home),
          knownHostsFile: args.knownHosts ? expandHome(args.knownHosts.trim(), home) : null,
          remoteCommand: args.remoteCommand,
          connectTimeoutSeconds: null,
        },
      };
    } else {
      throw errorFromKey("invalid_argument", { name: "--backend", detail: "must be cwd, local, or ssh" }, 2);
    }
  }

  // A new settings file keeps the accounts that may not open work folders. The check below stops at an invalid list.
  const denied = readableSettings(configPath)?.reservedDirDenyUsers;
  if (proposed && denied !== undefined) proposed = { ...proposed, reservedDirDenyUsers: denied };

  // A new settings file keeps the choice about the skills.
  if (!savedChoice && proposed !== undefined) {
    proposed = { ...(proposed ?? { schema: SETTINGS_SCHEMA }), agentSkills: false };
  }

  // With no backend chosen, a named settings file may not be there yet.
  const settings = loadSettings({ env, home, cwd, proposed, mayBeMissing: true });
  if (proposed !== undefined && !unset) keepReplacedSettings(proposed);
  if (proposed) {
    const file = linkedFile(configPath);
    writeJsonAtomic(file, proposed, { mode: 0o600, dirMode: 0o700, syncRoot: setupSyncRoot(file, dirname(file)) });
  } else if (proposed === null && existsSync(configPath)) {
    unlinkSync(configPath);
  }
  if (args.skills !== null) saveSkillsChoice();

  mkdirSync(binDir, { recursive: true });
  let stage = installedStage(prevManifest?.stage, binDir);
  /** @type {InstalledLink[]} */
  const installedLinks = [];
  /** @type {InstalledLink[]} */
  const toPublish = [];
  /** @type {InstalledLink[]} */
  const prior = Array.isArray(prevManifest?.links) ? prevManifest.links : [];
  const manifestBase = {
    schema: INSTALL_MANIFEST_SCHEMA,
    binDir,
    installedAt: nowIsoUtc(),
    ...(prevManifest?.skillLinks ? { skillLinks: prevManifest.skillLinks } : {}),
    ...(prevManifest?.piPackage ? { piPackage: prevManifest.piPackage } : {}),
    ...(prevManifest?.toolshedEntries ? { toolshedEntries: prevManifest.toolshedEntries } : {}),
  };

  for (const name of COMMAND_NAMES) {
    const targetPath = join(REPO_ROOT, "bin", name);
    chmodSync(targetPath, 0o755);
    const linkPath = join(binDir, name);
    const before = lstatSync(linkPath, { throwIfNoEntry: false });
    if (before) {
      if (!pointsTo(linkPath, targetPath)) throw errorFromKey("setup_link_conflict", { path: linkPath }, 1);
      const owned = prior.find((item) => item?.linkPath === linkPath && item.targetPath === targetPath)?.identity;
      const identity = owned && hasSavedIdentity(before, owned) ? owned : null;
      installedLinks.push({ name, linkPath, targetPath, identity });
      continue;
    }
    if (!stage) {
      const path = mkdtempSync(join(binDir, ".projects-install-"));
      stage = { path, identity: statIdentity(path) };
      try {
        fsyncDir(binDir);
        writeJsonAtomic(manifestFile, { ...manifestBase, links: prior, stage }, manifestMode());
      } catch (error) {
        try {
          const stat = lstatSync(manifestFile, { throwIfNoEntry: false });
          const visible = stat?.isFile() ? JSON.parse(readFileSync(manifestFile, "utf8")) : null;
          if ((!stat || stat.isFile()) && visible?.stage?.path !== path && installedStage(stage, binDir)) {
            rmdirSync(path);
            fsyncDir(binDir);
          }
        } catch {
          // Preserve the stage when its ownership cannot be determined.
        }
        throw error;
      }
    }
    const stagedLink = join(stage.path, name);
    const existing = lstatSync(stagedLink, { throwIfNoEntry: false });
    if (!existing) symlinkSync(targetPath, stagedLink);
    else if (!pointsTo(stagedLink, targetPath)) throw errorFromKey("setup_link_conflict", { path: stagedLink }, 1);
    const entry = { name, linkPath, targetPath, identity: statIdentity(stagedLink) };
    installedLinks.push(entry);
    toPublish.push(entry);
  }
  if (stage) {
    fsyncDir(stage.path);
    fsyncDir(binDir);
  }

  const manifest = { ...manifestBase, links: installedLinks, stage };
  writeJsonAtomic(manifestFile, manifest, manifestMode());
  if (stage) {
    for (const { name, linkPath, identity, targetPath } of toPublish) {
      publishLink(join(stage.path, name), binDir);
      const published = statIdentity(linkPath);
      if (!pointsTo(linkPath, targetPath) || published.dev !== identity?.dev || published.ino !== identity?.ino) {
        throw errorFromKey("setup_link_conflict", { path: linkPath }, 1);
      }
    }
    fsyncDir(binDir);
  }
  if (stage) {
    finishSetupStage(stage);
    writeJsonAtomic(manifestFile, { ...manifest, stage: null }, manifestMode());
  }

  const activeBackend = describeActiveBackend(settings);
  stdout.write(
    `${msg("notices", "setup_installed", { count: installedLinks.length, binDir, backend: activeBackend })}\n`,
  );
  if (!(env.PATH ?? "").split(":").some((folder) => folder && resolve(folder) === resolve(binDir))) {
    const line = `export PATH='${binDir.replaceAll("'", "'\\''")}':"$PATH"`;
    say([msg("notices", "setup_not_on_path", { binDir, line })]);
  }
  applySkills(wantSkills);
  writeEntry();
  say(applySchedule(settings, scheduler(binDir)));
  return 0;
}

/**
 * Whether Node `execArgv` starts an eval/print launch (`-e`, `-pe`, `--eval`, `--print=<expr>`, or
 * `-p`/`--print` followed by an expression) where `process.argv[1]` holds an eval argument rather
 * than an entry script path. Bare `-p`/`--print` (for example `node -p -- script.mjs`) has no print
 * expression and still runs the entry script.
 * @param {readonly string[]} execArgv
 * @returns {boolean}
 */
function isEvalExecArgv(execArgv) {
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i];
    if (arg === undefined) continue;
    if (arg === "--") break;
    if (arg === "-e" || arg === "-pe" || arg === "--eval" || arg.startsWith("--eval=") || arg.startsWith("--print=")) {
      return true;
    }
    if (arg === "-p" || arg === "--print") {
      const next = execArgv[i + 1];
      if (next !== undefined && !next.startsWith("-")) return true;
    }
  }
  return false;
}

/**
 * Whether this module is the entry script Node started, including through a symlinked file or folder.
 * Uses `import.meta.main` when the runtime provides it, and excludes eval launches from the path fallback.
 * @param {string} moduleUrl
 * @param {string | undefined} argv1
 * @param {{ metaMain?: unknown; execArgv?: readonly string[] }} [options]
 * @returns {boolean}
 */
export function isMain(moduleUrl, argv1, options = {}) {
  if (typeof options.metaMain === "boolean") return options.metaMain;
  const execArgv = options.execArgv ?? process.execArgv;
  if (isEvalExecArgv(execArgv)) return false;
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (
  isMain(import.meta.url, process.argv[1], {
    metaMain: Reflect.get(import.meta, "main"),
    execArgv: process.execArgv,
  })
) {
  runSetup(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      const exitCode =
        err && typeof err === "object" && "exitCode" in err && typeof err.exitCode === "number" ? err.exitCode : 1;
      process.exitCode = exitCode;
    },
  );
}
