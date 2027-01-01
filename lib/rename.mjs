// Atomic canonical project rename with durable intent recovery, alias preservation,
// state re-rooting (decision and review pins and run index), related_projects updates, and active relative Markdown
// link rewriting.
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import {
  assertOutsideSeal,
  findProject,
  hasSealMarker,
  listCanonicalProjects,
  patchYamlFrontmatter,
  readProjectDir,
  splitFrontmatter,
} from "./charter.mjs";
import { FILED_KINDS, movePinsWithProject, rerootStoredPath } from "./filed-kinds.mjs";
import {
  assertOwnedPath,
  assertRealPathInside,
  commitTime,
  fsyncDir,
  fsyncDirAncestors,
  fsyncFile,
  nowIsoUtc,
  readJsonl,
  sha256,
  sha256File,
  statIdentity,
  writeFileAtomic,
} from "./io.mjs";
import { indexLockName, withLock } from "./lock.mjs";
import { errorFromKey } from "./messages.mjs";
import {
  assertDirectoryIdentity,
  assertReplayProjectUnsealed,
  checkOpId,
  finishPendingDecisions,
  finishPendingProjectNew,
  listOps,
  moveMarksWithDecisions,
  mutationIdentity,
  OP_INTENT_SCHEMA,
  operationSyncRoot,
  opPayloadPath,
  readOpIntent,
  removeOpPayload,
  syncPendingOpIntent,
  writeOpIntent,
  writeOpPayload,
} from "./ops.mjs";
import { assertVaultPathCompliant, PROJECT_KEY_RE, SLUG_RE } from "./vault-guard.mjs";

const IMMUTABLE_PROJECT_SUBDIRS = new Set(["decisions", "work", "evidence"]);
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Decodes the percent codes of one path segment. A segment stays as it is when a code is broken, or when it stands
 * for a slash, which no file name holds.
 * @param {string} segment
 */
function decodeSegment(segment) {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.includes("/") ? segment : decoded;
  } catch {
    return segment;
  }
}

/**
 * Splits a Markdown link target into `{ pathPart, suffix }` where `suffix` starts at the first `?` or `#`.
 * @param {string} target
 */
function splitTargetSuffix(target) {
  const q = target.indexOf("?");
  const h = target.indexOf("#");
  let cut = -1;
  if (q >= 0 && h >= 0) cut = Math.min(q, h);
  else if (q >= 0) cut = q;
  else if (h >= 0) cut = h;
  if (cut < 0) return { pathPart: target, suffix: "" };
  return { pathPart: target.slice(0, cut), suffix: target.slice(cut) };
}

/**
 * Maps a path at or inside `srcPathReal` to the same place under `destPathReal`, and any other path to `null`.
 * @param {string} srcPathReal
 * @param {string} destPathReal
 * @returns {(path: string) => string | null}
 */
export function movedPathMapper(srcPathReal, destPathReal) {
  return (path) => {
    if (path === srcPathReal) return destPathReal;
    return path.startsWith(`${srcPathReal}${sep}`) ? join(destPathReal, relative(srcPathReal, path)) : null;
  };
}

/**
 * Rewrites one relative Markdown link target whose file sits in `fromDirReal` now and in `toDirReal` afterwards.
 * `mapPath` says where the linked path will be. Returns `null` when the link needs no change.
 * @param {string} rawTarget
 * @param {string} fromDirReal
 * @param {string} toDirReal
 * @param {(path: string) => string | null} mapPath
 * @returns {string | null}
 */
export function rewriteRelativeTarget(rawTarget, fromDirReal, toDirReal, mapPath) {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("/") || URI_SCHEME_RE.test(trimmed)) {
    return null;
  }
  const { pathPart, suffix } = splitTargetSuffix(trimmed);
  if (!pathPart) return null;
  const rawSegments = pathPart.split("/");
  const decoded = rawSegments.map(decodeSegment).join("/");
  const nextAbs = mapPath(resolve(fromDirReal, decoded));
  if (nextAbs === null || nextAbs === resolve(toDirReal, decoded)) return null;
  let nextRel = relative(toDirReal, nextAbs) || ".";

  const hadDotSlash = pathPart.startsWith("./");
  if (hadDotSlash && !nextRel.startsWith("./") && !nextRel.startsWith("../")) {
    nextRel = `./${nextRel}`;
  }
  const hadTrailingSlash = pathPart.endsWith("/");
  if (hadTrailingSlash && !nextRel.endsWith("/")) {
    nextRel = `${nextRel}/`;
  }

  // A link with percent codes keeps using them. A segment that was not decoded stays as it was written.
  const asWritten = new Set(rawSegments.filter((segment) => decodeSegment(segment) === segment));
  const encode = pathPart.includes("%") ? encodeURIComponent : String;
  const encodedNext = nextRel
    .split("/")
    .map((segment) => (asWritten.has(segment) ? segment : encode(segment)))
    .join("/");
  const rewritten = `${encodedNext}${suffix}`;
  return rewritten === trimmed ? null : rewritten;
}

/** @typedef {{ line: number, from: string, to: string }} LinkChange */
/** @typedef {{ path: string, line: number, target: string }} BrokenLink */

/**
 * Rewrites relative Markdown inline links and reference link definitions targeting `srcPathReal`
 * while skipping fenced code blocks, inline code spans, external URLs, and plain prose.
 * @param {string} markdown
 * @param {string} fileDirReal
 * @param {string} srcPathReal
 * @param {string} destPathReal
 */
function rewriteMarkdownProjectLinks(markdown, fileDirReal, srcPathReal, destPathReal) {
  const mapPath = movedPathMapper(srcPathReal, destPathReal);
  return rewriteMarkdownLinkTargets(markdown, (target) =>
    rewriteRelativeTarget(target, fileDirReal, fileDirReal, mapPath),
  );
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A heading, a table row, a rule or an underline, or the end of an HTML comment. Each is a block of its own. */
const ONE_LINE_BLOCK_RE = /^ {0,3}(?:#{1,6}(?:\s|$)|\||<!--|(?:[-=_*][ \t]*)+$)|-->[ \t]*$/;
const LIST_ITEM_RE = /^\s*(?:[-+*]|\d{1,9}[.)])(?:\s|$)/;

/** The optional title after a link target. The text of a block has no empty lines, so it cannot run into the next one. */
const TITLE = String.raw`(?:\s+(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)))?`;
/** `[label]: target "title"` with nothing after it. A label that starts with `^` is a footnote. */
const DEFINITION_RE = new RegExp(
  String.raw`( {0,3}\[(?!\^)(?=\s*[^\s\]])(?:\\[\s\S]|[^[\]\\])+\]:[ \t]*\n?[ \t]*)(?:<((?:\\.|[^<>\\\n])+)>|(?!<)(\S+))${TITLE}[ \t]*(?:\n|$)`,
  "y",
);
const LINK_END_RE = new RegExp(String.raw`${TITLE}\s*\)`, "y");

/**
 * Splits the quote markers off a line, at most `max` of them.
 * @param {string} line
 * @param {number} [max]
 */
function splitQuoteMarkers(line, max = Number.POSITIVE_INFINITY) {
  const marker = /^ {0,3}>[ \t]?/;
  let text = line;
  let depth = 0;
  for (let found = marker.exec(text); found && depth < max; found = marker.exec(text)) {
    text = text.slice(found[0].length);
    depth += 1;
  }
  return { prefix: line.slice(0, line.length - text.length), text, depth };
}

/**
 * Passes every Markdown inline link and reference link definition to `rewrite`, which returns the new target or
 * `null`. Follows CommonMark: a link can wrap inside a paragraph, and a definition cannot start inside one. Skips fenced
 * code blocks, inline code spans, footnote labels, and plain prose.
 * @param {string} markdown
 * @param {(target: string, line: number) => string | null} rewrite
 * @returns {{ content: string, count: number, changes: LinkChange[] }}
 */
export function rewriteMarkdownLinkTargets(markdown, rewrite) {
  const lines = markdown.split(/(\r?\n)/);
  /** @type {LinkChange[]} */
  const changes = [];
  /** @type {{ char: string, length: number, depth: number } | null} */
  let fence = null;
  /** @type {{ index: number, prefix: string, text: string }[]} */
  let block = [];
  let blockDepth = 0;

  const finishBlock = () => {
    const targets = linkTargets(block.map(({ text }) => text).join("\n"));
    let next = 0;
    let lineStart = 0;
    for (const { index, prefix, text } of block) {
      let out = prefix;
      let done = 0;
      // A target never holds a line break, so each one lies in one line.
      for (let at = targets[next]; at && at.start < lineStart + text.length; at = targets[next]) {
        const from = text.slice(at.start - lineStart, at.end - lineStart);
        const to = rewrite(from, index / 2 + 1);
        if (to !== null) {
          changes.push({ line: index / 2 + 1, from, to });
          out += text.slice(done, at.start - lineStart) + to;
          done = at.end - lineStart;
        }
        next += 1;
      }
      lines[index] = out + text.slice(done);
      lineStart += text.length + 1;
    }
    block = [];
  };

  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index] ?? "";
    if (fence) {
      const inside = splitQuoteMarkers(line, fence.depth);
      // A fence ends with its quote, also without a closing line.
      if (inside.depth === fence.depth) {
        const close = FENCE_RE.exec(inside.text);
        if (close?.[1]?.startsWith(fence.char) && close[1].length >= fence.length && !close[2]?.trim()) fence = null;
        continue;
      }
      fence = null;
    }
    const { prefix, text, depth } = splitQuoteMarkers(line);
    const open = FENCE_RE.exec(text);
    if (open?.[1] && (open[1].startsWith("~") || !open[2]?.includes("`"))) {
      finishBlock();
      fence = { char: open[1].charAt(0), length: open[1].length, depth };
      continue;
    }
    if (!text.trim()) {
      finishBlock();
      continue;
    }
    const alone = ONE_LINE_BLOCK_RE.test(text);
    // A paragraph in a quote can go on without the quote marker.
    if (alone || depth > blockDepth || LIST_ITEM_RE.test(text)) finishBlock();
    if (block.length === 0) blockDepth = depth;
    block.push({ index, prefix, text });
    if (alone) finishBlock();
  }
  finishBlock();

  return { content: lines.join(""), count: changes.length, changes };
}

/**
 * Finds the targets of the definitions at the start of one block of text, and of the inline links after them.
 * @param {string} text
 */
function linkTargets(text) {
  /** @type {{ start: number, end: number }[]} */
  const targets = [];
  let pos = 0;
  for (;;) {
    DEFINITION_RE.lastIndex = pos;
    const found = DEFINITION_RE.exec(text);
    if (!found) break;
    const [, before = "", inAngles, bare = ""] = found;
    const start = pos + before.length + (inAngles === undefined ? 0 : 1);
    targets.push({ start, end: start + (inAngles ?? bare).length });
    pos = DEFINITION_RE.lastIndex;
  }

  /** @type {number[]} */
  const opened = [];
  while (pos < text.length) {
    const char = text[pos];
    if (char === "\\") {
      pos += 2;
      continue;
    }
    if (char === "`") {
      const ticks = /`+/y;
      ticks.lastIndex = pos;
      const length = ticks.exec(text)?.[0].length ?? 1;
      pos = codeSpanEnd(text, pos + length, length);
      continue;
    }
    if (char === "[") opened.push(pos);
    const start = char === "]" ? opened.pop() : undefined;
    const target = start !== undefined && text[pos + 1] === "(" ? inlineTarget(text, start, pos + 2) : null;
    if (target) targets.push(target);
    pos = target ? target.end : pos + 1;
  }
  return targets;
}

/**
 * Where a code span ends that opened with `length` backticks before `from`, or `from` when nothing closes it.
 * @param {string} text
 * @param {number} from
 * @param {number} length
 */
function codeSpanEnd(text, from, length) {
  const ticks = /`+/g;
  ticks.lastIndex = from;
  for (let found = ticks.exec(text); found; found = ticks.exec(text)) {
    if (found[0].length === length) return ticks.lastIndex;
  }
  return from;
}

/**
 * Reads the target of an inline link whose text opens at `opened` and whose parenthesis is just before `from`.
 * @param {string} text
 * @param {number} opened
 * @param {number} from
 */
function inlineTarget(text, opened, from) {
  let start = from;
  while (/[ \t\n]/.test(text[start] ?? "")) start += 1;
  let end = start;
  let rest = start;
  if (text[start] === "<") {
    start += 1;
    const close = /[^>\n]+(?=>)/y;
    close.lastIndex = start;
    end = start + (close.exec(text)?.[0].length ?? 0);
    rest = end + 1;
  } else {
    // A bare target ends at a space or at the parenthesis that closes the link.
    let depth = 0;
    while (end < text.length && !/[ \t\n]/.test(text[end] ?? "")) {
      if (text[end] === "\\") end += 1;
      else if (text[end] === "(") depth += 1;
      else if (text[end] === ")" && --depth < 0) break;
      end += 1;
    }
    end = Math.min(end, text.length);
    rest = end;
  }
  if (end === start) return null;
  // On one line, whatever stands before the closing parenthesis is accepted, such as a file name with spaces.
  const closing = text.indexOf(")", rest);
  if (closing >= 0 && !text.slice(opened, closing).includes("\n")) return { start, end };
  LINK_END_RE.lastIndex = rest;
  return LINK_END_RE.test(text) ? { start, end } : null;
}

/**
 * Resolves `candidatePath` strictly inside one configured vault without traversing symlinks outside that vault.
 * Returns `null` when the path lies outside every configured vault or traverses an escaping symlink.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {unknown} candidatePath
 * @returns {{ fileReal: string, vaultName: string } | null}
 */
function resolveVaultConfinedPath(settings, candidatePath) {
  if (typeof candidatePath !== "string" || !candidatePath) return null;
  for (const [vaultName, vaultCfg] of Object.entries(settings.vaults)) {
    if (!existsSync(vaultCfg.root)) continue;
    try {
      return { fileReal: assertRealPathInside(vaultCfg.root, candidatePath), vaultName };
    } catch {
      // Try next configured vault.
    }
  }
  return null;
}

/**
 * @typedef {{ op: string, opId: string, displayPath: string, vaultName: string, checkPayload: boolean }} PendingFileOwner
 */

/**
 * Indexes exact vault-confined Markdown file real paths owned by other pending operations whose
 * digest or exclusive write would be invalidated if a rename rewrote that file.
 * Keeps every pending operation per path (never drops a second pending op targeting the same file).
 * Never reads files outside configured vaults and never follows escaping symlinks.
 * Pending `project.rename` intents already in `linking` are excluded because linking recovery
 * verifies charter identity rather than a full-file digest.
 * Pending `project.archive` intents are indexed only while `srcPath` still exists (live digest only,
 * because the archive payload is published inside `archiveDir` where renames intentionally leave files untouched).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string | null} excludeOpId
 * @returns {Map<string, PendingFileOwner[]>}
 */
export function collectPendingProtectedFiles(settings, excludeOpId) {
  /** @type {Map<string, PendingFileOwner[]>} */
  const owned = new Map();
  for (const pending of listOps(settings.stateDir, { status: "pending" })) {
    if (excludeOpId && pending.opId === excludeOpId) continue;
    const op = String(pending.op ?? "unknown");
    const opId = String(pending.opId ?? "");
    /** @type {Array<{ path: unknown, checkPayload: boolean }>} */
    let candidates = [];
    if (op === "charter.set" || op === "ticket.new" || op === "ticket.claim") {
      candidates = [{ path: pending.targetPath, checkPayload: true }];
    } else if (op === "ticket.close") {
      candidates = [
        { path: pending.srcPath, checkPayload: false },
        { path: pending.targetPath, checkPayload: true },
      ];
    } else if (op === "project.new") {
      candidates = [
        {
          path: typeof pending.projectDir === "string" ? join(pending.projectDir, "PROJECT.md") : null,
          checkPayload: true,
        },
      ];
    } else if (op === "project.archive") {
      if (typeof pending.srcPath === "string" && existsSync(pending.srcPath)) {
        candidates = [{ path: join(pending.srcPath, "PROJECT.md"), checkPayload: false }];
      }
    } else if (op === "project.rename" && (pending.phase === "moving" || pending.phase === "updating")) {
      candidates = [
        { path: typeof pending.srcPath === "string" ? join(pending.srcPath, "PROJECT.md") : null, checkPayload: false },
        {
          path: typeof pending.destPath === "string" ? join(pending.destPath, "PROJECT.md") : null,
          checkPayload: true,
        },
      ];
    }
    if (op === "project.move" && pending.contentSha256 && pending.phase !== "linking") {
      candidates = [
        { path: pending.srcPath, checkPayload: false },
        { path: pending.destPath, checkPayload: pending.hasPayload === true },
      ];
    }
    for (const cand of candidates) {
      const confined = resolveVaultConfinedPath(settings, cand.path);
      if (!confined) continue;
      const list = owned.get(confined.fileReal) ?? [];
      list.push({
        op,
        opId,
        displayPath: String(cand.path),
        vaultName: confined.vaultName,
        checkPayload: cand.checkPayload,
      });
      owned.set(confined.fileReal, list);
    }
  }
  return owned;
}

/**
 * Throws `project_pending_op` (exit 4) naming the file and pending op if any planned edit targets
 * a file owned by another pending operation.
 * @param {Array<{ fileReal: string, filePath: string }>} edits
 * @param {Map<string, PendingFileOwner[]>} pendingProtected
 */
export function assertNoPendingFileConflicts(edits, pendingProtected) {
  if (pendingProtected.size === 0) return;
  for (const edit of edits) {
    const owner = pendingProtected.get(edit.fileReal)?.[0];
    if (owner) {
      throw errorFromKey("project_pending_op", { op: owner.op, opId: owner.opId, target: edit.filePath }, 4);
    }
  }
}

/**
 * Checks the journaled payloads of all vault-confined pending operations (under `stateDir/ops/`) to catch
 * unpublished Markdown links or `related_projects` entries referencing `oldSlug` before moving or committing.
 * `oldSlug` is `null` when no project slug changes.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Map<string, PendingFileOwner[]>} pendingProtected
 * @param {string} vaultName
 * @param {string | null} oldSlug
 * @param {string} srcPathReal
 * @param {string} destPathReal
 */
export function assertNoPendingPayloadConflicts(
  settings,
  pendingProtected,
  vaultName,
  oldSlug,
  srcPathReal,
  destPathReal,
) {
  if (pendingProtected.size === 0) return;
  const oldLower = oldSlug?.toLowerCase();
  /** @type {ReturnType<typeof listCanonicalProjects> | null} */
  let activeProjects = null;

  for (const [fileReal, owners] of pendingProtected.entries()) {
    for (const owner of owners) {
      if (!owner.checkPayload) continue;
      const payloadPath = opPayloadPath(settings.stateDir, owner.opId);
      const st = lstatSync(payloadPath, { throwIfNoEntry: false });
      if (!st?.isFile() || st.isSymbolicLink()) continue;
      let payloadText;
      try {
        payloadText = readFileSync(payloadPath, "utf8");
      } catch {
        continue;
      }

      if (rewriteMarkdownProjectLinks(payloadText, dirname(fileReal), srcPathReal, destPathReal).count > 0) {
        throw errorFromKey("project_pending_op", { op: owner.op, opId: owner.opId, target: owner.displayPath }, 4);
      }

      if (oldLower !== undefined && basename(fileReal) === "PROJECT.md") {
        const split = splitFrontmatter(payloadText);
        if (!split) continue;
        /** @type {unknown} */
        let fm;
        try {
          fm = parseDocument(split.yamlText).toJS();
        } catch {
          continue;
        }
        const related = /** @type {Record<string, unknown> | null} */ (fm)?.related_projects;
        if (!Array.isArray(related)) continue;
        if (!related.some((r) => typeof r === "string" && r.toLowerCase() === oldLower)) continue;
        if (owner.vaultName !== vaultName) {
          activeProjects ??= listCanonicalProjects(settings, { includeArchived: false });
          if (
            activeProjects.some((other) => other.vault === owner.vaultName && other.slug.toLowerCase() === oldLower)
          ) {
            continue;
          }
        }
        throw errorFromKey("project_pending_op", { op: owner.op, opId: owner.opId, target: owner.displayPath }, 4);
      }
    }
  }
}

/**
 * Says of a file whether it can hold a link to the moved path or into it. Taking a file apart to look for links is slow,
 * and almost no file has one. A link from outside the moved path has to hold its name, as text or with percent codes.
 * A file inside the moved path can link to its neighbors without the name, so it always counts.
 * @param {string} srcPathReal
 */
function possibleLinks(srcPathReal) {
  const name = Buffer.from(basename(srcPathReal));
  const letters = name.toString("latin1");
  // Byte by byte, so a letter of several bytes is found too.
  const withoutCodes = (/** @type {Buffer} */ bytes) =>
    bytes.toString("latin1").replace(/%([\da-f]{2})/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));
  /** @param {Buffer} bytes @param {string} dirReal */
  return (bytes, dirReal) =>
    bytes.includes(name) ||
    (bytes.includes("%") && withoutCodes(bytes).includes(letters)) ||
    dirReal === srcPathReal ||
    dirReal.startsWith(`${srcPathReal}${sep}`);
}

/** Changes with every write to a file, also with one that sets its old modification time again. @param {string} path */
function fileVersion(path) {
  const { ino, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
  return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

/**
 * Plans relative Markdown link rewrites across active, unsealed, non-historical Markdown files in all
 * configured vaults (strictly no-follow) without writing anything. With `leftBroken`, also reads the files that are
 * never rewritten and adds each of their links to the moved path. `noLinks` remembers the files that cannot hold such a
 * link, each with the path that the search was for. A later search for that path reads only what changed since.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} srcPathReal
 * @param {string} destPathReal
 * @param {Set<string>} [skipRealPaths]
 * @param {BrokenLink[] | null} [leftBroken]
 * @param {Map<string, string>} [noLinks]
 * @returns {Array<{ fileReal: string, filePath: string, vaultRoot: string, content: string, count: number, changes: LinkChange[] }>}
 */
export function collectVaultMarkdownLinkEdits(
  settings,
  srcPathReal,
  destPathReal,
  skipRealPaths = new Set(),
  leftBroken = null,
  noLinks = new Map(),
) {
  /** @type {ReturnType<typeof collectVaultMarkdownLinkEdits>} */
  const edits = [];
  const canLink = possibleLinks(srcPathReal);

  for (const vaultCfg of Object.values(settings.vaults)) {
    const vaultRoot = vaultCfg.root;
    if (!existsSync(vaultRoot)) continue;
    const rootReal = realpathSync(vaultRoot);
    const projectsRootReal = existsSync(join(vaultRoot, vaultCfg.projectsDir))
      ? realpathSync(join(vaultRoot, vaultCfg.projectsDir))
      : join(rootReal, vaultCfg.projectsDir);
    const archiveRootReal = existsSync(join(vaultRoot, vaultCfg.archiveDir))
      ? realpathSync(join(vaultRoot, vaultCfg.archiveDir))
      : join(rootReal, vaultCfg.archiveDir);
    const recordsDirRel = typeof vaultCfg.recordsDir === "string" ? vaultCfg.recordsDir.trim() : "";
    const recordsRootReal = recordsDirRel
      ? existsSync(join(vaultRoot, recordsDirRel))
        ? realpathSync(join(vaultRoot, recordsDirRel))
        : join(rootReal, recordsDirRel)
      : null;

    /**
     * @param {string} dirPath
     * @param {string} dirReal
     * @param {boolean} isProjectRoot
     * @param {boolean} inExcluded
     */
    const walk = (dirPath, dirReal, isProjectRoot, inExcluded) => {
      const excluded =
        inExcluded ||
        dirReal === archiveRootReal ||
        dirReal.startsWith(`${archiveRootReal}${sep}`) ||
        (recordsRootReal !== null && (dirReal === recordsRootReal || dirReal.startsWith(`${recordsRootReal}${sep}`))) ||
        hasSealMarker(dirPath);
      if (excluded && !leftBroken) return;

      let entries;
      try {
        entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }

      for (const ent of entries) {
        if (ent.name.startsWith(".")) continue;
        if (ent.isSymbolicLink()) continue;
        const full = join(dirPath, ent.name);
        if (ent.isDirectory()) {
          const childReal = join(dirReal, ent.name);
          if (skipRealPaths.has(childReal)) continue;
          const immutable = isProjectRoot && IMMUTABLE_PROJECT_SUBDIRS.has(ent.name);
          if (immutable && !leftBroken) continue;
          const childIsProjectRoot = dirReal === projectsRootReal;
          walk(full, childReal, childIsProjectRoot, excluded || immutable);
        } else if (ent.isFile() && ent.name.endsWith(".md")) {
          const fileReal = join(dirReal, ent.name);
          if (skipRealPaths.has(fileReal)) continue;
          let version;
          let bytes;
          try {
            // Taken before the file is read, so a write in between makes the next search read it again.
            version = `${srcPathReal}:${fileVersion(full)}`;
            if (noLinks.get(fileReal) === version) continue;
            bytes = readFileSync(full);
          } catch (error) {
            // Excluded files are only read for the report, so a closed one must not stop the command.
            if (excluded) continue;
            throw error;
          }
          if (!canLink(bytes, dirReal)) {
            noLinks.set(fileReal, version);
            continue;
          }
          const before = bytes.toString("utf8");
          const {
            content: after,
            count,
            changes,
          } = rewriteMarkdownProjectLinks(before, dirReal, srcPathReal, destPathReal);
          if (excluded) {
            leftBroken?.push(...changes.map(({ line, from }) => ({ path: full, line, target: from })));
          } else if (count > 0 && after !== before) {
            edits.push({ fileReal, filePath: full, vaultRoot, content: after, count, changes });
          }
        }
      }
    };

    walk(vaultRoot, rootReal, false, false);
  }

  return edits;
}

/**
 * Searches the vaults for relative Markdown links to the moved path and rewrites them atomically. `noLinks` is what
 * earlier searches for the same path remember.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} srcPathReal
 * @param {string} destPathReal
 * @param {Set<string>} [skipRealPaths]
 * @param {Map<string, string>} [noLinks]
 * @returns {{ filesUpdated: number, linksUpdated: number, updatedPaths: Set<string> }}
 */
export function rewriteVaultMarkdownLinks(
  settings,
  srcPathReal,
  destPathReal,
  skipRealPaths = new Set(),
  noLinks = new Map(),
) {
  const edits = collectVaultMarkdownLinkEdits(settings, srcPathReal, destPathReal, skipRealPaths, null, noLinks);
  let linksUpdated = 0;
  /** @type {Set<string>} */
  const updatedPaths = new Set();

  for (const { filePath, fileReal, vaultRoot } of edits) {
    let count = 0;
    const written = rewriteCurrentFile(filePath, vaultRoot, (text) => {
      const now = rewriteMarkdownProjectLinks(text, dirname(fileReal), srcPathReal, destPathReal);
      count = now.count;
      return now.content;
    });
    if (!written) continue;
    linksUpdated += count;
    updatedPaths.add(fileReal);
  }

  return { filesUpdated: updatedPaths.size, linksUpdated, updatedPaths };
}

/**
 * Rewrites a file from what it holds now, because another program can edit it after the search. Keeps its mode.
 * Returns whether it wrote anything. A file that is gone by now has nothing to update.
 * @param {string} filePath
 * @param {string} vaultRoot
 * @param {(text: string) => string} render
 */
function rewriteCurrentFile(filePath, vaultRoot, render) {
  assertOutsideSeal(filePath);
  assertRealPathInside(vaultRoot, filePath);
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return false;
  const text = readFileSync(filePath, "utf8");
  const next = render(text);
  if (next === text) return false;
  writeFileAtomic(filePath, next, { mode: stat.mode & 0o777, syncRoot: vaultRoot });
  fsyncFile(filePath);
  return true;
}

/**
 * Replaces `oldSlug` with `newSlug` in the `related_projects` of a charter's text.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {import("./charter.mjs").ProjectRecord} project
 * @param {string} raw
 * @param {string} oldSlug
 * @param {string} newSlug
 */
function renameRelatedProject(settings, project, raw, oldSlug, newSlug) {
  const split = splitFrontmatter(raw);
  const current = readProjectDir(project.vault, project.slug, project.dir, false, settings.charterSchemas, raw);
  const related = current?.relatedProjects ?? [];
  const oldLower = oldSlug.toLowerCase();
  if (!split || !related.some((entry) => entry.toLowerCase() === oldLower)) return raw;
  /** @type {string[]} */
  const nextRelated = [];
  for (const entry of related) {
    const replacement = entry.toLowerCase() === oldLower ? newSlug : entry;
    if (!nextRelated.some((x) => x.toLowerCase() === replacement.toLowerCase())) {
      nextRelated.push(replacement);
    }
  }
  return patchYamlFrontmatter(split, [["related_projects", nextRelated]], project.charterPath);
}

/** @typedef {{ fileReal: string, filePath: string, vaultRoot: string, project: import("./charter.mjs").ProjectRecord }} CharterEdit */

/**
 * Finds the other active unsealed charters whose `related_projects` name `oldSlug`, without writing anything.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vaultName
 * @param {string} oldSlug
 * @param {string} newSlug
 * @param {string} excludeDir
 * @returns {CharterEdit[]}
 */
function collectRelatedProjectCharterEdits(settings, vaultName, oldSlug, newSlug, excludeDir) {
  const activeProjects = listCanonicalProjects(settings, { includeArchived: false });
  const oldLower = oldSlug.toLowerCase();
  /** @type {CharterEdit[]} */
  const edits = [];

  for (const proj of activeProjects) {
    if (proj.dir === excludeDir || proj.sealed) continue;
    const hasRef = proj.relatedProjects.some((r) => r.toLowerCase() === oldLower);
    if (!hasRef) continue;
    // Only rewrite cross-vault references when that vault does not have its own project named `oldSlug`.
    if (
      proj.vault !== vaultName &&
      activeProjects.some((other) => other.vault === proj.vault && other.slug.toLowerCase() === oldLower)
    ) {
      continue;
    }
    const vaultCfg = settings.vaults[proj.vault];
    if (!vaultCfg) continue;
    const charterPath = assertOwnedPath(vaultCfg.root, proj.dir, proj.charterPath);
    const fileReal = assertRealPathInside(vaultCfg.root, charterPath);
    const raw = readFileSync(charterPath, "utf8");
    if (renameRelatedProject(settings, proj, raw, oldSlug, newSlug) === raw) continue;
    edits.push({ fileReal, filePath: charterPath, vaultRoot: vaultCfg.root, project: proj });
  }

  return edits;
}

/**
 * @typedef {{
 *   vault: string,
 *   oldSlug: string,
 *   newSlug: string,
 *   srcPath: string,
 *   destPath: string,
 *   srcPathReal: string,
 *   destPathReal: string,
 * }} RenamePlaces
 */

/**
 * Searches for everything that names the project, and refuses with `project_pending_op` (exit 4) when another pending
 * operation holds one of those files or is about to publish such a name. Before the folder moves, it also checks that
 * each file can be replaced, so that a rename does not stop halfway.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {RenamePlaces} places
 * @param {string} opId
 * @param {Map<string, string>} noLinks
 * @param {boolean} moved
 */
function planRenameEdits(settings, places, opId, noLinks, moved) {
  const { vault, oldSlug, newSlug, srcPath, destPath, srcPathReal, destPathReal } = places;
  // The rename writes the project's own charter itself. After the move, a broken link there is still repaired.
  const skip = new Set(moved ? [] : [join(srcPathReal, "PROJECT.md")]);
  const charterEdits = collectRelatedProjectCharterEdits(settings, vault, oldSlug, newSlug, moved ? destPath : srcPath);
  const linkEdits = collectVaultMarkdownLinkEdits(settings, srcPathReal, destPathReal, skip, null, noLinks);
  const pendingProtected = collectPendingProtectedFiles(settings, opId);
  assertNoPendingFileConflicts(charterEdits, pendingProtected);
  assertNoPendingFileConflicts(linkEdits, pendingProtected);
  assertNoPendingPayloadConflicts(settings, pendingProtected, vault, oldSlug, srcPathReal, destPathReal);
  if (moved) return charterEdits;

  const mapPath = movedPathMapper(srcPathReal, destPathReal);
  const changing = linkEdits.filter(({ fileReal, changes }) => {
    // Links between two files of the project keep working when both move, so those files are not written.
    const nextDir = mapPath(dirname(fileReal)) ?? dirname(fileReal);
    return changes.some(({ from }) => rewriteRelativeTarget(from, nextDir, nextDir, mapPath) !== null);
  });
  assertReplaceable([...charterEdits, ...changing]);
  return charterEdits;
}

/** Checks that each file can be replaced, so that a rename or a move does not stop halfway. @param {{ filePath: string }[]} edits */
export function assertReplaceable(edits) {
  for (const folder of new Set(edits.map(({ filePath }) => dirname(filePath)))) {
    accessSync(folder, constants.W_OK | constants.X_OK);
  }
}

/**
 * Re-roots `stored_dir` entries inside `<destPath>/work/runs-index.jsonl` under rank-4 `index` lock.
 * Caller must hold rank-2 `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vaultRoot
 * @param {string} srcPath
 * @param {string} destPath
 * @param {string} srcPathReal
 * @param {string} destPathReal
 * @returns {Promise<boolean>}
 */
async function updateRunIndexForRename(settings, vaultRoot, srcPath, destPath, srcPathReal, destPathReal) {
  const workDir = join(destPath, "work");
  const idxPath = join(workDir, "runs-index.jsonl");
  const st = lstatSync(idxPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return false;

  return withLock(settings.stateDir, "index", indexLockName(workDir), async () => {
    const safeIdx = assertOwnedPath(vaultRoot, workDir, idxPath);
    const rows = readJsonl(safeIdx);
    let changed = false;
    const updatedRows = rows.map((row) => {
      if (typeof row.stored_dir === "string") {
        const nextDir = rerootStoredPath(row.stored_dir, srcPath, destPath, srcPathReal, destPathReal);
        if (nextDir !== null) {
          changed = true;
          return { ...row, stored_dir: nextDir };
        }
      }
      return row;
    });
    if (!changed) return false;
    const rendered = updatedRows.map((r) => JSON.stringify(r)).join("\n") + (updatedRows.length > 0 ? "\n" : "");
    writeFileAtomic(safeIdx, rendered, { mode: st.mode & 0o777, syncRoot: vaultRoot });
    fsyncFile(safeIdx);
    return true;
  });
}

/**
 * Ensures `nextKey` is not owned by another live/archived/sealed project or reserved by another pending operation.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} nextKey
 * @param {string[]} ownDirs
 * @param {string | null} excludeOpId
 * @param {number} exitCode
 */
function assertKeyAvailable(settings, nextKey, ownDirs, excludeOpId, exitCode) {
  const keyLower = nextKey.toLowerCase();
  const ownSet = new Set(ownDirs);
  for (const other of listCanonicalProjects(settings, { includeArchived: true })) {
    if (ownSet.has(other.dir)) continue;
    if (other.key && other.key.toLowerCase() === keyLower) {
      throw errorFromKey("key_in_use", { key: nextKey, owner: `${other.vault}/${other.slug}` }, exitCode);
    }
  }
  for (const pending of listOps(settings.stateDir, { status: "pending" })) {
    if (excludeOpId && pending.opId === excludeOpId) continue;
    /** @type {string | null} */
    let reservedKey = null;
    if (pending.op === "project.rename" && typeof pending.newKey === "string") {
      reservedKey = pending.newKey;
    } else if (pending.op === "project.new" && typeof pending.key === "string") {
      reservedKey = pending.key;
    } else if (pending.op === "charter.set") {
      const res = /** @type {Record<string, unknown> | null | undefined} */ (pending.result);
      if (typeof res?.key === "string") reservedKey = res.key;
    }
    if (reservedKey && reservedKey.toLowerCase() === keyLower) {
      const ownerSlug = String(pending.newSlug ?? pending.projectSlug ?? pending.slug ?? pending.opId);
      const ownerVault = typeof pending.vault === "string" ? pending.vault : "pending";
      throw errorFromKey("key_in_use", { key: nextKey, owner: `${ownerVault}/${ownerSlug}` }, exitCode);
    }
  }
}

/**
 * Completes a pending `project.rename` operation idempotently (`moving` -> `updating` -> `linking` -> `committed`).
 * Caller must hold `vault-write` lock. `noLinks` is what the caller's searches for links to this project remember.
 * Without it, the first search is a full one.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} intent
 * @param {{ noLinks?: Map<string, string> }} [opts]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function finishPendingRenameOp(settings, intent, opts = {}) {
  syncPendingOpIntent(settings.stateDir, intent);
  // An interrupted answer names the decisions at their place before this move.
  finishPendingDecisions(settings);
  const stateDir = settings.stateDir;
  const opId = String(intent.opId);
  const vaultName = typeof intent.vault === "string" ? intent.vault : null;
  const vaultCfg = vaultName ? settings.vaults[vaultName] : null;
  const oldSlug = String(intent.oldSlug ?? "");
  const newSlug = String(intent.newSlug ?? "");
  const srcPath = String(intent.srcPath ?? "");
  const destPath = String(intent.destPath ?? "");
  if (!vaultName || !vaultCfg || !oldSlug || !newSlug || !SLUG_RE.test(newSlug)) {
    throw errorFromKey("target_conflict", { path: destPath }, 4);
  }
  const projectsDir = join(vaultCfg.root, vaultCfg.projectsDir);
  if (
    basename(oldSlug) !== oldSlug ||
    basename(newSlug) !== newSlug ||
    srcPath !== join(projectsDir, oldSlug) ||
    destPath !== join(projectsDir, newSlug)
  ) {
    throw errorFromKey("target_conflict", { path: destPath }, 4);
  }
  assertOwnedPath(vaultCfg.root, projectsDir, srcPath);
  assertOwnedPath(vaultCfg.root, projectsDir, destPath);

  const srcExists = existsSync(srcPath);
  const destExists = existsSync(destPath);
  if (srcExists === destExists || (srcExists && intent.phase !== "moving")) {
    throw errorFromKey("target_conflict", { path: destPath }, 4);
  }

  const beforeDir = srcExists ? srcPath : destPath;
  assertDirectoryIdentity(beforeDir, intent.projectDirIdentity);
  if (hasSealMarker(beforeDir)) throw errorFromKey("project_sealed", { slug: oldSlug }, 3);

  const projectsDirReal = realpathSync(projectsDir);
  const srcPathReal = join(projectsDirReal, oldSlug);
  const destPathReal = join(projectsDirReal, newSlug);
  const places = { vault: vaultName, oldSlug, newSlug, srcPath, destPath, srcPathReal, destPathReal };
  const noLinks = opts.noLinks ?? new Map();
  let cur = { ...intent };
  /** @type {Buffer | null} */
  let payload = null;
  let beforeSha = "";
  if (cur.phase === "moving" || cur.phase === "updating") {
    const beforePath = assertOwnedPath(vaultCfg.root, beforeDir, join(beforeDir, "PROJECT.md"));
    beforeSha = sha256File(beforePath);
    const alreadyPatched = !srcExists && beforeSha === intent.contentSha256;
    if (!alreadyPatched && beforeSha !== intent.sourceSha256) {
      throw errorFromKey("target_conflict", { path: beforePath }, 4);
    }
    payload = alreadyPatched ? null : readFileSync(opPayloadPath(stateDir, opId));
    if (payload && sha256(payload) !== intent.contentSha256) {
      throw errorFromKey("target_conflict", { path: beforePath }, 4);
    }
  }

  if (cur.phase === "moving") {
    if (typeof cur.newKey === "string" && cur.newKey) {
      assertKeyAvailable(settings, cur.newKey, [srcPath, destPath], opId, 4);
    }
    // Before the folder moves. A first attempt has just searched under the same lock, and recovery looks again.
    if (srcExists && !opts.noLinks) planRenameEdits(settings, places, opId, noLinks, false);
    if (srcExists) {
      renameSync(srcPath, destPath);
    }
    fsyncDir(projectsDir);
    cur = { ...cur, phase: "updating", updatedAt: nowIsoUtc() };
    writeOpIntent(stateDir, cur);
  }

  if (cur.phase === "updating") {
    if (hasSealMarker(destPath)) throw errorFromKey("project_sealed", { slug: newSlug }, 3);
    assertDirectoryIdentity(destPath, cur.projectDirIdentity);
    const charterPath = assertOwnedPath(vaultCfg.root, destPath, join(destPath, "PROJECT.md"));
    const liveSha = sha256File(charterPath);
    if (liveSha !== cur.contentSha256) {
      if (liveSha !== beforeSha || !payload) {
        throw errorFromKey("target_conflict", { path: charterPath }, 4);
      }
      if (typeof cur.newKey === "string" && cur.newKey) {
        assertKeyAvailable(settings, cur.newKey, [srcPath, destPath], opId, 4);
      }
      writeFileAtomic(charterPath, payload, {
        mode: lstatSync(charterPath).mode & 0o777,
        syncRoot: operationSyncRoot(settings, charterPath),
      });
    }
    if (sha256File(charterPath) !== cur.contentSha256) {
      throw errorFromKey("target_conflict", { path: charterPath }, 4);
    }
    fsyncFile(charterPath);
    fsyncDirAncestors(destPath, operationSyncRoot(settings, destPath));
    cur = { ...cur, phase: "linking", updatedAt: nowIsoUtc() };
    writeOpIntent(stateDir, cur);
  }

  if (cur.phase === "linking") {
    if (hasSealMarker(destPath)) throw errorFromKey("project_sealed", { slug: newSlug }, 3);
    assertDirectoryIdentity(destPath, cur.projectDirIdentity);
    const charterPath = assertOwnedPath(vaultCfg.root, destPath, join(destPath, "PROJECT.md"));
    // Verify the charter still holds the promised rename identity (slug, aliases, optional newKey and projectId)
    // without rejecting legitimate link or related_projects edits made by an unrelated peer rename.
    const liveCharter = readProjectDir(vaultName, newSlug, destPath, false, settings.charterSchemas);
    const expectedAliases = Array.isArray(cur.expectedAliases)
      ? cur.expectedAliases.map((a) => String(a).toLowerCase())
      : [oldSlug.toLowerCase()];
    const hasExpectedAliases =
      liveCharter !== null && expectedAliases.every((a) => liveCharter.aliases.some((la) => la.toLowerCase() === a));
    const keyMatches =
      typeof cur.newKey !== "string" ||
      !cur.newKey ||
      (liveCharter?.key ?? "").toLowerCase() === cur.newKey.toLowerCase();
    const projectIdMatches =
      typeof cur.projectId !== "string" || !cur.projectId || liveCharter?.projectId === cur.projectId;
    if (
      !liveCharter ||
      liveCharter.slug.toLowerCase() !== newSlug.toLowerCase() ||
      !hasExpectedAliases ||
      !keyMatches ||
      !projectIdMatches
    ) {
      throw errorFromKey("target_conflict", { path: charterPath }, 4);
    }
    // Refuse with project_pending_op (exit 4) before writing anything (including run indexes and pins)
    // if a specific vault-confined file or its pending payload must be rewritten by this rename.
    const charterEdits = planRenameEdits(settings, places, opId, noLinks, true);

    const runIndexUpdated = await updateRunIndexForRename(
      settings,
      vaultCfg.root,
      srcPath,
      destPath,
      srcPathReal,
      destPathReal,
    );
    const pinsUpdated = FILED_KINDS.reduce((sum, kind) => sum + movePinsWithProject(stateDir, kind, places), 0);
    moveMarksWithDecisions(settings, vaultName, srcPath, destPath);

    const chartersUpdated = charterEdits.filter(({ filePath, vaultRoot, project }) =>
      rewriteCurrentFile(filePath, vaultRoot, (raw) => renameRelatedProject(settings, project, raw, oldSlug, newSlug)),
    ).length;
    // Do not skip destPathReal/PROJECT.md: already-rewritten self-links are a no-op, while any restored
    // broken self-link from before linking recovery is repaired here.
    const linkStats = rewriteVaultMarkdownLinks(settings, srcPathReal, destPathReal, new Set(), noLinks);
    const selfLinksUpdated = typeof cur.selfLinksUpdated === "number" ? cur.selfLinksUpdated : 0;
    const selfCharterReal = join(destPathReal, "PROJECT.md");
    const selfCountedInLinking = linkStats.updatedPaths.has(selfCharterReal);

    const updatedRecord = readProjectDir(vaultName, newSlug, destPath, false, settings.charterSchemas);
    cur = {
      ...cur,
      status: "committed",
      phase: "committed",
      committedAt: commitTime(),
      result: {
        oldSlug,
        newSlug,
        vault: vaultName,
        oldDir: srcPath,
        dir: destPath,
        key: updatedRecord?.key ?? null,
        projectId: updatedRecord?.projectId ?? null,
        aliases: updatedRecord?.aliases ?? [oldSlug],
        linksUpdated: linkStats.linksUpdated + selfLinksUpdated,
        filesUpdated: linkStats.filesUpdated + (selfLinksUpdated > 0 && !selfCountedInLinking ? 1 : 0),
        chartersUpdated,
        pinsUpdated,
        runIndexUpdated,
      },
    };
    writeOpIntent(stateDir, cur);
    removeOpPayload(stateDir, opId);
  }

  return cur;
}

/**
 * Atomically renames an active unsealed project under `vault-write` lock:
 * moves the folder, updates the charter slug and aliases (and optional ticket key),
 * updates decision and review pins, run index paths, `related_projects`, and active relative Markdown links.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {string} newSlugRaw
 * @param {{ vault?: string | null, key?: string | null, opId?: string | null, requestDigest?: string }} [opts]
 * @returns {Promise<any>}
 */
export async function projectRename(settings, slugOrId, newSlugRaw, opts = {}) {
  const newSlug = newSlugRaw.trim().toLowerCase();
  if (!SLUG_RE.test(newSlug)) {
    throw errorFromKey("invalid_argument", { name: "newSlug", detail: "must be lowercase kebab-case" }, 2);
  }
  const nextKey = opts.key ? opts.key.trim().toLowerCase() : null;
  if (nextKey !== null && !PROJECT_KEY_RE.test(nextKey)) {
    throw errorFromKey("invalid_argument", { name: "--key", detail: "must match ^[a-z]{2,6}$" }, 2);
  }

  const vault = opts.vault ?? null;
  const identity = mutationIdentity(
    "project.rename",
    { slugOrId: slugOrId.trim().toLowerCase(), newSlug, vault, key: nextKey },
    opts,
  );
  const { opId } = identity;
  /** @type {Map<string, string>} */
  const noLinks = new Map();
  if (!readOpIntent(settings.stateDir, opId)) {
    // Reading every file of the vaults takes seconds, so it happens before the lock that all writes share. Under the
    // lock, the same search reads only what changed since.
    try {
      const { dir } = findProject(settings, slugOrId, { vault, includeArchived: false });
      const srcPathReal = realpathSync(dir);
      const destPathReal = join(dirname(srcPathReal), newSlug);
      collectVaultMarkdownLinkEdits(settings, srcPathReal, destPathReal, new Set(), null, noLinks);
    } catch {
      // The checks under the lock decide, and give the exact error.
    }
  }

  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing) {
      if (existing.status === "committed") {
        assertReplayProjectUnsealed(settings, existing);
        return existing.result;
      }
      const done = await finishPendingRenameOp(settings, existing);
      return done.result;
    }

    const project = findProject(settings, slugOrId, { vault, includeArchived: false });
    if (project.sealed) {
      throw errorFromKey("project_sealed", { slug: project.slug }, 3);
    }
    if (newSlug === project.slug.toLowerCase()) {
      throw errorFromKey(
        "invalid_argument",
        { name: "newSlug", detail: `must differ from current slug ${project.slug}` },
        2,
      );
    }
    const vaultCfg = settings.vaults[project.vault];
    if (!vaultCfg) {
      throw errorFromKey(
        "invalid_settings",
        { path: settings.configPath, detail: `vault ${project.vault} missing` },
        2,
      );
    }

    const projectsDir = join(vaultCfg.root, vaultCfg.projectsDir);
    const destPath = join(projectsDir, newSlug);
    assertOwnedPath(vaultCfg.root, projectsDir, destPath);

    if (nextKey !== null) {
      assertKeyAvailable(settings, nextKey, [project.dir, destPath], opId, 2);
    }

    // Finish any pending project creation for this project, and block rename if any other pending op targets
    // either the source project or the destination slug/path.
    const projectsDirReal = existsSync(projectsDir) ? realpathSync(projectsDir) : projectsDir;
    const srcDirReal = join(projectsDirReal, project.slug);
    const destDirReal = join(projectsDirReal, newSlug);
    /** @param {unknown} p */
    const pathOverlaps = (p) => {
      if (typeof p !== "string" || !p) return false;
      for (const base of [project.dir, destPath, srcDirReal, destDirReal]) {
        if (p === base || p.startsWith(`${base}${sep}`)) return true;
      }
      return false;
    };
    for (const pending of listOps(settings.stateDir, { status: "pending" })) {
      if (pending.op === "project.new" && pending.projectDir === project.dir) {
        finishPendingProjectNew(settings, pending);
        continue;
      }
      const slugMatches =
        pending.vault === project.vault &&
        [pending.projectSlug, pending.slug, pending.oldSlug, pending.newSlug].some(
          (s) => typeof s === "string" && (s === project.slug || s === newSlug),
        );
      const matchedPath = [
        pending.targetPath,
        pending.srcPath,
        pending.destPath,
        pending.destDir,
        pending.projectDir,
      ].find(pathOverlaps);
      if (slugMatches || matchedPath) {
        throw errorFromKey(
          "project_pending_op",
          {
            op: String(pending.op ?? "unknown"),
            opId: String(pending.opId ?? ""),
            target: typeof matchedPath === "string" ? matchedPath : `${project.vault}/${project.slug}`,
          },
          4,
        );
      }
    }

    if (lstatSync(destPath, { throwIfNoEntry: false })) {
      throw errorFromKey("project_exists", { slug: newSlug, vault: project.vault }, 2);
    }
    assertVaultPathCompliant(vaultCfg, join(destPath, "PROJECT.md"), { prospective: true });

    const allProjects = listCanonicalProjects(settings, { includeArchived: true });
    for (const other of allProjects) {
      if (other.charterPath === project.charterPath) continue;
      if (
        !other.archived &&
        other.vault === project.vault &&
        (other.slug.toLowerCase() === newSlug || other.aliases.some((a) => a.toLowerCase() === newSlug))
      ) {
        throw errorFromKey("project_exists", { slug: newSlug, vault: project.vault }, 2);
      }
    }

    const charterPath = assertOwnedPath(vaultCfg.root, project.dir, project.charterPath);
    const rawBuf = readFileSync(charterPath);
    const split = splitFrontmatter(rawBuf.toString("utf8"));
    if (!split) {
      throw errorFromKey("invalid_argument", { name: charterPath, detail: "missing YAML frontmatter" }, 2);
    }

    const nextAliases = [
      ...project.aliases.filter((a) => a.toLowerCase() !== newSlug && a.toLowerCase() !== project.slug.toLowerCase()),
      project.slug,
    ];
    /** @type {Array<[string, unknown]>} */
    const updates = [
      ["slug", newSlug],
      ["aliases", nextAliases],
    ];
    if (nextKey !== null) {
      updates.push(["key", nextKey]);
    }
    const patchedCharter = patchYamlFrontmatter(split, updates, project.charterPath);
    const patchedSplit = splitFrontmatter(patchedCharter);
    let rendered = patchedCharter;
    let selfLinksUpdated = 0;
    if (patchedSplit) {
      const bodyRewritten = rewriteMarkdownProjectLinks(patchedSplit.body, destDirReal, srcDirReal, destDirReal);
      if (bodyRewritten.count > 0) {
        rendered = patchedCharter.slice(0, patchedCharter.length - patchedSplit.body.length) + bodyRewritten.content;
        selfLinksUpdated = bodyRewritten.count;
      }
    }
    const places = {
      vault: project.vault,
      oldSlug: project.slug,
      newSlug,
      srcPath: project.dir,
      destPath,
      srcPathReal: srcDirReal,
      destPathReal: destDirReal,
    };
    planRenameEdits(settings, places, opId, noLinks, false);
    const { contentSha256 } = writeOpPayload(settings.stateDir, opId, rendered);

    const intent = {
      schema: OP_INTENT_SCHEMA,
      ...identity,
      status: "pending",
      phase: "moving",
      oldSlug: project.slug,
      newSlug,
      vault: project.vault,
      srcPath: project.dir,
      destPath,
      projectDirIdentity: statIdentity(project.dir),
      sourceSha256: sha256(rawBuf),
      contentSha256,
      selfLinksUpdated,
      expectedAliases: nextAliases,
      projectId: project.projectId ?? null,
      newKey: nextKey,
      createdAt: nowIsoUtc(),
    };
    writeOpIntent(settings.stateDir, intent);
    const committed = await finishPendingRenameOp(settings, intent, { noLinks });
    return committed.result;
  });
}
