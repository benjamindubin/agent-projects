// Starts a command the way a person would, and ties it to the running test, so a test that times out ends its command.
import { spawn } from "node:child_process";
import { afterEach, beforeEach } from "node:test";

/** The signals of the running test and of the tests around it, innermost last. @type {AbortSignal[]} */
const signals = [];
beforeEach((t) => {
  signals.push(/** @type {import("node:test").TestContext} */ (t).signal);
});
afterEach(() => {
  signals.pop();
});

/** For a child that a test starts itself. */
export const testSignal = () => signals.at(-1);

/**
 * Runs a command to its end.
 * @param {string} file
 * @param {readonly string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: string, encoding?: BufferEncoding }} [opts] `latin1` keeps
 *   every byte of the output, for a test that compares bytes.
 * @returns {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
export function runCommand(file, args, { cwd, env, input = "", encoding = "utf8" } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { cwd, env, signal: testSignal(), killSignal: "SIGKILL" });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding(encoding).on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding(encoding).on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", fail);
    child.on("close", (status, ended) => done({ status, signal: ended, stdout, stderr }));
    // A command may end before it has read its input.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
