// The weekly report on replaced decisions: what the look labelled by itself, and what waits for the person. Each report is
// one file in the state folder, because it can speak of several vaults. The person's answers stand in the vaults, so a
// lost state folder loses old reports and no answer.
import { randomInt } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { dayHere } from "./decision-day.mjs";
import { decidedVaults, openFindings, shown } from "./decision-review.mjs";
import { nowIsoUtc, readJsonOr, writeJsonAtomic } from "./io.mjs";
import { withLock } from "./lock.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import { DAYS } from "./settings.mjs";

const FILE_SCHEMA = "projects.decision-report-file.v1";
const SOURCE = "agent-projects";
const NAME = /^rpt-\d{4}-\d{2}-\d{2}(-\d+)?\.json$/;

/** @typedef {import("./settings.mjs").ResolvedSettings} Settings */
/** @typedef {import("./decision-changes.mjs").Line} Line */
/** @typedef {Awaited<ReturnType<typeof openFindings>>} Findings */
/**
 * `open` waits for the person, and `labelled` was set by the look. `changed` is a confirmation that the person edited.
 * `outdated` can no longer be answered, because one side has changed. `moved` waits in the next report.
 * @typedef {"open" | "labelled" | "confirmed" | "changed" | "declined" | "outdated" | "moved"} Status
 * @typedef {{ status: Status, verdict: string | null, falls: string, reason: string, doneAt: string | null,
 *   doneBy: "person" | "job" | null, now: string | null }} State `verdict` and `falls` are what counts now, and `now` is the
 *   present ID of the same two decisions, when it is another one.
 * @typedef {{ id: string, vault: string, words: string, newer: ReturnType<typeof shown>, older: ReturnType<typeof shown>,
 *   proposal: Record<string, any>, state?: State }} Item `words` stands for the words of both sides, by which an item is
 *   found again after a move. `state` is how it stood when the next report came.
 * @typedef {ReturnType<typeof judgedKinds>} Kinds
 * @typedef {{ schema: string, id: string, at: string, vaults: string[], lookedIn: string[], notLookedAt: number,
 *   changed: Item[], toDecide: Item[], leftOut: Item[], kinds?: Kinds, next: string | null }} Report `lookedIn` are the
 *   vaults that the run was about, and `vaults` also those from which something open moved in. `kinds` is how often the
 *   findings had been right when the next report came.
 */

/** @param {Settings} settings */
const folder = (settings) => join(settings.stateDir, "decision-reports");

/**
 * All reports, the oldest first. The last one is the open one. The number in the ID decides for two of one second.
 * @param {Settings} settings @returns {Report[]}
 */
function readReports(settings) {
  let names;
  try {
    names = readdirSync(folder(settings)).filter((name) => NAME.test(name));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return [];
    throw error;
  }
  return names
    .flatMap((name) => {
      const report = /** @type {Report | null} */ (readJsonOr(join(folder(settings), name), null));
      return report?.schema === FILE_SCHEMA ? [report] : [];
    })
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id, "en", { numeric: true }));
}

/** @param {Settings} settings @param {Report} report */
const writeReport = (settings, report) =>
  writeJsonAtomic(join(folder(settings), `${report.id}.json`), report, { mode: 0o600, dirMode: 0o700 });

/** Whether a report or a run was about every vault of the settings. @param {Settings} settings @param {string[]} lookedIn */
const isComplete = (settings, lookedIn) =>
  (settings.decisionReview?.vaults ?? []).every((vault) => lookedIn.includes(vault));

/** The last run that had nothing new for a report, and its vaults. It counts as that week's report. @param {Settings} settings */
const nothingNewPath = (settings) => join(folder(settings), "nothing-new.json");

/**
 * Whether the weekly report is due: this day of the week, counted on this computer, has come since the last report, or since
 * the last run that had nothing new for one. So a day on which the computer was off is made up for. A run about some of the
 * vaults of the settings does not count.
 * @param {Settings} settings @param {string} day
 */
export function isReportDue(settings, day) {
  if (!DAYS.includes(day)) {
    throw errorFromKey("invalid_argument", { name: "--report-day", detail: `must be ${DAYS.join(", ")}` }, 2);
  }
  /** @type {{ at: string, lookedIn?: string[] }[]} */
  const made = [...readReports(settings), readJsonOr(nothingNewPath(settings), null)].filter(
    (one) => one && isComplete(settings, one.lookedIn ?? []),
  );
  const due = new Date();
  due.setDate(due.getDate() - ((due.getDay() - DAYS.indexOf(day) + 7) % 7));
  due.setHours(0, 0, 0, 0);
  return made.every(({ at }) => new Date(at) < due);
}

/** @param {Line} line */
const wordsOf = ({ newer, older }) => [newer.text_sha256, older.text_sha256].sort().join(" ");

/** Whether the person confirmed a line just as it was proposed. @param {Line} line */
const asProposed = ({ verdict, falls, proposal }) =>
  verdict === proposal.verdict && (verdict !== "part" || falls === proposal.falls.trim());

/**
 * How an item stands now.
 * @param {Item} item @param {Findings | undefined} found Missing once the settings no longer name the vault.
 * @returns {State}
 */
function stateOf(item, found) {
  const { verdict, falls } = item.proposal;
  /** @type {State} */
  const unanswered = { status: "open", verdict, falls, reason: "", doneAt: null, doneBy: null, now: null };
  if (!found) return { ...unanswered, status: "outdated" };
  const { changes, open, isCurrent, leftOutNow } = found;
  const line = changes.last.findLast((one) => wordsOf(one) === item.words && isCurrent(one));
  if (line && line.action !== "undo") {
    const { action, at, by = "person", reason = "" } = line;
    const status =
      action === "decline" ? "declined" : by === "job" ? "labelled" : asProposed(line) ? "confirmed" : "changed";
    const now = line.id === item.id ? null : line.id;
    return { status, verdict: line.verdict, falls: line.falls, reason, doneAt: at, doneBy: by, now };
  }
  // What was left out can have become a finding since.
  const waiting = verdict === "holds" ? [...open, ...leftOutNow()] : open;
  if (waiting.some(({ id }) => id === item.id)) return unanswered;
  const present = waiting.find(({ words }) => words === item.words);
  return { ...unanswered, status: "outdated", now: present?.id ?? null };
}

/** @param {Settings} settings @param {string[]} vaults @returns {Promise<Map<string, Findings>>} */
async function findingsOf(settings, vaults) {
  const found = new Map();
  for (const vault of vaults) if (settings.vaults[vault]) found.set(vault, await openFindings(settings, vault));
  return found;
}

/** Up to `count` of these, drawn at random. @template T @param {T[]} all @param {number} count @returns {T[]} */
function drawn(all, count) {
  const left = [...all];
  return Array.from({ length: Math.min(count, left.length) }, () => left.splice(randomInt(left.length), 1)).flat();
}

/**
 * Makes the next report when there is something new for the person: a label, a finding that the last report did not have, or
 * decisions that could not be looked at. What is open moves into it, and the last report stays as it is at this moment.
 * @param {Settings} settings @param {{ notLookedAt: number, vault?: string | null }} run `vault` takes the place of those of
 *   the settings. What waits in the other vaults of the last report still moves.
 * @returns {Promise<string | null>} The ID of the new report.
 */
export async function makeReport(settings, { notLookedAt, vault: only }) {
  const config = settings.decisionReview;
  if (!config) throw errorFromKey("decision_review_off", { path: settings.configPath }, 2);
  // The lock of the look, so that no look changes the findings meanwhile.
  return withLock(settings.stateDir, "run", "decision-review", async () => {
    const reports = readReports(settings);
    const last = reports.at(-1);
    const lookedIn = only ? [only] : config.vaults;
    const found = await findingsOf(settings, [
      ...new Set([...lookedIn, ...(last?.vaults ?? []), ...decidedVaults(settings, null)]),
    ]);
    const before = new Set([...(last?.changed ?? []), ...(last?.toDecide ?? [])].map(({ words }) => words));
    /** @type {Item[]} */
    const changed = [];
    /** @type {Item[]} */
    const toDecide = [];
    /** @type {Item[]} */
    const passed = [];
    for (const [vault, one] of found) {
      const item = (/** @type {Findings["open"][number]} */ { id, words, newer, older, proposal }) => {
        return { id, vault, words, newer: shown(newer), older: shown(older), proposal };
      };
      // Also what only one maker found, whatever `propose` leaves out of the list: the person decides what is uncertain.
      if (!lookedIn.includes(vault)) {
        // The run was not about this vault, so only what the last report has of it moves.
        toDecide.push(...one.open.filter(({ words }) => before.has(words)).map(item));
        continue;
      }
      const since = reports.findLast((report) => report.lookedIn.includes(vault))?.at ?? "";
      toDecide.push(...one.open.map(item));
      changed.push(...one.labelled.filter(({ at }) => at > since).map(item));
      passed.push(...one.leftOut(since).map(item));
    }
    const known = new Set(last?.toDecide.map(({ id }) => id));
    if (changed.length === 0 && notLookedAt === 0 && toDecide.every(({ id }) => known.has(id))) {
      if (isComplete(settings, lookedIn)) {
        writeJsonAtomic(nothingNewPath(settings), { at: nowIsoUtc(), lookedIn }, { mode: 0o600, dirMode: 0o700 });
      }
      return null;
    }

    const at = nowIsoUtc();
    const day = `rpt-${dayHere(new Date(at))}`;
    const taken = new Set(reports.map((report) => report.id));
    let id = day;
    for (let number = 2; taken.has(id); number += 1) id = `${day}-${number}`;
    if (last) {
      const moved = new Set(toDecide.map(({ words }) => words));
      const kept = (/** @type {Item} */ item) => {
        const state = stateOf(item, found.get(item.vault));
        const moves = state.status === "open" && moved.has(item.words);
        return { ...item, state: moves ? { ...state, status: /** @type {const} */ ("moved") } : state };
      };
      writeReport(settings, {
        ...last,
        changed: last.changed.map(kept),
        toDecide: last.toDecide.map(kept),
        leftOut: last.leftOut.map(kept),
        kinds: judgedKinds(settings, last, found),
        next: id,
      });
    }
    const leftOut = drawn(passed, config.sample);
    writeReport(settings, {
      schema: FILE_SCHEMA,
      id,
      at,
      vaults: [...new Set([...lookedIn, ...toDecide.map(({ vault }) => vault)])],
      lookedIn,
      notLookedAt,
      changed,
      toDecide,
      leftOut,
      next: null,
    });
    return id;
  });
}

/** What can be done with an item at this moment. @param {State} live @param {boolean} past */
function actionsFor({ status, verdict }, past) {
  const undo = status === "labelled" || status === "confirmed" || status === "changed" || status === "declined";
  // A past report stays as it was, but an answer can be taken back from there.
  if (past) return undo ? ["undo"] : [];
  // A pair that was left out says no change to confirm. The person has to name it.
  if (status === "open") return verdict === "holds" ? ["change", "decline"] : ["confirm", "change", "decline"];
  if (status === "labelled") return ["confirm", "change", "decline", "undo"];
  return undo ? ["undo"] : [];
}

/** @param {Item} item @param {Findings | undefined} found @param {boolean} past */
function itemShown(item, found, past) {
  const { id, vault, newer, older, proposal } = item;
  const live = stateOf(item, found);
  const { status, ...state } = (past && item.state) || live;
  const actions = actionsFor(live, past);
  const answers = /** @type {Record<string, string>[]} */ (proposal.answers);
  return {
    id,
    vault,
    group: newer.recordKey,
    agreement: proposal.agreement,
    order: proposal.order,
    why: answers.map(({ why }) => why).find(Boolean) ?? "",
    quotes: answers.map(({ judge, maker, verdict, falls, oldQuote, newQuote, why }) => ({
      judge,
      maker,
      verdict,
      falls,
      oldQuote,
      newQuote,
      why,
    })),
    newer,
    older,
    status,
    ...state,
    actions,
    undoable: actions.includes("undo"),
    editable: actions.includes("change")
      ? [
          {
            field: "as",
            label: msg("notices", "decision_report_as"),
            value: state.verdict === "holds" ? "part" : state.verdict,
          },
          { field: "falls", label: msg("notices", "decision_report_falls"), value: state.falls },
        ]
      : [],
  };
}

/**
 * How often the person found each kind of finding right, in the vaults of a report and those of the settings.
 * @param {Settings} settings @param {Pick<Report, "vaults">} report @param {Map<string, Findings>} all
 */
function judgedKinds(settings, { vaults }, all) {
  const found = [...new Set([...vaults, ...decidedVaults(settings, null)])].flatMap((vault) => all.get(vault) ?? []);
  /** @type {Map<string, { verdict: string, agreement: string, judged: number, right: number }>} */
  const kinds = new Map();
  for (const line of found.flatMap(({ changes }) => changes.last)) {
    if (line.by === "job" || line.action === "undo") continue;
    const { verdict } = line.proposal;
    const answers = /** @type {{ verdict: string }[]} */ (line.proposal.answers);
    const agreement = new Set(answers.map((one) => one.verdict)).size > 1 ? "differ" : line.proposal.agreement;
    const kind = kinds.get(`${verdict} ${agreement}`) ?? { verdict, agreement, judged: 0, right: 0 };
    kind.judged += 1;
    // What was left out is right when the person says so too.
    if (verdict === "holds" ? line.action === "decline" : line.action === "confirm" && asProposed(line))
      kind.right += 1;
    kinds.set(`${verdict} ${agreement}`, kind);
  }
  return [...kinds.values()];
}

/** @param {Report} report @param {State["status"][]} states */
function taskOf({ id, at, next, changed, toDecide }, states) {
  const unanswered = states.filter((status) => status === "open").length;
  const title = msg("notices", "decision_report_title", { changed: changed.length, toDecide: toDecide.length });
  return { id, at, title, source: SOURCE, state: unanswered > 0 ? "open" : "done", unanswered, next };
}

/** @param {Report} report @param {Map<string, Findings>} found @param {boolean} past */
const statesOf = (report, found, past) =>
  report.toDecide.map((item) => ((past && item.state) || stateOf(item, found.get(item.vault))).status);

/**
 * One report with each item as it stands now, or as it stood when the next report came. The last report without an ID.
 * @param {Settings} settings @param {string | null} id
 */
export async function showReport(settings, id) {
  const reports = readReports(settings);
  const report = id === null ? reports.at(-1) : reports.find((one) => one.id === id);
  if (!report)
    throw id === null ? errorFromKey("decision_report_none") : errorFromKey("decision_report_unknown", { id });
  const found = await findingsOf(settings, [...new Set([...report.vaults, ...decidedVaults(settings, null)])]);
  const past = report !== reports.at(-1);
  const list = (/** @type {Item[]} */ items) => items.map((item) => itemShown(item, found.get(item.vault), past));
  return {
    schema: "projects.decision-review-report.v1",
    task: taskOf(report, statesOf(report, found, past)),
    summary: {
      changed: report.changed.length,
      toDecide: report.toDecide.length,
      notLookedAt: report.notLookedAt,
      kinds: (past && report.kinds) || judgedKinds(settings, report, found),
    },
    changed: list(report.changed),
    toDecide: list(report.toDecide),
    leftOut: list(report.leftOut),
    vaults: report.vaults,
    scanErrors: [...found.values()].flatMap(({ scanErrors }) => scanErrors),
  };
}

/** Every report, the newest first. @param {Settings} settings */
export async function listReports(settings) {
  const reports = readReports(settings).reverse();
  const found = await findingsOf(settings, [...new Set(reports.flatMap(({ vaults }) => vaults))]);
  return {
    schema: "projects.decision-review-reports.v1",
    reports: reports.map((report, index) => taskOf(report, statesOf(report, found, index > 0))),
  };
}
