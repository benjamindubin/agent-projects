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

/** Whether Pi's settings name a folder as a package, also when they turn off what is in it. @param {Where} where @param {string} root */
export function inPi(where, root = ROOT) {
  const folder = piFolder(where);
  /** @type {unknown} */
  let packages;
  try {
    packages = JSON.parse(readFileSync(join(folder, "settings.json"), "utf8")).packages;
  } catch {
    return false;
  }
  return (Array.isArray(packages) ? packages : []).some((one) => {
    const source = typeof one === "string" ? one : one?.source;
    return typeof source === "string" && realOr(resolve(folder, expandHome(source, where.home))) === realOr(root);
  });
}

/** Runs the person's Pi. @param {Where} where @param {string[]} args */
const runPi = ({ env, home }, args) => spawnSync("pi", args, { env, cwd: home, encoding: "utf8" });

/** @param {Where} where @param {"install" | "remove"} change @param {string} root */
function change(where, change, root) {
  const { status, stdout, stderr, error } = runPi(where, [change, root]);
  if (status !== 0)
    throw errorFromKey("setup_pi_failed", { detail: (error?.message || stderr || stdout || "").trim() }, 1);
}

/** Whether the person uses Pi. @param {Where} where */
export const piHere = (where) => existsSync(piFolder(where));

/**
 * Adds this clone to Pi, and drops the one that an earlier setup added from another place.
 * @param {Where} where @param {unknown} recorded the folder that setup added before
 * @returns {{ lines: string[], added: string | null }} what to say, and the folder that setup has added
 */
export function installPiTool(where, recorded) {
  const before = typeof recorded === "string" ? recorded : null;
  if (!piHere(where)) return { lines: [], added: before };
  const moved = before !== null && realOr(before) !== ROOT && inPi(where, before);
  if (inPi(where) && !moved) return { lines: [msg("notices", "pi_tool_here")], added: before };
  if (runPi(where, ["--version"]).status !== 0)
    return { lines: [msg("notices", "pi_tool_no_command", { path: ROOT })], added: before };
  if (moved) change(where, "remove", before);
  if (inPi(where)) return { lines: [msg("notices", "pi_tool_here")], added: null };
  change(where, "install", ROOT);
  return { lines: [msg("notices", "pi_tool_here")], added: ROOT };
}

/** Takes out what setup added, and says whether there was any. @param {Where} where @param {unknown} recorded */
export function removePiTool(where, recorded) {
  if (typeof recorded !== "string" || !inPi(where, recorded)) return false;
  change(where, "remove", recorded);
  return true;
}
