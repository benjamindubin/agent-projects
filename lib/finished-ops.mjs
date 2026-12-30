// The list of finished operations (<state>/finished-ops.jsonl), which spares lookups from reading every file in ops/.
// The list is only a hint. An operation it does not name is always read, and a decision is always made from the
// operation's own file. Delete the list at any time: the next command that holds vault-write writes it again.
//
// Only `committed` operations enter it. Every writer moves an operation from `pending` to `committed` or `superseded`
// under vault-write, after checking that its file still says `pending`, and nothing writes a committed one again.
// A superseded operation stays out, because recovery still settles it.
import { closeSync, constants, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { fsyncDir, writeFileAtomic } from "./io.mjs";
import { holdsLock } from "./lock.mjs";

const LIST_SCHEMA = "projects.finished-ops.v1";

/** @typedef {{ opId: string, op: string, run: string | null }} OpSummary The `run` key is null for an operation without one. */

/** @param {unknown} producer @param {unknown} id */
export function runKey(producer, id) {
  return JSON.stringify([producer ?? null, id ?? null]);
}

/** @param {Record<string, unknown>} record @returns {OpSummary} */
export function summarizeOp(record) {
  const { opId, op, producer } = record;
  let run = null;
  if (op === "run.file") run = runKey(producer, record.id);
  else if (op === "unassigned.assign" || op === "project.move") run = runKey(producer, record.itemId);
  return { opId: String(opId), op: String(op), run };
}

/**
 * Whether an operation can say where a filed run is: its filing, its assignment, its moves, and every project rename.
 * @param {OpSummary} summary @param {string} key
 */
export function concernsRun(summary, key) {
  return summary.op === "project.rename" || summary.run === key;
}

/** Each line carries its own checksum, so damage loses lines and never changes one. @param {string} json */
function withChecksum(json) {
  return `${crc32(json).toString(16).padStart(8, "0")} ${json}`;
}

/** @param {unknown} value */
function toLine(value) {
  return `${withChecksum(JSON.stringify(value))}\n`;
}

/** @param {string} path */
function readRegularFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** @param {string} path @param {string} text */
function appendText(path, text) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.from(text, "utf8");
    for (let offset = 0; offset < bytes.length; ) offset += writeSync(fd, bytes, offset, bytes.length - offset);
  } finally {
    closeSync(fd);
  }
}

/**
 * Opens the list for one lookup. It never throws because of the list: what cannot be read is missing from it, and
 * what cannot be saved is read again next time.
 * @param {string} stateDir
 * @param {string} opsFolder
 * @param {Set<string>} present The IDs of the operations that have a file now.
 */
export function openFinishedOps(stateDir, opsFolder, present) {
  const path = join(stateDir, "finished-ops.jsonl");
  /** @type {Map<string, OpSummary>} */
  const known = new Map();
  /** @type {OpSummary[]} */
  const added = [];
  let intact = false;
  let header = "";
  try {
    // A folder put back from a copy may hold older files under the same names, so the list belongs to one folder.
    const { ino, birthtimeNs } = statSync(opsFolder, { bigint: true });
    header = toLine({ schema: LIST_SCHEMA, folder: `${ino}-${birthtimeNs}` });
    const [first, ...lines] = readRegularFile(path).split("\n");
    if (`${first}\n` === header) {
      intact = lines.pop() === "";
      for (const line of lines) {
        const json = line.slice(9);
        const [opId, op, run] = line === withChecksum(json) ? JSON.parse(json) : [];
        if (present.has(opId) && !known.has(opId)) known.set(opId, { opId, op, run });
        else intact = false;
      }
    }
  } catch {
    // Without a readable list, every operation is read, and the next holder of the lock writes a new list.
    intact = false;
  }

  return {
    /** @param {string} opId */
    get: (opId) => known.get(opId),
    /** Notes an operation whose own file was just read as committed. @param {OpSummary} summary */
    add(summary) {
      added.push(summary);
    },
    /** Saves what was noted, and repairs a damaged list. Only a holder of vault-write writes. */
    save() {
      if (header === "" || (intact && added.length === 0) || !holdsLock(stateDir, "vault-write")) return;
      try {
        // A visible file may not be in the folder on disk yet. It enters the list only once it is.
        fsyncDir(opsFolder);
        const text = (/** @type {Iterable<OpSummary>} */ ops) =>
          Array.from(ops, ({ opId, op, run }) => toLine([opId, op, run])).join("");
        if (intact) appendText(path, text(added));
        else writeFileAtomic(path, header + text(known.values()) + text(added), { mode: 0o600, syncRoot: stateDir });
      } catch {
        // The next lookup reads those operations again.
      }
    },
  };
}
