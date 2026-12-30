// Traces that `project move` leaves where an item was: a small JSON file, `<old name>.moved`, that names the item's
// new project and path. No scan reads that extension, so a trace never counts as the item it points to.
import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { findProject, listCanonicalProjects } from "./charter.mjs";
import { assertRealPathInside, toPosixRel } from "./io.mjs";
import { scanTicketsForProjects } from "./ticket-inventory.mjs";
import { SIGNPOSTS, SLUG_RE } from "./vault-guard.mjs";

export const TRACE_SCHEMA = "projects.moved.v1";
export const TRACE_SUFFIX = ".moved";

/** @typedef {{ schema: string, kind: string, id: string | null, to_project: string, to_path: string, moved_at: string }} MoveTrace */

/** The trace beside an item's old place. Uppercase signpost names are lowered to pass the vault naming rules. @param {string} itemPath */
export function traceFilePath(itemPath) {
  const name = basename(itemPath);
  return join(dirname(itemPath), `${SIGNPOSTS.has(name) ? name.toLowerCase() : name}${TRACE_SUFFIX}`);
}

/** @param {string} path */
function isPresent(path) {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Reads the trace an item left at `itemPath`, or returns null when no valid trace is there.
 * @param {string} projectDir
 * @param {string} itemPath
 * @returns {MoveTrace | null}
 */
export function readTrace(projectDir, itemPath) {
  try {
    const path = assertRealPathInside(projectDir, traceFilePath(itemPath));
    if (!lstatSync(path).isFile()) return null;
    const trace = JSON.parse(readFileSync(path, "utf8"));
    if (
      trace?.schema !== TRACE_SCHEMA ||
      typeof trace.kind !== "string" ||
      (trace.id !== null && typeof trace.id !== "string") ||
      typeof trace.to_project !== "string" ||
      !SLUG_RE.test(trace.to_project) ||
      typeof trace.to_path !== "string" ||
      trace.to_path.split("/").some((/** @type {string} */ part) => !part || part === "." || part === "..")
    ) {
      return null;
    }
    return trace;
  } catch {
    return null;
  }
}

/**
 * Follows the traces left at `relPath` to where the item is now. Returns null when something is still at that path,
 * when no trace is there, or when the trail ends. Destinations are found by slug or alias, so a renamed project
 * still resolves, and tickets by ID, because closing one moves its file.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {import("./charter.mjs").ProjectRecord} project
 * @param {string} relPath
 * @param {{ scopedRead?: boolean }} [opts]
 * @returns {{ project: import("./charter.mjs").ProjectRecord, relPath: string, path: string } | null}
 */
export function followTrace(settings, project, relPath, opts = {}) {
  const scope = { vault: project.vault, includeArchived: true, scopedRead: opts.scopedRead === true };
  /** @type {Set<string>} */
  const seen = new Set();
  let cur = { project, relPath, path: join(project.dir, ...relPath.split("/")) };
  while (!isPresent(cur.path)) {
    const trace = seen.has(cur.path) ? null : readTrace(cur.project.dir, cur.path);
    if (!trace) return null;
    seen.add(cur.path);
    if (trace.kind === "ticket") {
      const projects = listCanonicalProjects(settings, scope);
      const ticket = scanTicketsForProjects(projects).find((t) => t.id === trace.id);
      const owner = projects.find((p) => ticket?.path.startsWith(join(p.dir, "tickets")));
      if (!ticket || !owner) return null;
      cur = { project: owner, relPath: toPosixRel(owner.dir, ticket.path), path: ticket.path };
    } else {
      let next;
      try {
        next = findProject(settings, trace.to_project, scope);
      } catch {
        return null;
      }
      cur = { project: next, relPath: trace.to_path, path: join(next.dir, ...trace.to_path.split("/")) };
    }
  }
  return seen.size > 0 ? cur : null;
}
