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
/** @typedef {{ paths: string[], isLoaded: string[], load: string[][], unload: string[][] }} Place */

/** The time of the job and the day of its report, or null when there is none. @param {Settings} settings */
const scheduleOf = (settings) =>
  settings.transport.mode === "ssh" ? null : (settings.decisionReview?.schedule ?? null);

/**
 * The PATH of the job: the folders in which the person's PATH finds Node and the programs of the settings, then those of
 * the system. A scheduler starts a job with almost none.
 * @param {Settings} settings @param {NodeJS.ProcessEnv} env
 */
function jobPath(settings, env) {
  const own = (env.PATH ?? "").split(delimiter).filter((folder) => isAbsolute(folder));
  const commands = [
    settings.passageSearch?.command,
    ...(settings.decisionReview?.judges ?? []).map((one) => one.command),
  ];
  const names = [
    "node",
    ...commands.flatMap((command) => (command?.[0] && !command[0].includes("/") ? [command[0]] : [])),
  ];
  const found = names.flatMap((name) => own.find((folder) => isProgram(join(folder, name))) ?? []);
  return [...new Set([...found, ...SYSTEM_FOLDERS])].join(delimiter);
}

/** @param {string} text */
const xml = (text) => text.replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);

/** One word of a systemd unit. @param {string} text */
const unitWord = (text) =>
  `"${text
    .replace(/([\\"])/g, "\\$1")
    .replace(/%/g, "%%")
    .replace(/\$/g, "$$$$")}"`;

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
      load: [["launchctl", "bootstrap", domain, path]],
      unload: [["launchctl", "bootout", `${domain}/${JOB}`]],
    };
  }
  if (platform === "linux") {
    const folder = join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "systemd", "user");
    return {
      paths: [join(folder, `${JOB}.service`), join(folder, `${JOB}.timer`)],
      isLoaded: ["systemctl", "--user", "is-active", `${JOB}.timer`],
      load: [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", `${JOB}.timer`],
      ],
      unload: [["systemctl", "--user", "disable", "--now", `${JOB}.timer`]],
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
  <key>StartCalendarInterval</key>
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
Environment=${unitWord(`PATH=${path}`)}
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
  return { ok: status === 0, said: error?.message ?? (stderr.trim() || `${program}: ${status}`) };
}

/** The PATH depends on the terminal that setup ran in, so it alone is no difference. @param {string} text */
const withoutPath = (text) => text.replace(/<key>PATH<\/key><string>[^<]*<\/string>|^Environment=.*$/m, "");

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
  const same = textsOf(settings, when, where).every(
    (text, index) => withoutPath(held[index] ?? "") === withoutPath(text),
  );
  return same && run(place.isLoaded, where).ok ? "installed" : "missing";
}

/**
 * Removes the job. One that the system does not know any more is only a file.
 * @param {Where} where @returns {boolean} Whether there was one.
 */
export function removeSchedule(where) {
  const place = placeOf(where);
  const paths = (place?.paths ?? []).filter((path) => existsSync(path));
  if (!place || paths.length === 0) return false;
  if (run(place.isLoaded, where).ok) {
    for (const command of place.unload) {
      const { ok, said } = run(command, where);
      if (!ok) throw errorFromKey("schedule_not_removed", { detail: said });
    }
  }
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
