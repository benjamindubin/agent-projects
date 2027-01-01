// Vault-read-only keyword decision search, column-preserving dual FTS5 retrieval,
// exact dec-ID lookup, deterministic recency tie-breaking, and vault-wide transitive amendment graph.

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readDecisionMarks } from "./decision-changes.mjs";
import { classifierErrorDisposition, createDecisionClassifier } from "./decision-classifier.mjs";
import { createScopedDecisionFts, decisionCacheIdentity, openVerifiedDecisionSnapshot } from "./decision-index.mjs";
import {
  clipOwnerAnswerSnippet,
  EXACT_DECISION_ID_RE,
  extractCanonicalIdentifiers,
  IDENTIFIER_TOKEN_RE,
  normalizeSearchProse,
} from "./decision-parser.mjs";
import { askPassages, comparablePath, isPassageSearchFailure } from "./decision-passages.mjs";
import {
  collapseIdenticalDecisionRows,
  compareDecisionRecency,
  loadVerifiedOutgoingAmends,
  loadVerifiedReverseLinks,
  resolveScopedProjects,
  validateIsoDateOption,
  validateLimitOption,
} from "./decision-query.mjs";
import { FUNCTION_WORDS, lexicalRank } from "./decision-ranking.mjs";
import { runSemanticCascade } from "./decision-semantic.mjs";
import { searchAllVaults } from "./decision-vaults.mjs";
import { errorFromKey, ProjectsError } from "./messages.mjs";
import { requireVault } from "./settings.mjs";

const PROSE_TOKEN_RE = /[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu;

/** @type {readonly ["title", "owner_words", "question", "interpretation", "unstructured_body", "metadata"]} */
const SECTION_ORDER = Object.freeze([
  "title",
  "owner_words",
  "question",
  "interpretation",
  "unstructured_body",
  "metadata",
]);

/**
 * @typedef {import("./decision-query.mjs").DecisionDbRow} DecisionDbRow
 * @typedef {Pick<DecisionDbRow, "record_key" | "decision_id" | "project_slug" | "archived" | "date" | "answered_at" | "work_ids_json" | "parse_warning">} DecisionMeta
 * @typedef {DecisionMeta & Pick<DecisionDbRow, "frontmatter_project" | "mtime_ns" | "sha256" | "rel_path">} SearchDecisionMeta
 * @typedef {"title" | "owner_words" | "question" | "interpretation" | "unstructured_body" | "metadata"} MatchedSection
 *
 * @typedef {{
 *   exactDecisionId: string | null,
 *   identifierTokens: string[],
 *   proseTokens: string[],
 * }} ParsedKeywordQuery
 *
 * @typedef {{
 *   row: DecisionMeta,
 *   rawQuality: number,
 *   score: number,
 *   matchedSections: MatchedSection[],
 * }} LexicalScoredMatch
 */

/**
 * Quotes one literal token safely for SQLite FTS5 `MATCH`, escaping any embedded double quotes.
 * @param {string} token
 * @returns {string}
 */
function quoteFts5Token(token) {
  return `"${token.replaceAll('"', '""')}"`;
}

/**
 * Splits a raw user query into:
 * - `exactDecisionId` (when the trimmed query is strictly one `dec-[0-9a-f]{12}` ID),
 * - `identifierTokens` extracted with the shared `IDENTIFIER_TOKEN_RE` (routed strictly to `decisions_id_fts`),
 * - `proseTokens` extracted only from text outside identifier spans (routed strictly to `decisions_fts`).
 * @param {string} rawQuery
 * @returns {ParsedKeywordQuery}
 */
function parseKeywordQuery(rawQuery) {
  const trimmed = rawQuery.trim();
  const lower = trimmed.toLowerCase();
  const exactDecisionId = EXACT_DECISION_ID_RE.test(lower) ? lower : null;
  const normalized = normalizeSearchProse(trimmed);
  const identifierTokens = extractCanonicalIdentifiers(normalized);
  const withoutIdentifiers = normalized.replace(IDENTIFIER_TOKEN_RE, " ");
  /** @type {Set<string>} */
  const proseSet = new Set();
  for (const m of withoutIdentifiers.matchAll(PROSE_TOKEN_RE)) {
    if (m[0]) proseSet.add(m[0].toLowerCase());
  }
  return {
    exactDecisionId,
    identifierTokens,
    proseTokens: [...proseSet],
  };
}

/**
 * Extracts the same canonical identifier columns as the index does for an exact ID lookup.
 * @param {DecisionDbRow} row
 * @returns {Record<MatchedSection, string>}
 */
function identifierColumns(row) {
  return {
    title: extractCanonicalIdentifiers(row.title).join(" "),
    owner_words: extractCanonicalIdentifiers(row.owner_words).join(" "),
    question: extractCanonicalIdentifiers(row.question_text).join(" "),
    interpretation: extractCanonicalIdentifiers(row.interpretation_text).join(" "),
    unstructured_body: extractCanonicalIdentifiers(row.unstructured_body).join(" "),
    metadata: extractCanonicalIdentifiers(row.metadata_tokens).join(" "),
  };
}

/**
 * Verifies canonical identifier tokens strictly per logical column against a decision row.
 * Returns the exact matched sections plus whether all (or any, for OR mode) queried identifiers matched.
 * @param {Record<MatchedSection, string>} cols
 * @param {readonly string[]} identifierTokens
 * @param {"AND" | "OR"} operator
 * @returns {{ matched: boolean, sections: MatchedSection[] }}
 */
function verifyIdentifierColumns(cols, identifierTokens, operator) {
  /** @type {Set<string>} */
  const allFound = new Set();
  /** @type {MatchedSection[]} */
  const sections = [];

  for (const section of SECTION_ORDER) {
    const colIds = new Set(cols[section].split(" "));
    let sectionHit = false;
    for (const tok of identifierTokens) {
      if (colIds.has(tok)) {
        sectionHit = true;
        allFound.add(tok);
      }
    }
    if (sectionHit) sections.push(section);
  }

  const matched = operator === "OR" ? allFound.size > 0 : identifierTokens.every((tok) => allFound.has(tok));
  return { matched, sections };
}

/**
 * Groups normalized scores into fixed bands so the relevance ordering is transitive.
 * The last band includes the best possible score and the full band below it.
 * @param {number} normalizedScore
 * @param {number} recencyTieBand
 * @returns {number}
 */
function relevanceScoreBucket(normalizedScore, recencyTieBand) {
  // Compare the sum to avoid subtractive roundoff at the cutoff, such as 1 - 0.7.
  if (normalizedScore + recencyTieBand >= 1) return Number.POSITIVE_INFINITY;
  const ratio = normalizedScore / recencyTieBand;
  // Correct division roundoff at integer edges, such as 0.15 / 0.05.
  return Math.floor(ratio * (1 + Number.EPSILON));
}

/**
 * Normalizes raw positive BM25 qualities to `[0, 1]` via min-max scaling within the matched set.
 * @param {LexicalScoredMatch[]} matches
 */
function normalizeMatchScores(matches) {
  if (matches.length === 0) return;
  let minQ = Number.POSITIVE_INFINITY;
  let maxQ = Number.NEGATIVE_INFINITY;
  for (const m of matches) {
    if (m.rawQuality < minQ) minQ = m.rawQuality;
    if (m.rawQuality > maxQ) maxQ = m.rawQuality;
  }
  const span = maxQ - minQ;
  for (const m of matches) {
    if (span <= 0) {
      m.score = 1;
    } else {
      m.score = (m.rawQuality - minQ) / span;
    }
  }
}

/**
 * Sorts lexical matches deterministically by `--sort relevance` (bucketed recency tie-break) or `--sort recent`.
 * @template {{ score: number, row: Parameters<typeof compareDecisionRecency>[0] }} T
 * @param {T[]} matches
 * @param {"relevance" | "recent"} sortMode
 * @param {number} recencyTieBand
 */
export function sortScoredDecisionMatches(matches, sortMode, recencyTieBand) {
  matches.sort((a, b) => {
    if (sortMode === "relevance") {
      const bBucket = relevanceScoreBucket(b.score, recencyTieBand);
      const aBucket = relevanceScoreBucket(a.score, recencyTieBand);
      if (bBucket !== aBucket) return bBucket - aBucket;
    }
    return compareDecisionRecency(a.row, b.row);
  });
}

/**
 * Runs dual FTS5 lexical retrieval (`decisions_fts` + column-preserving `decisions_id_fts`) strictly against
 * verified scoped rows inside an already-pinned SQLite WAL read transaction.
 * @param {import("node:sqlite").DatabaseSync} snapshotDb
 * @param {Map<string, DecisionMeta>} scopedMap
 * @param {ParsedKeywordQuery} parsedQuery
 * @param {{ operator?: "AND" | "OR" }} [opts]
 * @returns {LexicalScoredMatch[]}
 */
function runVerifiedLexicalQuery(snapshotDb, scopedMap, parsedQuery, opts = {}) {
  if (scopedMap.size === 0 || (parsedQuery.proseTokens.length === 0 && parsedQuery.identifierTokens.length === 0)) {
    return [];
  }
  const cachedCount = snapshotDb.prepare("SELECT count(*) AS count FROM decisions").get()?.count;
  const scopedFts = scopedMap.size === cachedCount ? null : createScopedDecisionFts(snapshotDb, scopedMap.keys());
  try {
    return queryLexicalCorpus(scopedFts ?? snapshotDb, scopedMap, parsedQuery, opts.operator ?? "AND");
  } finally {
    scopedFts?.close();
  }
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Map<string, DecisionMeta>} scopedMap
 * @param {ParsedKeywordQuery} parsedQuery
 * @param {"AND" | "OR"} operator
 * @returns {LexicalScoredMatch[]}
 */
function queryLexicalCorpus(db, scopedMap, parsedQuery, operator) {
  const joiner = operator === "OR" ? " OR " : " ";
  const hasIds = parsedQuery.identifierTokens.length > 0;
  // Common words are dropped only when the query keeps another word or an identifier.
  const contentTokens = parsedQuery.proseTokens.filter((token) => !FUNCTION_WORDS.has(token));
  const proseTokens = contentTokens.length > 0 || hasIds ? contentTokens : parsedQuery.proseTokens;
  const hasProse = proseTokens.length > 0;

  /** @type {Map<string, { quality: number, sections: Set<MatchedSection> }>} */
  const proseHits = new Map();
  if (hasProse) {
    const ftsQuery = proseTokens.map(quoteFts5Token).join(joiner);
    const rows =
      /** @type {{ record_key: string, rank: number, m_title: number, m_owner_words: number, m_question: number, m_interpretation: number, m_unstructured_body: number, m_metadata: number }[]} */ (
        db
          .prepare(
            `SELECT
               record_key,
               bm25(decisions_fts, 0.0, 6.0, 5.0, 2.5, 1.5, 1.5, 3.0) AS rank,
               length(highlight(decisions_fts, 1, '[', ']')) > length(title) AS m_title,
               length(highlight(decisions_fts, 2, '[', ']')) > length(owner_words) AS m_owner_words,
               length(highlight(decisions_fts, 3, '[', ']')) > length(question_text) AS m_question,
               length(highlight(decisions_fts, 4, '[', ']')) > length(interpretation_text) AS m_interpretation,
               length(highlight(decisions_fts, 5, '[', ']')) > length(unstructured_body) AS m_unstructured_body,
               length(highlight(decisions_fts, 6, '[', ']')) > length(metadata_tokens) AS m_metadata
             FROM decisions_fts
             WHERE decisions_fts MATCH ?`,
          )
          .all(ftsQuery)
      );
    for (const r of rows) {
      if (!scopedMap.has(r.record_key)) continue;
      /** @type {Set<MatchedSection>} */
      const sections = new Set();
      if (r.m_title) sections.add("title");
      if (r.m_owner_words) sections.add("owner_words");
      if (r.m_question) sections.add("question");
      if (r.m_interpretation) sections.add("interpretation");
      if (r.m_unstructured_body) sections.add("unstructured_body");
      if (r.m_metadata) sections.add("metadata");
      proseHits.set(r.record_key, { quality: -Number(r.rank), sections });
    }
  }

  /** @type {Map<string, { quality: number, sections: Set<MatchedSection> }>} */
  const idHits = new Map();
  if (hasIds) {
    const idQuery = parsedQuery.identifierTokens.map(quoteFts5Token).join(joiner);
    const rows = /** @type {Iterable<{ record_key: string, rank: number } & Record<MatchedSection, string>>} */ (
      db
        .prepare(
          `SELECT record_key, title, owner_words, question_text AS question, interpretation_text AS interpretation,
             unstructured_body, metadata_tokens AS metadata,
             bm25(decisions_id_fts, 0.0, 6.0, 5.0, 2.5, 1.5, 1.5, 3.0) AS rank
           FROM decisions_id_fts
           WHERE decisions_id_fts MATCH ?`,
        )
        .iterate(idQuery)
    );
    for (const r of rows) {
      if (!scopedMap.has(r.record_key)) continue;
      const verified = verifyIdentifierColumns(r, parsedQuery.identifierTokens, operator);
      if (!verified.matched) continue;
      idHits.set(r.record_key, { quality: -Number(r.rank), sections: new Set(verified.sections) });
    }
  }

  /** @type {string[]} */
  let candidateKeys;
  if (hasProse && hasIds) {
    if (operator === "OR") {
      candidateKeys = [...new Set([...proseHits.keys(), ...idHits.keys()])];
    } else {
      candidateKeys = [...proseHits.keys()].filter((k) => idHits.has(k));
    }
  } else if (hasProse) {
    candidateKeys = [...proseHits.keys()];
  } else {
    candidateKeys = [...idHits.keys()];
  }

  /** @type {LexicalScoredMatch[]} */
  const matches = [];
  for (const key of candidateKeys) {
    const row = scopedMap.get(key);
    if (!row) continue;
    const p = proseHits.get(key);
    const id = idHits.get(key);
    const combinedSections = new Set([...(p?.sections ?? []), ...(id?.sections ?? [])]);
    const orderedSections = SECTION_ORDER.filter((s) => combinedSections.has(s));
    matches.push({
      row,
      rawQuality: (p?.quality ?? 0) + (id?.quality ?? 0),
      score: 1,
      matchedSections: orderedSections,
    });
  }

  normalizeMatchScores(matches);
  return matches;
}

/**
 * Prepares the compact output projection for verified hits and related amendments.
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Set<string>} verifiedKeys
 * @param {boolean} includeArchived
 * @param {number} snippetMaxChars
 */
function decisionSummarizer(db, verifiedKeys, includeArchived, snippetMaxChars) {
  const selectDisplay = db.prepare(
    "SELECT vault, title, owner_words, canonical_path FROM decisions WHERE record_key = ?",
  );
  return (/** @type {DecisionMeta} */ row) => {
    const display = /** @type {Pick<DecisionDbRow, "vault" | "title" | "owner_words" | "canonical_path">} */ (
      selectDisplay.get(row.record_key)
    );
    return {
      recordKey: row.record_key,
      decisionId: row.decision_id,
      date: row.date,
      vault: display.vault,
      project: row.project_slug,
      archived: row.archived === 1,
      title: display.title,
      ownerAnswerSnippet: clipOwnerAnswerSnippet(display.owner_words, snippetMaxChars),
      amends: loadVerifiedOutgoingAmends(db, verifiedKeys, row.record_key, includeArchived),
      ...loadVerifiedReverseLinks(db, verifiedKeys, row, includeArchived),
      workIds: /** @type {string[]} */ (JSON.parse(row.work_ids_json)),
      path: display.canonical_path,
    };
  };
}

/**
 * Keeps only the highest-ranked match for each non-null `decision_id`, mapping byte-identical copies to their
 * canonical in-scope display row while preserving ID-less records by `record_key`.
 * @param {readonly LexicalScoredMatch[]} list
 * @param {(row: DecisionMeta) => DecisionMeta} canonicalRow
 * @param {ReadonlySet<string>} [excludeDecisionIds]
 * @returns {LexicalScoredMatch[]}
 */
function dedupeMatchesByDecisionId(list, canonicalRow, excludeDecisionIds) {
  /** @type {Set<string>} */
  const seenIds = new Set(excludeDecisionIds ?? []);
  /** @type {Set<string>} */
  const seenKeys = new Set();
  /** @type {LexicalScoredMatch[]} */
  const out = [];
  for (const item of list) {
    const row = canonicalRow(item.row);
    if (seenKeys.has(row.record_key)) continue;
    if (row.decision_id && seenIds.has(row.decision_id)) continue;
    seenKeys.add(row.record_key);
    if (row.decision_id) seenIds.add(row.decision_id);
    out.push(row === item.row ? item : { ...item, row });
  }
  return out;
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Map<string, DecisionMeta>} allowedRowsByKey
 * @param {Map<string, string>} aliasToCanonical
 * @param {ReturnType<typeof readDecisionMarks>["marks"]} marks What the person confirmed counts like a written link.
 */
function readReverseAmendments(db, allowedRowsByKey, aliasToCanonical, marks) {
  const edgeRows = /** @type {{ source_key: string, target_key: string }[]} */ (
    db
      .prepare("SELECT source_key, target_key FROM decision_refs WHERE ref_kind = 'amends' AND target_key IS NOT NULL")
      .all()
  );

  for (const [older, { changes }] of marks) {
    for (const { by } of changes) if (by) edgeRows.push({ source_key: by.recordKey, target_key: older });
  }

  /** @type {Map<string, string[]>} */
  const reverseAmends = new Map();
  for (const edge of edgeRows) {
    if (!allowedRowsByKey.has(edge.source_key)) continue;
    const sourceKey = aliasToCanonical.get(edge.source_key) ?? edge.source_key;
    if (!allowedRowsByKey.has(sourceKey)) continue;
    let list = reverseAmends.get(edge.target_key);
    if (!list) {
      list = [];
      reverseAmends.set(edge.target_key, list);
    }
    if (!list.includes(sourceKey)) {
      list.push(sourceKey);
    }
  }

  return reverseAmends;
}

/**
 * Follows verified amendment edges breadth-first, stopping at the configured depth.
 * @param {Map<string, string[]>} reverseAmends
 * @param {Map<string, DecisionMeta>} allowedRowsByKey
 * @param {DecisionMeta[]} hitRows
 * @param {number} maxAmendmentDepth
 */
function collectTransitiveAmendments(reverseAmends, allowedRowsByKey, hitRows, maxAmendmentDepth) {
  const hitKeySet = new Set(hitRows.map((r) => r.record_key));
  /** @type {Set<string>} */
  const hitDecisionIds = new Set();
  for (const row of hitRows) {
    if (row.decision_id) hitDecisionIds.add(row.decision_id);
  }
  const visited = new Set(hitKeySet);
  /** @type {{ key: string, depth: number }[]} */
  const queue = hitRows.map((r) => ({ key: r.record_key, depth: 0 }));
  /** @type {DecisionMeta[]} */
  const rawRelatedRows = [];
  let truncated = false;

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    if (!current) continue;
    const amenders = reverseAmends.get(current.key);
    if (!amenders) continue;
    for (const amenderKey of amenders) {
      if (visited.has(amenderKey)) continue;
      if (current.depth >= maxAmendmentDepth) {
        truncated = true;
        continue;
      }
      visited.add(amenderKey);
      const amenderRow = allowedRowsByKey.get(amenderKey);
      if (!amenderRow) continue;
      rawRelatedRows.push(amenderRow);
      queue.push({ key: amenderKey, depth: current.depth + 1 });
    }
  }

  rawRelatedRows.sort(compareDecisionRecency);
  /** @type {Set<string>} */
  const seenRelatedIds = new Set(hitDecisionIds);
  /** @type {DecisionMeta[]} */
  const relatedRows = [];
  for (const row of rawRelatedRows) {
    if (row.decision_id) {
      if (seenRelatedIds.has(row.decision_id)) continue;
      seenRelatedIds.add(row.decision_id);
    }
    relatedRows.push(row);
  }
  return { relatedRows, amendmentTraversalTruncated: truncated };
}

/**
 * The decisions folders to search, as paths inside the vault. All active projects of a whole vault have one name.
 * @param {readonly SearchDecisionMeta[]} rows
 * @param {boolean} wholeVault
 * @returns {string[]}
 */
function passageFolders(rows, wholeVault) {
  const folderOf = (/** @type {SearchDecisionMeta} */ row) => row.rel_path.slice(0, row.rel_path.lastIndexOf("/"));
  const named = wholeVault ? rows.filter(({ archived }) => archived === 1) : rows;
  const folders = [...new Set(named.map(folderOf))].sort();
  return wholeVault && named.length < rows.length ? ["decisions", ...folders] : folders;
}

/**
 * Whether an active project of this vault has a file that the index would read as a decision. Only a quick look, to know
 * whether to ask early: what the search shows comes from the index.
 * @param {import("./settings.mjs").VaultConfig} vault
 */
function hasDecisionFile(vault) {
  // Like the index, it takes no links and no hidden names.
  const entries = (/** @type {string} */ folder) =>
    readdirSync(folder, { withFileTypes: true }).filter(({ name }) => !name.startsWith("."));
  const isFolder = (/** @type {import("node:fs").Dirent} */ entry) => entry.isDirectory();
  const projects = join(vault.root, vault.projectsDir);
  try {
    return entries(projects)
      .filter(isFolder)
      .some(({ name }) => {
        const project = join(projects, name);
        return (
          entries(project).some((entry) => entry.name === "decisions" && isFolder(entry)) &&
          entries(join(project, "decisions")).some((entry) => entry.isFile() && entry.name.endsWith(".md"))
        );
      });
  } catch {
    return false;
  }
}

/**
 * Validates `--sort` option (`"relevance"` or `"recent"`, defaulting to `"relevance"`).
 * @param {unknown} value
 * @returns {"relevance" | "recent"}
 */
function validateSortOption(value) {
  if (value === undefined || value === null) return "relevance";
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "relevance" || trimmed === "recent") return trimmed;
  }
  throw errorFromKey("invalid_argument", { name: "--sort", detail: "must be relevance or recent" }, 2);
}

/**
 * Common response fields, including when validation stops the search before it opens the index.
 * @param {string} vault
 * @param {{semantic?: boolean, deep?: boolean, passages?: boolean, includeArchived?: boolean}} opts
 */
export function emptyDecisionSearchResult(vault, opts) {
  return {
    vault,
    mode: opts.passages ? "passages" : !opts.semantic ? "keyword" : opts.deep ? "semantic-deep" : "semantic",
    projects: [],
    archivedIncluded: Boolean(opts.includeArchived),
    hits: [],
    relatedNewer: [],
    supplementalLexical: [],
    replaced: [],
    replacedLeftOut: 0,
    coverage: {
      totalInScope: 0,
      screenedStage1: 0,
      shortlistedFromLexical: 0,
      narrowedByLexicalShortlist: false,
      keywordFallback: false,
      deepScan: Boolean(opts.semantic && opts.deep),
      passedStage1: 0,
      verifiedStage2: 0,
      skippedByVerifyCap: 0,
      skippedTooLargeStage1: 0,
      skippedTooLargeStage2: 0,
      skippedTooLarge: 0,
      clippedRecords: 0,
      batchesSucceeded: 0,
      batchesFailed: 0,
      amendmentTraversalTruncated: false,
      scanErrors: [],
    },
    errors: [],
    model: null,
    elapsedMs: 0,
    parseWarningsCount: 0,
  };
}

/**
 * What a search through the `passageSearch` program adds to `coverage`. `used` is false when the program could not
 * answer and the search went on without it.
 * @typedef {{
 *   used: boolean,
 *   bestScore: number | null,
 *   weak: boolean,
 *   unknownPlaces: string[],
 *   unindexedPaths: string[],
 * }} PassageCoverage
 */

/** @typedef {Awaited<ReturnType<typeof searchVerifiedDecisions>>} Found */

/**
 * Searches verified decisions in one vault, or in all of them with `allVaults` when `vault` names none.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} query
 * @param {Parameters<typeof searchVerifiedDecisions>[2] & { allVaults?: boolean }} [opts]
 */
export async function decisionSearch(settings, query, opts = {}) {
  const { allVaults, ...one } = opts;
  const wide = allVaults && !one.vault && Object.keys(settings.vaults).length > 1;
  const found = await (wide
    ? searchAllVaults(settings, query, one, searchOneVault)
    : searchOneVault(settings, query, one));
  // Whoever asks for an ID wants that decision.
  if (EXACT_DECISION_ID_RE.test(query.trim().toLowerCase())) return { ...found, replaced: [], replacedLeftOut: 0 };
  return foldReplaced(found, settings.replacedDecisions);
}

/**
 * Takes the replaced decisions out of the results. Each becomes one line that names its successors, or is only counted.
 * When nothing else was found, they are shown even so.
 * @param {Found} found @param {import("./settings.mjs").ResolvedSettings["replacedDecisions"]} form
 */
function foldReplaced(found, form) {
  if (form === "full") return { ...found, replaced: [], replacedLeftOut: 0 };
  const valid = (/** @type {{ replacedBy: unknown[] }} */ { replacedBy }) => replacedBy.length === 0;
  const hits = found.hits.filter(valid);
  const supplementalLexical = found.supplementalLexical.filter(valid);
  const replaced = [...found.hits, ...found.supplementalLexical].flatMap((hit) => {
    if (valid(hit)) return [];
    const { recordKey, decisionId, date, vault, project, archived, title, path, score, replacedBy } = hit;
    return [{ recordKey, decisionId, date, vault, project, archived, title, path, score, replacedBy }];
  });
  const hidden = form === "hide" && hits.length + supplementalLexical.length > 0;
  return {
    ...found,
    hits,
    supplementalLexical,
    // The line names the ones in between.
    relatedNewer: found.relatedNewer.filter(valid),
    replaced: hidden ? [] : replaced,
    replacedLeftOut: hidden ? replaced.length : 0,
  };
}

/**
 * Searches verified decisions in one vault. With `passageSearch` in the settings, that program finds them. When it
 * cannot answer, or is not set, the classifier or the keyword index does.
 * @param {Parameters<typeof searchVerifiedDecisions>[0]} settings
 * @param {string} query
 * @param {Parameters<typeof searchVerifiedDecisions>[2]} [opts]
 * @returns {ReturnType<typeof searchVerifiedDecisions>}
 */
async function searchOneVault(settings, query, opts = {}) {
  const started = Date.now();
  try {
    return await searchVerifiedDecisions(settings, query, opts);
  } catch (error) {
    if (!(error instanceof ProjectsError) || !isPassageSearchFailure(error)) throw error;
    const result = await searchVerifiedDecisions({ ...settings, passageSearch: null }, query, opts);
    const { code, message, exitCode } = error;
    return {
      ...result,
      state: result.state === "complete" ? "partial" : result.state,
      coverage: {
        ...result.coverage,
        passageSearch: { used: false, bestScore: null, weak: false, unknownPlaces: [], unindexedPaths: [] },
      },
      errors: [{ code, message, exitCode }, ...result.errors],
      elapsedMs: Date.now() - started,
    };
  }
}

/**
 * Searches verified decisions in one vault using keyword retrieval (column-preserving dual FTS5 + exact dec-ID
 * shortcut), deterministic recency tie-breaking, and vault-wide transitive amendment linkage.
 * Zero bytes written inside any vault root.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} query
 * @param {{
 *   vault?: string | null,
 *   projects?: string[] | null,
 *   includeArchived?: boolean,
 *   since?: string | null,
 *   until?: string | null,
 *   work?: string | null,
 *   sort?: string | null,
 *   semantic?: boolean,
 *   deep?: boolean,
 *   signal?: AbortSignal,
 *   limit?: number | string | null,
 *   ask?: typeof askPassages,
 *   asksNothing?: () => void,
 *   testHooks?: Record<string, unknown>,
 * }} [opts] `ask` takes the place of the call to the `passageSearch` program, and
 *   `asksNothing` hears early that there will probably be no such call.
 */
async function searchVerifiedDecisions(settings, query, opts = {}) {
  const started = Date.now();
  if (typeof query !== "string" || !query.trim()) {
    throw errorFromKey("invalid_argument", { name: "query", detail: "must be a non-empty string" }, 2);
  }
  const vaultName = opts.vault ?? settings.defaultVault;
  const vault = requireVault(settings, vaultName);
  const includeArchived = Boolean(opts.includeArchived);
  const since = validateIsoDateOption(opts.since, "--since");
  const until = validateIsoDateOption(opts.until, "--until");
  if (since && until && since > until) {
    throw errorFromKey("invalid_argument", { name: "--since", detail: `${since} is after --until ${until}` }, 2);
  }
  const workFilter =
    opts.work === undefined || opts.work === null ? null : typeof opts.work === "string" ? opts.work.trim() : "";
  if (opts.work !== undefined && opts.work !== null && !workFilter) {
    throw errorFromKey("invalid_argument", { name: "--work", detail: "must be a non-empty ticket or work id" }, 2);
  }
  const sortMode = validateSortOption(opts.sort);
  if (opts.deep && !opts.semantic) throw errorFromKey("decision_deep_requires_semantic", {}, 2);
  const limit = validateLimitOption(opts.limit, settings.defaultLimit, settings.maxLimit);

  const rootIdentity = decisionCacheIdentity(settings, vaultName);
  const scopedTargets = resolveScopedProjects(settings, vaultName, opts.projects, includeArchived, rootIdentity);
  const targetZoneSlugSet =
    scopedTargets.length > 0 ? new Set(scopedTargets.map((t) => `${t.archived ? 1 : 0}:${t.slug}`)) : null;
  const resolvedProjectSlugs = [...new Set(scopedTargets.map((t) => t.slug))];

  const parsedQuery = parseKeywordQuery(query);
  // A forced keyword search, a decision ID, and the classifier's scan of the full scope stay what they are.
  const passageSearch =
    opts.semantic === false || opts.deep || parsedQuery.exactDecisionId ? null : settings.passageSearch;
  const semantic = (opts.semantic ?? settings.classifier !== null) && !parsedQuery.exactDecisionId;
  const deepScan = semantic && Boolean(opts.deep);

  const filtered = Boolean(since || until || workFilter);
  const ask = opts.ask ?? askPassages;
  const question = { question: query.trim(), vault: vaultName, archives: includeArchived, limit, signal: opts.signal };
  /** @type {ReturnType<typeof askPassages> | null} */
  let early = null;
  if (passageSearch && !targetZoneSlugSet && !filtered && !includeArchived && !vault.projectPaths) {
    // The folders are known without the index, so the program answers while the index opens.
    if (hasDecisionFile(vault)) {
      early = ask(passageSearch, { ...question, folders: ["decisions"], isEnough: () => true });
      // Whoever needs the answer gets the error. Nobody does when the index cannot be opened or holds no record.
      early.catch(() => {});
    } else {
      opts.asksNothing?.();
    }
    // The program starts now. What follows holds this thread, also for the other vaults of the same call.
    await nextTurn();
  }

  const snapshot = await openVerifiedDecisionSnapshot(settings, {
    vault: vaultName,
    includeArchived,
    rootIdentity,
    ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
  });

  let released = false;
  const releaseSnapshot = async () => {
    if (released) return;
    released = true;
    await snapshot.release();
  };
  try {
    const allRows = /** @type {Iterable<SearchDecisionMeta>} */ (
      snapshot.db
        .prepare(
          `SELECT record_key, decision_id, project_slug, frontmatter_project, archived, mtime_ns, sha256,
                  rel_path, date, answered_at, work_ids_json, parse_warning
       FROM decisions`,
        )
        .iterate()
    );
    const workLower = workFilter ? workFilter.toLowerCase() : null;

    // Verified vault-wide rows eligible for amendment linkage (respects --archived, ignores --project/date/work)
    /** @type {Map<string, DecisionMeta>} */
    const allowedVaultRows = new Map();
    /** @type {SearchDecisionMeta[]} */
    const rawAllowedRows = [];
    // Verified rows strictly inside active search filters
    /** @type {SearchDecisionMeta[]} */
    const rawScopedRows = [];

    for (const row of allRows) {
      if (!snapshot.verifiedKeys.has(row.record_key)) continue;
      if (!includeArchived && row.archived !== 0) continue;
      allowedVaultRows.set(row.record_key, row);
      rawAllowedRows.push(row);

      if (targetZoneSlugSet && !targetZoneSlugSet.has(`${row.archived}:${row.project_slug}`)) continue;
      if (since && (!row.date || row.date < since)) continue;
      if (until && (!row.date || row.date > until)) continue;
      if (workLower) {
        /** @type {string[]} */
        const works = JSON.parse(row.work_ids_json);
        if (!works.some((w) => w.toLowerCase() === workLower)) continue;
      }
      rawScopedRows.push(row);
    }

    /** @type {Map<string, DecisionMeta>} */
    const scopedMap = new Map(rawScopedRows.map((row) => [row.record_key, row]));
    const { kept: dedupedScopedRows, aliasToCanonical: scopedAliasMap } = collapseIdenticalDecisionRows(rawScopedRows);
    const parseWarningsCount = dedupedScopedRows.filter((row) => row.parse_warning !== null).length;
    /** @param {DecisionMeta} row @returns {DecisionMeta} */
    const canonicalScopedRow = (row) => {
      const canonicalKey = scopedAliasMap.get(row.record_key);
      return (canonicalKey ? scopedMap.get(canonicalKey) : undefined) ?? row;
    };
    const { aliasToCanonical: vaultAliasMap } = collapseIdenticalDecisionRows(rawAllowedRows);

    const marks = readDecisionMarks(settings, vaultName, snapshot, includeArchived);
    const scanErrors = [...snapshot.scanErrors, ...marks.errors];
    const summarizeUnmarked = decisionSummarizer(
      snapshot.db,
      snapshot.verifiedKeys,
      includeArchived,
      settings.snippetMaxChars,
    );
    let summarize = (/** @type {DecisionMeta} */ row) => ({ ...summarizeUnmarked(row), ...marks.of(row.record_key) });
    /** @type {Map<string, string[]> | undefined} */
    let reverseAmendments;
    /** @type {LexicalScoredMatch[]} */
    let matches = [];
    /** @type {LexicalScoredMatch[]} */
    let supplementalPool = [];
    let supplementalMax = 0;
    /** @type {Map<string, LexicalScoredMatch["matchedSections"]>} */
    const lexicalSections = new Map();
    /** @type {(ProjectsError & { httpStatus?: number })[]} */
    let errors = [];
    let model = null;
    let semanticCoverage = {};
    let narrowedByLexicalShortlist = false;
    let shortlistedFromLexical = 0;
    let keywordFallback = false;
    let state = scanErrors.length > 0 ? "partial" : "complete";
    /** @type {PassageCoverage | undefined} */
    let passageCoverage;

    // Prepares everything that the answer shows about these records and their amendments, so that the pinned view can be
    // released before another program or computer is asked.
    const readAmendmentSources = () => {
      reverseAmendments = readReverseAmendments(snapshot.db, allowedVaultRows, vaultAliasMap, marks.marks);
      return new Set([...reverseAmendments.values()].flat());
    };
    const summarizeAhead = (/** @type {Set<string>} */ keys) => {
      for (const key of [...keys]) {
        const canonicalKey = scopedAliasMap.get(key);
        if (canonicalKey) keys.add(canonicalKey);
      }
      const summaries = new Map();
      for (const key of keys) {
        const row = allowedVaultRows.get(key);
        if (row) summaries.set(key, summarize(row));
      }
      summarize = (row) => {
        const summary = summaries.get(row.record_key);
        if (!summary) throw new Error("Missing verified decision summary");
        return summary;
      };
    };
    if (parsedQuery.exactDecisionId) {
      const exactRows = /** @type {Iterable<DecisionDbRow>} */ (
        snapshot.db.prepare("SELECT * FROM decisions WHERE decision_id = ?").iterate(parsedQuery.exactDecisionId)
      );
      for (const exactRow of exactRows) {
        const row = scopedMap.get(exactRow.record_key);
        if (!row) continue;
        const { sections } = verifyIdentifierColumns(identifierColumns(exactRow), [parsedQuery.exactDecisionId], "AND");
        matches.push({ row, rawQuality: 1, score: 1, matchedSections: sections });
      }
      matches.sort((a, b) => compareDecisionRecency(a.row, b.row));
    } else if (passageSearch) {
      passageCoverage = { used: true, bestScore: null, weak: false, unknownPlaces: [], unindexedPaths: [] };
      if (rawScopedRows.length > 0) {
        summarizeAhead(new Set([...scopedMap.keys(), ...readAmendmentSources()]));
        await releaseSnapshot();
        const rowsByPath = new Map(rawScopedRows.map((row) => [comparablePath(row.rel_path), row]));
        /** The records of these passages, best first, each once. @param {import("./decision-passages.mjs").Passage[]} passages */
        const matchesOf = (passages) =>
          dedupeMatchesByDecisionId(
            passages.flatMap(({ path, score }) => {
              const row = rowsByPath.get(path);
              return row ? [{ row, score, rawQuality: score, matchedSections: [] }] : [];
            }),
            canonicalScopedRow,
          );
        // The program takes folders, not dates or work items. So a filter narrows the folders to those with a matching
        // record, and more passages are asked for while none of them matches.
        try {
          const answer = await (early ??
            ask(passageSearch, {
              ...question,
              folders: passageFolders(rawScopedRows, !targetZoneSlugSet && !filtered && !vault.projectPaths),
              isEnough: (passages) => !filtered || matchesOf(passages).length > 0,
            }));
          matches = matchesOf(answer.passages);
          if (sortMode === "recent") sortScoredDecisionMatches(matches, sortMode, settings.recencyTieBand);
          passageCoverage.unknownPlaces = answer.unknownPlaces;
          passageCoverage.unindexedPaths = answer.unindexed.filter((path) => rowsByPath.has(path));
          if (passageCoverage.unknownPlaces.length > 0 || passageCoverage.unindexedPaths.length > 0) state = "partial";
        } catch (error) {
          if (!(error instanceof ProjectsError) || error.code !== "cancelled") throw error;
          errors = [error];
          state = error.code;
        }
      }
    } else if (semantic && settings.classifier !== null) {
      /** @type {ReturnType<typeof createDecisionClassifier> | null} */
      let classifier = null;
      try {
        classifier = createDecisionClassifier(settings.classifier, opts.signal);
        model = classifier.model;
        const { directScanMax, shortlistMax } = classifier.budget;
        narrowedByLexicalShortlist = !deepScan && shortlistMax > 0 && dedupedScopedRows.length > directScanMax;
        let keys = dedupedScopedRows.map((row) => row.record_key).sort();
        /** @type {Map<string, string[]>} */
        const aliasesByCanonical = new Map();
        for (const [aliasKey, canonicalKey] of scopedAliasMap) {
          if (aliasKey === canonicalKey) continue;
          const list = aliasesByCanonical.get(canonicalKey);
          if (list) list.push(aliasKey);
          else aliasesByCanonical.set(canonicalKey, [aliasKey]);
        }
        // Copy evidence from the pinned view before any classifier I/O. Keep canonical records intact for
        // classifier cards, and merge alias titles and metadata tokens for lexical shortlisting so duplicates
        // still match on copy-specific fields while taking only one shortlist slot.
        const getRecord = snapshot.db.prepare(
          `SELECT decision_id, date, project_slug, title, owner_words, question_text, interpretation_text,
                  unstructured_body, metadata_tokens FROM decisions WHERE record_key = ?`,
        );
        /** @type {Map<string, import("./decision-semantic.mjs").DecisionEvidence>} */
        const evidence = new Map();
        /** @type {Map<string, import("./decision-semantic.mjs").DecisionEvidence>} */
        const rankEvidence = new Map();
        for (const key of keys) {
          const record = /** @type {import("./decision-semantic.mjs").DecisionEvidence} */ (getRecord.get(key));
          evidence.set(key, record);
          const aliases = aliasesByCanonical.get(key);
          if (!aliases) {
            rankEvidence.set(key, record);
            continue;
          }
          const titleParts = record.title ? [record.title] : [];
          const tokenParts = [record.metadata_tokens ?? ""];
          for (const aliasKey of aliases) {
            const aliasRecord = /** @type {import("./decision-semantic.mjs").DecisionEvidence | undefined} */ (
              getRecord.get(aliasKey)
            );
            if (aliasRecord?.title && !titleParts.includes(aliasRecord.title)) titleParts.push(aliasRecord.title);
            if (aliasRecord?.metadata_tokens) tokenParts.push(aliasRecord.metadata_tokens);
          }
          const mergedTokens = [...new Set(tokenParts.join(" ").split(/\s+/).filter(Boolean))].join(" ");
          rankEvidence.set(key, {
            ...record,
            title: titleParts.join("\n"),
            metadata_tokens: mergedTokens,
          });
        }
        /** @type {import("./decision-semantic.mjs").SemanticRanking | undefined} */
        let ranking;
        if (!deepScan && keys.length) {
          const { ranked, weights } = lexicalRank(query, rankEvidence);
          const width = narrowedByLexicalShortlist ? shortlistMax : keys.length;
          ranking = { ranked: ranked.slice(0, width), weights };
          keys = ranking.ranked.map(({ key }) => key);
          const selected = new Set(keys);
          for (const key of evidence.keys()) if (!selected.has(key)) evidence.delete(key);
          if (narrowedByLexicalShortlist) {
            shortlistedFromLexical = keys.length;
            const selectedRows = new Map(
              [...scopedMap].filter(([key]) => selected.has(scopedAliasMap.get(key) ?? key)),
            );
            for (const { row, matchedSections } of runVerifiedLexicalQuery(snapshot.db, selectedRows, parsedQuery, {
              operator: "OR",
            })) {
              const canonicalKey = scopedAliasMap.get(row.record_key) ?? row.record_key;
              const existing = lexicalSections.get(canonicalKey);
              lexicalSections.set(
                canonicalKey,
                existing ? [...new Set([...existing, ...matchedSections])] : matchedSections,
              );
            }
          }
        }
        /** @type {LexicalScoredMatch[]} */
        let lexicalFallback = [];
        if (keys.length > 0) {
          const relatedSources = readAmendmentSources();
          lexicalFallback = runVerifiedLexicalQuery(snapshot.db, scopedMap, parsedQuery);
          sortScoredDecisionMatches(lexicalFallback, sortMode, settings.recencyTieBand);
          lexicalFallback = dedupeMatchesByDecisionId(lexicalFallback, canonicalScopedRow);
          // Keep the primary keyword hits and enough rows for supplemental matches after excluding hits and amendments.
          const supplementalLimit =
            classifier.budget.lexicalFallbackRows > 0
              ? classifier.budget.lexicalFallbackRows + keys.length + relatedSources.size
              : 0;
          lexicalFallback = lexicalFallback.slice(0, Math.max(limit, supplementalLimit));
          summarizeAhead(new Set([...keys, ...lexicalFallback.map(({ row }) => row.record_key), ...relatedSources]));
        }
        await releaseSnapshot();
        const run = await runSemanticCascade(classifier, {
          vault: vaultName,
          query: query.trim(),
          keys,
          readDecision: (key) => {
            const row = evidence.get(key);
            if (!row) throw new Error("Missing verified decision evidence");
            return row;
          },
          signal: opts.signal,
          ranking,
        });
        errors = run.errors;
        semanticCoverage = run.coverage;
        const dispositions = new Set(errors.map(classifierErrorDisposition));
        if (dispositions.has("invalid")) {
          state = "error";
        } else if (dispositions.has("cancelled")) {
          state = "cancelled";
        } else if (dispositions.has("rejected")) {
          state = "error";
        } else if (dispositions.has("unavailable")) {
          keywordFallback = true;
          state = "partial";
          matches = lexicalFallback;
          lexicalSections.clear();
        } else {
          if (run.transientFailure) {
            state = "error";
          } else {
            if (run.coverage.batchesFailed > 0 || run.coverage.skippedTooLarge > 0) state = "partial";
            for (const [key, score] of run.scores) {
              const row = scopedMap.get(key);
              if (row) matches.push({ row, score, rawQuality: score, matchedSections: [] });
            }
            sortScoredDecisionMatches(matches, sortMode, settings.recencyTieBand);
            if (sortMode === "relevance" && run.coverage.verifierQuestion === "choice") {
              // Preserve the comparative winner, keeping metadata order at exact ties.
              matches.sort((a, b) => b.score - a.score);
            }
          }
          if (run.transientFailure || run.stage1Incomplete) {
            supplementalPool = lexicalFallback;
            supplementalMax = classifier.budget.lexicalFallbackRows;
          }
        }
      } catch (error) {
        if (!(error instanceof ProjectsError)) throw error;
        errors = [error];
        state = error.code === "cancelled" ? error.code : "error";
      } finally {
        classifier?.close();
      }
    } else {
      matches = runVerifiedLexicalQuery(snapshot.db, scopedMap, parsedQuery);
      sortScoredDecisionMatches(matches, sortMode, settings.recencyTieBand);
      if (semantic) {
        keywordFallback = true;
        state = "partial";
        errors = [errorFromKey("unconfigured")];
      }
    }

    matches = dedupeMatchesByDecisionId(matches, canonicalScopedRow);
    const sliced = matches.slice(0, limit);
    /** @param {LexicalScoredMatch} match */
    const summarizeMatch = ({ row, matchedSections, score }) => ({ ...summarize(row), matchedSections, score });
    const hits = sliced.map((match) => {
      const sections = lexicalSections.get(match.row.record_key);
      return { ...summarizeMatch(match), ...(sections ? { lexicalMatchedSections: sections } : {}) };
    });
    if (passageCoverage && hits.length > 0) {
      const bestScore = Math.max(...hits.map(({ score }) => score));
      const { weakScore } = passageSearch ?? { weakScore: null };
      passageCoverage = { ...passageCoverage, bestScore, weak: weakScore !== null && bestScore < weakScore };
    }
    const { relatedRows, amendmentTraversalTruncated } = collectTransitiveAmendments(
      reverseAmendments ??
        (sliced.length > 0
          ? readReverseAmendments(snapshot.db, allowedVaultRows, vaultAliasMap, marks.marks)
          : new Map()),
      allowedVaultRows,
      sliced.map((m) => m.row),
      settings.maxAmendmentDepth,
    );
    /** @type {LexicalScoredMatch[]} */
    let fallback = [];
    if (supplementalPool.length > 0 && supplementalMax > 0) {
      const excludedKeys = new Set([
        ...matches.map(({ row }) => row.record_key),
        ...relatedRows.map((row) => row.record_key),
      ]);
      /** @type {Set<string>} */
      const excludedDecisionIds = new Set();
      for (const { row } of matches) {
        if (row.decision_id) excludedDecisionIds.add(row.decision_id);
      }
      for (const row of relatedRows) {
        if (row.decision_id) excludedDecisionIds.add(row.decision_id);
      }
      fallback = dedupeMatchesByDecisionId(
        supplementalPool.filter(({ row }) => !excludedKeys.has(row.record_key)),
        canonicalScopedRow,
        excludedDecisionIds,
      ).slice(0, supplementalMax);
      // A replaced one becomes a line, so the decision that replaced it comes along.
      const replaced = fallback.map(({ row }) => row).filter((row) => marks.of(row.record_key).replacedBy.length > 0);
      const shown = [...sliced.map(({ row }) => row), ...fallback.map(({ row }) => row), ...relatedRows];
      const isShown = (/** @type {DecisionMeta} */ row) =>
        shown.some(
          (one) => one.record_key === row.record_key || (row.decision_id && one.decision_id === row.decision_id),
        );
      const successors = collectTransitiveAmendments(
        reverseAmendments ?? new Map(),
        allowedVaultRows,
        replaced,
        settings.maxAmendmentDepth,
      );
      relatedRows.push(...successors.relatedRows.filter((row) => !isShown(row)));
    }

    const base = emptyDecisionSearchResult(vaultName, {
      includeArchived,
      semantic,
      deep: deepScan,
      passages: Boolean(passageSearch),
    });
    return {
      ...base,
      state,
      projects: resolvedProjectSlugs,
      hits,
      relatedNewer: relatedRows.map(summarize),
      supplementalLexical: fallback.map(summarizeMatch),
      coverage: {
        ...base.coverage,
        totalInScope: dedupedScopedRows.length,
        shortlistedFromLexical,
        narrowedByLexicalShortlist,
        keywordFallback,
        ...semanticCoverage,
        amendmentTraversalTruncated,
        scanErrors,
        ...(passageCoverage ? { passageSearch: passageCoverage } : {}),
      },
      errors: errors.map(({ code, message, exitCode, httpStatus }) => ({
        code,
        message,
        exitCode,
        ...(httpStatus === undefined ? {} : { httpStatus }),
      })),
      model,
      elapsedMs: Date.now() - started,
      parseWarningsCount,
    };
  } finally {
    await releaseSnapshot();
  }
}
