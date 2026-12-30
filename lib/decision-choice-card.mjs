import { focusText } from "./decision-ranking.mjs";

/** @param {unknown} value */
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
/** @param {string} value */
const stringCost = (value) => bytes(value) - bytes("");
const explicitOption = /^\s*(?:[-*]\s+)?(?:\*{0,2}Option\s+([a-z\d]+)\*{0,2}\s*[:.)-]|\(?([A-D])\s*[.)])\s+\S/iu;
const headingOptions =
  /^\s*(?:#{1,6}\s+)?(?:\*{1,2})?(?:options|choices|alternatives)(?:\*{1,2})?\s*:?\s*(?:\*{1,2})?\s*$/iu;
const listItem = /^\s*(?:[-*]\s+|\d+[.)]\s+)\S/u;

/** @param {string} question */
function optionsIn(question) {
  const lines = question.split(/\r?\n/u);
  const start = lines.findIndex((line) => headingOptions.test(line));
  if (start >= 0) {
    const options = [];
    for (const line of lines.slice(start + 1)) {
      if (!line.trim()) {
        if (!options.length) continue;
        else break;
      }
      if (!listItem.test(line) && !explicitOption.test(line)) break;
      options.push(line);
    }
    if (options.length >= 2) return options;
  }
  for (const [i, line] of lines.entries()) {
    const first = explicitOption.exec(line);
    const label = (first?.[1] ?? first?.[2])?.toLowerCase();
    if (label !== "a" && label !== "1") continue;
    const list = [line];
    const beginning = label.charCodeAt(0);
    for (const next of lines.slice(i + 1)) {
      const match = explicitOption.exec(next);
      if ((match?.[1] ?? match?.[2])?.toLowerCase() !== String.fromCharCode(beginning + list.length)) break;
      list.push(next);
    }
    if (list.length >= 2) return list;
  }
  return [];
}

/** @param {string} text @param {Map<string, number>} weights @param {number} allowance */
function fitText(text, weights, allowance) {
  if (stringCost(text) <= allowance) return text;
  let size = allowance;
  while (size > 0) {
    const selected = focusText(text, weights, size).text;
    const used = stringCost(selected);
    if (used <= allowance) return selected;
    size -= Math.max(1, used - allowance);
  }
  return "";
}

/** Render only source fields. Put primary evidence ahead of options and interpretation.
 * @param {import('./decision-semantic.mjs').DecisionEvidence} row
 * @param {Map<string, number>} weights
 * @param {number} budget
 */
export function structuredChoiceCard(row, weights, budget) {
  const question = row?.question_text ?? "";
  const owner = row?.owner_words ?? null;
  const legacy = owner === null ? (row?.unstructured_body ?? "") : null;
  /** @type {{project: string, date: string | null, title: string, questionText: string, options: string[], ownerWords: string | null, originalText: string | null, interpretationText: string}} */
  const card = {
    project: row?.project_slug ?? "",
    date: row?.date ?? null,
    title: "",
    questionText: "",
    options: [],
    ownerWords: owner === null ? null : "",
    originalText: legacy === null ? null : "",
    interpretationText: "",
  };
  let remaining = budget - bytes(card);
  if (remaining < 0) return null;
  /** @type {['title' | 'questionText' | 'ownerWords' | 'originalText', string, number][]} */
  let pending = [
    ["title", row?.title ?? "", 2],
    ["questionText", question, 4],
    [owner === null ? "originalText" : "ownerWords", owner ?? legacy ?? "", 6],
  ];
  pending = pending.filter(([, text]) => text);
  while (pending.length) {
    let totalWeight = pending.reduce((sum, parts) => sum + parts[2], 0);
    const whole = pending.filter(([, text, weight]) => stringCost(text) * totalWeight <= remaining * weight);
    if (whole.length) {
      for (const [key, text] of whole) {
        card[key] = text;
        remaining -= stringCost(text);
      }
      pending = pending.filter((entry) => !whole.includes(entry));
      continue;
    }
    for (const [key, text, weight] of pending) {
      card[key] = fitText(text, weights, Math.floor((remaining * weight) / totalWeight));
      remaining -= stringCost(card[key]);
      totalWeight -= weight;
    }
    break;
  }
  const options = optionsIn(question);
  if (bytes(options) - bytes([]) <= remaining) {
    card.options = options;
    remaining -= bytes(options) - bytes([]);
  }
  card.interpretationText = fitText(row?.interpretation_text ?? "", weights, remaining);
  return card;
}
