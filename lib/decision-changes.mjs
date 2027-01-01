// The file at the top of a vault that holds what the person said about replaced decisions, and what the look labelled by
// itself, and what follows from it for a decision that a search shows. The decisions themselves are never changed.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseDecisionRecord } from "./decision-parser.mjs";
import { compareDecisionRecency } from "./decision-query.mjs";
import { assertOwnedPath, sha256, writeFileAtomic } from "./io.mjs";
import { msg } from "./messages.mjs";
import { requireVault } from "./settings.mjs";

const FILE = "decision-changes.jsonl";
export const LINE_SCHEMA = "projects.decision-change.v1";

/** @typedef {import("./settings.mjs").ResolvedSettings} Settings */
/** @typedef {import("./decision-query.mjs").DecisionDbRow} Row */
/** @typedef {import("./decision-query.mjs").DecisionLinkSummary} Summary */
/** @typedef {import("./decision-reader.mjs").DecisionScanError} ScanError */
/**
 * @typedef {{ path: string, text_sha256: string, record_sha256: string }} Side A decision by its path inside the vault, the
 *   hash of its words, and the hash of all in its record that a finding rests on.
 * @typedef {{ schema: string, op_id: string, id: string, action: "confirm" | "decline" | "undo", at: string,
 *   verdict: "replaced" | "part" | null, falls: string, newer: Side, older: Side, proposal: Record<string, any>,
 *   by?: "person" | "job", reason?: string }} Line
 *   `by` is `job` for a label that the look set, which the person has not confirmed. Without it, the person said it.
 *   `reason` is the person's own, and often missing. `verdict` and `falls` are what was confirmed. `proposal` is what was proposed, and `order` says whether the
 *   records tell which came first.
 * @typedef {{ id: string, verdict: "replaced" | "part", falls: string, state: "marked" | "words-changed" | "not-available",
 *   confirmed: boolean, by: Summary | null }} Change `confirmed` is false for a label that only the look set.
 * @typedef {{ changes: Change[], replacedBy: Summary[] }} Marks `replacedBy` starts with the direct successor and ends with
 *   the decision that is valid now.
 */

/** @typedef {Pick<Row, "title" | "question_text" | "owner_words" | "owner_note" | "unstructured_body">} OwnText */
/** What the person decided. Only a record without recognized words of theirs counts as a whole. */
export const ownText = (/** @type {OwnText} */ row) => [
  row.title,
  row.question_text,
  ...(row.owner_words === null ? [row.unstructured_body] : [row.owner_words, row.owner_note ?? ""]),
];

/** @param {OwnText} row */
export const textHash = (row) => sha256(JSON.stringify(ownText(row)));

/** @param {Settings} settings @param {string} vault */
function changesPath(settings, vault) {
  const { root } = requireVault(settings, vault);
  return assertOwnedPath(root, root, join(root, FILE));
}

/** @param {string} text @returns {Line | null} */
function parseLine(text) {
  try {
    const line = JSON.parse(text);
    const sides = [line.newer, line.older].every(
      (side) =>
        typeof side?.path === "string" &&
        typeof side.text_sha256 === "string" &&
        typeof side.record_sha256 === "string",
    );
    const said = ["confirm", "decline", "undo"].includes(line.action);
    const marks = line.action !== "confirm" || ["replaced", "part"].includes(line.verdict);
    const known =
      line.schema === LINE_SCHEMA && typeof line.id === "string" && typeof line.proposal?.order === "string";
    return known && sides && said && marks ? line : null;
  } catch {
    return null;
  }
}

/**
 * Every line of the file, also one that this version cannot read, which every write keeps as it is.
 * @param {Settings} settings @param {string} vault
 */
function readLines(settings, vault) {
  const path = changesPath(settings, vault);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const texts = stat
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((text) => text.trim())
    : [];
  return {
    path,
    mode: stat ? stat.mode & 0o777 : 0o600,
    lines: texts.map((text) => ({ text, line: parseLine(text) })),
  };
}

/** @param {Settings} settings @param {string} vault @param {ReturnType<typeof readLines>} file */
function writeLines(settings, vault, { path, mode, lines }) {
  const text = lines.map((one) => `${one.text}\n`).join("");
  writeFileAtomic(path, text, { mode, syncRoot: requireVault(settings, vault).root });
}

/** Two decisions are one pair, whichever is called the newer one. @param {{ newer: Side, older: Side }} of */
const pairOf = ({ newer, older }) => JSON.stringify([newer.path, older.path].sort());

/**
 * What counts for each pair: the last line about it.
 * @param {Settings} settings @param {string} vault
 */
export function readDecisionChanges(settings, vault) {
  const { path, lines } = readLines(settings, vault);
  /** @type {Map<string, Line>} */
  const last = new Map();
  for (const { line } of lines) if (line) last.set(pairOf(line), line);
  const unread = lines.flatMap(({ line }, index) => (line ? [] : [index + 1]));
  return {
    path,
    unread,
    last: [...last.values()],
    of: (/** @type {Parameters<typeof pairOf>[0]} */ pair) => last.get(pairOf(pair)),
  };
}

/** Whether a decision stands at this place of the vault with the words of this side. @param {Settings} settings @param {string} vault @param {Side} side */
function standsThere(settings, vault, side) {
  const { root } = requireVault(settings, vault);
  const path = assertOwnedPath(root, root, join(root, side.path));
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return false;
  // Of these, only the file name can have a part in the words.
  const place = { vault, projectSlug: "", archived: false, filename: basename(path) };
  const one = parseDecisionRecord(readFileSync(path, "utf8"), place, settings.decisionParser);
  const { title, questionText, ownerWords, ownerNote, unstructuredBody } = one;
  const own = { owner_words: ownerWords, owner_note: ownerNote, unstructured_body: unstructuredBody };
  return textHash({ title, question_text: questionText, ...own }) === side.text_sha256;
}

/**
 * Adds the lines of one operation. Repeating it adds nothing. Caller holds vault-write. A line quotes its two decisions,
 * so it is written only into a vault that holds them: since an interrupted answer, the name of the vault can have come to
 * stand for another one. An undo needs only the finding in the file.
 * @param {Settings} settings @param {string} vault @param {Line[]} added
 * @returns {string[]} The IDs of what was left out.
 */
export function appendDecisionChanges(settings, vault, added) {
  // A vault that cannot be reached now says nothing about its decisions, so this fails and the answer waits.
  readdirSync(requireVault(settings, vault).root);
  const file = readLines(settings, vault);
  const missing = added.filter(
    (one) => !file.lines.some(({ line }) => line?.op_id === one.op_id && line.id === one.id),
  );
  const fits = (/** @type {Line} */ one) =>
    (one.action === "undo" && file.lines.some(({ line }) => line?.id === one.id)) ||
    [one.newer, one.older].every((side) => standsThere(settings, vault, side));
  const fitting = missing.filter(fits);
  if (fitting.length > 0) {
    file.lines.push(...fitting.map((line) => ({ text: JSON.stringify(line), line })));
    writeLines(settings, vault, file);
  }
  return missing.filter((one) => !fitting.includes(one)).map(({ id }) => id);
}

/**
 * Writes the new place of decisions that moved. Repeating it changes nothing. Caller holds vault-write.
 * @param {Settings} settings @param {string} vault @param {(path: string) => string} newPlace
 */
export function moveDecisionChanges(settings, vault, newPlace) {
  const file = readLines(settings, vault);
  let moved = false;
  for (const one of file.lines) {
    if (!one.line) continue;
    const { newer, older } = one.line;
    const [to, from] = [newPlace(newer.path), newPlace(older.path)];
    if (to === newer.path && from === older.path) continue;
    one.text = JSON.stringify({ ...one.line, newer: { ...newer, path: to }, older: { ...older, path: from } });
    moved = true;
  }
  if (moved) writeLines(settings, vault, file);
}

/** @param {Row} row @returns {Summary} */
const summaryOf = (row) => ({
  recordKey: row.record_key,
  decisionId: row.decision_id,
  date: row.date,
  project: row.project_slug,
  archived: row.archived === 1,
  title: row.title,
  path: row.canonical_path,
});

const NO_MARKS = Object.freeze({ changes: [], replacedBy: [] });

/**
 * The confirmed marks for what a reader sees. A decision that this reader cannot see is never named.
 * @param {Settings} settings @param {string} vault
 * @param {{ db: import("node:sqlite").DatabaseSync, verifiedKeys: Set<string> }} snapshot @param {boolean} includeArchived
 */
export function readDecisionMarks(settings, vault, { db, verifiedKeys }, includeArchived) {
  /** @type {Map<string, Marks>} */
  const marks = new Map();
  /** @type {ScanError[]} */
  const errors = [];
  const of = (/** @type {string} */ recordKey) => marks.get(recordKey) ?? NO_MARKS;
  const failed = (/** @type {string} */ path, /** @type {string} */ message) =>
    errors.push({
      recordKey: null,
      projectSlug: null,
      archived: false,
      path,
      code: "decision_changes_unread",
      message,
    });
  /** @type {ReturnType<typeof readDecisionChanges>} */
  let changes;
  try {
    changes = readDecisionChanges(settings, vault);
  } catch (error) {
    // A reader of single projects has no right to the top of the vault, and is not told about marks.
    if (!requireVault(settings, vault).projectPaths)
      failed(join(requireVault(settings, vault).root, FILE), String(error));
    return { of, marks, errors };
  }
  if (changes.unread.length > 0) {
    failed(changes.path, msg("warnings", "decision_changes_unread", { lines: changes.unread.join(", ") }));
  }
  const confirmed = changes.last.filter(({ action }) => action === "confirm");
  if (confirmed.length === 0) return { of, marks, errors };

  const places = /** @type {Pick<Row, "record_key" | "rel_path" | "archived" | "decision_id" | "sha256">[]} */ (
    db.prepare("SELECT record_key, rel_path, archived, decision_id, sha256 FROM decisions").all()
  ).filter((row) => verifiedKeys.has(row.record_key) && (includeArchived || row.archived === 0));
  const keyAt = new Map(places.map((row) => [row.rel_path, row.record_key]));
  const getRow = db.prepare("SELECT * FROM decisions WHERE record_key = ?");
  const rowAt = (/** @type {string} */ path) => {
    const key = keyAt.get(path);
    return key === undefined ? null : /** @type {Row} */ (/** @type {unknown} */ (getRow.get(key)));
  };

  /** @type {Map<string, { older: Row, found: { change: Change, by: Row | null }[] }>} */
  const byOlder = new Map();
  for (const line of confirmed) {
    const older = rowAt(line.older.path);
    if (!older) continue;
    const by = rowAt(line.newer.path);
    const same = by && textHash(by) === line.newer.text_sha256 && textHash(older) === line.older.text_sha256;
    /** @type {Change} */
    const change = {
      id: line.id,
      verdict: line.verdict === "part" ? "part" : "replaced",
      // The words for what falls can tell about the newer decision.
      falls: by ? line.falls : "",
      state: !by ? "not-available" : same ? "marked" : "words-changed",
      confirmed: line.by !== "job",
      by: by && summaryOf(by),
    };
    const entry = byOlder.get(older.record_key) ?? { older, found: [] };
    entry.found.push({ change, by });
    byOlder.set(older.record_key, entry);
  }
  /** The newest decision that replaced this one. @param {string} key */
  const successorOf = (key) => {
    const rows = (byOlder.get(key)?.found ?? []).flatMap(({ change, by }) =>
      by && change.state === "marked" && change.verdict === "replaced" ? [by] : [],
    );
    return rows.sort(compareDecisionRecency)[0];
  };
  for (const [key, { older, found }] of byOlder) {
    /** @type {Row[]} */
    const chain = [];
    const seen = new Set([key]);
    for (let next = successorOf(key); next; next = successorOf(next.record_key)) {
      // Decisions that replace each other in a circle leave none that is valid, so none is shortened.
      if (seen.has(next.record_key)) {
        chain.length = 0;
        break;
      }
      seen.add(next.record_key);
      chain.push(next);
    }
    const own = { changes: found.map(({ change }) => change), replacedBy: chain.map(summaryOf) };
    marks.set(key, own);
    // A copy with the same bytes is the same decision.
    for (const copy of places) {
      if (copy.decision_id && copy.decision_id === older.decision_id && copy.sha256 === older.sha256) {
        marks.set(copy.record_key, own);
      }
    }
  }
  return { of, marks, errors };
}
