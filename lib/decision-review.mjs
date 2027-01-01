// Finds older decisions that a newer one replaced, and lists them for the person to confirm. Each decision is looked at
// once: the search brings up older ones on its subject, and the model programs of the settings compare them with it.
// What was found stays in the state folder. What the person says about it, and the labels that a run sets by itself, are
// written into a vault, as lines in one file. The decisions stay as they are.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import prompt from "../prompts/decision-review.v1.json" with { type: "json" };
import { appendDecisionChanges, LINE_SCHEMA, ownText, readDecisionChanges, textHash } from "./decision-changes.mjs";
import { compareValidatedInstants, parseValidatedInstant } from "./decision-day.mjs";
import { openVerifiedDecisionSnapshot } from "./decision-index.mjs";
import { comparablePath } from "./decision-passages.mjs";
import {
  collapseIdenticalDecisionRows,
  compareDecisionRecency,
  resolveScopedProjects,
  validateIsoDateOption,
} from "./decision-query.mjs";
import { decisionSearch } from "./decision-search.mjs";
import { newOpId, nowIsoUtc, readJsonOr, sha256, writeJsonAtomic } from "./io.mjs";
import { withLock } from "./lock.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import {
  checkOpId,
  finishPendingDecideOp,
  finishPendingDecisions,
  mutationIdentity,
  OP_INTENT_SCHEMA,
  writeOpIntent,
} from "./ops.mjs";
import { firstLine, runProgram } from "./run-program.mjs";
import { requireVault } from "./settings.mjs";

const LIST_SCHEMA = "projects.decision-review.v1";
const LOOK_SCHEMA = "projects.decision-look.v1";
/** The folder of the looks, beside the indexes. The name of an index always ends with a hash. */
const LOOKS = "looks";

/** @typedef {import("./settings.mjs").ResolvedSettings} Settings */
/** @typedef {import("./settings.mjs").DecisionReviewConfig} Config */
/** @typedef {Config["judges"][number]} Judge */
/** @typedef {import("./decision-query.mjs").DecisionDbRow} Row */
/** @typedef {"replaced" | "part"} Verdict A pair that was left out holds, and has no verdict of its own. */
/** @typedef {{ verdict: Verdict, falls: string, oldQuote: string, newQuote: string, why: string }} Finding */
/** @typedef {Finding & { judge: string, maker: string }} Answer */
/**
 * `agreed`: two makers found a change. `one`: only one of several did. `single`: there is only one maker to ask.
 * `written`: a decision says so itself, and no program was asked.
 * @typedef {"agreed" | "one" | "single" | "written"} Agreement
 * @typedef {{ key: string, text: string }} Side A decision, and the hash of what the look goes by.
 * @typedef {{ id: string, older: Side, order: "known" | "unclear", verdict: Verdict, agreement: Agreement, falls: string,
 *   answers: Answer[] }} Proposal
 * @typedef {{ schema: string, newer: Side, at: string, used: Used, linked: string, compared: string[], gaps: boolean,
 *   unread: string[], refused: unknown[], proposals: Proposal[] }} Look `linked` stands for the older decisions that a link
 *   names, and `compared` for all that were looked at. `gaps` says that the search could not look at every one, and
 *   `unread` are the files that could not be read then. `refused` holds the answers that could not be used.
 * @typedef {{ judges: boolean, search: boolean }} Used Whether model programs and a search by meaning took part.
 * @typedef {{ rows: Map<string, Row>, links: Map<string, Set<string>>, scanErrors: { vault: string, path: string, message: string }[] }} Records
 */

/** The settings of the look, which is off as shipped. @param {Settings} settings @returns {Config} */
function requireReview(settings) {
  if (!settings.decisionReview) throw errorFromKey("decision_review_off", { path: settings.configPath }, 2);
  return settings.decisionReview;
}

/**
 * Whether the records say that a decision came before another. The models cannot be trusted to notice the wrong order.
 * @param {Row} older @param {Row} newer
 * @returns {"known" | "unclear" | "wrong"}
 */
function orderOf(older, newer) {
  const [first, second] = [older, newer].map((row) => parseValidatedInstant(row.answered_at));
  if (!older.date || !newer.date) return "unclear";
  const order = first && second ? compareValidatedInstants(first, second) : older.date.localeCompare(newer.date);
  if (order === 0) return "unclear";
  return order < 0 ? "known" : "wrong";
}

/**
 * The words, the ID, the time and the written links: whatever one record alone can change about a finding. The day of a
 * known time is left out, because it depends on the time zone of the computer. `orderOf` is compared for that.
 * @param {Row} row @returns {Side}
 */
const sideOf = (row) => {
  const when = parseValidatedInstant(row.answered_at) ? row.answered_at : row.date;
  const links = [row.amends_json, row.supersedes_json, row.superseded_by_json];
  return { key: row.record_key, text: sha256(JSON.stringify([ownText(row), row.decision_id, when, links])) };
};

/** @param {string} text */
const oneLine = (text) => text.replace(/\s+/g, " ").trim();

/** Without the marks of a quotation at the start of a line. @param {string} text */
const unquoted = (text) => text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");

/** Without Markdown's emphasis. A star with a space beside it is a sign of its own. @param {string} text */
const unstressed = (text) =>
  text.replace(/\*\*(?=\S)([^*]*[^*\s])\*\*/g, "$1").replace(/(?<![\w*])\*(?=\S)([^*]*[^*\s])\*(?![\w*])/g, "$1");

/**
 * Whether a quotation stands in a text. Only the text may be read without its Markdown. What the quotation has more than
 * the text, such as a ">", is an error of whoever quotes.
 * @param {string} quote @param {string} text
 */
const quotes = (quote, text) =>
  quote !== "" &&
  [text, unquoted(text)].flatMap((form) => [form, unstressed(form)]).some((form) => oneLine(form).includes(quote));

/** @param {Settings} settings @param {string} vault @param {string} key */
const lookPath = (settings, vault, key) =>
  join(settings.stateDir, "decision-index", LOOKS, vault, `${sha256(key)}.json`);

/** @param {Settings} settings @param {string} vault @param {Row} row @param {Look} look */
const writeLook = (settings, vault, row, look) =>
  writeJsonAtomic(lookPath(settings, vault, row.record_key), look, { mode: 0o600, dirMode: 0o700 });

/**
 * The active decisions of a vault, and which older ones each of them names.
 * @param {Settings} settings
 * @param {string} vault
 * @returns {Promise<Records>}
 */
async function readRecords(settings, vault) {
  requireVault(settings, vault);
  const snapshot = await openVerifiedDecisionSnapshot(settings, { vault, includeArchived: false });
  try {
    const all = /** @type {Row[]} */ (snapshot.db.prepare("SELECT * FROM decisions WHERE archived = 0").all());
    const { kept, aliasToCanonical } = collapseIdenticalDecisionRows(
      all.filter((row) => snapshot.verifiedKeys.has(row.record_key)),
    );
    /** @type {Records["links"]} */
    const links = new Map();
    const refs = /** @type {{ source_key: string, target_key: string }[]} */ (
      snapshot.db.prepare("SELECT source_key, target_key FROM decision_refs WHERE target_key IS NOT NULL").all()
    );
    for (const ref of refs) {
      const [from, to] = [ref.source_key, ref.target_key].map((key) => aliasToCanonical.get(key) ?? key);
      if (from && to && from !== to) links.set(from, (links.get(from) ?? new Set()).add(to));
    }
    return {
      rows: new Map(kept.map((row) => [row.record_key, row])),
      links,
      scanErrors: snapshot.scanErrors.map(({ path, message }) => ({ vault, path, message })),
    };
  } finally {
    await snapshot.release();
  }
}

/** What a look can use. Without a model program nothing is searched. @param {Settings} settings @param {Config} config @returns {Used} */
const usable = (settings, config) => {
  const judges = config.judges.length > 0;
  return { judges, search: judges && (settings.passageSearch !== null || settings.classifier !== null) };
};

/**
 * The older decisions that a decision names, or that name it as the one that replaced them.
 * @param {Row} row @param {Records} records
 */
const linkedOnes = (row, { rows, links }) =>
  [...(links.get(row.record_key) ?? [])].flatMap((key) => {
    const other = rows.get(key);
    return other && orderOf(other, row) !== "wrong" ? [other] : [];
  });

/** Changes when a link comes or goes, and when anything about a linked decision does. @param {Row} row @param {Records} records */
const linkedState = (row, records) =>
  sha256(
    JSON.stringify(
      linkedOnes(row, records)
        .map((one) => [sideOf(one), orderOf(one, row)].map((part) => JSON.stringify(part)).join(" "))
        .sort(),
    ),
  );

/**
 * The saved look at a decision. Null when there is none, when either side, a link or their order has changed since, or when
 * the settings now allow more than it could use.
 * @param {Settings} settings @param {string} vault @param {Row} row @param {Records} records
 * @returns {Look | null}
 */
function currentLook(settings, vault, row, records) {
  /** @type {Look | null} */
  const look = readJsonOr(lookPath(settings, vault, row.record_key), null);
  if (look?.schema !== LOOK_SCHEMA || look.newer.text !== sideOf(row).text) return null;
  const now = usable(settings, requireReview(settings));
  if ((now.judges && !look.used.judges) || (now.search && !look.used.search)) return null;
  if (look.linked !== linkedState(row, records)) return null;
  const same = (/** @type {Proposal} */ { older, order }) => {
    const other = records.rows.get(older.key);
    return other !== undefined && sideOf(other).text === older.text && orderOf(other, row) === order;
  };
  return look.proposals.every(same) ? look : null;
}

/**
 * Whether a decision has to be looked at. After a search with gaps it is searched for again. A file that could not be read
 * counts once it can be, so that one that stays broken does not start every search anew.
 * @param {Look | null} look @param {Records} records
 */
const isOpen = (look, { scanErrors }) =>
  look === null || look.gaps || look.unread.some((path) => !scanErrors.some((error) => error.path === path));

/**
 * The older decisions to compare with a decision: those that it names, then what the search by meaning finds. `gaps` says
 * that the search could not look at all of them, and `more` that it offered more than the settings let through.
 * @param {Settings} settings @param {Config} config @param {string} vault @param {Row} row @param {Records} records
 * @param {AbortSignal | undefined} signal
 */
async function olderOnes(settings, config, vault, row, records, signal) {
  const { rows } = records;
  const isOlder = (/** @type {string} */ key) => {
    const other = rows.get(key);
    return other !== undefined && other !== row && orderOf(other, row) !== "wrong";
  };
  const keys = new Set(linkedOnes(row, records).map((one) => one.record_key));
  let gaps = false;
  let more = false;
  if (usable(settings, config).search) {
    const question = oneLine(unstressed(unquoted([row.title, row.owner_words ?? row.unstructured_body].join("\n"))));
    // The search also finds the decision itself, and newer ones of the same days, which do not count. `maxLimit` is for
    // what a person asks to see, not for this.
    const limit = 2 * config.candidates + 1;
    const own = { ...settings, maxLimit: Math.max(settings.maxLimit, limit) };
    const found = await decisionSearch(own, question, {
      vault,
      until: row.date,
      semantic: true,
      limit,
      ...(signal ? { signal } : {}),
    });
    const { mode, coverage, errors } = found;
    if (!["complete", "partial"].includes(found.state) || mode === "keyword" || coverage.keywordFallback) {
      throw errorFromKey("decision_review_search_failed", { detail: errors[0]?.message ?? found.state });
    }
    const byPath = new Map([...rows.values()].map((one) => [comparablePath(one.rel_path), one.record_key]));
    const unindexed = (coverage.passageSearch?.unindexedPaths ?? []).some((path) => isOlder(byPath.get(path) ?? ""));
    const unknown = (coverage.passageSearch?.unknownPlaces ?? []).length > 0;
    gaps = unindexed || unknown || coverage.batchesFailed > 0 || coverage.skippedTooLarge > 0;
    const hits = found.hits.map((hit) => hit.recordKey).filter(isOlder);
    more = hits.length > config.candidates;
    for (const key of hits.slice(0, config.candidates)) keys.add(key);
  }
  return { older: [...keys].flatMap((key) => rows.get(key) ?? []), gaps, more };
}

/**
 * A question without the options that the person did not take. An option counts as taken when a line of the answer is its
 * name. A list without a taken option stays whole: the answer may speak of any, or the list holds no options at all.
 * @param {string} question @param {string} words
 */
function askedShort(question, words) {
  // Several chosen options stand as a list, each with a bullet before its name.
  const answers = new Set(words.split("\n").map((line) => line.trim().replace(/^- /, "").trim().toLowerCase()));
  /** @type {string[]} */
  const kept = [];
  /** @type {{ taken: boolean, lines: string[] }[]} */
  let list = [];
  let indent = "";
  const endList = () => {
    const chosen = list.some((option) => option.taken);
    kept.push(...list.flatMap((option) => (option.taken || !chosen ? option.lines : [])));
    list = [];
  };
  for (const line of question.split("\n")) {
    const deeper = line.startsWith(indent) && /^[ \t]{2}/.test(line.slice(indent.length));
    const last = list.at(-1);
    // Empty lines, and what is indented below an option, belong to it.
    if (last && (deeper || /^[ \t>]*$/.test(line))) {
      last.lines.push(line);
      continue;
    }
    const [, before, name] = /^([ \t>]*)- \*\*(.+?)\*\*/.exec(line) ?? [];
    if (before === undefined || name === undefined || before !== indent) endList();
    if (before === undefined || name === undefined) {
      kept.push(line);
      continue;
    }
    indent = before;
    list.push({ taken: answers.has(name.trim().toLowerCase()), lines: [line] });
  }
  endList();
  return kept.join("\n");
}

/**
 * One decision as a program reads it: the person's words apart from what an agent wrote. In short, it leaves out the options
 * that the person did not take, and an agent's text. A "yes" means nothing without its question, so an agent's text stays
 * when no question is marked, because it might contain the question.
 * @param {string} label @param {Row} row @param {{ short?: boolean }} [opts]
 */
function record(label, row, { short = false } = {}) {
  const own = row.owner_words !== null;
  const asked = row.question_text?.trim() ?? "";
  const agent = own && !(short && asked);
  const parts = [
    ["The question and its options", short ? askedShort(asked, row.owner_words ?? "") : row.question_text],
    ["The person's own words", row.owner_words],
    ["The person's note", row.owner_note],
    ["The record, without words marked as the person's own", own ? "" : row.unstructured_body],
    ["Written by an agent", agent ? row.unstructured_body : ""],
    ["Written by an agent", agent && !short ? row.interpretation_text : ""],
  ];
  const text = parts.flatMap(([heading, words]) => (words?.trim() ? [`${heading}:\n${words.trim()}`] : []));
  const head = `<<<${label} ${row.date ?? "undated"} project ${row.project_slug}`;
  return [head, `# ${row.title}`, ...text, `${label}>>>`].join("\n");
}

/**
 * Reads an answer: what can be used, and what cannot. Null when it is not the object that was asked for.
 * @param {string} text @param {Row} newer @param {Row[]} older
 */
function readAnswer(text, newer, older) {
  /** @type {any} */
  let answer;
  try {
    answer = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(answer?.changed)) return null;
  /** @type {Map<string, Finding>} */
  const found = new Map();
  /** @type {unknown[]} */
  const refused = [];
  const stands = (/** @type {string} */ quote, /** @type {Row} */ row) =>
    ownText(row).some((own) => quotes(quote, own));
  for (const entry of answer.changed) {
    if (entry?.verdict === "holds") continue;
    const words = (/** @type {string} */ name) => (typeof entry?.[name] === "string" ? entry[name].trim() : "");
    const row = older[Number(/^O([1-9]\d*)$/.exec(words("older"))?.[1]) - 1];
    const [oldQuote, newQuote, falls] = [oneLine(words("old_quote")), oneLine(words("new_quote")), words("falls")];
    const { verdict } = entry ?? {};
    const complete = verdict === "replaced" || (verdict === "part" && falls !== "");
    if (row && complete && stands(oldQuote, row) && stands(newQuote, newer)) {
      found.set(row.record_key, { verdict, falls, oldQuote, newQuote, why: words("why") });
    } else {
      refused.push(entry);
    }
  }
  return { found, refused };
}

/**
 * Asks one program, and once more when its answer or a quotation cannot be used. Null when it gave no readable answer.
 * @param {Judge} judge @param {Row} newer @param {Row[]} older
 * @param {{ short: boolean, signal: AbortSignal | undefined }} opts `short` leaves out of the older ones what the person did
 *   not decide.
 */
async function ask(judge, newer, older, { short, signal }) {
  const failure = (/** @type {string} */ key, /** @type {Record<string, string | number>} */ vars) =>
    errorFromKey("decision_review_judge_failed", { detail: msg("errors", key, { program: judge.name, ...vars }) });
  const question = [
    prompt.instructions,
    record("NEW", newer),
    ...older.map((row, index) => record(`O${index + 1}`, row, { short })),
  ].join("\n\n");
  const answerTo = async (/** @type {string} */ input) => {
    const cwd = mkdtempSync(join(tmpdir(), "decision-review-"));
    try {
      const { code, stdout, stderr } = await runProgram(judge.command, [], {
        signal,
        input,
        cwd,
        notStarted: (key, detail) => failure(key, { detail }),
      });
      if (code !== 0) throw failure("program_exit", { code: code ?? "-", said: firstLine(stderr) || "-" });
      return readAnswer(stdout, newer, older);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
  const first = await answerTo(question);
  if (first?.refused.length === 0) return first;
  const entries = first?.refused.map((entry) => `- ${JSON.stringify(entry)}`).join("\n");
  const again = entries === undefined ? prompt.unreadable : prompt.refused.replace("{entries}", () => entries);
  // The program answered the whole question again, so it may also have taken something back.
  return (await answerTo(`${question}\n\n${again}`)) ?? first;
}

/**
 * The first program reads every older decision, in short. The others then read in full only what it found. That finds
 * nearly as much as when all read all, and needs a small part of their allowance.
 * @param {Judge[]} judges @param {Row} newer @param {Row[]} older @param {AbortSignal | undefined} signal
 * @returns {Promise<Awaited<ReturnType<typeof ask>>[]>} One answer for each program, up to the first that gave none.
 */
async function askAll([first, ...others], newer, older, signal) {
  if (!first || older.length === 0) return [];
  const answer = await ask(first, newer, older, { short: true, signal });
  const found = older.filter((row) => answer?.found.has(row.record_key));
  if (found.length === 0) return [answer];
  const asked = await Promise.allSettled(others.map((judge) => ask(judge, newer, found, { short: false, signal })));
  return [
    answer,
    ...asked.map((one) => {
      if (one.status === "rejected") throw one.reason;
      return one.value;
    }),
  ];
}

/** @param {Row} newer @param {Row} older @param {Omit<Proposal, "id" | "older" | "order">} found @returns {Proposal} */
function proposal(newer, older, found) {
  const side = sideOf(older);
  const order = orderOf(older, newer) === "known" ? "known" : "unclear";
  // The ID is made of all that the person sees, so a yes to one version never counts for another.
  const id = `chg-${sha256(JSON.stringify([sideOf(newer), side, order, found])).slice(0, 12)}`;
  return { id, older: side, order, ...found };
}

/** How many makers these are of. @param {{ maker: string }[]} of */
const makers = (of) => new Set(of.map(({ maker }) => maker.toLowerCase())).size;

/**
 * Two programs of one maker are not two opinions.
 * @param {Judge[]} judges @param {Row} newer @param {Row[]} older @param {Map<string, Finding>[]} findings
 */
function weigh(judges, newer, older, findings) {
  return older.flatMap((row) => {
    const answers = judges.flatMap(({ name, maker }, index) => {
      const finding = findings[index]?.get(row.record_key);
      return finding ? [{ judge: name, maker, ...finding }] : [];
    });
    if (answers.length === 0) return [];
    const agreement = makers(answers) > 1 ? "agreed" : makers(judges) > 1 ? "one" : "single";
    const inPart = answers.find(({ verdict }) => verdict === "part");
    return [
      proposal(newer, row, { verdict: inPart ? "part" : "replaced", agreement, falls: inPart?.falls ?? "", answers }),
    ];
  });
}

/** What the decisions say themselves, for a setup without a model program. @param {Row} newer @param {Row[]} older */
function written(newer, older) {
  const ids = (/** @type {string} */ json) => /** @type {string[]} */ (JSON.parse(json));
  return older.flatMap((row) => {
    const names = (/** @type {string[]} */ list, /** @type {string | null} */ id) => id !== null && list.includes(id);
    const whole =
      names(ids(newer.supersedes_json), row.decision_id) || names(ids(row.superseded_by_json), newer.decision_id);
    if (!whole && !names(ids(newer.amends_json), row.decision_id)) return [];
    return [
      proposal(newer, row, { verdict: whole ? "replaced" : "part", agreement: "written", falls: "", answers: [] }),
    ];
  });
}

/**
 * Looks at every decision that has not been looked at yet, the oldest first, and saves each look when it is complete.
 * @param {Settings} settings
 * @param {{ vault?: string | null, projects?: string[] | null, since?: string | null, dryRun?: boolean, signal?: AbortSignal }} [opts]
 */
export async function reviewDecisions(settings, { vault, projects, since: from, dryRun, signal } = {}) {
  const config = requireReview(settings);
  const since = validateIsoDateOption(from, "--since") ?? config.since;
  const vaults = vault ? [vault] : config.vaults;
  const run = {
    schema: "projects.decision-review-run.v1",
    vaults,
    since,
    looked: 0,
    proposed: 0,
    refused: 0,
    labelled: 0,
    left: 0,
    candidates: config.candidates,
    onlyLinks: !usable(settings, config).search,
    gaps: 0,
    more: 0,
    /** @type {{ title: string, path: string, judge: string }[]} */
    unread: [],
    /** @type {Records["scanErrors"]} */
    scanErrors: [],
  };
  // Two runs at a time would ask everything twice.
  await withLock(settings.stateDir, "run", "decision-review", async () => {
    for (const name of vaults) {
      const records = await readRecords(settings, name);
      run.scanErrors.push(...records.scanErrors);
      const wanted = projects ?? config.projects;
      const scope = wanted?.length
        ? new Set(resolveScopedProjects(settings, name, wanted, false).map(({ slug }) => slug))
        : null;
      const isInScope = (/** @type {Row} */ row) =>
        row.date !== null && row.date >= since && (!scope || scope.has(row.project_slug));
      const open = [...records.rows.values()]
        .filter(isInScope)
        .filter((row) => isOpen(currentLook(settings, name, row, records), records))
        .sort((a, b) => compareDecisionRecency(b, a));
      run.left += open.length;
      if (dryRun) continue;
      try {
        for (const row of open) {
          const { older, gaps, more } = await olderOnes(settings, config, name, row, records, signal);
          const compared = older.map((one) => sideOf(one).text).sort();
          if (gaps) run.gaps += 1;
          if (more) run.more += 1;
          const unread = records.scanErrors.map(({ path }) => path);
          const before = currentLook(settings, name, row, records);
          if (before && JSON.stringify(before.compared) === JSON.stringify(compared)) {
            // Nothing new was found, so the programs would read the same again.
            writeLook(settings, name, row, { ...before, gaps, unread });
            run.left -= 1;
            continue;
          }
          const answers = await askAll(config.judges, row, older, signal);
          const silent = answers.indexOf(null);
          if (silent !== -1) {
            run.unread.push({ title: row.title, path: row.canonical_path, judge: config.judges[silent]?.name ?? "" });
            continue;
          }
          const proposals =
            config.judges.length === 0
              ? written(row, older)
              : weigh(
                  config.judges,
                  row,
                  older,
                  answers.map((one) => one?.found ?? new Map()),
                );
          /** @type {Look} */
          const look = {
            schema: LOOK_SCHEMA,
            newer: sideOf(row),
            at: new Date().toISOString(),
            used: usable(settings, config),
            linked: linkedState(row, records),
            compared,
            gaps,
            unread,
            refused: answers.flatMap((one, index) =>
              (one?.refused ?? []).map((entry) => ({ judge: config.judges[index]?.name, entry })),
            ),
            proposals,
          };
          writeLook(settings, name, row, look);
          run.looked += 1;
          run.left -= 1;
          run.proposed += proposals.length;
          run.refused += look.refused.length;
        }
      } finally {
        // Also for what was finished before a program failed or the person stopped the run.
        if (config.labelParts) run.labelled += await labelParts(settings, name, isInScope);
      }
    }
  });
  return run;
}

/**
 * Labels the decisions that two makers themselves call changed in part, as far as the person has not answered. Everything
 * else waits for the person: a whole replacement, which a search shortens or hides, and a pair on which the makers differ.
 * So does a pair of one day in which each decision is said to have changed the other, because nobody knows the newer one.
 * @param {Settings} settings @param {string} vault @param {(newer: Row) => boolean} isInScope
 * @returns {Promise<number>} How many labels are new.
 */
const labelParts = (settings, vault, isInScope) =>
  withLock(settings.stateDir, "vault", "vault-write", async () => {
    finishPendingDecisions(settings);
    const records = await readRecords(settings, vault);
    const { rows } = records;
    const changes = readDecisionChanges(settings, vault);
    const opId = newOpId();
    const looks = looksAt(settings, vault, records);
    const ids = new Set([...looks.values()].flat().map(({ id }) => id));
    const isFoundBothWays = (/** @type {Row} */ one, /** @type {Row} */ other) =>
      looks.get(other)?.some(({ older }) => older.key === one.record_key);
    const lines = [...looks].flatMap(([row, proposals]) =>
      proposals.flatMap(({ id, older: side, ...proposal }) => {
        const other = rows.get(side.key);
        const inPart = proposal.answers.filter(({ verdict }) => verdict === "part");
        if (!other || !isInScope(row) || makers(inPart) < 2 || inPart.length < proposal.answers.length) return [];
        if (isFoundBothWays(row, other)) return [];
        const [newer, older] = [placeOf(row), placeOf(other)];
        const last = changes.of({ newer, older });
        // A label stays as long as its own finding does.
        if (last && isCurrent(last, rows) && (last.by !== "job" || ids.has(last.id))) return [];
        /** @type {Line} */
        const line = {
          schema: LINE_SCHEMA,
          op_id: opId,
          id,
          action: "confirm",
          by: "job",
          at: nowIsoUtc(),
          verdict: "part",
          falls: proposal.falls,
          newer,
          older,
          proposal,
        };
        return [line];
      }),
    );
    return lines.length === 0 ? 0 : lines.length - appendDecisionChanges(settings, vault, lines).length;
  });

/** @param {Row} row */
export const shown = (row) => ({
  recordKey: row.record_key,
  decisionId: row.decision_id,
  date: row.date,
  vault: row.vault,
  project: row.project_slug,
  title: row.title,
  path: row.canonical_path,
  question: row.question_text,
  // Null when the record marks no words as the person's own. Its text then stands in `text`.
  words: row.owner_words,
  text: row.owner_words === null ? row.unstructured_body : null,
});

/**
 * The open proposals, grouped by the newer decision, the newest first.
 * @param {Settings} settings
 * @param {{ vault?: string | null }} [opts]
 */
export async function listDecisionReview(settings, { vault } = {}) {
  const config = requireReview(settings);
  const vaults = vault ? [vault] : config.vaults;
  let notListed = 0;
  const found = [];
  const scanErrors = [];
  for (const name of vaults) {
    const { open, listed, scanErrors: failed } = await openFindings(settings, name);
    scanErrors.push(...failed);
    notListed += open.length - listed.length;
    /** @type {Map<Row, (Omit<Proposal, "older"> & { older: ReturnType<typeof shown> })[]>} */
    const byNewer = new Map();
    for (const { id, newer, older, proposal } of listed) {
      const proposals = byNewer.get(newer) ?? [];
      byNewer.set(newer, proposals);
      proposals.push({ .../** @type {any} */ (proposal), id, older: shown(older) });
    }
    for (const [row, proposals] of byNewer) found.push({ row, group: { newer: shown(row), proposals } });
  }
  const groups = found.sort((a, b) => compareDecisionRecency(a.row, b.row)).map(({ group }) => group);
  return { schema: LIST_SCHEMA, vaults, groups, propose: config.propose, notListed, scanErrors };
}

/**
 * What the looks found in a vault, and what was said about it. `open` waits for the person, and `listed` is the part of it
 * that the settings show. `labelled` was set by a look and not answered. `words` stands for the words of both sides.
 * @param {Settings} settings @param {string} vault
 */
export async function openFindings(settings, vault) {
  const config = requireReview(settings);
  const records = await readRecords(settings, vault);
  const { rows, scanErrors } = records;
  const changes = readDecisionChanges(settings, vault);
  const looks = looksAt(settings, vault, records);
  const finding = (/** @type {string} */ id, /** @type {Candidate} */ { newer, older, proposal }) => {
    return { id, newer, older, proposal, words: [newer, older].map(textHash).sort().join(" ") };
  };
  const isUndecided = (/** @type {Row} */ newer, /** @type {Row} */ older) => {
    const last = changes.of({ newer: placeOf(newer), older: placeOf(older) });
    return !last || last.action === "undo" || !isCurrent(last, rows);
  };
  const open = [...looks].flatMap(([newer, proposals]) =>
    proposals.flatMap(({ id, older: side, ...proposal }) => {
      const older = rows.get(side.key);
      return older && isUndecided(newer, older) ? [finding(id, { newer, older, proposal })] : [];
    }),
  );
  for (const { id, ...pair } of reopened(changes, rows, looks)) open.push(finding(id, pair));
  const leftOut = (/** @type {string | undefined} */ since) =>
    leftOutPairs(settings, vault, records, since).flatMap(({ id, ...pair }) =>
      isUndecided(pair.newer, pair.older) ? [finding(id, pair)] : [],
    );
  /** @type {ReturnType<typeof leftOut> | undefined} */
  let now;
  return {
    open,
    listed: config.propose === "all" ? open : open.filter(({ proposal }) => proposal.agreement !== "one"),
    labelled: changes.last.flatMap((line) => {
      const pair =
        line.by === "job" && line.action === "confirm" && isCurrent(line, rows) ? pairOfLine(line, rows) : null;
      return pair ? [{ ...finding(line.id, pair), at: line.at }] : [];
    }),
    /** What the looks since a time compared and left out, as far as the person has not answered. */
    leftOut,
    /** The same of all present looks. They are read only when somebody asks. */
    leftOutNow: () => {
      now ??= leftOut(undefined);
      return now;
    },
    changes,
    isCurrent: (/** @type {Line} */ line) => isCurrent(line, rows),
    scanErrors,
  };
}

/**
 * The pairs that a look compared and that no program found changed, each with an ID of its own.
 * @param {Settings} settings @param {string} vault @param {Records} records @param {string} [since] Only looks after this time.
 */
function leftOutPairs(settings, vault, records, since = "") {
  const byText = new Map([...records.rows.values()].map((row) => [sideOf(row).text, row]));
  return [...records.rows.values()].flatMap((newer) => {
    const look = currentLook(settings, vault, newer, records);
    // Without a model program, nobody read the pairs.
    if (!look?.used.judges || look.at <= since) return [];
    const found = new Set(look.proposals.map(({ older }) => older.text));
    return look.compared.flatMap((text) => {
      const older = found.has(text) ? undefined : byText.get(text);
      if (!older) return [];
      const {
        id,
        older: _,
        ...rest
      } = proposal(newer, older, {
        verdict: /** @type {any} */ ("holds"),
        agreement: /** @type {any} */ ("none"),
        falls: "",
        answers: [],
      });
      return [{ id, newer, older, proposal: rest }];
    });
  });
}

/** @typedef {import("./decision-changes.mjs").Line} Line */
/** @typedef {{ action: "confirm" | "decline" | "undo", ids: string[], vault?: string | null, as?: string | null, falls?: string | null, reason?: string | null }} Decide */
/** @typedef {{ newer: Row, older: Row, proposal: Record<string, any> }} Candidate */

/** @param {Row} row @returns {Line["newer"]} */
const placeOf = (row) => ({ path: row.rel_path, text_sha256: textHash(row), record_sha256: sideOf(row).text });

/** @param {Records["rows"]} rows @param {Line["newer"]} side */
const rowOf = (rows, side) => [...rows.values()].find((row) => row.rel_path === side.path);

/** Whether both decisions still say what they said when this line was written. @param {Line} line @param {Records["rows"]} rows */
const isCurrent = (line, rows) =>
  [line.newer, line.older].every((side) => {
    const row = rowOf(rows, side);
    return row !== undefined && textHash(row) === side.text_sha256;
  });

/**
 * The two decisions of a line, while all that its finding rests on is as it was. A move changes none of it. Null once a
 * link, an ID, a time or a word did, because then the finding may say something else.
 * @param {Line} line @param {Records["rows"]} rows @returns {Candidate | null}
 */
function pairOfLine(line, rows) {
  const [newer, older] = [rowOf(rows, line.newer), rowOf(rows, line.older)];
  if (!newer || !older) return null;
  const same =
    sideOf(newer).text === line.newer.record_sha256 &&
    sideOf(older).text === line.older.record_sha256 &&
    orderOf(older, newer) === line.proposal.order;
  return same ? { newer, older, proposal: line.proposal } : null;
}

/** The proposals of each current look. @param {Settings} settings @param {string} vault @param {Records} records */
const looksAt = (settings, vault, records) =>
  new Map([...records.rows.values()].map((row) => [row, currentLook(settings, vault, row, records)?.proposals ?? []]));

/**
 * What the person took back and no look holds any more, because a decision moved or the state folder is lost.
 * @param {ReturnType<typeof readDecisionChanges>} changes @param {Records["rows"]} rows @param {ReturnType<typeof looksAt>} looks
 */
function reopened(changes, rows, looks) {
  const holds = (/** @type {Row} */ one, /** @type {Row} */ other) =>
    looks.get(one)?.some(({ older }) => older.key === other.record_key);
  return changes.last.flatMap((line) => {
    // What was left out before the person spoke about it is no finding.
    const pair = line.action === "undo" && line.proposal.verdict !== "holds" ? pairOfLine(line, rows) : null;
    return pair && !holds(pair.newer, pair.older) && !holds(pair.older, pair.newer) ? [{ id: line.id, ...pair }] : [];
  });
}

/** Without the look in the settings, a mark can still be listed and taken back. @param {Settings} settings @param {string | null | undefined} vault */
export const decidedVaults = (settings, vault) =>
  vault ? [vault] : (settings.decisionReview?.vaults ?? [settings.defaultVault]);

/**
 * What the person can confirm or decline in a vault, by ID: the proposals of current looks, what was taken back, and what
 * was decided before, so that an answer can be corrected without the state folder. When an ID is none of these, also the pairs
 * that were left out, because a report shows some of them.
 * @param {Settings} settings @param {string} vault @param {ReturnType<typeof readDecisionChanges>} changes @param {string[]} ids
 */
async function candidates(settings, vault, changes, ids) {
  const records = await readRecords(settings, vault);
  const { rows } = records;
  /** @type {Map<string, Candidate>} */
  const found = new Map();
  for (const line of changes.last) {
    const pair = line.action === "undo" ? null : pairOfLine(line, rows);
    if (pair) found.set(line.id, pair);
  }
  const looks = looksAt(settings, vault, records);
  for (const { id, ...pair } of reopened(changes, rows, looks)) found.set(id, pair);
  for (const [newer, proposals] of looks) {
    for (const { id, older: side, ...proposal } of proposals) {
      const older = rows.get(side.key);
      if (older) found.set(id, { newer, older, proposal });
    }
  }
  if (!ids.every((id) => found.has(id))) {
    for (const { id, ...pair } of leftOutPairs(settings, vault, records)) found.set(id, pair);
  }
  return found;
}

/**
 * Writes down what the person said about proposals. Each ID succeeds or fails by itself.
 * @param {Settings} settings @param {Decide} params @param {import("./ops.mjs").MutationInput} [request]
 */
export async function decideReview(settings, params, request = {}) {
  const { action, vault, as = null, falls = null } = params;
  const reason = params.reason?.trim() || null;
  const ids = [...new Set(params.ids)];
  if (ids.length === 0) throw errorFromKey("missing_argument", { name: "id" }, 2);
  if (as !== null && as !== "replaced" && as !== "part") {
    throw errorFromKey("invalid_argument", { name: "--as", detail: msg("errors", "decision_review_as_detail") }, 2);
  }
  if (falls !== null && (as !== "part" || !falls.trim())) {
    throw errorFromKey(
      "invalid_argument",
      { name: "--falls", detail: msg("errors", "decision_review_falls_detail") },
      2,
    );
  }
  if (action !== "undo") requireReview(settings);
  const vaults = decidedVaults(settings, vault);
  const op = `decision.review_${action}`;
  const identity = mutationIdentity(op, params, request);
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing?.status === "committed") return existing.result;
    if (existing) return finishPendingDecideOp(settings, existing).result;
    finishPendingDecisions(settings);

    /** @type {Map<string, { ok: boolean, status?: string, vault?: string, message?: string }>} */
    const results = new Map();
    /** @type {{ vault: string, lines: Line[] }[]} */
    const writes = [];
    for (const name of vaults) {
      const changes = readDecisionChanges(settings, name);
      const open = action === "undo" ? null : await candidates(settings, name, changes, ids);
      /** @type {Line[]} */
      const lines = [];
      for (const id of ids) {
        const last = changes.last.find((line) => line.id === id);
        const one = open?.get(id);
        if (open ? !one : !last) continue;
        const { newer, older, proposal } = one
          ? { newer: placeOf(one.newer), older: placeOf(one.older), proposal: one.proposal }
          : /** @type {Line} */ (last);
        const verdict = action === "confirm" ? (as ?? proposal.verdict) : null;
        if (verdict === "holds") {
          results.set(id, { ok: false, vault: name, message: msg("errors", "decision_review_needs_as", { id }) });
          continue;
        }
        const words = verdict === "part" ? (falls ?? proposal.falls).trim() : "";
        if (verdict === "part" && !words) {
          results.set(id, { ok: false, vault: name, message: msg("errors", "decision_review_needs_falls", { id }) });
          continue;
        }
        const now = changes.of({ newer, older });
        const said =
          now?.id === id &&
          now.by !== "job" &&
          now.action === action &&
          now.verdict === verdict &&
          now.falls === words &&
          (reason === null || now.reason === reason);
        const same = said && now.newer.text_sha256 === newer.text_sha256 && now.older.text_sha256 === older.text_sha256;
        results.set(id, { ok: true, vault: name, status: same ? "unchanged" : DONE[action] });
        if (same) continue;
        const { opId } = identity;
        lines.push({
          schema: LINE_SCHEMA,
          op_id: opId,
          id,
          action,
          by: "person",
          at: nowIsoUtc(),
          verdict,
          falls: words,
          ...(reason === null ? {} : { reason }),
          newer,
          older,
          proposal,
        });
      }
      if (lines.length > 0) writes.push({ vault: name, lines });
    }
    const missing = action === "undo" ? "decision_review_not_decided" : "decision_review_not_open";
    const result = {
      schema: "projects.decision-review-result.v1",
      action,
      results: ids.map((id) => ({
        id,
        ...(results.get(id) ?? { ok: false, message: msg("errors", missing, { id }) }),
      })),
    };
    const intent = {
      schema: OP_INTENT_SCHEMA,
      ...identity,
      status: "pending",
      createdAt: nowIsoUtc(),
      writes,
      result,
    };
    writeOpIntent(settings.stateDir, intent);
    return finishPendingDecideOp(settings, intent).result;
  });
}

const DONE = Object.freeze({ confirm: "confirmed", decline: "declined", undo: "open" });

/**
 * What the person confirmed or declined, and what the look labelled, the last first.
 * @param {Settings} settings @param {{ vault?: string | null }} [opts]
 */
export async function listDecided(settings, { vault } = {}) {
  const vaults = decidedVaults(settings, vault);
  const decided = [];
  const scanErrors = [];
  for (const name of vaults) {
    const { rows, scanErrors: failed } = await readRecords(settings, name);
    const changes = readDecisionChanges(settings, name);
    scanErrors.push(...failed);
    for (const line of changes.last) {
      if (line.action === "undo") continue;
      const sideShown = (/** @type {Line["newer"]} */ side) => {
        const row = rowOf(rows, side);
        // A decision that is archived or gone. The mark can still be taken back.
        return row
          ? shown(row)
          : { recordKey: null, title: null, vault: name, path: join(requireVault(settings, name).root, side.path) };
      };
      const { id, action, by = "person", at, verdict, falls, reason = "" } = line;
      decided.push({
        id,
        action,
        by,
        at,
        verdict,
        falls,
        reason,
        current: isCurrent(line, rows),
        newer: sideShown(line.newer),
        older: sideShown(line.older),
      });
    }
  }
  decided.sort((a, b) => b.at.localeCompare(a.at));
  return { schema: "projects.decision-review-done.v1", vaults, decided, scanErrors };
}
