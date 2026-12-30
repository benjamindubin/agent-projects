// The session's project: `project open` records it per agent session, and the run filer uses it for runs whose
// working folder names no project of its own, such as a run from the folder every session starts in.
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isPathInside, resolveWithExistingRealpath, writeJsonAtomic } from "./io.mjs";
import { matchFolderMap } from "./settings.mjs";

export const SESSION_PROJECT_SCHEMA = "projects.session-project.v1";

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Returns the record path for a session id, or null when the id is missing or unsafe as a file name.
 * @param {string} stateDir
 * @param {string | null | undefined} sessionId
 * @returns {string | null}
 */
function recordPath(stateDir, sessionId) {
  const id = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!SESSION_ID.test(id)) return null;
  return join(stateDir, "sessions", `${id}.json`);
}

/**
 * Records the project a session opened. Last open wins.
 * @param {string} stateDir
 * @param {string | null | undefined} sessionId
 * @param {{ project: string, vault: string }} opened
 * @returns {boolean} whether a record was written
 */
export function recordSessionProject(stateDir, sessionId, opened) {
  const path = recordPath(stateDir, sessionId);
  if (path === null) return false;
  writeJsonAtomic(
    path,
    {
      schema: SESSION_PROJECT_SCHEMA,
      sessionId: String(sessionId).trim(),
      project: opened.project,
      vault: opened.vault,
      openedAt: new Date().toISOString(),
    },
    { mode: 0o600, dirMode: 0o700, syncRoot: stateDir },
  );
  return true;
}

/**
 * Reads the project a session opened. A missing or unreadable record means the session opened none.
 * @param {string} stateDir
 * @param {string | null | undefined} sessionId
 * @returns {{ project: string, vault: string } | null}
 */
export function readSessionProject(stateDir, sessionId) {
  const path = recordPath(stateDir, sessionId);
  if (path === null || !existsSync(path)) return null;
  try {
    const rec = JSON.parse(readFileSync(path, "utf8"));
    if (rec?.schema !== SESSION_PROJECT_SCHEMA || rec.sessionId !== String(sessionId).trim()) return null;
    if (typeof rec.project !== "string" || !rec.project.trim() || typeof rec.vault !== "string") return null;
    return { project: rec.project, vault: rec.vault };
  } catch {
    return null;
  }
}

/**
 * Names the project a folder belongs to by configuration alone: its folderMap entry (a git worktree counts as its
 * main clone) or the project folder it sits in inside a vault.
 * @param {string | null} folder
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @returns {string | null} "<vault>/<project>"
 */
function projectOfFolder(folder, settings) {
  if (!folder) return null;
  const mapped = matchFolderMap(folder, settings.folderMap);
  if (mapped) return `${mapped.vault}/${mapped.project}`;
  const real = resolveWithExistingRealpath(folder);
  for (const [name, vault] of Object.entries(settings.vaults)) {
    const projectsRoot = resolveWithExistingRealpath(join(vault.root, vault.projectsDir));
    if (real !== projectsRoot && isPathInside(projectsRoot, real)) {
      return `${name}/${relative(projectsRoot, real).split(sep)[0]}`;
    }
  }
  return null;
}

/**
 * Decides whether a run files to its session's project. It does when the run names no project or vault of its own
 * that disagrees, and its working folder names no project other than the session folder's.
 * @param {{
 *   explicitProject: string | null,
 *   explicitVault: string | null,
 *   attestedCwd: string | null,
 *   attestedSession: string | null,
 *   sessionProject: { project: string, vault: string } | null,
 *   settings: import("./settings.mjs").ResolvedSettings,
 * }} facts
 * @returns {{ explicitProject: string, explicitVault: string } | null}
 */
export function sessionProjectRoute(facts) {
  const { sessionProject, settings } = facts;
  if (sessionProject === null || facts.explicitProject !== null) return null;
  if (facts.attestedCwd === null && facts.attestedSession === null) return null;
  if (facts.explicitVault !== null && facts.explicitVault !== sessionProject.vault) return null;
  const cwdProject = projectOfFolder(facts.attestedCwd, settings);
  if (cwdProject !== null && cwdProject !== projectOfFolder(facts.attestedSession, settings)) return null;
  return { explicitProject: sessionProject.project, explicitVault: sessionProject.vault };
}
