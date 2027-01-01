// Runs another program that the settings name, and ends it with everything it started when this process ends.
import { spawn } from "node:child_process";
import { errorFromKey } from "./messages.mjs";
import { findProgram } from "./programs.mjs";

/** The signals that end this process, and with it the program that it waits for. */
const ENDING_SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);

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

/** @param {string} text */
export const firstLine = (text) => (text.trim().split("\n")[0] ?? "").replace(/\p{Cc}/gu, " ").trim();

/**
 * Runs a program to its end. It gets a process group of its own, so ending it also ends the programs that it started.
 * It is ended when `signal` aborts, and when a signal ends this process.
 * @param {readonly string[]} command
 * @param {readonly string[]} args
 * @param {{
 *   signal?: AbortSignal | undefined,
 *   notStarted: (key: "program_not_found" | "program_not_started", detail: string) => Error,
 *   input?: string,
 *   cwd?: string,
 * }} opts `notStarted` makes the error for a program that could not start. `input` goes to its standard input.
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
export function runProgram([name = "", ...own], args, { signal, notStarted, input, cwd }) {
  return new Promise((done, fail) => {
    if (signal?.aborted) {
      fail(errorFromKey("cancelled"));
      return;
    }
    const { file, env } = findProgram(name);
    /** @param {NodeJS.ErrnoException} error */
    const failed = (error) =>
      notStarted(error.code === "ENOENT" ? "program_not_found" : "program_not_started", firstLine(error.message));
    /** @type {import("node:child_process").ChildProcessByStdio<import("node:stream").Writable | null, import("node:stream").Readable, import("node:stream").Readable>} */
    let child;
    try {
      child = /** @type {typeof child} */ (
        spawn(file, [...own, ...args], {
          env,
          detached: true,
          stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
          ...(cwd ? { cwd } : {}),
        })
      );
    } catch (error) {
      fail(failed(/** @type {NodeJS.ErrnoException} */ (error)));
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
    // A program may end before it has read its input. Its exit code then says what happened.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    child.once("error", (error) => {
      settle();
      fail(failed(error));
    });
    child.once("close", (code) => {
      settle();
      if (signal?.aborted) fail(errorFromKey("cancelled"));
      else done({ code, stdout, stderr });
    });
  });
}
