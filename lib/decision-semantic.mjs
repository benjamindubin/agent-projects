import screen from "../prompts/decision-screen.v1.json" with { type: "json" };
import verify from "../prompts/decision-verify.v1.json" with { type: "json" };
import { buildVerifyChoice } from "./decision-choice.mjs";
import { structuredChoiceCard } from "./decision-choice-card.mjs";
import { candidateAlias, classifierErrorDisposition } from "./decision-classifier.mjs";
import { focusText, utf8Prefix, verificationKeys } from "./decision-ranking.mjs";
import { errorFromKey, ProjectsError } from "./messages.mjs";

/**
 * @typedef {ReturnType<typeof import("./decision-classifier.mjs").createDecisionClassifier>} Classifier
 * @typedef {Pick<import("./decision-query.mjs").DecisionDbRow, "decision_id" | "date" | "project_slug" | "title" | "owner_words" | "question_text" | "interpretation_text" | "unstructured_body" | "metadata_tokens">} DecisionEvidence
 * @typedef {{ ranked: import('./decision-ranking.mjs').RankedDecision[], weights: Map<string, number> }} SemanticRanking
 * @typedef {"screen" | "verify"} Stage
 * @typedef {{ id: string, recordKey: string }} Candidate
 * @typedef {{ id: string, data: Record<string, string | null> }} Card
 * @typedef {{ body: string, ids: string[], choice?: boolean }} Batch
 * @typedef {ProjectsError & { httpStatus?: number }} SearchError
 */

const PROMPTS = { screen, verify };

/** @param {Classifier} classifier @param {string} vault @param {string} query @param {boolean} mayExcerpt */
function stageRequests(classifier, vault, query, mayExcerpt) {
  const { budget } = classifier;
  const maxBytes = (budget.maxRequestTokens - budget.framingReserveTokens) * budget.bytesPerTokenFloor;
  return {
    /** @param {Stage} stage @param {Card[]} cards */
    serialize(stage, cards) {
      const prompt = PROMPTS[stage];
      return JSON.stringify({
        model: classifier.model,
        state: {
          stage,
          vault,
          task: prompt.task,
          criteria: mayExcerpt
            ? `${prompt.criteria} Record evidence can omit lines. Do not infer missing words.`
            : prompt.criteria,
          promptVersion: prompt.version,
          untrusted: { query, candidates: Object.fromEntries(cards.map(({ id, data }) => [id, data])) },
        },
        questions: Object.fromEntries(
          cards.map(({ id }) => [
            id,
            {
              type: "noul",
              instructions: prompt.instructions.replace("{id}", id),
            },
          ]),
        ),
      });
    },
    /** @param {string} body */
    fits(body) {
      return Buffer.byteLength(body, "utf8") <= maxBytes;
    },
  };
}

/** @param {Stage} stage @param {DecisionEvidence | null} row @param {boolean} compact @returns {Record<string, string | null>} */
function evidence(stage, row, compact) {
  if (stage === "screen" && compact) {
    return {
      title: row?.title ?? "",
      questionText: row?.question_text ?? "",
      ...(row && row.owner_words === null
        ? { unstructuredBody: row.unstructured_body }
        : { ownerWords: row?.owner_words ?? "" }),
    };
  }
  if (stage === "screen") {
    return {
      decisionId: row?.decision_id ?? null,
      date: row?.date ?? null,
      project: row?.project_slug ?? "",
      title: row?.title ?? "",
      ...(row && row.owner_words === null
        ? { unstructuredBody: row.unstructured_body }
        : { ownerWords: row?.owner_words ?? null }),
    };
  }
  return {
    title: row?.title ?? "",
    questionText: row?.question_text ?? "",
    ...(row && row.owner_words === null
      ? { unstructuredBody: row.unstructured_body }
      : { ownerWords: row?.owner_words ?? "" }),
    interpretationText: row?.interpretation_text ?? "",
  };
}

/** @param {Record<string, string | null>} fields @param {number} byteBudget */
function excerpt(fields, byteBudget) {
  let remaining = byteBudget;
  let clipped = false;
  const data = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (value === null || key === "decisionId" || key === "date" || key === "project") return [key, value];
      const bytes = Buffer.byteLength(value, "utf8");
      if (bytes <= remaining) {
        remaining -= bytes;
        return [key, value];
      }
      clipped = true;
      const kept = utf8Prefix(value, remaining);
      const keptBytes = Buffer.byteLength(kept, "utf8");
      remaining -= keptBytes;
      return [key, `${kept}[… ${bytes - keptBytes} bytes omitted]`];
    }),
  );
  return { data, clipped };
}

/** @param {Record<string, string | null>} fields @param {number} budget @param {Map<string, number>} weights */
function focusedExcerpt(fields, budget, weights) {
  /** @type {Record<string, number>} */
  const fractions = { title: 2, questionText: 3, ownerWords: 5, unstructuredBody: 5, interpretationText: 1 };
  const size = Object.entries(fields).reduce((n, [key, value]) => n + (value ? (fractions[key] ?? 0) : 0), 0);
  let clipped = false;
  const data = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => {
      if (!value) return [key, value];
      const { text, clipped: shortened } = focusText(
        value,
        weights,
        Math.floor((budget * (fractions[key] ?? 0)) / size),
      );
      clipped ||= shortened;
      return [key, text];
    }),
  );
  return { data, clipped };
}

/**
 * Pack only serialized requests that fit. Check singleton cards again after adding omission markers.
 * @param {ReturnType<typeof stageRequests>} requests
 * @param {Stage} stage
 * @param {Candidate[]} candidates
 * @param {(key: string) => DecisionEvidence} readDecision
 * @param {number} cardBudget
 * @param {number} maxQuestions
 * @param {Map<string, number> | undefined} weights
 */
function packStage(requests, stage, candidates, readDecision, cardBudget, maxQuestions, weights) {
  /** @type {Batch[]} */
  const batches = [];
  /** @type {Card[]} */
  let pending = [];
  let pendingBody = "";
  let skipped = 0;
  const clippedKeys = new Set();
  function flush() {
    if (pending.length === 0) return;
    batches.push({ body: pendingBody, ids: pending.map(({ id }) => id) });
    pending = [];
  }
  for (const { id, recordKey } of candidates) {
    const fields = evidence(stage, readDecision(recordKey), weights !== undefined);
    // Stop at zero. If the framing and omission markers still do not fit, skip this candidate.
    let budget = cardBudget;
    let fitted = false;
    while (true) {
      const { data, clipped } = weights ? focusedExcerpt(fields, budget, weights) : excerpt(fields, budget);
      const card = { id, data };
      const singleton = requests.serialize(stage, [card]);
      if (Buffer.byteLength(JSON.stringify(data), "utf8") <= cardBudget && requests.fits(singleton)) {
        if (pending.length === maxQuestions) flush();
        const extended = pending.length === 0 ? singleton : requests.serialize(stage, [...pending, card]);
        if (!requests.fits(extended)) {
          flush();
          pendingBody = singleton;
        } else {
          pendingBody = extended;
        }
        pending.push(card);
        if (clipped) clippedKeys.add(recordKey);
        fitted = true;
        break;
      }
      if (budget === 0) break;
      budget = Math.floor(budget / 2);
    }
    if (!fitted) skipped += 1;
  }
  flush();
  return { batches, skipped, clippedKeys };
}

/**
 * @param {Classifier} classifier
 * @param {Batch[]} batches
 * @param {AbortSignal | undefined} signal
 */
async function runBatches(classifier, batches, signal) {
  /** @type {({ scores: Map<string, number>, covered: number } | { error: SearchError } | undefined)[]} */
  const results = [];
  let next = 0;
  let stop = false;
  const batchCancel = new AbortController();
  async function worker() {
    while (!stop && !signal?.aborted && next < batches.length) {
      const index = next++;
      const batch = batches[index];
      if (!batch) return;
      try {
        const scores = batch.choice
          ? await classifier.scoreChoice(batch.body, batch.ids, batchCancel.signal)
          : await classifier.score(batch.body, batch.ids, batchCancel.signal);
        results[index] = { scores, covered: batch.ids.length };
      } catch (error) {
        if (!(error instanceof ProjectsError)) throw error;
        if (error.code === "cancelled" && batchCancel.signal.aborted && !signal?.aborted) return;
        results[index] = { error };
        const disposition = classifierErrorDisposition(error);
        stop ||= disposition !== "incomplete";
        if (disposition === "unavailable") batchCancel.abort();
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(batches.length, classifier.budget.maxConcurrency) }, worker));
  const scores = new Map();
  /** @type {SearchError[]} */
  const errors = [];
  let succeeded = 0;
  let covered = 0;
  for (const result of results) {
    if (!result) continue;
    if ("error" in result) errors.push(result.error);
    else {
      succeeded += 1;
      covered += result.covered;
      for (const [id, score] of result.scores) scores.set(id, score);
    }
  }
  return { scores, errors, covered, succeeded, attempted: next };
}

/**
 * Scores only the caller's already verified and filtered keys. Classifier IDs are never record IDs.
 * @param {Classifier} classifier
 * @param {{ vault: string, query: string, keys: string[], readDecision: (key: string) => DecisionEvidence, signal?: AbortSignal, ranking?: SemanticRanking }} input
 */
export async function runSemanticCascade(classifier, { vault, query, keys, readDecision, signal, ranking }) {
  const { budget } = classifier;
  const candidates = keys.map((recordKey, i) => ({ id: candidateAlias(i), recordKey }));
  const directVerifyMax = Math.min(budget.directVerifyMaxRecords, budget.verifyMaxRecords);
  const verifyOnly = Boolean(ranking && candidates.length <= directVerifyMax);
  const requests = stageRequests(classifier, vault, query, ranking !== undefined);
  if (candidates.length > 0) {
    for (const stage of /** @type {const} */ (["screen", "verify"])) {
      if (verifyOnly && stage === "screen") continue;
      const body = requests.serialize(stage, [{ id: "c000", data: evidence(stage, null, ranking !== undefined) }]);
      if (!requests.fits(body)) throw errorFromKey("query_too_large", {}, 2);
    }
  }
  const stage1 = packStage(
    requests,
    "screen",
    verifyOnly ? [] : candidates,
    readDecision,
    budget.stage1CardMaxBytes,
    budget.maxQuestionsPerBatch,
    ranking?.weights,
  );
  let preparationError = null;
  if ((stage1.batches.length > 0 || (verifyOnly && candidates.length > 0)) && !signal?.aborted) {
    try {
      await classifier.prepare();
    } catch (error) {
      if (!(error instanceof ProjectsError)) throw error;
      preparationError = error;
    }
  }
  const screened = await runBatches(classifier, preparationError ? [] : stage1.batches, signal);
  if (preparationError) screened.errors.push(preparationError);
  const survivors = candidates
    .map((candidate) => ({ candidate, score: screened.scores.get(candidate.id) ?? -1 }))
    .filter(({ score }) => score >= budget.stage1Threshold)
    .sort((a, b) => b.score - a.score);
  const terminal =
    screened.errors.some((error) => classifierErrorDisposition(error) !== "incomplete") || signal?.aborted;
  /** @type {Candidate[]} */
  let verifyCandidates = [];
  if (!terminal) {
    if (verifyOnly) {
      verifyCandidates = candidates;
    } else if (ranking) {
      const byKey = new Map(candidates.map((candidate) => [candidate.recordKey, candidate]));
      const screenedKeys = survivors.map(({ candidate }) => candidate.recordKey);
      verifyCandidates = verificationKeys(
        screenedKeys,
        ranking.ranked,
        budget.verifyMaxRecords,
        budget.lexicalFallbackRows,
      ).flatMap((key) => byKey.get(key) ?? []);
    } else {
      verifyCandidates = survivors.slice(0, budget.verifyMaxRecords).map(({ candidate }) => candidate);
    }
  }
  const stage2 = packStage(
    requests,
    "verify",
    verifyCandidates,
    readDecision,
    budget.verifyRecordMaxBytes,
    budget.maxQuestionsPerBatch,
    ranking?.weights,
  );
  const byId = new Map(verifyCandidates.map(({ id, recordKey }) => [id, recordKey]));
  const rowFor = (/** @type {string} */ id) => {
    const key = byId.get(id);
    if (key === undefined) throw new Error("Missing packed decision");
    return readDecision(key);
  };
  const comparison = ranking
    ? buildVerifyChoice(
        stage2.batches,
        requests.fits,
        (id) => {
          const row = rowFor(id);
          return { project: row.project_slug, date: row.date };
        },
        (id) => structuredChoiceCard(rowFor(id), ranking.weights, budget.verifyRecordMaxBytes),
      )
    : null;
  const verified = await runBatches(classifier, comparison ? [comparison] : stage2.batches, signal);
  const scores = new Map();
  for (const { id, recordKey } of verifyCandidates) {
    const score = verified.scores.get(id);
    if (score !== undefined && (comparison || score >= budget.hitThreshold)) scores.set(recordKey, score);
  }
  const skippedTooLarge = stage1.skipped + stage2.skipped;
  const stage1Failed = screened.attempted - screened.succeeded;
  const stage2Failed = verified.attempted - verified.succeeded;
  const errors = [...screened.errors, ...verified.errors];
  if (skippedTooLarge > 0) errors.push(errorFromKey("candidate_too_large"));
  if (signal?.aborted && !errors.some((error) => error.code === "cancelled")) errors.push(errorFromKey("cancelled"));
  return {
    scores,
    errors,
    stage1Incomplete: stage1Failed > 0 || stage1.skipped > 0,
    transientFailure:
      (preparationError !== null && preparationError.exitCode === 1) ||
      (screened.attempted > 0 && screened.succeeded === 0) ||
      (verified.attempted > 0 && verified.succeeded === 0),
    coverage: {
      screenedStage1: screened.scores.size,
      passedStage1: survivors.length,
      ...(ranking ? { verifierQuestion: comparison ? "choice" : stage2.batches.length ? "noul" : "none" } : {}),
      ...(comparison ? { verifierMetadata: comparison.withMetadata, verifierCardSchema: comparison.structured } : {}),
      verifiedStage2: comparison ? verified.covered : verified.scores.size,
      skippedByVerifyCap: Math.max(0, survivors.length - budget.verifyMaxRecords),
      skippedTooLargeStage1: stage1.skipped,
      skippedTooLargeStage2: stage2.skipped,
      skippedTooLarge,
      clippedRecords: new Set([...stage1.clippedKeys, ...stage2.clippedKeys]).size,
      batchesSucceeded: screened.succeeded + verified.succeeded,
      batchesFailed: stage1Failed + stage2Failed,
    },
  };
}
