// The Pi tool `decision_search`: setup adds this clone to Pi's packages and takes out only what it added.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "./io.mjs";
import { errorFromKey, msg } from "./messages.mjs";

const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));

/** @typedef {{ env: NodeJS.ProcessEnv, home: string }} Where */

/** @param {Where} where */
const piFolder = ({ env, home }) => expandHome(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi/agent"), home);

/** @param {string} path */
function realOr(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** @typedef {{ path: string, folder: string }} Added The clone that setup added, and the folder of the Pi that it added it to. */

/** The entry for a clone in Pi's packages, or undefined. @param {Where} where @param {string} path @returns {unknown} */
function entryOf(where, path) {
  const folder = piFolder(where);
  /** @type {unknown} */
  let packages;
  try {
    packages = JSON.parse(readFileSync(join(folder, "settings.json"), "utf8")).packages;
  } catch {
    return undefined;
  }
  return (Array.isArray(packages) ? packages : []).find((one) => {
    const source = typeof one === "string" ? one : one?.source;
    if (typeof source !== "string") return false;
    // Pi writes a path as seen from the folder of its settings.
    const full = source.startsWith("~") ? expandHome(source, where.home) : resolve(folder, source);
    return realOr(full) === realOr(path);
  });
}

/** Whether Pi has this clone, also when the person turned off what is in it. @param {Where} where */
export const inPi = (where) => entryOf(where, ROOT) !== undefined;

/** What an earlier setup added to this Pi, when the person has not changed it since. A changed entry is theirs.
 * @param {Where} where @param {unknown} recorded @returns {Added | null} */
export function stillOurs(where, recorded) {
  const { path, folder } = /** @type {Partial<Added>} */ (recorded ?? {});
  if (typeof path !== "string" || typeof folder !== "string" || folder !== piFolder(where)) return null;
  return typeof entryOf(where, path) === "string" ? { path, folder } : null;
}

/** Runs the person's Pi. @param {Where} where @param {string[]} args */
const runPi = ({ env, home }, args) => spawnSync("pi", args, { env, cwd: home, encoding: "utf8" });

/** @param {Where} where @param {"install" | "remove"} verb @param {string} path */
function change(where, verb, path) {
  const { status, stdout, stderr, error } = runPi(where, [verb, path]);
  if (status !== 0)
    throw errorFromKey("setup_pi_failed", { detail: (error?.message || stderr || stdout || "").trim() }, 1);
}

/**
 * Why setup cannot add the tool, for the person: there is no command `pi`, or it fails, told in Pi's own words. Null when
 * it works. Pi is optional, so setup goes on without it.
 * @param {Where} where
 */
export function piProblem(where) {
  const { status, stdout, stderr, error } = runPi(where, ["--version"]);
  if (/** @type {NodeJS.ErrnoException | undefined} */ (error)?.code === "ENOENT") {
    return msg("notices", "pi_tool_no_command");
  }
  if (status === 0) return null;
  return msg("notices", "pi_tool_broken", { detail: (error?.message || stderr || stdout || "").trim() });
}

/** Whether the person uses Pi. @param {Where} where */
export const piHere = (where) => existsSync(piFolder(where));

/**
 * Adds this clone to Pi, and drops the one that an earlier setup added from another place.
 * @param {Where} where @param {unknown} recorded what setup added before
 * @returns {{ lines: string[], added: Added | null }} what to say, and what setup has added
 */
export function installPiTool(where, recorded) {
  const ours = stillOurs(where, recorded);
  if (!piHere(where)) return { lines: [], added: null };
  const moved = ours !== null && realOr(ours.path) !== ROOT;
  if (inPi(where) && !moved) return { lines: [msg("notices", "pi_tool_here")], added: ours };
  const problem = piProblem(where);
  if (problem !== null) return { lines: [problem], added: ours };
  if (moved) change(where, "remove", ours.path);
  const theirs = inPi(where);
  if (!theirs) change(where, "install", ROOT);
  return { lines: [msg("notices", "pi_tool_here")], added: theirs ? null : { path: ROOT, folder: piFolder(where) } };
}

/** Takes out what setup added, and says whether there was any. @param {Where} where @param {unknown} recorded */
export function removePiTool(where, recorded) {
  const ours = stillOurs(where, recorded);
  if (ours) change(where, "remove", ours.path);
  return ours !== null;
}
