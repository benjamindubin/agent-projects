// Asks the program of the `passageSearch` setting for the passages that answer a question. It is another program, which
// may be missing. Whatever keeps it from answering is one error, `passage_search_failed`, so decision search can go on
// without it.
import { spawn } from "node:child_process";
import { errorFromKey, msg, ProjectsError } from "./messages.mjs";
import { findProgram } from "./programs.mjs";

const FAILED = "passage_search_failed";

/** The signals that end this process, and with it the program that it waits for. */
const ENDING_SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);

/** How much more to ask for when no passage was of use. */
const MORE = 4;

/**
 * @typedef {{ path: string, score: number }} Passage A file, as a path inside its vault, and the score of its passage.
 * @typedef {{ passages: Passage[], unindexed: string[], total: number }} Answer `total` counts all passages it gave.
 */

/** Ends each program that runs now. @type {Set<() => void>} */
const endings = new Set();
/** The signals that are listened to while a program runs. @type {NodeJS.Signals[]} */
let listening = [];

/** @param {() => void} end */
function endWithThisProcess(end) {
  endings.add(end);
  if (endings.size > 1) return;
  // Someone who listens already, such as the command line, decides what a signal does and aborts the search.
  listening = ENDING_SIGNALS.filter((name) => process.listenerCount(name) === 0);
  for (const name of listening) process.on(name, endAll);
}

/** @param {() => void} end */
function endedAlready(end) {
  endings.delete(end);
  if (endings.size > 0) return;
  for (const name of listening.splice(0)) process.off(name, endAll);
}

/** @param {NodeJS.Signals} name */
function endAll(name) {
  for (const end of endings) {
    end();
    endedAlready(end);
  }
  process.kill(process.pid, name);
}

/** @param {string} key @param {Record<string, string | number>} [vars] */
const failure = (key, vars) => errorFromKey(FAILED, { detail: msg("errors", key, vars) });

/** @param {unknown} error */
export const isPassageSearchFailure = (error) => error instanceof ProjectsError && error.code === FAILED;

/** Paths are compared in one form, because two programs can write an accent differently. @param {string} path */
export const comparablePath = (path) => path.normalize("NFC");

/** @param {string} text */
const firstLine = (text) => (text.trim().split("\n")[0] ?? "").replace(/\p{Cc}/gu, " ").trim();

/**
 * Runs a program to its end. It gets a process group of its own, so ending it also ends the programs that it started.
 * It is ended when `signal` aborts, and when a signal ends this process.
 * @param {readonly string[]} command
 * @param {readonly string[]} args
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function run([name = "", ...own], args, signal) {
  return new Promise((done, fail) => {
    if (signal?.aborted) {
      fail(errorFromKey("cancelled"));
      return;
    }
    const { file, env } = findProgram(name);
    /** @param {NodeJS.ErrnoException} error */
    const notStarted = (error) =>
      failure(error.code === "ENOENT" ? "passage_search_not_found" : "passage_search_not_started", {
        program: name,
        detail: firstLine(error.message),
      });
    /** @type {import("node:child_process").ChildProcessByStdio<null, import("node:stream").Readable, import("node:stream").Readable>} */
    let child;
    try {
      child = spawn(file, [...own, ...args], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      fail(notStarted(/** @type {NodeJS.ErrnoException} */ (error)));
      return;
    }
    const end = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // It has ended already.
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const settle = () => {
      signal?.removeEventListener("abort", end);
      endedAlready(end);
    };
    signal?.addEventListener("abort", end, { once: true });
    endWithThisProcess(end);

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      settle();
      fail(notStarted(error));
    });
    child.once("close", (code) => {
      settle();
      if (signal?.aborted) fail(errorFromKey("cancelled"));
      else done({ code, stdout, stderr });
    });
  });
}

/**
 * Reads what the program printed: the name of a place that it does not know, or its answer.
 * @param {{ code: number | null, stdout: string, stderr: string }} ended
 * @param {string} program
 * @param {string} vaultPlace
 * @returns {{ unknown: unknown } | Answer}
 */
function readAnswer({ code, stdout, stderr }, program, vaultPlace) {
  /** @type {any} */
  let answer;
  try {
    answer = JSON.parse(stdout);
  } catch {
    // Reported below, with the exit code when there is one.
  }
  if (answer?.state === "unknown") return { unknown: answer.unknown };
  if (code !== 0) {
    throw failure("passage_search_exit", { program, code: code ?? "-", said: firstLine(stderr) || "-" });
  }
  // One vault was asked, so a list of vaults that could not be searched holds that one.
  if (answer?.state === "unavailable" || answer?.unavailable?.length > 0) throw failure("passage_search_unavailable");
  const passages = answer?.passages;
  if (
    !["found", "partial", "none"].includes(answer?.state) ||
    !Array.isArray(passages) ||
    !passages.every((one) => typeof one?.canonicalPath === "string" && Number.isFinite(one.score))
  ) {
    throw failure("passage_search_unreadable");
  }
  if (answer.byMeaning !== true || (passages.length > 0 && answer.ranked !== true)) {
    throw failure("passage_search_no_models");
  }
  const own = passages.filter((one) => (one.companyId ? `companies/${one.companyId}` : one.vault) === vaultPlace);
  if (passages.length > 0 && own.length === 0) throw failure("passage_search_other_vault", { place: vaultPlace });
  const missing = Array.isArray(answer.missing) ? answer.missing : [];
  return {
    total: passages.length,
    passages: own.map(({ canonicalPath, score }) => ({ path: comparablePath(canonicalPath), score })),
    unindexed: missing
      .filter((/** @type {unknown} */ path) => typeof path === "string" && path.startsWith(`${vaultPlace}/`))
      .map((/** @type {string} */ path) => comparablePath(path.slice(vaultPlace.length + 1))),
  };
}

/**
 * The passages of these folders that answer a question, best first. Throws `passage_search_failed` when the program
 * gives no usable answer, and `cancelled` after `signal` ended it.
 * @param {import("./settings.mjs").PassageSearchConfig} config
 * @param {{
 *   question: string,
 *   vault: string,
 *   folders: string[],
 *   archives: boolean,
 *   limit: number,
 *   isEnough: (passages: Passage[]) => boolean,
 *   signal?: AbortSignal | undefined,
 * }} request `folders` are paths inside the vault, and at least one. While `isEnough` says no, it asks for more.
 * @returns {Promise<Answer & { unknownPlaces: string[] }>}
 */
export async function askPassages(config, { question, vault, folders, archives, limit, isEnough, signal }) {
  const vaultPlace = config.vaultPlaces[vault] ?? vault;
  const program = config.command[0] ?? "";
  // Behind a space, a question that begins with a hyphen cannot be read as an option.
  const asked = question.startsWith("-") ? ` ${question}` : question;
  let places = folders.map((folder) => `${vaultPlace}/${folder}`);
  /** @type {string[]} */
  const unknownPlaces = [];
  for (let count = Math.max(config.limit, limit); ; ) {
    const args = [asked, ...places.flatMap((place) => ["--in", place]), ...(archives ? ["--archives"] : [])];
    const ended = await run(config.command, [...args, "--limit", String(count), "--json"], signal);
    const answer = readAnswer(ended, program, vaultPlace);
    if ("unknown" in answer) {
      const names = new Set([answer.unknown].flat());
      const unknown = places.filter((place) => names.has(place));
      if (unknown.length === 0) throw failure("passage_search_unreadable");
      unknownPlaces.push(...unknown);
      places = places.filter((place) => !names.has(place));
      if (places.length === 0) throw failure("passage_search_unknown", { places: unknownPlaces.join(", ") });
      continue;
    }
    if (answer.total < count || isEnough(answer.passages)) return { ...answer, unknownPlaces };
    count *= MORE;
  }
}
