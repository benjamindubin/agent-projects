// Moves one ticket, decision, filed run, document, or evidence entry between two active projects of one vault with
// durable intent recovery, and leaves a trace where the item was.
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isMap, parseDocument } from "yaml";
import { findProject, listCanonicalProjects, patchYamlFrontmatter, splitFrontmatter } from "./charter.mjs";
import { parseDecisionRecord } from "./decision-parser.mjs";
import {
  assertOwnedPath,
  assertRealPathInside,
  commitTime,
  fsyncDir,
  fsyncDirAncestors,
  fsyncFile,
  isPathInside,
  mkdirDurable,
  nowIsoUtc,
  readJsonl,
  readJsonOr,
  resolveWithExistingRealpath,
  sha256,
  sha256File,
  statIdentity,
  toPosixRel,
  upsertJsonlAtomic,
  writeFileAtomic,
  writeJsonAtomic,
  writeJsonlAtomic,
} from "./io.mjs";
import { decisionLockName, indexLockName, withLock } from "./lock.mjs";
import { errorFromKey } from "./messages.mjs";
import {
  assertDirectoryIdentity,
  assertReplayProjectUnsealed,
  checkOpId,
  finishPendingDecisions,
  listOps,
  moveMarksWithDecisions,
  mutationIdentity,
  OP_INTENT_SCHEMA,
  operationProjectOwner,
  opPayloadPath,
  projectDirsForCreation,
  readOpIntent,
  removeOpPayload,
  syncPendingOpIntent,
  writeOpIntent,
  writeOpPayload,
} from "./ops.mjs";
import {
  assertNoPendingFileConflicts,
  assertNoPendingPayloadConflicts,
  assertReplaceable,
  collectPendingProtectedFiles,
  collectVaultMarkdownLinkEdits,
  movedPathMapper,
  rewriteMarkdownLinkTargets,
  rewriteRelativeTarget,
  rewriteVaultMarkdownLinks,
} from "./rename.mjs";
import { ensurePrivateReservedDir, ensureRunDenyAcl } from "./reserved-dir.mjs";
import { MANIFEST_FILENAME, verifyCommittedRunTree, verifyRequiredRunIndexes } from "./run-verify.mjs";
import { requireVault } from "./settings.mjs";
import { scanTicketsForProjects } from "./ticket-inventory.mjs";
import { readTrace, TRACE_SCHEMA, traceFilePath } from "./trace.mjs";
import { assertVaultPathCompliant } from "./vault-guard.mjs";

const DOCUMENT_DIRS = new Set(["plans", "specs", "design", "maps", "handoffs", "artifacts"]);

/** @typedef {import("./settings.mjs").ResolvedSettings} Settings */
/** @typedef {import("./charter.mjs").ProjectRecord} ProjectRecord */
/** @typedef {"ticket" | "decision" | "run" | "document" | "evidence"} ItemKind */
/** @typedef {Record<string, unknown> & { producer: string, id: string, manifest_sha256: string }} RunRow */
/** @typedef {{ kind: ItemKind, id: string | null, project: ProjectRecord, path: string, runRow?: RunRow }} MoveItem */
/** @typedef {{ item: string, to: string, from?: string | null, vault?: string | null, dryRun?: boolean }} MoveRequest */
/**
 * @typedef {{
 *   kind: ItemKind,
 *   id: string | null,
 *   vault: string,
 *   from: string,
 *   to: string,
 *   fromPath: string,
 *   path: string,
 *   tracePath: string,
 *   removedTracePath: string | null,
 *   projectFieldUpdated: boolean,
 *   pinUpdated: boolean,
 *   runIndexUpdated: boolean,
 *   updatedLinks: Array<{ path: string } & import("./rename.mjs").LinkChange>,
 *   brokenLinks: import("./rename.mjs").BrokenLink[],
 *   dryRun: boolean,
 * }} MoveResult
 */

/** Resolves the folder of an item but not the item, which may be missing or a symlink. @param {string} path */
function realItemPath(path) {
  return join(resolveWithExistingRealpath(dirname(path)), basename(path));
}

/** @param {string} detail @param {string} [name] */
function refuse(detail, name = "item") {
  return errorFromKey("invalid_argument", { name, detail }, 2);
}

/**
 * Refuses a project that cannot change, with the exit codes `project rename` uses.
 * @param {ProjectRecord} project
 */
function assertMovableProject(project) {
  if (project.archived) throw errorFromKey("project_not_found", { slug: project.slug }, 1);
  if (project.sealed) throw errorFromKey("project_sealed", { slug: project.slug }, 3);
}

/**
 * Finds the document or evidence entry a path names, or a run whose ID another run in the project shares.
 * @param {Settings} settings
 * @param {string} raw
 * @param {ProjectRecord | null} from
 * @returns {MoveItem}
 */
function itemAtPath(settings, raw, from) {
  if (!isAbsolute(raw) && !from) throw refuse("a relative path needs --from");
  const given = isAbsolute(raw) ? resolve(raw) : resolve(from?.dir ?? "", raw);
  const real = realItemPath(given);
  const project = listCanonicalProjects(settings, { includeArchived: true }).find((p) =>
    isPathInside(resolveWithExistingRealpath(p.dir), real),
  );
  if (!project) throw refuse(`${raw} is not inside a project`);
  if (from && from.dir !== project.dir) throw refuse(`${raw} is not in project ${from.slug}`);
  assertMovableProject(project);
  const rel = toPosixRel(resolveWithExistingRealpath(project.dir), real);
  const path = join(project.dir, ...rel.split("/"));
  const [top = "", ...rest] = rel.split("/");
  const runs = top === "work" ? filedRuns(project) : [];
  const run = runs.find((item) => item.path === path);
  if (run && runs.filter(({ id }) => id === run.id).length > 1) return run;
  if (["tickets", "decisions", "work"].includes(top) && rest.length > 0) {
    throw refuse(`${raw} is a ticket, decision or run; pass its ID`);
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw errorFromKey("move_item_not_found", { item: raw, vault: project.vault }, 1);
  const kind = DOCUMENT_DIRS.has(top) ? "document" : "evidence";
  const movable =
    kind === "document"
      ? rest.length > 0 && stat.isFile()
      : top === "evidence" && rest.length === 1 && (stat.isFile() || stat.isDirectory());
  if (!movable || projectDirsForCreation().includes(rel)) {
    throw refuse(`${raw} is not a document or an entry directly under evidence/`);
  }
  return { kind, id: null, project, path };
}

/** @param {string} projectDir */
function runIndexPath(projectDir) {
  return join(projectDir, "work", "runs-index.jsonl");
}

/** Lists the runs in a project's index. @param {ProjectRecord} project @returns {MoveItem[]} */
function filedRuns(project) {
  const indexPath = runIndexPath(project.dir);
  if (!lstatSync(indexPath, { throwIfNoEntry: false })?.isFile()) return [];
  return readJsonl(indexPath).flatMap((row) => {
    const { id, producer, stored_dir: storedDir, manifest_sha256: digest } = row;
    if (typeof id !== "string" || typeof producer !== "string") return [];
    if (typeof storedDir !== "string" || typeof digest !== "string") return [];
    const runRow = { ...row, id, producer, manifest_sha256: digest };
    return [{ kind: "run", id, project, path: join(project.dir, "work", basename(storedDir)), runRow }];
  });
}

/**
 * Finds a project's decision records and filed runs with one ID.
 * @param {Settings} settings
 * @param {ProjectRecord} project
 * @param {string} raw
 * @returns {MoveItem[]}
 */
function filedItemsWithId(settings, project, raw) {
  /** @type {MoveItem[]} */
  const found = [];
  const lower = raw.toLowerCase();
  const decisionsDir = join(project.dir, "decisions");
  const names = lstatSync(decisionsDir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(decisionsDir) : [];
  for (const name of names.sort()) {
    const path = join(decisionsDir, name);
    if (name.startsWith(".") || !name.endsWith(".md") || !lstatSync(path).isFile()) continue;
    const text = readFileSync(path, "utf8");
    if (!text.toLowerCase().includes(lower)) continue;
    const context = { vault: project.vault, projectSlug: project.slug, archived: project.archived, filename: name };
    if (parseDecisionRecord(text, context, settings.decisionParser).decisionId === lower) {
      found.push({ kind: "decision", id: lower, project, path });
    }
  }
  found.push(...filedRuns(project).filter(({ id }) => id === raw));
  return found;
}

/**
 * Finds the one ticket, decision, or run with an ID in one vault. An archived match counts only when no active
 * project has the item.
 * @param {Settings} settings
 * @param {string} raw
 * @param {string} vault
 * @param {ProjectRecord | null} from
 * @returns {MoveItem}
 */
function itemWithId(settings, raw, vault, from) {
  const projects = from ? [from] : listCanonicalProjects(settings, { vault, includeArchived: true });
  const lower = raw.toLowerCase();
  /** @type {MoveItem[]} */
  const matches = [];
  for (const project of projects) {
    for (const ticket of scanTicketsForProjects([project])) {
      if (ticket.id === lower) matches.push({ kind: "ticket", id: ticket.id, project, path: ticket.path });
    }
    matches.push(...filedItemsWithId(settings, project, raw));
  }
  const active = matches.filter((match) => !match.project.archived);
  const found = active[0] ?? matches[0];
  if (!found) throw errorFromKey("move_item_not_found", { item: raw, vault }, 1);
  if (active.length > 1) {
    const paths = active.map((match) => match.path).join(", ");
    throw errorFromKey("move_item_ambiguous", { item: raw, matches: paths }, 2);
  }
  assertMovableProject(found.project);
  return found;
}

/**
 * Renders a ticket or document for its new project: its `project` field and its own relative links.
 * `rendered` is null when no byte changes.
 * @param {Buffer} raw
 * @param {string} srcReal
 * @param {string} destReal
 * @param {string} toSlug
 */
function renderMovedText(raw, srcReal, destReal, toSlug) {
  const text = raw.toString("utf8");
  if (!srcReal.endsWith(".md") || !Buffer.from(text, "utf8").equals(raw)) {
    return { rendered: null, projectFieldUpdated: false, changes: [] };
  }
  let next = text;
  const split = splitFrontmatter(text);
  if (split) {
    const doc = parseDocument(split.yamlText);
    const field = doc.errors.length === 0 && isMap(doc.contents) ? doc.toJS().project : null;
    if (typeof field === "string" && field !== toSlug) {
      try {
        next = patchYamlFrontmatter(split, [["project", toSlug]]);
      } catch {
        throw refuse(`cannot safely edit the YAML frontmatter of ${srcReal}`);
      }
    }
  }
  const projectFieldUpdated = next !== text;
  const toNewPlace = movedPathMapper(srcReal, destReal);
  const { content, changes } = rewriteMarkdownLinkTargets(next, (target) =>
    rewriteRelativeTarget(target, dirname(srcReal), dirname(destReal), (path) => toNewPlace(path) ?? path),
  );
  return { rendered: content === text ? null : content, projectFieldUpdated, changes };
}

/**
 * Finds the working links inside an item that is never rewritten and that point elsewhere after the move.
 * @param {string} srcReal
 * @param {string} destReal
 * @param {string} destPath
 */
function ownBrokenLinks(srcReal, destReal, destPath) {
  /** @type {import("./rename.mjs").BrokenLink[]} */
  const broken = [];
  const toNewPlace = movedPathMapper(srcReal, destReal);
  /**
   * Reads what only the report needs, so a closed file or folder does not stop the move.
   * @template T
   * @param {() => T} read
   * @param {T} fallback
   */
  const readOr = (read, fallback) => {
    try {
      return read();
    } catch {
      return fallback;
    }
  };
  const walk = (/** @type {string} */ file, /** @type {string} */ rel) => {
    const stat = readOr(() => lstatSync(file), null);
    if (stat?.isDirectory()) {
      const names = readOr(() => readdirSync(file), /** @type {string[]} */ ([]));
      for (const name of names.sort()) if (!name.startsWith(".")) walk(join(file, name), join(rel, name));
    } else if (stat?.isFile() && file.endsWith(".md")) {
      const text = readOr(() => readFileSync(file, "utf8"), "");
      rewriteMarkdownLinkTargets(text, (target, line) => {
        const next = rewriteRelativeTarget(target, dirname(file), dirname(join(destReal, rel)), (path) =>
          existsSync(path) ? (toNewPlace(path) ?? path) : null,
        );
        if (next !== null) broken.push({ path: join(destPath, rel), line, target });
        return null;
      });
    }
  };
  walk(srcReal, "");
  return broken;
}

/** @param {RunRow} row @param {string} dir */
function assertRunIntact(row, dir) {
  const check = verifyCommittedRunTree(dir, {
    bucketType: "assigned",
    expectedManifestSha256: row.manifest_sha256,
    expectedProducer: row.producer,
    expectedId: row.id,
  });
  if (!check.ok) throw errorFromKey("run_verify_failed", { id: row.id, detail: check.error }, 1);
}

/**
 * Reads the pin that holds a decision at `path`, or returns null when the pin is missing or names another copy.
 * @param {Settings} settings
 * @param {string} id
 * @param {string} vault
 * @param {string} slug
 * @param {string} path
 */
function pinHolding(settings, id, vault, slug, path) {
  const file = assertRealPathInside(settings.stateDir, join(settings.stateDir, "pins", "decisions", `${id}.json`));
  const pin = readJsonOr(file, null);
  if (pin?.bucketType !== "assigned" || pin.vault !== vault || pin.projectSlug !== slug) return null;
  if (typeof pin.path !== "string" || realItemPath(pin.path) !== realItemPath(path)) return null;
  return { file, pin };
}

/**
 * Refuses when a link edit would touch a file that another pending operation owns, as `project rename` does.
 * @param {Settings} settings
 * @param {string} vault
 * @param {string} srcReal
 * @param {string} destReal
 * @param {string | null} opId
 * @param {Map<string, string>} noLinks
 * @param {import("./rename.mjs").BrokenLink[] | null} [leftBroken]
 */
function planLinkEdits(settings, vault, srcReal, destReal, opId, noLinks, leftBroken = null) {
  const moved = new Set([srcReal, destReal]);
  const edits = collectVaultMarkdownLinkEdits(settings, srcReal, destReal, moved, leftBroken, noLinks);
  const pendingFiles = collectPendingProtectedFiles(settings, opId);
  assertNoPendingFileConflicts(edits, pendingFiles);
  assertNoPendingPayloadConflicts(settings, pendingFiles, vault, null, srcReal, destReal);
  return edits;
}

/**
 * Refuses an item that a pending operation holds: by its ID, by its old or new path, through the run index its row
 * leaves or joins, or because one of the two projects is itself being renamed or archived.
 * @param {Settings} settings
 * @param {MoveItem} item
 * @param {string} srcPath
 * @param {string} destPath
 * @param {ProjectRecord} to
 */
function assertItemFree(settings, item, srcPath, destPath, to) {
  const slugs = [item.project.slug, to.slug];
  const places = [srcPath, destPath, realItemPath(srcPath), realItemPath(destPath)];
  const indexes = item.runRow ? [runIndexPath(item.project.dir), runIndexPath(to.dir)] : [];
  const holdsId = (/** @type {Record<string, unknown>} */ op) => {
    if (item.id === null) return false;
    if (item.kind === "ticket") return op.ticketId === item.id || (op.itemKind === "ticket" && op.itemId === item.id);
    if (item.kind === "decision") return op.decisionId === item.id || op.itemId === item.id;
    return op.producer === item.runRow?.producer && (op.id === item.id || op.itemId === item.id);
  };
  for (const pending of listOps(settings.stateDir, { status: "pending" })) {
    const changesProject =
      (pending.op === "project.rename" || pending.op === "project.archive") &&
      pending.vault === to.vault &&
      [pending.slug, pending.oldSlug, pending.newSlug].some((slug) => slugs.includes(String(slug)));
    const paths = [pending.targetPath, pending.srcPath, pending.destPath, pending.destDir];
    const held =
      changesProject ||
      holdsId(pending) ||
      paths.some(
        (path) =>
          typeof path === "string" && (places.some((place) => isPathInside(place, path)) || indexes.includes(path)),
      );
    if (held) {
      throw errorFromKey(
        "project_pending_op",
        { op: String(pending.op), opId: String(pending.opId), target: srcPath },
        4,
      );
    }
  }
}

/**
 * Checks a move and works out everything it would change, without writing anything.
 * @param {Settings} settings
 * @param {MoveRequest} req
 * @param {Map<string, string>} [noLinks]
 */
function planMove(settings, req, noLinks = new Map()) {
  const to = findProject(settings, req.to, { vault: req.vault ?? null, includeArchived: false });
  assertMovableProject(to);
  const from = req.from ? findProject(settings, req.from, { vault: req.vault ?? null, includeArchived: false }) : null;
  if (from) assertMovableProject(from);
  const item = req.item.includes("/")
    ? itemAtPath(settings, req.item, from)
    : itemWithId(settings, req.item, from?.vault ?? to.vault, from);
  const source = item.project;
  if (source.vault !== to.vault) {
    throw refuse(`must be in vault ${source.vault}, the same vault as the item`, "--to");
  }
  if (source.dir === to.dir) throw refuse(`the item is already in ${to.slug}`, "--to");

  const { root } = requireVault(settings, to.vault);
  const srcPath = assertOwnedPath(root, source.dir, item.path);
  const relPath = toPosixRel(source.dir, srcPath);
  const destPath = assertOwnedPath(root, to.dir, join(to.dir, ...relPath.split("/")));
  const tracePath = assertOwnedPath(root, source.dir, traceFilePath(srcPath));
  assertItemFree(settings, item, srcPath, destPath, to);
  if (lstatSync(destPath, { throwIfNoEntry: false })) {
    throw errorFromKey("move_target_exists", { path: destPath, project: to.slug }, 2);
  }
  const srcStat = lstatSync(srcPath, { throwIfNoEntry: false });
  if (!srcStat) throw errorFromKey("move_item_not_found", { item: req.item, vault: to.vault }, 1);
  const isDir = srcStat.isDirectory();
  const { runRow } = item;
  if (runRow) {
    assertRunIntact(runRow, srcPath);
    const filed = readJsonl(runIndexPath(to.dir)).find((r) => r.producer === runRow.producer && r.id === runRow.id);
    if (filed) throw errorFromKey("move_target_exists", { path: String(filed.stored_dir), project: to.slug }, 2);
  }
  const vaultCfg = requireVault(settings, to.vault);
  assertVaultPathCompliant(vaultCfg, isDir ? join(destPath, MANIFEST_FILENAME) : destPath, { prospective: true });
  assertVaultPathCompliant(vaultCfg, tracePath, { prospective: true });
  assertTraceWritable(source.dir, srcPath);
  // The item comes back to a place it left before: its own older trace there is no longer true.
  const oldTrace = readTrace(to.dir, destPath);
  const staleTrace = oldTrace?.kind === item.kind && oldTrace.id === item.id ? traceFilePath(destPath) : null;

  const raw = isDir ? null : readFileSync(srcPath);
  const srcReal = realItemPath(srcPath);
  const destReal = realItemPath(destPath);
  const rewritable = item.kind === "ticket" || item.kind === "document";
  const { rendered, projectFieldUpdated, changes } =
    raw && rewritable
      ? renderMovedText(raw, srcReal, destReal, to.slug)
      : { rendered: null, projectFieldUpdated: false, changes: [] };
  const brokenLinks = rewritable ? [] : ownBrokenLinks(srcReal, destReal, destPath);
  const edits = planLinkEdits(settings, to.vault, srcReal, destReal, null, noLinks, brokenLinks);
  assertReplaceable(edits);

  /** @type {MoveResult} */
  const result = {
    kind: item.kind,
    id: item.id,
    vault: to.vault,
    from: source.slug,
    to: to.slug,
    fromPath: srcPath,
    path: destPath,
    tracePath,
    removedTracePath: staleTrace,
    projectFieldUpdated,
    pinUpdated:
      item.kind === "decision" && pinHolding(settings, String(item.id), to.vault, source.slug, srcPath) !== null,
    runIndexUpdated: runRow !== undefined,
    updatedLinks: [
      ...changes.map((change) => ({ path: destPath, ...change })),
      ...edits.flatMap((edit) => edit.changes.map((change) => ({ path: edit.filePath, ...change }))),
    ],
    brokenLinks,
    dryRun: req.dryRun === true,
  };
  const plan = {
    ...operationProjectOwner(to),
    fromSlug: source.slug,
    fromProjectDir: source.dir,
    fromProjectDirIdentity: statIdentity(source.dir),
    itemKind: item.kind,
    itemId: item.id,
    ...(runRow ? { producer: runRow.producer, runRow } : {}),
    relPath,
    srcPath,
    destPath,
    itemIdentity: isDir ? statIdentity(srcPath) : null,
    sourceSha256: raw ? sha256(raw) : null,
    contentSha256: raw ? sha256(rendered ?? raw) : null,
    hasPayload: rendered !== null,
    result,
  };
  return { plan, rendered };
}

/** Never overwrites a file that is not a trace. @param {string} projectDir @param {string} itemPath */
function assertTraceWritable(projectDir, itemPath) {
  const path = traceFilePath(itemPath);
  if (lstatSync(path, { throwIfNoEntry: false }) && !readTrace(projectDir, itemPath)) {
    throw errorFromKey("target_conflict", { path }, 4);
  }
}

/** @typedef {ReturnType<typeof planMove>["plan"]} MovePlan */
/** @typedef {MovePlan & Record<string, unknown> & { opId: string, phase: string, createdAt: string }} MoveIntent */

/**
 * Checks that both projects are still the active, unsealed folders the plan was made for, and that its paths follow.
 * @param {Settings} settings
 * @param {MoveIntent} intent
 */
function revalidateMove(settings, intent) {
  const conflict = () => errorFromKey("target_conflict", { path: intent.destPath }, 4);
  const { root } = requireVault(settings, intent.vault);
  const active = listCanonicalProjects(settings, { vault: intent.vault, includeArchived: false });
  /** @type {Array<[string, string, unknown, string]>} */
  const ends = [
    [intent.fromSlug, intent.fromProjectDir, intent.fromProjectDirIdentity, intent.srcPath],
    [intent.projectSlug, intent.projectDir, intent.projectDirIdentity, intent.destPath],
  ];
  for (const [slug, dir, identity, path] of ends) {
    const project = active.find((p) => p.slug === slug);
    if (!project) throw errorFromKey("project_not_found", { slug: `${intent.vault}/${slug}` }, 1);
    assertMovableProject(project);
    if (project.dir !== dir || path !== join(dir, ...intent.relPath.split("/"))) throw conflict();
    assertDirectoryIdentity(dir, identity);
    assertOwnedPath(root, dir, path);
    assertOwnedPath(root, dir, traceFilePath(path));
  }
  return root;
}

/** @param {MoveIntent} intent @param {string} path @param {(string | null)[]} digests */
function assertItemUnchanged(intent, path, digests) {
  if (intent.runRow) assertRunIntact(intent.runRow, path);
  if (intent.itemIdentity) {
    assertDirectoryIdentity(path, intent.itemIdentity);
  } else if (!lstatSync(path).isFile() || !digests.includes(sha256File(path))) {
    throw errorFromKey("target_conflict", { path }, 4);
  }
}

/**
 * Puts a moved run's row in the new project's index, then takes it out of the old one. Each index has its own
 * rank-4 lock, so they are held one after the other.
 * @param {Settings} settings
 * @param {MoveIntent} intent
 * @param {RunRow} row
 * @param {string} root
 */
async function moveRunRow(settings, intent, row, root) {
  const { stateDir } = settings;
  const { producer, id } = row;
  const newIndex = runIndexPath(intent.projectDir);
  const oldIndex = runIndexPath(intent.fromProjectDir);
  await withLock(stateDir, "index", indexLockName(dirname(newIndex)), () => {
    assertOwnedPath(root, dirname(newIndex), newIndex);
    const next = { ...row, stored_dir: intent.destPath };
    upsertJsonlAtomic(newIndex, next, (r) => JSON.stringify([r.producer, r.id]), { syncRoot: root });
    const check = verifyRequiredRunIndexes({
      bucketType: "assigned",
      destDir: intent.destPath,
      runsIndexPath: newIndex,
      unassignedIndexPath: null,
      unassignedBucket: null,
      producer,
      id,
      manifestSha256: row.manifest_sha256,
    });
    if (!check.ok) throw errorFromKey("run_verify_failed", { id, detail: check.error }, 1);
  });
  await withLock(stateDir, "index", indexLockName(dirname(oldIndex)), () => {
    assertOwnedPath(root, dirname(oldIndex), oldIndex);
    const rows = readJsonl(oldIndex);
    const kept = rows.filter((r) => r.producer !== producer || r.id !== id);
    if (kept.length !== rows.length) writeJsonlAtomic(oldIndex, kept, { syncRoot: root });
  });
}

/** @param {Settings} settings @param {MoveIntent} intent */
function moveDecisionPin(settings, intent) {
  const held = pinHolding(settings, String(intent.itemId), intent.vault, intent.fromSlug, intent.srcPath);
  if (!held) return;
  writeJsonAtomic(
    held.file,
    { ...held.pin, projectSlug: intent.projectSlug, path: intent.destPath, updatedAt: nowIsoUtc() },
    { mode: 0o600, dirMode: 0o700, syncRoot: settings.stateDir },
  );
}

/**
 * Completes a pending `project.move` (`moving` -> `updating` -> `linking` -> `committed`). Caller holds `vault-write`.
 * `noLinks` is what the caller's searches for links to this item remember. Without it, the first search is a full one.
 * @param {Settings} settings
 * @param {Record<string, unknown>} intent
 * @param {{ holdsDecisionLock?: boolean, noLinks?: Map<string, string> }} [opts]
 * @returns {Promise<MoveResult>}
 */
export async function finishPendingMoveOp(settings, intent, opts = {}) {
  if (intent.itemKind === "decision" && !opts.holdsDecisionLock) {
    return withLock(settings.stateDir, "decision", decisionLockName(String(intent.itemId)), () =>
      finishPendingMoveOp(settings, intent, { ...opts, holdsDecisionLock: true }),
    );
  }
  syncPendingOpIntent(settings.stateDir, intent);
  // An interrupted answer names the decisions at their place before this move.
  finishPendingDecisions(settings);
  let cur = /** @type {MoveIntent} */ (intent);
  const { stateDir } = settings;
  const { srcPath, destPath } = cur;
  const root = revalidateMove(settings, cur);
  const srcExists = lstatSync(srcPath, { throwIfNoEntry: false }) !== undefined;
  const destExists = lstatSync(destPath, { throwIfNoEntry: false }) !== undefined;
  if (srcExists === destExists || (srcExists && cur.phase !== "moving")) {
    throw errorFromKey("target_conflict", { path: destPath }, 4);
  }
  assertTraceWritable(cur.fromProjectDir, srcPath);
  const srcReal = realItemPath(srcPath);
  const destReal = realItemPath(destPath);
  const saved = cur.phase;
  if (saved !== "moving" && saved !== "updating" && saved !== "linking") {
    throw errorFromKey("target_conflict", { path: destPath }, 4);
  }
  // Before anything else changes. A first attempt has just searched under the same lock, and recovery looks again.
  const noLinks = opts.noLinks ?? new Map();
  if (!opts.noLinks) planLinkEdits(settings, cur.vault, srcReal, destReal, cur.opId, noLinks);

  if (cur.phase === "moving") {
    assertItemUnchanged(cur, srcExists ? srcPath : destPath, [cur.sourceSha256]);
    if (srcExists) {
      if (cur.runRow) ensurePrivateReservedDir(dirname(destPath), settings);
      mkdirDurable(dirname(destPath), 0o755, root);
      renameSync(srcPath, destPath);
    }
    fsyncDir(dirname(srcPath));
    fsyncDirAncestors(dirname(destPath), root);
    cur = { ...cur, phase: "updating", updatedAt: nowIsoUtc() };
    writeOpIntent(stateDir, cur);
  }

  if (cur.phase === "updating") {
    assertItemUnchanged(cur, destPath, [cur.sourceSha256, cur.contentSha256]);
    if (cur.contentSha256 && sha256File(destPath) !== cur.contentSha256) {
      const payloadPath = opPayloadPath(stateDir, cur.opId);
      if (!existsSync(payloadPath)) {
        throw errorFromKey("op_payload_missing", { opId: cur.opId, path: payloadPath }, 1);
      }
      const payload = readFileSync(payloadPath);
      if (sha256(payload) !== cur.contentSha256) throw errorFromKey("op_payload_mismatch", { opId: cur.opId }, 1);
      writeFileAtomic(destPath, payload, { mode: lstatSync(destPath).mode & 0o777, syncRoot: root });
      if (sha256File(destPath) !== cur.contentSha256) {
        throw errorFromKey("op_readback_mismatch", { path: destPath }, 1);
      }
    }
    if (cur.contentSha256) fsyncFile(destPath);
    if (cur.runRow) {
      // A run from before the deny list was set has no entries of its own yet.
      ensurePrivateReservedDir(dirname(destPath), settings);
      ensureRunDenyAcl(destPath, settings);
      await moveRunRow(settings, cur, cur.runRow, root);
    }
    if (cur.itemKind === "decision") {
      moveDecisionPin(settings, cur);
      moveMarksWithDecisions(settings, cur.vault, srcPath, destPath);
    }
    writeJsonAtomic(
      traceFilePath(srcPath),
      {
        schema: TRACE_SCHEMA,
        kind: cur.itemKind,
        id: cur.itemId,
        to_project: cur.projectSlug,
        to_path: cur.relPath,
        moved_at: cur.createdAt,
      },
      { syncRoot: root },
    );
    if (cur.result.removedTracePath && readTrace(cur.projectDir, destPath)) {
      unlinkSync(traceFilePath(destPath));
      fsyncDir(dirname(destPath));
    }
    cur = { ...cur, phase: "linking", updatedAt: nowIsoUtc() };
    writeOpIntent(stateDir, cur);
  }

  rewriteVaultMarkdownLinks(settings, srcReal, destReal, new Set([destReal]), noLinks);
  writeOpIntent(stateDir, { ...cur, status: "committed", phase: "committed", committedAt: commitTime() });
  removeOpPayload(stateDir, cur.opId);
  return cur.result;
}

/**
 * Moves one item to another active project of the same vault, or with `dryRun` only reports what would change.
 * @param {Settings} settings
 * @param {MoveRequest} params
 * @param {import("./ops.mjs").MutationInput} [request]
 * @returns {Promise<MoveResult>}
 */
export async function projectMove(settings, params, request = {}) {
  const req = { ...params, item: params.item.trim(), to: params.to.trim() };
  if (!req.item) throw errorFromKey("missing_argument", { name: "item" }, 2);
  if (!req.to) throw errorFromKey("missing_argument", { name: "--to" }, 2);
  if (req.dryRun) return planMove(settings, req).plan.result;
  const identity = mutationIdentity("project.move", req, request);
  /** @type {Map<string, string>} */
  const noLinks = new Map();
  if (!readOpIntent(settings.stateDir, identity.opId)) {
    // Reading every file of the vaults takes seconds, so it happens before the lock that all writes share. Under the
    // lock, the same search reads only what changed since.
    try {
      planMove(settings, req, noLinks);
    } catch {
      // The plan under the lock decides, and gives the exact error.
    }
  }
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing?.status === "committed") {
      assertReplayProjectUnsealed(settings, existing);
      // A crash right after the commit can leave the saved content behind.
      removeOpPayload(settings.stateDir, identity.opId);
      return /** @type {MoveResult} */ (existing.result);
    }
    if (existing) return finishPendingMoveOp(settings, existing);
    const { plan, rendered } = planMove(settings, req, noLinks);
    if (rendered !== null) writeOpPayload(settings.stateDir, identity.opId, rendered);
    const intent = {
      schema: OP_INTENT_SCHEMA,
      ...identity,
      ...plan,
      status: "pending",
      phase: "moving",
      createdAt: nowIsoUtc(),
    };
    writeOpIntent(settings.stateDir, intent);
    return finishPendingMoveOp(settings, intent, { noLinks });
  });
}
