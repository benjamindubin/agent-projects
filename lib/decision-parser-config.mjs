// The `decisionParser` settings and their defaults. Setup reads the settings before the packages are there, so this file needs none.

/**
 * @typedef {{
 *   ownerAnswerHeadings: string[],
 *   questionHeadings: string[],
 *   interpretationHeadings: string[],
 * }} DecisionParserConfig
 *
 * @typedef {{
 *   ownerAnswerHeadings?: string[],
 *   questionHeadings?: string[],
 *   interpretationHeadings?: string[],
 * }} DecisionParserInput
 */

/**
 * docs/settings.md lists these names for the reader. Change both together.
 * @type {Readonly<DecisionParserConfig>}
 */
const DEFAULT_DECISION_PARSER_CONFIG = Object.freeze({
  ownerAnswerHeadings: [
    "Owner's answer (verbatim, captured)",
    "Owner's answer",
    "Owner's words",
    "Owner's words, verbatim",
    "Owner's words (verbatim)",
    "This decision's words (verbatim)",
    "The owner's words",
    "Owner's decision",
    "Answer (verbatim)",
    "Decision (verbatim)",
  ],
  questionHeadings: ["Question", "Context"],
  interpretationHeadings: [
    "Interpretation (agent-written, not the owner's words)",
    "Interpretation, written by the agent",
    "Interpretation",
    "Settled",
    "What this settles",
    "What it changes",
    "Action",
  ],
});

/**
 * Merges unique trimmed non-empty strings from defaults and optional overrides.
 * @param {readonly string[]} base
 * @param {unknown} extra
 * @returns {string[]}
 */
function mergeUniqueStrings(base, extra) {
  /** @type {Map<string, string>} */
  const seen = new Map();
  for (const item of base) {
    const trimmed = item.trim();
    if (trimmed) seen.set(trimmed.toLowerCase(), trimmed);
  }
  if (Array.isArray(extra)) {
    for (const item of extra) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed.toLowerCase())) {
        seen.set(trimmed.toLowerCase(), trimmed);
      }
    }
  }
  return [...seen.values()];
}

/**
 * Normalizes merged built-in and external XDG `decisionParser` configuration.
 * @param {DecisionParserInput | null} [override]
 * @returns {DecisionParserConfig}
 */
export function normalizeDecisionParserConfig(override = null) {
  const input = override && typeof override === "object" ? override : {};
  return {
    ownerAnswerHeadings: mergeUniqueStrings(
      DEFAULT_DECISION_PARSER_CONFIG.ownerAnswerHeadings,
      input.ownerAnswerHeadings,
    ),
    questionHeadings: mergeUniqueStrings(DEFAULT_DECISION_PARSER_CONFIG.questionHeadings, input.questionHeadings),
    interpretationHeadings: mergeUniqueStrings(
      DEFAULT_DECISION_PARSER_CONFIG.interpretationHeadings,
      input.interpretationHeadings,
    ),
  };
}
