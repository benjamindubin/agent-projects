// Read-only canonical ticket inventory shared by ticket commands and recovery.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isMap, parseDocument } from "yaml";
import { splitFrontmatter, stringValues } from "./charter.mjs";

/**
 * @typedef {{
 *   id: string,
 *   numericId: number | null,
 *   prefix: string | null,
 *   title: string | null,
 *   status: string,
 *   kind: string | null,
 *   owner: string | null,
 *   project: string,
 *   vault: string,
 *   archivedProject: boolean,
 *   sealedProject: boolean,
 *   blockedBy: string[],
 *   path: string,
 *   frontmatter: Record<string, unknown>,
 * }} TicketRecord
 */

/**
 * Parses a ticket ID such as `gar-47`, `tk-07a`, or `ex-202b` into `{ prefix, num }` with exact BigInt arithmetic.
 * @param {string} id
 * @returns {{ prefix: string, num: bigint } | null}
 */
export function parseTicketIdBigInt(id) {
  const m = /^([a-z]{2,8})-0*([0-9]+)[a-z]?$/i.exec(id.trim());
  if (!m?.[1] || !m[2]) return null;
  return { prefix: m[1].toLowerCase(), num: BigInt(m[2]) };
}

/**
 * Parses a ticket ID such as `gar-47`, `tk-07a`, or `ex-202b` into `{ prefix, numericId }`.
 * Sets `numericId` to `null` when the integer exceeds `Number.MAX_SAFE_INTEGER`.
 * @param {string} id
 * @returns {{ prefix: string, numericId: number | null } | null}
 */
export function parseTicketIdParts(id) {
  const parsed = parseTicketIdBigInt(id);
  if (!parsed) return null;
  const numericId = parsed.num <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed.num) : null;
  return { prefix: parsed.prefix, numericId };
}

/**
 * Recursively collects all regular Markdown files under `dir` strictly without following symlinks.
 * A `done/` folder is listed after its siblings, so a ticket that closes during the walk is still found.
 * @param {string} dir
 * @param {() => void} onVanished Called for a folder that moved away during the walk.
 * @returns {string[]}
 */
function collectMarkdownFiles(dir, onVanished) {
  const rootSt = lstatSync(dir, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];
  /** @returns {string[]} */
  const walk = (/** @type {string} */ cur) => {
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
      onVanished();
      return [];
    }
    /** @type {Map<string, string[]>} */
    const found = new Map();
    const doneLast = [...entries].sort((a, b) => Number(a.name === "done") - Number(b.name === "done"));
    for (const ent of doneLast) {
      if (ent.name.startsWith(".") || ent.isSymbolicLink()) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) found.set(ent.name, walk(full));
      else if (ent.isFile() && ent.name.endsWith(".md")) found.set(ent.name, [full]);
    }
    return entries.flatMap((ent) => found.get(ent.name) ?? []);
  };
  return walk(dir);
}

/**
 * @typedef {{
 *   path: string,
 *   project: string,
 *   vault: string,
 *   id: string | null,
 *   numericId: number | null,
 *   prefix: string | null,
 *   reason: "unclosed" | "not_mapping" | "parse_error",
 *   detail: string | null,
 * }} MalformedTicketFile
 */

/**
 * Extracts a ticket ID prefix from a Markdown filename stem, or returns null.
 * @param {string} filePath
 * @returns {string | null}
 */
function ticketIdFromFileName(filePath) {
  const stem = basename(filePath, ".md");
  const m = /^([a-z]{2,8}-[0-9]+[a-z]?)(?:-|$)/i.exec(stem);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/**
 * Extracts the first nonempty `#`-style heading with no leading spaces, outside unindented fenced code blocks.
 * Requiring column 0 for both headings and fences guarantees indented list items, blockquotes, and nested
 * code fences can neither produce a title nor hide a later top-level heading.
 * @param {string} body
 * @returns {string | null}
 */
function extractFirstHeading(body) {
  /** @type {string | null} */
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of body.split(/\r?\n/)) {
    if (fenceChar) {
      const close = fenceChar === "`" ? /^(`{3,})[ \t]*$/.exec(line) : /^(~{3,})[ \t]*$/.exec(line);
      if (close?.[1] && close[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (open?.[1]) {
      const ch = open[1][0] ?? null;
      const info = open[2] ?? "";
      if (ch && (ch === "~" || !info.includes("`"))) {
        fenceChar = ch;
        fenceLen = open[1].length;
        continue;
      }
    }
    const heading = /^#{1,6}[ \t]+(.+)$/.exec(line);
    if (heading?.[1]) {
      const rawText = heading[1].trim();
      const text = /^#+$/.test(rawText) ? "" : rawText.replace(/[ \t]+#+$/, "").trim();
      if (text) return text;
    }
  }
  return null;
}

/**
 * Drops a redundant leading `<id>:` or `<id> — ` / `<id> - ` prefix from a fallback heading
 * when non-empty title text remains.
 * @param {string} heading
 * @param {string} id
 * @returns {string}
 */
function stripLeadingTicketId(heading, id) {
  if (!heading.toLowerCase().startsWith(id.toLowerCase())) return heading;
  const rest = heading.slice(id.length);
  const sep = /^(?:[ \t]*:[ \t]*|[ \t]+[\u2014\u2013-][ \t]+)/.exec(rest);
  if (!sep) return heading;
  const stripped = rest.slice(sep[0].length).trim();
  return stripped || heading;
}

/**
 * Parses a single Markdown file under `tickets/`.
 * Files without YAML frontmatter are ignored (`{ kind: "ignored" }`).
 * Files with broken or non-mapping YAML frontmatter return `{ kind: "malformed", malformed }`
 * so `project check` reports them and `project ticket new` never silently reuses their filename ID.
 * @param {import("./charter.mjs").ProjectRecord} project
 * @param {string} filePath
 * @returns {{ kind: "ignored" } | { kind: "vanished" } | { kind: "malformed", malformed: MalformedTicketFile } | { kind: "ticket", ticket: TicketRecord }}
 */
function inspectTicketFile(project, filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
    return { kind: "vanished" };
  }
  const split = splitFrontmatter(raw);

  const makeMalformed = (
    /** @type {"unclosed" | "not_mapping" | "parse_error"} */ reason,
    /** @type {string | null} */ detail = null,
  ) => {
    const stemId = ticketIdFromFileName(filePath);
    const parts = stemId ? parseTicketIdParts(stemId) : null;
    return {
      kind: /** @type {const} */ ("malformed"),
      malformed: {
        path: filePath,
        project: project.slug,
        vault: project.vault,
        id: stemId,
        numericId: parts?.numericId ?? null,
        prefix: parts?.prefix ?? null,
        reason,
        detail,
      },
    };
  };

  if (!split) {
    if (/^---(?:\r?\n|$)/.test(raw)) return makeMalformed("unclosed");
    return { kind: "ignored" };
  }
  if (!split.yamlText.trim()) {
    return makeMalformed("unclosed");
  }

  /** @type {Record<string, unknown>} */
  let fm;
  try {
    const doc = parseDocument(split.yamlText);
    if (doc.errors.length > 0) {
      return makeMalformed("parse_error", doc.errors[0]?.message ?? null);
    }
    if (!isMap(doc.contents)) {
      return makeMalformed("not_mapping");
    }
    const js = doc.toJS();
    if (!js || typeof js !== "object" || Array.isArray(js) || Object.getPrototypeOf(js) !== Object.prototype) {
      return makeMalformed("not_mapping");
    }
    fm = /** @type {Record<string, unknown>} */ (js);
  } catch (err) {
    return makeMalformed("parse_error", err instanceof Error ? err.message : String(err));
  }

  let id = typeof fm.id === "string" && fm.id.trim() ? fm.id.trim().toLowerCase() : null;
  if (!id) id = ticketIdFromFileName(filePath);
  if (!id) return { kind: "ignored" };

  const parts = parseTicketIdParts(id);
  const status = typeof fm.status === "string" && fm.status.trim() ? fm.status.trim().toLowerCase() : "open";
  const owner =
    (typeof fm.owner === "string" && fm.owner.trim() ? fm.owner.trim() : null) ??
    (typeof fm.claimed_by === "string" && fm.claimed_by.trim() ? fm.claimed_by.trim() : null);
  const explicitTitle = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : null;
  const fallbackHeading = explicitTitle ? null : extractFirstHeading(split.body);
  const title = explicitTitle ?? (fallbackHeading ? stripLeadingTicketId(fallbackHeading, id) : null);
  const kind = typeof fm.kind === "string" && fm.kind.trim() ? fm.kind.trim() : null;
  const blockedBy = stringValues(fm.blocked_by).map((x) => x.toLowerCase());

  return {
    kind: "ticket",
    ticket: {
      id,
      numericId: parts?.numericId ?? null,
      prefix: parts?.prefix ?? null,
      title,
      status,
      kind,
      owner,
      project: project.slug,
      vault: project.vault,
      archivedProject: project.archived,
      sealedProject: project.sealed,
      blockedBy,
      path: filePath,
      frontmatter: fm,
    },
  };
}

/**
 * Scans all ticket files across a list of projects (read-only), returning valid tickets and malformed frontmatter files.
 * @param {import("./charter.mjs").ProjectRecord[]} projects
 * `vanished` says a file or folder moved away while it was being read.
 * @returns {{ tickets: TicketRecord[], malformed: MalformedTicketFile[], vanished: boolean }}
 */
export function scanTicketInventoryForProjects(projects) {
  /** @type {TicketRecord[]} */
  const tickets = [];
  /** @type {MalformedTicketFile[]} */
  const malformed = [];
  let vanished = false;
  const onVanished = () => {
    vanished = true;
  };
  for (const proj of projects) {
    const tDir = join(proj.dir, "tickets");
    for (const file of collectMarkdownFiles(tDir, onVanished)) {
      const inspected = inspectTicketFile(proj, file);
      if (inspected.kind === "ticket") tickets.push(inspected.ticket);
      else if (inspected.kind === "malformed") malformed.push(inspected.malformed);
      else if (inspected.kind === "vanished") onVanished();
    }
  }
  return { tickets, malformed, vanished };
}

/**
 * Scans all valid tickets across a list of projects (read-only).
 * @param {import("./charter.mjs").ProjectRecord[]} projects
 * @returns {TicketRecord[]}
 */
export function scanTicketsForProjects(projects) {
  return scanTicketInventoryForProjects(projects).tickets;
}
