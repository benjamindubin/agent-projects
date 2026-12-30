// Rank only records the caller has already verified and scoped.

/** @typedef {{ key: string, score: number }} RankedDecision */
const SEARCH_FIELDS = Object.entries({
  title: 6,
  owner_words: 6,
  question_text: 4,
  interpretation_text: 1,
  unstructured_body: 2,
  metadata_tokens: 1,
});
export const FUNCTION_WORDS = new Set(
  "a about an and are as at be been by did do does for from had has have how i in is it its of on or our should that the their this to was we what when where which who will with would you".split(
    " ",
  ),
);
const WORDS = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

/** @param {string | null} [text] */
function words(text = "") {
  return (
    (text ?? "")
      .normalize("NFKC")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
      .toLowerCase()
      .match(WORDS) ?? []
  ).filter((term) => !FUNCTION_WORDS.has(term));
}

/** @param {string | null} text @param {Set<string>} uniqueQuery */
function countEvidence(text, uniqueQuery) {
  const terms = words(text);
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const term of terms) {
    if (uniqueQuery.has(term)) counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  return { length: terms.length, counts };
}

/** Scope-local BM25F. Preserve input order on ties.
 * @param {string} query
 * @param {ReadonlyMap<string, Record<string, string | null>>} rows
 */
export function lexicalRank(query, rows) {
  const uniqueQuery = new Set(words(query));
  const averages = SEARCH_FIELDS.map(() => 0);
  /** @type {Map<string, number>} */
  const documentFrequencies = new Map();
  const documents = [];
  for (const [key, record] of rows) {
    const fields = SEARCH_FIELDS.map(([field, fieldWeight], i) => {
      const evidence = countEvidence(record[field] ?? null, uniqueQuery);
      averages[i] = (averages[i] ?? 0) + evidence.length;
      return { ...evidence, fieldWeight };
    });
    const seen = new Set(fields.flatMap(({ counts }) => [...counts.keys()]));
    for (const term of seen) documentFrequencies.set(term, (documentFrequencies.get(term) ?? 0) + 1);
    documents.push({ key, fields });
  }
  const n = documents.length;
  const weights = new Map(
    [...documentFrequencies].map(([term, df]) => [term, Math.log1p((n - df + 0.5) / (df + 0.5))]),
  );
  const ranked = documents.map(({ key, fields }) => {
    /** @type {Map<string, number>} */
    const combined = new Map();
    fields.forEach(({ length, counts, fieldWeight }, i) => {
      const average = (averages[i] ?? 0) / n || 1;
      const factor = fieldWeight / (0.25 + (0.75 * length) / average);
      for (const [term, count] of counts) combined.set(term, (combined.get(term) ?? 0) + count * factor);
    });
    let score = 0;
    for (const [term, weight] of combined) score += ((weights.get(term) ?? 0) * (2.2 * weight)) / (1.2 + weight);
    return { key, score };
  });
  ranked.sort((a, b) => b.score - a.score);
  return { ranked, weights };
}

/** @param {string} value @param {number} budget */
export function utf8Prefix(value, budget) {
  let used = 0;
  let chars = 0;
  for (const char of value) {
    used += Buffer.byteLength(char);
    if (used > budget) break;
    chars += char.length;
  }
  return value.slice(0, chars);
}

/** @param {string} text @param {Map<string, number>} weights @param {number} budget */
function focusWindow(text, weights, budget) {
  let anchor = null;
  let strongest = 0;
  for (const match of text.matchAll(WORDS)) {
    const weight = words(match[0]).reduce((sum, term) => sum + (weights.get(term) ?? 0), 0);
    if (weight > strongest) {
      strongest = weight;
      anchor = match;
    }
  }
  if (!anchor) return utf8Prefix(text, budget);
  const lead = text.slice(0, anchor.index);
  const leftBudget = Math.max(0, Math.min(Math.floor(budget / 3), budget - Buffer.byteLength(anchor[0])));
  const left = Array.from(utf8Prefix(Array.from(lead).reverse().join(""), leftBudget))
    .reverse()
    .join("");
  return left + utf8Prefix(text.slice(anchor.index), budget - Buffer.byteLength(left));
}

/** Select verbatim query-bearing units and restore source order.
 * @param {string} value @param {Map<string, number>} weights @param {number} budget
 */
export function focusText(value, weights, budget) {
  if (Buffer.byteLength(value) <= budget) return { text: value, clipped: false };
  if (budget <= 0) return { text: "", clipped: true };
  const units = value
    .split(/\r?\n|(?<=[.!?])\s+/u)
    .map((source, index) => {
      const text = source.trim();
      const score = [...new Set(words(text))].reduce((sum, term) => sum + (weights.get(term) ?? 0), 0);
      return { text, index, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const kept = [];
  let remaining = budget;
  for (const unit of units) {
    const separator = kept.length > 0 ? 1 : 0;
    const size = Buffer.byteLength(unit.text) + separator;
    if (size > remaining) {
      if (kept.length === 0) {
        return { text: focusWindow(unit.text, weights, remaining), clipped: true };
      }
      continue;
    }
    kept.push(unit);
    remaining -= size;
  }
  if (kept.length === 0) return { text: utf8Prefix(value, budget), clipped: true };
  kept.sort((a, b) => a.index - b.index);
  return { text: kept.map(({ text }) => text).join("\n"), clipped: true };
}

/** Keep a few lexical candidates in the same verifier as classifier survivors.
 * @param {string[]} screened @param {RankedDecision[]} ranked @param {number} width @param {number} lexicalFloor
 */
export function verificationKeys(screened, ranked, width, lexicalFloor) {
  const lexical = ranked
    .filter(({ score }) => score > 0)
    .slice(0, Math.min(width, lexicalFloor))
    .map(({ key }) => key);
  return [...new Set([...lexical, ...screened])].slice(0, width);
}
