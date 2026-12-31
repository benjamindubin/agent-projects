// Decision search over every vault. Each vault is searched on its own, and their questions to the `passageSearch` program
// go out as one call, so it ranks all decisions together and the models work once.

import { askVaultPassages } from "./decision-passages.mjs";
import { hasProject } from "./decision-query.mjs";
import { ProjectsError } from "./messages.mjs";

/** @typedef {import("./settings.mjs").ResolvedSettings} Settings */
/** @typedef {import("./decision-passages.mjs").PassageRequest} PassageRequest */
/** @typedef {typeof import("./decision-search.mjs").decisionSearch} DecisionSearch */
/** @typedef {Awaited<ReturnType<DecisionSearch>>} Result */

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

/** The vaults to search, the default one first, each with the named projects that it has.
 * @param {Settings} settings @param {string[] | null | undefined} projects @param {boolean} includeArchived */
function scopesOf(settings, projects, includeArchived) {
  const vaults = [...new Set([settings.defaultVault, ...Object.keys(settings.vaults)])];
  if (!projects?.length) return vaults.map((vault) => ({ vault, projects: null }));
  const here = new Set();
  const scopes = vaults.map((vault) => {
    const own = projects.filter((name) => {
      try {
        return typeof name === "string" && Boolean(name.trim()) && hasProject(settings, vault, name, includeArchived);
      } catch {
        // A vault that cannot be read has no project to offer.
        return false;
      }
    });
    for (const name of own) here.add(name);
    return { vault, projects: own };
  });
  const nowhere = projects.filter((name) => !here.has(name));
  // The default vault then says that it has no such project.
  if (nowhere.length > 0) return [{ vault: settings.defaultVault, projects: nowhere }];
  return scopes.filter((scope) => scope.projects.length > 0);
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
  const add = (/** @type {{ amendedBy: { recordKey: string }[] }} */ one) => {
    for (const { recordKey } of one.amendedBy) {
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
  const scopes = scopesOf(settings, opts.projects, Boolean(opts.includeArchived));
  const part = oneCall(scopes.length);
  const ended = await Promise.allSettled(
    scopes.map(async (scope) => {
      const { ask, done } = part();
      try {
        return await searchOne(settings, query, { ...opts, ...scope, ask });
      } finally {
        done();
      }
    }),
  );
  /** @type {Result[]} */
  const results = [];
  /** @type {Result["coverage"]["scanErrors"]} */
  const unread = [];
  for (const [at, one] of ended.entries()) {
    if (one.status === "fulfilled") {
      results.push(one.value);
      continue;
    }
    // A wrong request is wrong for every vault. Another error is about this vault, and the others can still answer.
    const error = one.reason;
    if (!(error instanceof ProjectsError) || error.exitCode === 2) throw error;
    const { vault } = /** @type {{ vault: string }} */ (scopes[at]);
    unread.push({
      recordKey: null,
      projectSlug: null,
      archived: false,
      path: settings.vaults[vault]?.root ?? vault,
      code: error.code,
      message: error.message,
    });
  }
  const [first] = results;
  if (!first) throw /** @type {PromiseRejectedResult} */ (ended[0]).reason;

  const byDate = (/** @type {Result["hits"][number]} */ a, /** @type {Result["hits"][number]} */ b) =>
    (b.date ?? "").localeCompare(a.date ?? "");
  const all = results.flatMap(({ hits }) => hits);
  all.sort((a, b) => (opts.sort === "recent" ? byDate(a, b) || b.score - a.score : b.score - a.score || byDate(a, b)));
  const hits = all.slice(0, Number(opts.limit ?? settings.defaultLimit));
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
  return {
    ...first,
    vault: results.map(({ vault }) => vault).join(", "),
    state,
    projects: [...new Set(results.flatMap(({ projects }) => projects))],
    hits,
    relatedNewer: newerOf(
      hits,
      results.flatMap(({ relatedNewer }) => relatedNewer),
    ),
    supplementalLexical: results.flatMap(({ supplementalLexical }) => supplementalLexical),
    coverage,
    errors: errors.filter((error, at) => errors.findIndex(({ message }) => message === error.message) === at),
    elapsedMs: Date.now() - started,
    parseWarningsCount: results.reduce((count, one) => count + one.parseWarningsCount, 0),
  };
}
