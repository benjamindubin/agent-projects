// Single unified routing precedence table governing decision, delegated-run, and review filing.
// Consumes ONLY per-path attested inputs (attestedCwd / attestedSession); unattested paths must be null.
import { join } from "node:path";
import { preferredMatches } from "./charter.mjs";
import { isPathInside, resolveWithExistingRealpath } from "./io.mjs";
import { matchRepository, parseRepository } from "./repository-match.mjs";
import { findVaultContainingPath, matchFolderMap } from "./settings.mjs";

export const UNASSIGNED_INDEX_SCHEMA = "projects.unassigned-index.v1";

/**
 * @typedef {{
 *   slug: string,
 *   vault: string,
 *   sealed: boolean,
 *   archived?: boolean,
 *   aliases: string[],
 *   dir: string,
 *   repos?: string[],
 * }} ProjectRef
 *
 * @typedef {{
 *   kind: "decision" | "run" | "review",
 *   op?: "write" | "interpret",
 *   repository?: string | null,
 *   explicitVault: string | null,
 *   explicitProject: string | null,
 *   attestedCwd: string | null,
 *   attestedSession: string | null,
 *   attestedCwdGitRoot?: string | null,
 *   attestedSessionGitRoot?: string | null,
 *   originFolderMap?: import("./settings.mjs").FolderMapEntry[] | null,
 *   settings: import("./settings.mjs").ResolvedSettings,
 *   projects: ProjectRef[],
 * }} RoutingInput
 *
 * @typedef {{
 *   bucketType: "assigned" | "unassigned" | "reject-sealed",
 *   vault: string | null,
 *   project: ProjectRef | null,
 *   unassignedBucket: string | null,
 *   reason: string,
 * }} RoutingDecision
 */

/** @param {ProjectRef} project @param {string} vault @param {string} reason @returns {RoutingDecision} */
function assigned(project, vault, reason) {
  return { bucketType: "assigned", vault, project, unassignedBucket: null, reason };
}

/**
 * The bucket is the vault's, or `unknown` when no vault is known.
 * @param {string} reason
 * @param {string | null} [vault]
 * @param {ProjectRef | null} [project]
 * @returns {RoutingDecision}
 */
function unassigned(reason, vault = null, project = null) {
  return { bucketType: "unassigned", vault, project, unassignedBucket: vault ?? "unknown", reason };
}

/** @param {ProjectRef} project @param {string} vault @param {string} reason @returns {RoutingDecision} */
function rejectSealed(project, vault, reason) {
  return { bucketType: "reject-sealed", vault, project, unassignedBucket: null, reason };
}

/**
 * Matches an explicit project name against project slugs and aliases, keeping only the best-ranked matches.
 * @param {string} query
 * @param {ProjectRef[]} projects
 * @param {string | null} vaultFilter
 * @returns {ProjectRef[]}
 */
function findMatchingProjects(query, projects, vaultFilter) {
  const q = query.trim().toLowerCase();
  return preferredMatches(
    projects.filter((p) => vaultFilter === null || p.vault === vaultFilter),
    (p) => p.slug.toLowerCase() === q,
    (p) => p.aliases.some((a) => a.toLowerCase() === q),
  );
}

/**
 * Resolves a single attested path (and optional pre-resolved origin git root) against folderMap entries.
 * @param {string | null} pathVal
 * @param {string | null} gitRootVal
 * @param {import("./settings.mjs").FolderMapEntry[]} effectiveMap
 */
function resolveMappedPath(pathVal, gitRootVal, effectiveMap) {
  if (!pathVal) return null;
  const direct = matchFolderMap(pathVal, effectiveMap);
  const fromGit = gitRootVal ? matchFolderMap(gitRootVal, effectiveMap) : null;
  if (direct && fromGit) {
    return direct.matchedPath.length >= fromGit.matchedPath.length ? direct : fromGit;
  }
  return direct ?? fromGit;
}

/**
 * Resolves an attested path inside an active canonical project directory (`<vault.root>/<projectsDir>/<slug>`).
 * @param {string | null} pathVal
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {ProjectRef[]} projects
 * @param {string | null} vaultFilter
 * @returns {ProjectRef | null}
 */
function resolveVaultProjectPath(pathVal, settings, projects, vaultFilter) {
  if (!pathVal) return null;
  const resolved = resolveWithExistingRealpath(pathVal);
  /** @type {{ project: ProjectRef, len: number } | null} */
  let best = null;
  for (const proj of projects) {
    if (vaultFilter !== null && proj.vault !== vaultFilter) continue;
    const vaultCfg = settings.vaults[proj.vault];
    if (!vaultCfg) continue;
    const projectsRoot = resolveWithExistingRealpath(join(vaultCfg.root, vaultCfg.projectsDir));
    const projDir = resolveWithExistingRealpath(proj.dir);
    if (!isPathInside(projectsRoot, projDir) || projDir === projectsRoot) continue;
    if (isPathInside(projDir, resolved)) {
      if (!best || projDir.length > best.len) {
        best = { project: proj, len: projDir.length };
      }
    }
  }
  return best?.project ?? null;
}

/**
 * Rows 13-16: a review goes to the live project whose charter names its repository, and by nothing else.
 * @param {RoutingInput} input
 * @returns {RoutingDecision}
 */
function resolveRepositoryTarget(input) {
  const ref = parseRepository(input.repository ?? "");
  const { result, projects } = ref
    ? matchRepository(input.settings, ref, { projects: input.projects })
    : { result: "unmatched", projects: [] };
  const only = projects.length === 1 ? /** @type {ProjectRef} */ (projects[0]) : null;
  if (result === "matched" && only) {
    return assigned(only, only.vault, "charter-repository");
  }
  if (result === "sealed") {
    return unassigned("sealed-project", only?.vault ?? null, only);
  }
  return unassigned(result === "ambiguous" ? "ambiguous-repository" : "unknown-repository");
}

/**
 * Resolves routing destination strictly according to the unified precedence table.
 * @param {RoutingInput} input
 * @returns {RoutingDecision}
 */
export function resolveFilingTarget(input) {
  const { kind, op = "write", settings, projects } = input;
  if (kind === "review") return resolveRepositoryTarget(input);
  const namedVault = input.explicitVault?.trim() ? input.explicitVault.trim() : null;
  const explicitProject = input.explicitProject?.trim() ? input.explicitProject.trim() : null;
  const attestedCwd = input.attestedCwd?.trim() ? input.attestedCwd.trim() : null;
  const attestedSession = input.attestedSession?.trim() ? input.attestedSession.trim() : null;
  const attestedCwdGitRoot = input.attestedCwdGitRoot?.trim() ? input.attestedCwdGitRoot.trim() : null;
  const attestedSessionGitRoot = input.attestedSessionGitRoot?.trim() ? input.attestedSessionGitRoot.trim() : null;

  const isConfiguredVault = (/** @type {string} */ v) => Object.hasOwn(settings.vaults, v);

  // Row 1: an unknown explicit vault without a project -> unassigned/unknown immediately. Beside a project, a vault name
  // that no setting knows says nothing, so rows 6-8 route by the project alone.
  const explicitVault = namedVault !== null && isConfiguredVault(namedVault) ? namedVault : null;
  if (namedVault !== null && explicitVault === null && explicitProject === null) {
    return unassigned("unknown-vault");
  }

  // Rows 2-8: explicitProject supersedes attestedCwd / attestedSession.
  if (explicitProject !== null) {
    if (explicitVault !== null) {
      const inVault = findMatchingProjects(explicitProject, projects, explicitVault);
      if (inVault.length === 1) {
        const match = /** @type {ProjectRef} */ (inVault[0]);
        if (!match.sealed) {
          // Row 2
          return assigned(match, explicitVault, "explicit-project");
        }
        // Row 3
        if (kind === "decision" && op === "interpret") {
          return rejectSealed(match, explicitVault, "sealed-project");
        }
        return unassigned("sealed-project", explicitVault, match);
      }
      if (inVault.length > 1) {
        return unassigned("ambiguous-project");
      }
      // Not in explicitVault: check if it exists in another vault (Row 4 vs Row 5).
      const elsewhere = findMatchingProjects(explicitProject, projects, null);
      if (elsewhere.length > 0) {
        return unassigned("contradictory-domain");
      }
      return unassigned("unknown-project", explicitVault);
    }

    // explicitVault === null (Rows 6-8)
    const acrossAll = findMatchingProjects(explicitProject, projects, null);
    if (acrossAll.length === 1) {
      const match = /** @type {ProjectRef} */ (acrossAll[0]);
      if (!match.sealed) {
        // Row 6
        return assigned(match, match.vault, "explicit-project");
      }
      // Row 7
      if (kind === "decision" && op === "interpret") {
        return rejectSealed(match, match.vault, "sealed-project");
      }
      return unassigned("sealed-project", match.vault, match);
    }
    // Row 8: ambiguous or unknown with no explicit vault
    return unassigned(acrossAll.length > 1 ? "ambiguous-project" : "unknown-project");
  }

  // Row 9: explicitProject is null and NO attested origin paths exist.
  if (attestedCwd === null && attestedSession === null) {
    return unassigned("unattested-origin");
  }

  const effectiveMap =
    Array.isArray(input.originFolderMap) && input.originFolderMap.length > 0
      ? [...input.originFolderMap, ...settings.folderMap]
      : settings.folderMap;

  const mappedCwd = resolveMappedPath(attestedCwd, attestedCwdGitRoot, effectiveMap);
  const mappedSession = resolveMappedPath(attestedSession, attestedSessionGitRoot, effectiveMap);
  const vaultOfCwd = mappedCwd?.vault ?? findVaultContainingPath(attestedCwd, settings.vaults);
  const vaultOfSession = mappedSession?.vault ?? findVaultContainingPath(attestedSession, settings.vaults);

  /**
   * Resolves a single attested origin path via folderMap first, then canonical `<vault>/<projectsDir>/<slug>` path.
   * @param {string | null} pathVal
   * @param {{ vault: string, project: string, matchedPath: string } | null} mapped
   * @param {string | null} vaultFilter
   * @returns {{ match: ProjectRef, vault: string, reason: "folder-map" | "vault-project-path" } | null}
   */
  const resolveOriginTarget = (pathVal, mapped, vaultFilter) => {
    if (mapped && (vaultFilter === null || mapped.vault === vaultFilter) && isConfiguredVault(mapped.vault)) {
      const target = findMatchingProjects(mapped.project, projects, mapped.vault);
      if (target.length === 1) {
        return { match: /** @type {ProjectRef} */ (target[0]), vault: mapped.vault, reason: "folder-map" };
      }
    }
    const vaultProject = resolveVaultProjectPath(pathVal, settings, projects, vaultFilter);
    if (vaultProject && isConfiguredVault(vaultProject.vault)) {
      return { match: vaultProject, vault: vaultProject.vault, reason: "vault-project-path" };
    }
    return null;
  };

  /**
   * Converts a resolved origin project match into a RoutingDecision honoring sealed-project rules.
   * @param {{ match: ProjectRef, vault: string, reason: "folder-map" | "vault-project-path" }} resolved
   * @returns {RoutingDecision}
   */
  const decideOriginProject = (resolved) => {
    if (!resolved.match.sealed) {
      return assigned(resolved.match, resolved.vault, resolved.reason);
    }
    if (input.kind === "decision" && input.op === "interpret") {
      return rejectSealed(resolved.match, resolved.vault, "sealed-project-interpret");
    }
    return unassigned("sealed-project", resolved.vault, resolved.match);
  };

  // Row 10: explicitVault is set -> ANY non-null attested origin vault differing from explicitVault is contradictory -> unknown.
  if (explicitVault !== null) {
    if (
      (vaultOfCwd !== null && vaultOfCwd !== explicitVault) ||
      (vaultOfSession !== null && vaultOfSession !== explicitVault)
    ) {
      return unassigned("contradictory-domain");
    }
    const resolved =
      resolveOriginTarget(attestedCwd, mappedCwd, explicitVault) ??
      resolveOriginTarget(attestedSession, mappedSession, explicitVault);
    if (resolved) return decideOriginProject(resolved);
    return unassigned("unmapped-in-vault", explicitVault);
  }

  // Row 11: explicitVault is null and attested cwd vs session belong to different vaults -> contradictory -> unknown.
  if (vaultOfCwd !== null && vaultOfSession !== null && vaultOfCwd !== vaultOfSession) {
    return unassigned("contradictory-domain");
  }

  // Row 12: explicitVault is null and attested vaults do not conflict. Attested cwd wins over attested session in same vault.
  const resolved =
    resolveOriginTarget(attestedCwd, mappedCwd, vaultOfCwd) ??
    resolveOriginTarget(attestedSession, mappedSession, vaultOfSession);
  if (resolved) return decideOriginProject(resolved);

  const fallbackVault = vaultOfCwd ?? vaultOfSession;
  if (fallbackVault !== null && isConfiguredVault(fallbackVault)) {
    return unassigned("unmapped-in-vault", fallbackVault);
  }

  return unassigned("unmapped-origin");
}

/**
 * Returns the unassigned bucket directory paths for decisions, reviews, runs, and indexes.
 * @param {string} unassignedRoot
 * @param {string} bucket
 */
export function unassignedBucketPaths(unassignedRoot, bucket) {
  const bucketDir = join(unassignedRoot, bucket);
  return {
    bucketDir,
    decisionsDir: join(bucketDir, "decisions"),
    reviewsDir: join(bucketDir, "reviews"),
    runsDir: join(bucketDir, "runs"),
    runsIndexPath: join(bucketDir, "runs", "runs-index.jsonl"),
    unassignedIndexPath: join(bucketDir, "unassigned-index.jsonl"),
  };
}
