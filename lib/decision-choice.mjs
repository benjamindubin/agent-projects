import prompt from "../prompts/decision-choice.v1.json" with { type: "json" };
import { candidateAlias } from "./decision-classifier.mjs";

/**
 * Compare the same packed records together. Fall back to the packed binary requests if they do not fit.
 * @param {{body: string, ids: string[]}[]} batches
 * @param {(body: string) => boolean} fits
 * @param {(id: string) => {project: string, date: string | null}} metadata
 * @param {(id: string) => ReturnType<typeof import("./decision-choice-card.mjs").structuredChoiceCard>} document
 */
export function buildVerifyChoice(batches, fits, metadata, document) {
  const first = batches[0];
  if (!first) return null;
  const original = JSON.parse(first.body);
  /** @type {{id: string, alias: string, packed: Record<string, string | null>}[]} */
  const cards = [];
  for (const batch of batches) {
    const parsed = batch === first ? original : JSON.parse(batch.body);
    for (const id of batch.ids) {
      cards.push({ id, alias: candidateAlias(cards.length), packed: parsed.state.untrusted.candidates[id] });
    }
  }
  const ids = cards.map(({ id }) => id);
  const render = (/** @type {[string, object][]} */ cards) =>
    JSON.stringify({
      model: original.model,
      state: {
        ...original.state,
        task: prompt.task,
        criteria: prompt.criteria,
        untrusted: { ...original.state.untrusted, candidates: Object.fromEntries(cards) },
      },
      questions: {
        admit: {
          type: "choice",
          instructions: prompt.instructions,
          criteria: { ...Object.fromEntries(cards.map(([alias]) => [alias, null])), none: prompt.none },
        },
      },
    });
  const structured = cards.map(({ alias, id }) => /** @type {const} */ ([alias, document(id)]));
  if (structured.every(([, card]) => card !== null)) {
    const body = render(structured.map(([alias, card]) => [alias, card ?? {}]));
    if (fits(body)) return { ids, body, choice: true, withMetadata: true, structured: true };
  }
  const withMetadata = render(cards.map(({ alias, id, packed }) => [alias, { ...packed, ...metadata(id) }]));
  if (fits(withMetadata)) return { ids, body: withMetadata, choice: true, withMetadata: true, structured: false };
  const body = render(cards.map(({ alias, packed }) => [alias, packed]));
  return fits(body) ? { ids, body, choice: true, withMetadata: false, structured: false } : null;
}
