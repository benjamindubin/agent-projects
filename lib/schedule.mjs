// The job that looks for replaced decisions every day, and makes a report once a week: a launchd agent on macOS, a systemd
// user timer on Linux. Setup installs it when decisionReview.schedule names a time, and removes it when it no longer does.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { writeFileAtomic } from "./io.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import { isProgram } from "./programs.mjs";

const JOB = "agent-projects-decision-review";
const SYSTEM_FOLDERS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** @typedef {import("./settings.mjs").ResolvedSettings} Settings */
/** @typedef {{ env: NodeJS.ProcessEnv, home: string, binDir: string, platform?: NodeJS.Platform }} Where */
/**
 * @typedef {{ paths: string[], isLoaded: string[], absent: number | null, load: string[][], unload: string[] }} Place The last
 *   path is the file that the scheduler loads. `absent` is how `isLoaded` ends for a job that the scheduler does not know,
 *   or null where unloading also works for a job that does not run.
 */

/** The time of the job and the day of its report, or null when there is none. @param {Settings} settings */
const scheduleOf = (settings) =>
  settings.transport.mode === "ssh" ? null : (settings.decisionReview?.schedule ?? null);

/** The programs that the job finds by their name: Node, and those of the settings. @param {Settings} settings */
function namesOf(settings) {
  const commands = [
    settings.passageSearch?.command,
    ...(settings.decisionReview?.judges ?? []).map((one) => one.command),
  ];
  return ["node", ...commands.flatMap((command) => (command?.[0] && !command[0].includes("/") ? [command[0]] : []))];
}

/** The folder in which a PATH finds a program. @param {string} path @param {string} name */
const folderOf = (path, name) =>
  path.split(delimiter).find((folder) => isAbsolute(folder) && isProgram(join(folder, name)));

/**
 * The PATH of the job: the folders in which the person's PATH finds these programs, then those of the system. A scheduler
 * starts a job with almost none.
 * @param {Settings} settings @param {NodeJS.ProcessEnv} env
 */
function jobPath(settings, env) {
  const found = namesOf(settings).flatMap((name) => folderOf(env.PATH ?? "", name) ?? []);
  return [...new Set([...found, ...SYSTEM_FOLDERS])].join(delimiter);
}

/** @param {string} text */
const xml = (text) => text.replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);

/** A value in quotation marks in a systemd unit. @param {string} text */
const unitText = (text) => `"${text.replace(/([\\"])/g, "\\$1").replace(/%/g, "%%")}"`;

/** One word of a command in a systemd unit. Only there, a dollar sign names a variable. @param {string} text */
const unitWord = (text) => unitText(text).replace(/\$/g, "$$$$");

/** A path that takes the rest of a line of a systemd unit. Quotation marks would belong to it. @param {string} path */
const unitPath = (path) => path.replace(/%/g, "%%");

/**
 * Where the job stands and how it is loaded. Null where this package knows no scheduler.
 * @param {Where} where @returns {Place | null}
 */
function placeOf({ env, home, platform = process.platform }) {
  if (platform === "darwin") {
    const path = join(home, "Library", "LaunchAgents", `${JOB}.plist`);
    const domain = `gui/${userInfo().uid}`;
    return {
      paths: [path],
      isLoaded: ["launchctl", "print", `${domain}/${JOB}`],
      absent: 113,
      load: [["launchctl", "bootstrap", domain, path]],
      unload: ["launchctl", "bootout", `${domain}/${JOB}`],
    };
  }
  if (platform === "linux") {
    const folder = join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "systemd", "user");
    return {
      paths: [join(folder, `${JOB}.service`), join(folder, `${JOB}.timer`)],
      isLoaded: ["systemctl", "--user", "is-active", `${JOB}.timer`],
      absent: null,
      load: [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", `${JOB}.timer`],
      ],
      unload: ["systemctl", "--user", "disable", "--now", `${JOB}.timer`],
    };
  }
  return null;
}

/**
 * The text of each file of the job, in the order of its paths.
 * @param {Settings} settings @param {{ time: string, reportDay: string }} when @param {Where} where @returns {string[]}
 */
function textsOf(settings, { time, reportDay }, { env, binDir, platform = process.platform }) {
  const look = ["decision", "review", "run", "--report-day", reportDay];
  const program = [join(binDir, "project"), "--config", settings.configPath, "--state-dir", settings.stateDir, ...look];
  const path = jobPath(settings, env);
  const log = join(settings.stateDir, "decision-review.log");
  // Without vaults in the settings, the vault is the folder that a command runs in.
  const folder = settings.usingCwdDefault ? settings.vaults[settings.defaultVault]?.root : undefined;
  const [hour, minute] = time.split(":").map(Number);
  if (platform === "darwin") {
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${JOB}</string>
  <key>ProgramArguments</key>
  <array>
${program.map((word) => `    <string>${xml(word)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(path)}</string>
  </dict>
${folder ? `  <key>WorkingDirectory</key><string>${xml(folder)}</string>\n` : ""}  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>${hour}</integer>
    <key>Minute</key><integer>${minute}</integer>
  </dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
    return [text];
  }
  const description = "Description=Look for replaced decisions";
  const service = `[Unit]
${description}

[Service]
Type=oneshot
Environment=${unitText(`PATH=${path}`)}
${folder ? `WorkingDirectory=${unitPath(folder)}\n` : ""}StandardOutput=append:${unitPath(log)}
StandardError=append:${unitPath(log)}
ExecStart=${program.map(unitWord).join(" ")}
`;
  const timer = `[Unit]
${description}

[Timer]
OnCalendar=*-*-* ${time}:00
Persistent=true

[Install]
WantedBy=timers.target
`;
  return [service, timer];
}

/** @param {string[]} command @param {Where} where */
function run([program = "", ...args], { env, home }) {
  const { status, stderr, error } = spawnSync(program, args, { env, cwd: home, encoding: "utf8" });
  return { ok: status === 0, status, said: error?.message ?? (stderr.trim() || `${program}: ${status}`) };
}

const PATH_LINE = /<key>PATH<\/key><string>([^<]*)<\/string>|^Environment="PATH=(.*)"$/m;
/** @param {string} text */
const withoutPath = (text) => text.replace(PATH_LINE, "");

/** The PATH in a file of the job, as it was before `xml` or `unitText`. @param {string} text */
function pathIn(text) {
  const [, inXml, inUnit] = PATH_LINE.exec(text) ?? [];
  return inXml !== undefined
    ? inXml.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    : (inUnit ?? "").replace(/%%|\\(.)/g, (_, escaped) => escaped ?? "%");
}

/**
 * Whether the job that is there does the same as the wanted one. The PATH depends on the terminal that setup ran in, so it
 * counts only when a program of the settings is now found in another folder.
 * @param {string} held @param {string} wanted @param {string[]} names
 */
const isSame = (held, wanted, names) =>
  withoutPath(held) === withoutPath(wanted) &&
  names.every((name) => {
    const folder = folderOf(pathIn(wanted), name);
    return folder === undefined || folder === folderOf(pathIn(held), name);
  });

/** @param {string} path */
const textAt = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);

/**
 * Whether the computer has the job that the settings name: `off` when there is none and none is named.
 * @param {Settings} settings @param {Where} where @returns {"off" | "installed" | "missing" | "extra" | "elsewhere"}
 */
export function scheduleState(settings, where) {
  const when = scheduleOf(settings);
  const place = placeOf(where);
  if (!place) return when ? "elsewhere" : "off";
  const held = place.paths.map(textAt);
  if (!when) return held.some((text) => text !== null) ? "extra" : "off";
  const same = textsOf(settings, when, where).every((text, index) =>
    isSame(held[index] ?? "", text, PATH_LINE.test(text) ? namesOf(settings) : []),
  );
  return same && run(place.isLoaded, where).ok ? "installed" : "missing";
}

/**
 * Unloads the job. Where that fails for a job that the scheduler does not know, asking for it tells that from a real failure.
 * @param {Place} place @param {Where} where
 */
function unload({ unload: command, isLoaded, absent }, where) {
  const { ok, said } = run(command, where);
  if (ok || (absent !== null && run(isLoaded, where).status === absent)) return;
  throw errorFromKey("schedule_not_removed", { detail: said });
}

/**
 * Removes the job. Its files stay when it cannot be unloaded.
 * @param {Where} where @returns {boolean} Whether there was one.
 */
export function removeSchedule(where) {
  const place = placeOf(where);
  const paths = (place?.paths ?? []).filter((path) => existsSync(path));
  if (!place || paths.length === 0) return false;
  // A setup that stopped halfway can have left only the other file, and that one is never loaded.
  if (paths.at(-1) === place.paths.at(-1)) unload(place, where);
  for (const path of paths) unlinkSync(path);
  return true;
}

/**
 * Brings the job in line with the settings.
 * @param {Settings} settings @param {Where} where @returns {string[]} What setup says about it.
 */
export function applySchedule(settings, where) {
  const when = scheduleOf(settings);
  const state = scheduleState(settings, where);
  if (!when) return removeSchedule(where) ? [msg("notices", "schedule_removed")] : [];
  if (state === "elsewhere") return [msg("notices", "schedule_elsewhere", when)];
  if (state === "missing") {
    removeSchedule(where);
    const place = /** @type {Place} */ (placeOf(where));
    const texts = textsOf(settings, when, where);
    for (const [index, path] of place.paths.entries()) writeFileAtomic(path, texts[index] ?? "");
    for (const command of place.load) {
      const { ok, said } = run(command, where);
      if (!ok) throw errorFromKey("schedule_not_loaded", { detail: said });
    }
  }
  return [msg("notices", "schedule_installed", when)];
}
