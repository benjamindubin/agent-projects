// The entry that setup writes for agent-toolshed, a program that finds the command for a job. It reads the files in
// toolshed/entries in the XDG data folder. The install record keeps the path, the SHA-256 of what setup wrote there, and
// the folders setup made for it.
import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fsyncDir, sha256, writeFileAtomic } from "./io.mjs";
import { msg } from "./messages.mjs";

const SOURCE = fileURLToPath(new URL("./toolshed-entry.json", import.meta.url));

/** @typedef {{ path: string, sha256: string, was?: string, made: string[] }} EntryRecord */
/** @typedef {"current" | "missing" | "outdated" | "changed"} EntryState */

/** Where the entry goes. @param {NodeJS.ProcessEnv} env @param {string} home */
export function entryPath(env, home) {
  const data = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, ".local", "share");
  return join(data, "toolshed", "entries", "agent-projects.json");
}

/** The entries that an install manifest records. @param {unknown} manifest @returns {EntryRecord[]} */
export function recordedEntries(manifest) {
  const records = /** @type {{ toolshedEntries?: unknown } | null} */ (manifest)?.toolshedEntries;
  return Array.isArray(records) ? records.filter((item) => typeof item?.path === "string") : [];
}

/** The SHA-256 of a regular file, or null for anything else. @param {string} path */
const digest = (path) => (lstatSync(path, { throwIfNoEntry: false })?.isFile() ? sha256(readFileSync(path)) : null);

/** Whether a file holds what setup is recorded to have written. @param {string} path @param {EntryRecord | undefined} record */
function ours(path, record) {
  const found = digest(path);
  return found !== null && (found === record?.sha256 || found === record?.was);
}

/** What is at the entry's path. @param {string} path @param {EntryRecord[]} records @returns {EntryState} */
export function entryState(path, records) {
  if (digest(path) === sha256(readFileSync(SOURCE))) return "current";
  if (!lstatSync(path, { throwIfNoEntry: false })) return "missing";
  const record = records.find((item) => item.path === path);
  return ours(path, record) ? "outdated" : "changed";
}

/** The one line about a file that stays. @param {string} path */
export const keptLine = (path) => msg("notices", "toolshed_changed", { path });

/** Writes the entry, or leaves a changed file and returns the line that says so. `keep` saves the records before the
 * write, so that a stopped run still knows its own file.
 * @param {string} path @param {string} syncRoot @param {EntryRecord[]} records @param {(records: EntryRecord[]) => void} keep
 * @returns {string[]} */
export function installEntry(path, syncRoot, records, keep) {
  const state = entryState(path, records);
  if (state === "current") return [];
  if (state === "changed") return [keptLine(path)];
  const content = readFileSync(SOURCE);
  const old = records.find((item) => item.path === path);
  // The folders for the entry, the inner one first.
  const missing = [dirname(path), dirname(dirname(path))].filter((folder) => !existsSync(folder));
  const made = [...new Set([...(old?.made ?? []), ...missing])].sort((a, b) => b.length - a.length);
  const was = digest(path);
  const others = records.filter((item) => item !== old);
  const record = { path, sha256: sha256(content), made };
  keep([...others, was ? { ...record, was } : record]);
  writeFileAtomic(path, content, { syncRoot });
  // The write is done, so the file before it is no longer setup's own.
  if (was) keep([...others, record]);
  return [];
}

/** Removes each recorded entry that is as setup wrote it, then the folders made for it that are empty.
 * @param {EntryRecord[]} records @returns {{ count: number, lines: string[] }} */
export function removeEntries(records) {
  let count = 0;
  /** @type {string[]} */
  const lines = [];
  for (const record of records) {
    const { path, made } = record;
    if (ours(path, record)) {
      unlinkSync(path);
      fsyncDir(dirname(path));
      count += 1;
    } else if (lstatSync(path, { throwIfNoEntry: false })) lines.push(keptLine(path));
    for (const folder of made) {
      if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() && readdirSync(folder).length === 0) {
        rmdirSync(folder);
        fsyncDir(dirname(folder));
      }
    }
  }
  return { count, lines };
}
