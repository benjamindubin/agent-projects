// Multi-format decision record parser, uniform verbatim-answer extraction, canonical identifier extractor,
// and external parser-configuration hashing. Built-in defaults stay generic and stranger-clean.

import { parse as parseYaml } from "yaml";
import { splitFrontmatter } from "./charter.mjs";
import { dayOfDecision, parseValidatedInstant } from "./decision-day.mjs";
import { normalizeDecisionParserConfig } from "./decision-parser-config.mjs";
import { payloadDigest } from "./io.mjs";

const DECISION_ID_RE = /\bdec-[0-9a-f]{12}\b/g;
export const EXACT_DECISION_ID_RE = /^dec-[0-9a-f]{12}$/;
export const IDENTIFIER_TOKEN_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+(?![A-Za-z0-9_-])/g;
const DECISION_PARSER_VERSION = 10;

/**
 * @typedef {import("./decision-parser-config.mjs").DecisionParserConfig} DecisionParserConfig
 *
 * @typedef {{
 *   vault: string,
 *   projectSlug: string,
 *   archived: boolean,
 *   filename: string,
 * }} DecisionLocationMeta
 *
 * @typedef {{
 *   decisionId: string | null,
 *   frontmatterProject: string | null,
 *   vault: string,
 *   projectSlug: string,
 *   archived: boolean,
 *   date: string | null,
 *   answeredAt: string | null,
 *   title: string,
 *   workIds: string[],
 *   affects: string[],
 *   amends: string[],
 *   supersedes: string[],
 *   supersededBy: string[],
 *   questionText: string,
 *   ownerWords: string | null,
 *   ownerNote: string | null,
 *   interpretations: string[],
 *   interpretationText: string,
 *   unstructuredBody: string,
 *   bodyCitations: string[],
 *   metadataTokens: string,
 *   parseWarning: string | null,
 * }} ParsedDecisionRecord
 */

/**
 * Normalizes a heading title for case- and whitespace-insensitive matching.
 * @param {string} text
 * @returns {string}
 */
function normalizeHeading(text) {
  return text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase();
}

/**
 * Computes a deterministic SHA-256 hash of effective `decisionParser` settings for SQLite cache invalidation.
 * @param {DecisionParserConfig} config
 * @returns {string}
 */
export function decisionParserConfigHash(config) {
  return payloadDigest({
    parserVersion: DECISION_PARSER_VERSION,
    ownerAnswerHeadings: [...config.ownerAnswerHeadings].map(normalizeHeading).sort(),
    questionHeadings: [...config.questionHeadings].map(normalizeHeading).sort(),
    interpretationHeadings: [...config.interpretationHeadings].map(normalizeHeading).sort(),
  });
}

/**
 * Extracts normalized structured/hyphenated identifier tokens (`pi-foo`, `tk-12`, `dec-...`) identically
 * at index time and query time, stripping surrounding punctuation cleanly.
 * @param {string | null | undefined} text
 * @returns {string[]}
 */
export function extractCanonicalIdentifiers(text) {
  if (!text) return [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const m of normalizeSearchProse(text).matchAll(IDENTIFIER_TOKEN_RE)) {
    if (m[0]) seen.add(m[0].toLowerCase());
  }
  return [...seen];
}

/**
 * Normalizes search text without changing the stored or displayed record.
 * @param {string} text
 */
export function normalizeSearchProse(text) {
  return text.normalize("NFC");
}

const CHARACTERS = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * Returns the start of `text`, at most `max` long, cut between whole characters so an emoji stays in one piece.
 * @param {string} text
 * @param {number} max
 */
function cutBetweenCharacters(text, max) {
  return text.slice(0, CHARACTERS.segment(text).containing(max)?.index ?? max);
}

/**
 * Clips `ownerWords` strictly to `maxChars` characters, or returns `null` when `ownerWords` is absent.
 * @param {string | null} ownerWords
 * @param {number} maxChars
 * @returns {string | null}
 */
export function clipOwnerAnswerSnippet(ownerWords, maxChars) {
  if (ownerWords === null) return null;
  const compact = ownerWords.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  if (compact.length <= maxChars) return compact;
  if (maxChars <= 3) return cutBetweenCharacters(compact, maxChars);
  return `${cutBetweenCharacters(compact, maxChars - 3).trimEnd()}...`;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function stringList(value) {
  if (typeof value === "string") {
    const t = value.trim();
    return t ? [t] : [];
  }
  if (typeof value === "number") return [String(value)];
  if (Array.isArray(value)) {
    return value
      .filter((v) => typeof v === "string" || typeof v === "number")
      .map((v) => String(v).trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Returns the `YYYY-MM-DD` date at the start of `text`, or `null` when there is none in the calendar.
 * @param {string} text
 * @returns {string | null}
 */
function leadingCalendarDate(text) {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(text)?.[0];
  if (!date) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  // JavaScript moves a day such as February 30 into the next month.
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date) ? date : null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeIsoDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return typeof value === "string" ? leadingCalendarDate(value.trim()) : null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeTimestamp(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t || null;
}

/**
 * @param {string} filename
 * @returns {string | null}
 */
function extractIdFromFilename(filename) {
  const m = /(?<![a-z0-9])(dec-[0-9a-f]{12})(?![a-z0-9])/.exec(filename.toLowerCase());
  return m?.[1] ?? null;
}

/**
 * @param {string} filename
 * @returns {string | null}
 */
function extractDateFromFilename(filename) {
  return /^\d{4}-\d{2}-\d{2}-/.test(filename) ? leadingCalendarDate(filename) : null;
}

/**
 * @param {string[]} values
 * @returns {string[]}
 */
function extractDecisionIds(values) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const val of values) {
    for (const m of val.toLowerCase().matchAll(DECISION_ID_RE)) {
      if (m[0]) out.add(m[0]);
    }
  }
  return [...out];
}

const NON_VERBATIM_QUALIFIER_RE =
  /\b(?:paraphras\w*|summar\w*|non-?verbatim|not\s+verbatim|agent-(?:written|authored|drafted|generated|composed)|(?:written|authored|drafted|generated|composed)\s+by\s+(?:an?\s+|the\s+)?agent|not\s+(?:the\s+)?owner(?:'s)?\s+words|interpret\w*|restated|edited|redacted|unverified)\b/i;

/**
 * Checks whether a heading matches any configured normalized heading alias.
 * @param {string} headingText
 * @param {Set<string>} targetSet
 * @returns {boolean}
 */
function matchesHeading(headingText, targetSet) {
  const norm = normalizeHeading(headingText);
  if (targetSet.has(norm)) return true;
  // Also match headings with trailing parenthetical clarifications (e.g. "Interpretation (agent-written...)").
  const base = norm.replace(/\s*\([^)]*\)\s*$/, "").trim();
  return base.length > 0 && targetSet.has(base);
}

/**
 * Checks whether a heading matches a recognized verbatim owner-answer heading, rejecting trailing
 * parentheticals that explicitly mark the section as non-verbatim before falling back to the base heading.
 * @param {string} headingText
 * @param {Set<string>} ownerHeadingSet
 * @returns {boolean}
 */
function matchesOwnerHeading(headingText, ownerHeadingSet) {
  const norm = normalizeHeading(headingText);
  if (ownerHeadingSet.has(norm)) return true;
  const parenMatch = /\(([^)]*)\)\s*$/.exec(norm);
  if (parenMatch?.[1] && NON_VERBATIM_QUALIFIER_RE.test(parenMatch[1])) {
    return false;
  }
  const base = norm.replace(/\s*\([^)]*\)\s*$/, "").trim();
  return base.length > 0 && ownerHeadingSet.has(base);
}

/**
 * Updates fenced code block tracking state (backtick or tilde fences with 0-3 leading spaces).
 * @param {string} line
 * @param {{ char: string, len: number } | null} fence
 * @returns {{ char: string, len: number } | null}
 */
function updateFenceState(line, fence) {
  if (!fence) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open?.[1]) {
      const ch = open[1][0] ?? "`";
      // Backtick info strings may not contain backticks (CommonMark).
      if (ch === "`" && line.slice(open[0].length).includes("`")) {
        return null;
      }
      return { char: ch, len: open[1].length };
    }
    return null;
  }
  const closeRe = fence.char === "`" ? /^ {0,3}(`{3,})\s*$/ : /^ {0,3}(~{3,})\s*$/;
  const close = closeRe.exec(line);
  if (close?.[1] && close[1].length >= fence.len) {
    return null;
  }
  return fence;
}

/**
 * Splits a Markdown body into top-level title, preamble lines, and ordered sections (`## ...` to `###### ...`).
 * Ignores headings inside fenced code blocks and keeps two-space `Note:` continuations strictly inside
 * recognized owner-answer sections.
 * @param {string} body
 * @param {Set<string>} ownerHeadingSet
 */
function splitMarkdownSections(body, ownerHeadingSet) {
  const lines = body.split(/\r?\n/);
  /** @type {string | null} */
  let h1Title = null;
  /** @type {string[]} */
  const preambleLines = [];
  /** @type {{ heading: string, level: number, lines: string[] }[]} */
  const sections = [];
  /** @type {{ heading: string, level: number, lines: string[] } | null} */
  let current = null;
  /** @type {{ char: string, len: number } | null} */
  let fence = null;
  let inNoteContinuation = false;

  for (const line of lines) {
    if (inNoteContinuation) {
      if (line.startsWith("  ")) {
        if (current) {
          current.lines.push(line);
        } else {
          preambleLines.push(line);
        }
        continue;
      }
      inNoteContinuation = false;
    }

    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;

    if (!inFence) {
      if (/^Note:/i.test(line) && current !== null && matchesOwnerHeading(current.heading, ownerHeadingSet)) {
        inNoteContinuation = true;
      } else {
        const headingMatch = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(line);
        if (headingMatch?.[1] && headingMatch[2]) {
          const level = headingMatch[1].length;
          const text = headingMatch[2].trim();
          if (level === 1 && h1Title === null && sections.length === 0) {
            h1Title = text;
            continue;
          }
          current = { heading: text, level, lines: [] };
          sections.push(current);
          continue;
        }
      }
    }
    if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  return { h1Title, preambleLines, sections };
}

/**
 * Puts each deeper section under a question or interpretation back into that section, with its heading line. A deeper
 * heading that the parser recognizes stays a section of its own, and so does text below an owner answer, because only
 * the quote there is the owner's.
 * @template {{ heading: string, level: number, lines: string[] }} S
 * @param {S[]} sections
 * @param {(heading: string) => "owner" | "question" | "interpretation" | null} kindOf
 * @returns {(S & { kind: ReturnType<typeof kindOf> })[]}
 */
function foldDeeperSections(sections, kindOf) {
  /** @type {(S & { kind: ReturnType<typeof kindOf> })[]} */
  const folded = [];
  /** @type {typeof folded} */
  const parents = [];
  for (const section of sections) {
    while ((parents.at(-1)?.level ?? 0) >= section.level) parents.pop();
    const parent = parents.at(-1);
    const kind = kindOf(section.heading);
    if (kind === null && (parent?.kind === "question" || parent?.kind === "interpretation")) {
      parent.lines.push(`${"#".repeat(section.level)} ${section.heading}`, ...section.lines);
      continue;
    }
    const own = { ...section, kind };
    folded.push(own);
    parents.push(own);
  }
  return folded;
}

/**
 * Extracts verbatim owner blockquote lines under a recognized verbatim-owner heading,
 * stopping strictly at the earliest of: next heading (already split), inline `- **Settled:**`,
 * or `Note:` line (keeping `Note:` and any two-space continuation lines in `ownerNote`, never `ownerWords`).
 * Strips only the CommonMark blockquote prefix (`^ {0,3}> ?`) so verbatim payload whitespace is preserved.
 * @param {string[]} lines
 * @returns {{ ownerWords: string | null, ownerNote: string | null, inlineSettled: string | null }}
 */
function extractOwnerAnswerSection(lines) {
  /** @type {string[]} */
  const quoteLines = [];
  /** @type {string[]} */
  const noteLines = [];
  let inNote = false;
  /** @type {string | null} */
  let inlineSettled = null;
  let stopped = false;
  /** @type {{ char: string, len: number } | null} */
  let fence = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (inNote) {
      if (line.startsWith("  ")) {
        noteLines.push(line.slice(2));
        continue;
      }
      inNote = false;
    }

    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;

    if (!inFence) {
      if (/^ {0,3}#{1,6}\s+/.test(line)) {
        stopped = true;
        break;
      }

      const settledMatch = /^-\s+\*\*Settled:\*\*\s*(.*)$/i.exec(trimmed);
      if (settledMatch) {
        stopped = true;
        const settledText = (settledMatch[1] ?? "").trim();
        if (settledText) inlineSettled = settledText;
        continue;
      }

      const noteMatch = /^Note:\s*(.*)$/i.exec(line);
      if (noteMatch) {
        stopped = true;
        inNote = true;
        const firstLine = (noteMatch[1] ?? "").trimEnd();
        noteLines.push(firstLine);
        continue;
      }
    }

    if (stopped) {
      continue;
    }

    if (!inFence && /^ {0,3}>/.test(line)) {
      quoteLines.push(line.replace(/^ {0,3}> ?/, ""));
    } else if (!inFence && trimmed === "" && quoteLines.length > 0) {
      // Preserve blank line between quote paragraphs only if another quote line follows before any stop.
      const nextNonEmpty = lines.slice(i + 1).find((l) => l.trim().length > 0);
      if (
        nextNonEmpty &&
        /^ {0,3}>/.test(nextNonEmpty) &&
        !/^Note:/i.test(nextNonEmpty) &&
        !/^-\s+\*\*Settled:\*\*/i.test(nextNonEmpty.trim())
      ) {
        quoteLines.push("");
      }
    }
  }

  // Strip only trailing separator blank lines we did not collect from a `>` line (quoteLines itself preserves verbatim whitespace).
  const hasPayload = quoteLines.some((l) => l.length > 0);
  const ownerWords = hasPayload ? quoteLines.join("\n") : null;

  let ownerNote = null;
  if (noteLines.length > 0) {
    const joinedNote = noteLines.join("\n").trim();
    if (joinedNote && joinedNote.toLowerCase() !== "none") {
      ownerNote = joinedNote;
    }
  }

  return {
    ownerWords,
    ownerNote,
    inlineSettled,
  };
}

/**
 * Parses a decision Markdown file across all four historical formats using merged `decisionParser` rules.
 * Directory placement (`meta.vault`, `meta.projectSlug`, `meta.archived`) is always canonical.
 * @param {string} rawMarkdown
 * @param {DecisionLocationMeta} meta
 * @param {DecisionParserConfig} [parserConfig]
 * @returns {ParsedDecisionRecord}
 */
export function parseDecisionRecord(rawMarkdown, meta, parserConfig = normalizeDecisionParserConfig()) {
  // Some editors start a file with a byte order mark. It is not part of the text.
  const markdown = rawMarkdown.replace(/^\uFEFF/, "");
  const split = splitFrontmatter(markdown);
  /** @type {Record<string, unknown> | null} */
  let fm = null;
  let yamlInvalid = false;
  /** @type {string | null} */
  let yamlErrorReason = null;

  if (split) {
    try {
      const parsed = parseYaml(split.yamlText, { logLevel: "error" });
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        fm = /** @type {Record<string, unknown>} */ (parsed);
      } else {
        yamlInvalid = true;
        yamlErrorReason = "frontmatter is not a YAML mapping";
      }
    } catch (err) {
      yamlInvalid = true;
      yamlErrorReason = `invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else if (/^---(\r?\n|$)/.test(markdown)) {
    yamlInvalid = true;
    yamlErrorReason = "unclosed YAML frontmatter";
  }

  const ownerHeadingSet = new Set(parserConfig.ownerAnswerHeadings.map(normalizeHeading));
  const questionHeadingSet = new Set(parserConfig.questionHeadings.map(normalizeHeading));
  const interpretationHeadingSet = new Set(parserConfig.interpretationHeadings.map(normalizeHeading));

  const body = split && !yamlInvalid ? split.body : markdown;
  const { h1Title, preambleLines, sections } = splitMarkdownSections(body, ownerHeadingSet);

  // Extract leading bullet metadata for plain Markdown records (Format 4).
  /** @type {string | null} */
  let bulletDate = null;
  for (const line of preambleLines) {
    const dm = /^-\s+\*\*Date:\*\*\s*(.+)$/i.exec(line.trim());
    if (dm?.[1]) {
      bulletDate = normalizeIsoDate(dm[1]);
    }
  }

  const fmDecisionIdRaw = fm && typeof fm.decision_id === "string" ? fm.decision_id.trim().toLowerCase() : null;
  const decisionId =
    fmDecisionIdRaw && EXACT_DECISION_ID_RE.test(fmDecisionIdRaw)
      ? fmDecisionIdRaw
      : extractIdFromFilename(meta.filename);
  const frontmatterProject = fm && typeof fm.project === "string" && fm.project.trim() ? fm.project.trim() : null;

  // The first of the two that is an exact time counts. Without one, the record keeps what it says.
  const times = fm ? [normalizeTimestamp(fm.answered_at), normalizeTimestamp(fm.settled_at)] : [];
  const answeredAt = times.find((time) => parseValidatedInstant(time) !== null) ?? times[0] ?? times[1] ?? null;

  const written = (fm ? normalizeIsoDate(fm.date) : null) ?? bulletDate;
  const date =
    dayOfDecision(written, answeredAt) ??
    (fm ? normalizeIsoDate(fm.answered_at) : null) ??
    (fm ? normalizeIsoDate(fm.settled_at) : null) ??
    extractDateFromFilename(meta.filename);

  const fmTitle = fm && typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : null;
  const title = h1Title ?? fmTitle ?? meta.filename.replace(/\.md$/i, "");

  const workIds = fm ? [...new Set([...stringList(fm.work), ...stringList(fm.work_id)])] : [];
  const affects = fm ? stringList(fm.affects) : [];
  const amends = fm ? extractDecisionIds(stringList(fm.amends)) : [];
  const supersedes = fm ? extractDecisionIds(stringList(fm.supersedes)) : [];
  const supersededBy = fm ? extractDecisionIds(stringList(fm.superseded_by)) : [];

  // Extract prose body citations strictly from Markdown body (never YAML frontmatter, even when malformed), excluding own ID.
  /** @type {Set<string>} */
  const bodyCitationSet = new Set();
  const citationBody = yamlInvalid ? (split ? split.body : "") : body;
  for (const m of citationBody.toLowerCase().matchAll(DECISION_ID_RE)) {
    const cited = m[0];
    if (cited && cited !== decisionId) {
      bodyCitationSet.add(cited);
    }
  }
  const bodyCitations = [...bodyCitationSet].sort();

  const metadataTokens = [
    decisionId ?? "",
    meta.vault,
    meta.projectSlug,
    ...workIds,
    ...affects,
    ...amends,
    ...supersedes,
    ...supersededBy,
  ]
    .filter(Boolean)
    .join(" ");

  if (yamlInvalid) {
    return {
      decisionId,
      frontmatterProject,
      vault: meta.vault,
      projectSlug: meta.projectSlug,
      archived: meta.archived,
      date,
      answeredAt,
      title,
      workIds,
      affects,
      amends,
      supersedes,
      supersededBy,
      questionText: "",
      ownerWords: null,
      ownerNote: null,
      interpretations: [],
      interpretationText: "",
      unstructuredBody: body.trim(),
      bodyCitations,
      metadataTokens,
      parseWarning: yamlErrorReason ?? "invalid YAML frontmatter",
    };
  }

  /** @type {string[]} */
  const questionParts = [];
  /** @type {string[]} */
  const ownerWordsParts = [];
  // A record can quote the whole message and, in a section of its own, the part that decides. That part comes first,
  // so that an excerpt shows it.
  const decisiveHeadings = new Set([normalizeHeading("This decision's words")]);
  /** @type {string[]} */
  const decisiveParts = [];
  /** @type {string[]} */
  const ownerNoteParts = [];
  let foundOwnerHeading = false;
  /** @type {string[]} */
  const interpretations = [];
  /** @type {string[]} */
  const unrecognizedParts = [];

  const kindOf = (/** @type {string} */ heading) => {
    if (matchesOwnerHeading(heading, ownerHeadingSet)) return "owner";
    if (matchesHeading(heading, questionHeadingSet)) return "question";
    return matchesHeading(heading, interpretationHeadingSet) ? "interpretation" : null;
  };
  for (const sec of foldDeeperSections(sections, kindOf)) {
    if (sec.kind === "owner") {
      foundOwnerHeading = true;
      const extracted = extractOwnerAnswerSection(sec.lines);
      if (extracted.ownerWords !== null) {
        (matchesOwnerHeading(sec.heading, decisiveHeadings) ? decisiveParts : ownerWordsParts).push(
          extracted.ownerWords,
        );
      }
      if (extracted.ownerNote !== null) {
        ownerNoteParts.push(extracted.ownerNote);
      }
      if (extracted.inlineSettled) {
        interpretations.push(extracted.inlineSettled);
      }
      continue;
    }
    if (sec.kind === "question") {
      const q = sec.lines.join("\n").trim();
      if (q) questionParts.push(q);
      continue;
    }
    if (sec.kind === "interpretation") {
      const interp = sec.lines.join("\n").trim();
      if (interp) interpretations.push(interp);
      continue;
    }
    const extraBody = sec.lines.join("\n").trim();
    const extraChunk = extraBody ? `${sec.heading.trim()}\n${extraBody}` : sec.heading.trim();
    if (extraChunk) unrecognizedParts.push(extraChunk);
  }

  /** @type {string | null} */
  let ownerWords = [...decisiveParts, ...ownerWordsParts].join("\n\n") || null;
  const ownerNote = ownerNoteParts.length > 0 ? ownerNoteParts.join("\n\n") : null;
  let parseWarning = null;
  let unstructuredBody = "";
  if (!foundOwnerHeading || ownerWords === null) {
    ownerWords = null;
    parseWarning = !foundOwnerHeading
      ? "no recognized verbatim owner answer heading"
      : "recognized owner answer heading contained no blockquote lines";
    unstructuredBody = body.trim();
  } else if (unrecognizedParts.length > 0) {
    unstructuredBody = unrecognizedParts.join("\n\n");
  }

  return {
    decisionId,
    frontmatterProject,
    vault: meta.vault,
    projectSlug: meta.projectSlug,
    archived: meta.archived,
    date,
    answeredAt,
    title,
    workIds,
    affects,
    amends,
    supersedes,
    supersededBy,
    questionText: questionParts.join("\n\n"),
    ownerWords,
    ownerNote,
    interpretations,
    interpretationText: interpretations.join("\n\n"),
    unstructuredBody,
    bodyCitations,
    metadataTokens,
    parseWarning,
  };
}
