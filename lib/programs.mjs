// Finds the programs this package starts. The commands run in whatever folder is open, so an empty or relative PATH
// entry would let a file in that folder run in place of the installed program.
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** The system's own search path when PATH is unset. */
const DEFAULT_PATH = "/usr/bin:/bin";

/** A PATH that finds nothing. An empty PATH would mean the current folder. */
const NO_PROGRAMS = "/var/empty";

/** @param {string} file */
export function isProgram(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Looks a program up in the absolute entries of PATH only. Start `file` with `env`, whose PATH holds only those
 * entries. When no entry has the program, `file` is its bare name, so starting it reports the system's usual error.
 * @param {string} name
 * @returns {{ file: string, env: NodeJS.ProcessEnv }}
 */
export function findProgram(name) {
  const entries = (process.env.PATH ?? DEFAULT_PATH).split(delimiter).filter((entry) => isAbsolute(entry));
  const env = { ...process.env, PATH: entries.join(delimiter) || NO_PROGRAMS };
  const file = entries.map((entry) => join(entry, name)).find(isProgram) ?? name;
  return { file, env };
}
