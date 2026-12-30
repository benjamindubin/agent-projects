// The kinds of single Markdown record that filing publishes, and the pin that remembers where each record is.
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { assertRealPathInside, nowIsoUtc, readJsonOr, sha256, writeJsonAtomic } from "./io.mjs";
import { decisionLockName, reviewLockName } from "./lock.mjs";
import { errorFromKey } from "./messages.mjs";

export const DECISION_ID_RE = /^dec-[0-9a-f]{12}$/;
export const REVIEW_ID_RE = /^rev-[0-9a-f]{32}$/;

/**
 * @typedef {{ producer: string, id: string }} FiledKey
 *
 * @typedef {{
 *   kind: "decision" | "review",
 *   op: "decision.file" | "review.file",
 *   producer: string | null,
 *   idField: string,
 *   projectFolder: string,
 *   bucketFolder: "decisionsDir" | "reviewsDir",
 *   pinsFolder: string,
 *   lockCategory: "decision" | "review",
 *   lockName: (id: string) => string,
 *   pinName: (key: FiledKey) => string,
 *   conflict: (path: string) => Error,
 *   filesOnce: boolean,
 * }} FiledKind
 * `producer` is the only program that files the kind, or null when each request names its own.
 * With `filesOnce`, a record has one copy for good. A repeated request finds it wherever its project went, and its
 * file name belongs to it alone. Otherwise the file name carries the ID, and a record can be filed again.
 */

/** @type {FiledKind} */
export const DECISION_KIND = Object.freeze({
  kind: "decision",
  op: "decision.file",
  producer: "pi-decisions",
  idField: "decisionId",
  projectFolder: "decisions",
  bucketFolder: "decisionsDir",
  pinsFolder: "decisions",
  lockCategory: "decision",
  lockName: decisionLockName,
  pinName: ({ id }) => {
    if (typeof id !== "string" || !DECISION_ID_RE.test(id)) {
      throw errorFromKey("decision_invalid_envelope", { detail: `invalid decision id ${String(id)}` }, 2);
    }
    return `${id}.json`;
  },
  conflict: (path) => errorFromKey("decision_conflict", { path }, 2),
  filesOnce: false,
});

export const DECISION_PRODUCER = String(DECISION_KIND.producer);

/** @type {FiledKind} */
export const REVIEW_KIND = Object.freeze({
  kind: "review",
  op: "review.file",
  producer: null,
  idField: "reviewId",
  projectFolder: "evidence/reviews",
  bucketFolder: "reviewsDir",
  pinsFolder: "reviews",
  lockCategory: "review",
  lockName: reviewLockName,
  pinName: ({ producer, id }) => {
    if (typeof id !== "string" || !REVIEW_ID_RE.test(id)) {
      throw errorFromKey("review_invalid_envelope", { detail: `invalid review id ${String(id)}` }, 2);
    }
    // A producer's name is free text, so its digest keeps two producers' pins apart.
    return `${id}-${sha256(producer).slice(0, 16)}.json`;
  },
  conflict: (path) => errorFromKey("review_conflict", { path }, 2),
  filesOnce: true,
});

export const FILED_KINDS = [DECISION_KIND, REVIEW_KIND];

/** @param {unknown} op */
export function filedKindForOp(op) {
  return FILED_KINDS.find((kind) => kind.op === op);
}

/** @param {unknown} name */
export function filedKindNamed(name) {
  return FILED_KINDS.find((kind) => kind.kind === name);
}

/**
 * Reads which record a filing intent belongs to. Decision intents name no producer.
 * @param {FiledKind} kind
 * @param {Record<string, unknown>} intent
 * @returns {FiledKey}
 */
export function filedKeyOf(kind, intent) {
  return { producer: String(intent.producer ?? kind.producer), id: String(intent[kind.idField]) };
}

/** @param {FiledKey} a @param {FiledKey} b */
export function sameFiledKey(a, b) {
  return a.producer === b.producer && a.id === b.id;
}

/** @param {string} stateDir @param {FiledKind} kind @param {FiledKey} key */
export function filedPinPath(stateDir, kind, key) {
  return assertRealPathInside(stateDir, join(stateDir, "pins", kind.pinsFolder, kind.pinName(key)));
}

/**
 * Reads every pin of one kind, without following links.
 * @param {string} stateDir
 * @param {FiledKind} kind
 * @returns {{ pinFile: string, pin: Record<string, unknown> }[]}
 */
export function listFiledPins(stateDir, kind) {
  const pinsDir = join(stateDir, "pins", kind.pinsFolder);
  if (!existsSync(pinsDir)) return [];
  const st = lstatSync(pinsDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  return readdirSync(pinsDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((ent) => {
      if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith(".json")) return [];
      const pinFile = assertRealPathInside(stateDir, join(pinsDir, ent.name));
      const pin = readJsonOr(pinFile, null);
      return pin ? [{ pinFile, pin }] : [];
    });
}

/**
 * Re-roots a stored path prefix from `srcPath` (or `srcPathReal`) to `destPath` (or `destPathReal`).
 * @param {string} storedPath
 * @param {string} srcPath
 * @param {string} destPath
 * @param {string} srcPathReal
 * @param {string} destPathReal
 * @returns {string | null}
 */
export function rerootStoredPath(storedPath, srcPath, destPath, srcPathReal, destPathReal) {
  const srcPrefix = `${srcPath}${sep}`;
  if (storedPath.startsWith(srcPrefix)) {
    return join(destPath, storedPath.slice(srcPrefix.length));
  }
  const srcRealPrefix = `${srcPathReal}${sep}`;
  if (storedPath.startsWith(srcRealPrefix)) {
    return join(destPathReal, storedPath.slice(srcRealPrefix.length));
  }
  return null;
}

/**
 * Points the pins of a moved project's records at its new folder. Caller holds vault-write.
 * @param {string} stateDir
 * @param {FiledKind} kind
 * @param {{ vault: string, oldSlug: string, newSlug: string, srcPath: string, destPath: string, srcPathReal: string, destPathReal: string }} move
 * @returns {number}
 */
export function movePinsWithProject(stateDir, kind, move) {
  let updated = 0;
  for (const { pinFile, pin } of listFiledPins(stateDir, kind)) {
    if (pin.bucketType !== "assigned" || pin.vault !== move.vault || pin.projectSlug !== move.oldSlug) continue;
    if (typeof pin.path !== "string") continue;
    const moved = rerootStoredPath(pin.path, move.srcPath, move.destPath, move.srcPathReal, move.destPathReal);
    // The pin of an archived project can hold the same slug. Its records did not move.
    if (moved === null) continue;
    writeJsonAtomic(
      pinFile,
      { ...pin, projectSlug: move.newSlug, path: moved, updatedAt: nowIsoUtc() },
      { mode: 0o600, dirMode: 0o700, syncRoot: stateDir },
    );
    updated += 1;
  }
  return updated;
}
