// Finds the active project whose charter names a repository. Strictly read-only.
import { listCanonicalProjects } from "./charter.mjs";

/**
 * @typedef {{ owner: string | null, name: string }} RepositoryRef
 * @typedef {import("./charter.mjs").ProjectRecord} ProjectRecord
 */

/**
 * Reads the owner and name out of a bare name, an `owner/name`, or a repository address, in lower case.
 * @param {string} value
 * @returns {RepositoryRef | null}
 */
export function parseRepository(value) {
  const text = value.trim().toLowerCase();
  // An address starts with scheme://host/, or with [user@]host: as ssh and scp write it.
  const withoutHost = text.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*|^[^/:]+:/, "");
  const parts = withoutHost
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  // Without a scheme, only a dotted first part in front of an owner and a name is a host.
  if (withoutHost === text && parts.length > 2 && parts[0]?.includes(".")) parts.shift();
  const name = parts.pop();
  return name ? { owner: parts.join("/") || null, name } : null;
}

/** @param {RepositoryRef} ref */
export function repositoryLabel(ref) {
  return ref.owner ? `${ref.owner}/${ref.name}` : ref.name;
}

/**
 * Owners decide only when both sides name one. `repositoryOwners` lists the names of one account.
 * @param {RepositoryRef} a
 * @param {RepositoryRef} b
 * @param {string[]} repositoryOwners
 */
function sameRepository(a, b, repositoryOwners) {
  if (a.name !== b.name) return false;
  if (!a.owner || !b.owner || a.owner === b.owner) return true;
  return repositoryOwners.includes(a.owner) && repositoryOwners.includes(b.owner);
}

/** @param {{ repos?: string[] }} project @returns {RepositoryRef[]} */
function projectRepositories(project) {
  return (project.repos ?? []).map(parseRepository).filter((ref) => ref !== null);
}

/**
 * `projects` is the active project list when the caller already has it.
 * A sealed project can never take a filing, so it decides the result only when no live project names the repository.
 * @template {{ sealed: boolean, repos?: string[] }} [Project=ProjectRecord]
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {RepositoryRef} ref
 * @param {{ vault?: string | null, projects?: Project[] }} [opts]
 * @returns {{ result: "matched" | "unmatched" | "ambiguous" | "sealed", projects: Project[] }}
 */
export function matchRepository(settings, ref, opts = {}) {
  const active = opts.projects ?? /** @type {any[]} */ (listCanonicalProjects(settings, { vault: opts.vault ?? null }));
  const claimants = active.filter((project) =>
    projectRepositories(project).some((own) => sameRepository(own, ref, settings.repositoryOwners)),
  );
  const live = claimants.filter((project) => !project.sealed);
  if (live.length > 0) return { result: live.length === 1 ? "matched" : "ambiguous", projects: live };
  return { result: claimants.length > 0 ? "sealed" : "unmatched", projects: claimants };
}

/**
 * Lists each pair of live active projects that name the same repository.
 * @param {ProjectRecord[]} projects
 * @param {string[]} repositoryOwners
 * @returns {{ first: ProjectRecord, second: ProjectRecord, repository: string }[]}
 */
export function sharedRepositories(projects, repositoryOwners) {
  const live = projects
    .filter((project) => !project.archived && !project.sealed)
    .map((project) => ({ project, refs: projectRepositories(project) }));
  return live.flatMap(({ project: first, refs }, i) =>
    live.slice(i + 1).flatMap(({ project: second, refs: others }) => {
      const shared = refs.filter((ref) => others.some((other) => sameRepository(ref, other, repositoryOwners)));
      return [...new Set(shared.map((ref) => ref.name))].map((repository) => ({ first, second, repository }));
    }),
  );
}
