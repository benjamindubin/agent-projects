// Decision search over every vault. Each vault is searched on its own, and their questions to the `passageSearch` program
// go out as one call, so it ranks all decisions together and the models work once.

import { askPassages, askVaultPassages } from "./decision-passages.mjs";
import { compareDecisionRecency, hasProject } from "./decision-query.mjs";
import { sortScoredDecisionMatches } from "./decision-search.mjs";
import { ProjectsError } from "./messages.mjs";

/** @typedef {import("./settings.mjs").ResolvedSettings} Settings */
/** @typedef {import("./decision-passages.mjs").PassageRequest} PassageRequest */
/** @typedef {import("./decision-search.mjs").Found} Result */
/** @typedef {(settings: Settings, query: string, opts?: Parameters<typeof import("./decision-search.mjs").decisionSearch>[2]) => Promise<Result>} DecisionSearch */

/** Joins the questions of this many vaults into one call. @param {number} count */
function oneCall(count) {
  /** @type {{ request: PassageRequest, answer: PromiseWithResolvers<any> }[]} */
  const waiting = [];
  let open = count;
  /** @type {import("./settings.mjs").PassageSearchConfig | undefined} */
  let program;
  const next = async () => {
    open -= 1;
    const first = waiting[0]?.request;
    if (open > 0 || !first || !program) return;
    try {
      const answers = await askVaultPassages(program, {
        question: first.question,
        archives: first.archives,
        limit: first.limit,
        signal: first.signal,
        scopes: waiting.map(({ request: { vault, folders } }) => ({ vault, folders })),
        isEnough: (passagesOf) => waiting.some(({ request }) => request.isEnough(passagesOf(request.vault))),
      });
      for (const { request, answer } of waiting) {
        const own = answers.get(request.vault);
        if (own instanceof Error) answer.reject(own);
        else answer.resolve(own);
      }
    } catch (error) {
      for (const { answer } of waiting) answer.reject(error);
    }
  };
  /** One vault's part: `ask` hands in its question, and `done` says that it has none. */
  return () => {
    let asked = false;
    return {
      /** @type {typeof import("./decision-passages.mjs").askPassages} */
      ask: (config, request) => {
        // The others may have been asked already, so a late question goes alone.
        if (asked) return askPassages(config, request);
        asked = true;
        program = config;
        const answer = Promise.withResolvers();
        waiting.push({ request, answer });
        next();
        return answer.promise;
      },
      done: () => {
        if (!asked) next();
        asked = true;
      },
    };
  };
}

/** What the answer says about a vault that could not be read.
 * @param {Settings} settings @param {string} vault @param {unknown} error @returns {Result["coverage"]["scanErrors"][number]} */
function unreadVault(settings, vault, error) {
  // A wrong request is wrong for every vault. Another error is about this vault, and the others can still answer.
  if (!(error instanceof ProjectsError) || error.exitCode === 2) throw error;
  const { code, message } = error;
  const path = settings.vaults[vault]?.root ?? vault;
  return { recordKey: null, projectSlug: null, archived: false, path, code, message };
}

/** The vaults to search, the default one first, each with the named projects that it has, and those that cannot be read.
 * @param {Settings} settings @param {string[] | null | undefined} projects @param {boolean} includeArchived */
function scopesOf(settings, projects, includeArchived) {
  const vaults = [...new Set([settings.defaultVault, ...Object.keys(settings.vaults)])];
  /** @type {Result["coverage"]["scanErrors"]} */
  const unread = [];
  if (!projects?.length) return { scopes: vaults.map((vault) => ({ vault, projects: null })), unread };
  // The default vault then says what is wrong with such a name, or that it has no such project.
  const askDefault = (/** @type {string[]} */ names) => [{ vault: settings.defaultVault, projects: names }];
  const wrong = projects.filter((name) => typeof name !== "string" || !name.trim());
  if (wrong.length > 0) return { scopes: askDefault(wrong), unread };
  const here = new Set();
  /** @type {{ vault: string, projects: string[] }[]} */
  const scopes = [];
  /** @type {unknown} */
  let failure;
  for (const vault of vaults) {
    try {
      const own = projects.filter((name) => hasProject(settings, vault, name, includeArchived));
      for (const name of own) here.add(name);
      if (own.length > 0) scopes.push({ vault, projects: own });
    } catch (error) {
      unread.push(unreadVault(settings, vault, error));
      failure ??= error;
    }
  }
  const nowhere = projects.filter((name) => !here.has(name));
  if (nowhere.length === 0) return { scopes, unread };
  // The project can be in the vault that could not be read, so nobody can say that it does not exist.
  if (failure) throw failure;
  return { scopes: askDefault(nowhere), unread };
}

/**
 * One list from the hits of all vaults. Each vault keeps its own order, and only the first hits left are compared: by
 * their scores when one search ranked them all, and else by the rule for one vault, where a close score counts less than
 * the date.
 * @param {Result["hits"][]} lists @param {"score" | "relevance" | "recent"} order @param {number} recencyTieBand @param {number} limit
 */
function mergeHits(lists, order, recencyTieBand, limit) {
  const left = lists.filter((hits) => hits.length > 0).map((hits) => [...hits]);
  // A hit holds its day and not the time of the answer. That matters only between two vaults, because each keeps its order.
  const row = (/** @type {Result["hits"][number]} */ { date, recordKey }) => ({
    date,
    answered_at: null,
    record_key: recordKey,
  });
  /** @type {Result["hits"]} */
  const merged = [];
  while (left.length > 0 && merged.length < limit) {
    const heads = left.map((list) => {
      const hit = /** @type {Result["hits"][number]} */ (list[0]);
      return { list, score: hit.score, row: row(hit) };
    });
    if (order === "score") heads.sort((a, b) => b.score - a.score || compareDecisionRecency(a.row, b.row));
    else sortScoredDecisionMatches(heads, order, recencyTieBand);
    const { list } = /** @type {typeof heads[number]} */ (heads[0]);
    merged.push(/** @type {Result["hits"][number]} */ (list.shift()));
    if (list.length === 0) left.splice(left.indexOf(list), 1);
  }
  return merged;
}

/** Adds up numbers, joins lists, and keeps a yes. @param {Record<string, any>[]} parts */
function sum(parts) {
  /** @type {Record<string, any>} */
  const total = {};
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      const now = total[key];
      if (now === undefined) total[key] = value;
      else if (Array.isArray(value)) total[key] = [...now, ...value];
      else if (typeof value === "number") total[key] = now + value;
      else if (typeof value === "boolean") total[key] = now || value;
    }
  }
  return total;
}

/** The newer decisions that lead back to these hits. @param {Result["hits"]} hits @param {Result["relatedNewer"]} related */
function newerOf(hits, related) {
  /** @type {Set<string>} */
  const wanted = new Set();
  const add = (/** @type {Pick<Result["hits"][number], "amendedBy" | "changes">} */ one) => {
    for (const { recordKey } of [...one.amendedBy, ...one.changes.flatMap(({ by }) => by ?? [])]) {
      if (wanted.has(recordKey)) continue;
      wanted.add(recordKey);
      const next = related.find((item) => item.recordKey === recordKey);
      if (next) add(next);
    }
  };
  hits.forEach(add);
  return related.filter(({ recordKey }) => wanted.has(recordKey));
}

/**
 * @param {Settings} settings
 * @param {string} query
 * @param {NonNullable<Parameters<DecisionSearch>[2]>} opts
 * @param {DecisionSearch} searchOne
 * @returns {Promise<Result>}
 */
export async function searchAllVaults(settings, query, opts, searchOne) {
  const started = Date.now();
  const { scopes, unread } = scopesOf(settings, opts.projects, Boolean(opts.includeArchived));
  const part = oneCall(scopes.length);
  const ended = await Promise.allSettled(
    scopes.map(async (scope) => {
      const { ask, done } = part();
      try {
        return await searchOne(settings, query, { ...opts, ...scope, ask, asksNothing: done });
      } finally {
        done();
      }
    }),
  );
  /** @type {Result[]} */
  const results = [];
  for (const [at, one] of ended.entries()) {
    if (one.status === "fulfilled") results.push(one.value);
    else unread.push(unreadVault(settings, /** @type {{ vault: string }} */ (scopes[at]).vault, one.reason));
  }
  const [first] = results;
  if (!first) throw /** @type {PromiseRejectedResult} */ (ended[0]).reason;

  const rankedTogether = results.every(({ hits, coverage }) => hits.length === 0 || coverage.passageSearch?.used);
  const hits = mergeHits(
    results.map((one) => one.hits),
    opts.sort === "recent" ? "recent" : rankedTogether ? "score" : "relevance",
    settings.recencyTieBand,
    Number(opts.limit ?? settings.defaultLimit),
  );
  const coverage = /** @type {Result["coverage"]} */ (sum(results.map((one) => one.coverage)));
  coverage.scanErrors = [...coverage.scanErrors, ...unread];
  const passages = results.flatMap((one) => (one.coverage.passageSearch ? [one.coverage.passageSearch] : []));
  if (passages.length > 0) {
    const bestScore =
      passages.some(({ bestScore: score }) => score !== null) && hits.length > 0
        ? Math.max(...passages.map(({ bestScore: score }) => score ?? 0))
        : null;
    const weakScore = settings.passageSearch?.weakScore ?? null;
    coverage.passageSearch = {
      ...passages[0],
      used: passages.some(({ used }) => used),
      bestScore,
      weak: weakScore !== null && bestScore !== null && bestScore < weakScore,
      unknownPlaces: passages.flatMap(({ unknownPlaces }) => unknownPlaces),
      unindexedPaths: passages.flatMap(({ unindexedPaths }) => unindexedPaths),
    };
  }
  const states = new Set(results.map(({ state }) => state));
  const state = states.has("cancelled")
    ? "cancelled"
    : states.size === 1 && unread.length === 0
      ? first.state
      : "partial";
  const errors = results.flatMap((one) => one.errors);
  const supplementalLexical = results.flatMap((one) => one.supplementalLexical);
  return {
    ...first,
    vault: results.map(({ vault }) => vault).join(", "),
    state,
    projects: [...new Set(results.flatMap(({ projects }) => projects))],
    hits,
    relatedNewer: newerOf(
      // A replaced one becomes a line, so the decision that replaced it comes along.
      [...hits, ...supplementalLexical.filter(({ replacedBy }) => replacedBy.length > 0)],
      results.flatMap(({ relatedNewer }) => relatedNewer),
    ),
    supplementalLexical,
    coverage,
    errors: errors.filter((error, at) => errors.findIndex(({ message }) => message === error.message) === at),
    elapsedMs: Date.now() - started,
    parseWarningsCount: results.reduce((count, one) => count + one.parseWarningsCount, 0),
  };
}
