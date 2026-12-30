// Canonical project creation, inspection, path preflight, read-only health checks, archiving,
// and ticket allocation/listing/claiming/closing with durable intent recovery.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { stringify } from "yaml";
import {
  findProject,
  generateProjectId,
  listCanonicalProjects,
  patchYamlFrontmatter,
  planProjectCharterUpdate,
  readProjectDir,
  splitFrontmatter,
  VALID_PROJECT_STATUSES,
  verifySealedManifest,
} from "./charter.mjs";
import { parseDecisionRecord } from "./decision-parser.mjs";
import {
  assertOwnedPath,
  newOpId,
  nowIsoUtc,
  payloadDigest,
  readJsonl,
  sha256,
  statIdentity,
  todayUtcDate,
  toKebabSlug,
  toPosixRel,
} from "./io.mjs";
import { withLock } from "./lock.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import {
  assertReplayProjectUnsealed,
  checkOpId,
  finishEarlierWrites,
  finishFilingsInto,
  finishPendingArchiveOp,
  finishPendingFilePublishOp,
  finishPendingFileReplacement,
  finishPendingProjectNew,
  finishPendingTicketCloseOp,
  listOps,
  listPendingReservedTicketIds,
  mutationIdentity,
  OP_INTENT_SCHEMA,
  operationProjectOwner,
  projectDirsForCreation,
  replaceFileWithIntent,
  validateMutationOpId,
  writeOpIntent,
  writeOpPayload,
} from "./ops.mjs";
import { matchRepository, parseRepository, repositoryLabel, sharedRepositories } from "./repository-match.mjs";
import { MANIFEST_FILENAME } from "./run-verify.mjs";
import { requireVault } from "./settings.mjs";
import { parseTicketIdBigInt, scanTicketInventoryForProjects, scanTicketsForProjects } from "./ticket-inventory.mjs";
import { followTrace, readTrace, TRACE_SUFFIX } from "./trace.mjs";
import {
  assertValidFileName,
  assertVaultPathCompliant,
  KEBAB_SEGMENT_RE,
  PROJECT_ID_RE,
  PROJECT_KEY_RE,
  SIGNPOSTS,
  SLUG_RE,
} from "./vault-guard.mjs";

export const CLOSED_TICKET_STATUSES = new Set(["done", "closed", "retired"]);
export const LIVE_CLAIM_STATUSES = new Set(["in-progress", "in_progress", "claimed"]);

export { parseTicketIdParts, scanTicketsForProjects } from "./ticket-inventory.mjs";

/**
 * Read-only project listing.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ vault?: string | null, includeArchived?: boolean }} [opts]
 */
export function projectList(settings, opts = {}) {
  return listCanonicalProjects(settings, { ...opts, scopedRead: true }).map((p) => ({
    slug: p.slug,
    vault: p.vault,
    key: p.key,
    projectId: p.projectId,
    status: p.status,
    archived: p.archived,
    sealed: p.sealed,
    schema: p.schema,
    schemaMatched: p.schemaMatched,
    purpose: p.purpose,
    repo: p.repo,
    repos: p.repos,
    aliases: p.aliases,
    dir: p.dir,
  }));
}

/**
 * Read-only single project detail.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {{ vault?: string | null, includeArchived?: boolean }} [opts]
 */
export function projectShow(settings, slugOrId, opts = {}) {
  return findProject(settings, slugOrId, { ...opts, includeArchived: opts.includeArchived ?? true, scopedRead: true });
}

/**
 * Reads projects and their tickets without a lock. A writer can move a file or a project folder during the read, so a
 * vanished file or folder, or a ticket seen twice, is read once more before it is reported.
 * @param {() => import("./charter.mjs").ProjectRecord[]} listProjects
 */
function readTickets(listProjects) {
  const projects = listProjects();
  const inventory = scanTicketInventoryForProjects(projects);
  const ids = new Set(inventory.tickets.map((t) => t.id));
  if (!inventory.vanished && ids.size === inventory.tickets.length && projects.every((p) => existsSync(p.dir))) {
    return { projects, ...inventory };
  }
  const again = listProjects();
  return { projects: again, ...scanTicketInventoryForProjects(again) };
}

/**
 * Read-only structured session-start context for a project (`project open`).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {{ vault?: string | null }} [opts]
 */
export function projectOpen(settings, slugOrId, opts = {}) {
  const { projects, tickets } = readTickets(() => [
    findProject(settings, slugOrId, { vault: opts.vault ?? null, includeArchived: true }),
  ]);
  const project = /** @type {import("./charter.mjs").ProjectRecord} */ (projects[0]);
  const openTickets = tickets
    .filter((t) => !CLOSED_TICKET_STATUSES.has(t.status))
    .map((t) => ({ id: t.id, status: t.status, title: t.title, owner: t.owner, path: t.path }));

  const handoffsDir = join(project.dir, "handoffs");
  let newestHandoff = null;
  if (existsSync(handoffsDir)) {
    const files = readdirSync(handoffsDir)
      .filter((f) => f.endsWith(".md") && !f.startsWith("."))
      .sort();
    if (files.length > 0) newestHandoff = join(handoffsDir, /** @type {string} */ (files.at(-1)));
  }

  const decisionsDir = join(project.dir, "decisions");
  const decisionCount = existsSync(decisionsDir)
    ? readdirSync(decisionsDir).filter((f) => f.endsWith(".md") && !f.startsWith(".")).length
    : 0;

  return {
    slug: project.slug,
    vault: project.vault,
    key: project.key,
    projectId: project.projectId,
    status: project.status,
    archived: project.archived,
    sealed: project.sealed,
    owner: project.owner,
    purpose: project.purpose,
    repo: project.repo,
    repos: project.repos,
    codePath: project.codePath,
    aliases: project.aliases,
    knowledgePointers: project.knowledgePointers,
    relatedProjects: project.relatedProjects,
    dir: project.dir,
    charterPath: project.charterPath,
    newestHandoff,
    decisionCount,
    openTicketsCount: openTickets.length,
    openTickets,
  };
}

/** `project path --class` values and the folder each one names inside a project. @type {Record<string, string>} */
const CLASS_DIRS = {
  root: ".",
  plan: "plans",
  plans: "plans",
  wayfinder: "maps",
  spec: "specs",
  specs: "specs",
  decision: "decisions",
  decisions: "decisions",
  design: "design",
  designs: "design",
  map: "maps",
  maps: "maps",
  handoff: "handoffs",
  handoffs: "handoffs",
  ticket: "tickets/build",
  tickets: "tickets/build",
  work: "work",
  artifact: "artifacts",
  artifacts: "artifacts",
  evidence: "evidence",
  review: "evidence/reviews",
  reviews: "evidence/reviews",
};
const REVIEW_RECORDS_CLASS = "review-records";

/**
 * Resolves a `--class` value to its folder inside a project.
 * @param {string | null | undefined} artifactClass
 * @param {string | null} repositoryName
 */
function resolveClassDir(artifactClass, repositoryName) {
  const cls = (artifactClass ?? "root").trim().toLowerCase();
  if (cls === REVIEW_RECORDS_CLASS) {
    if (!repositoryName) throw errorFromKey("missing_argument", { name: "--repo" }, 2);
    return { cls, dir: `evidence/reviews/.records/${repositoryName}.git` };
  }
  const dir = Object.hasOwn(CLASS_DIRS, cls) ? CLASS_DIRS[cls] : undefined;
  if (!dir) {
    const known = [...Object.keys(CLASS_DIRS), REVIEW_RECORDS_CLASS].join(", ");
    throw errorFromKey(
      "invalid_argument",
      { name: "--class", detail: `unsupported class ${cls}; expected one of ${known}` },
      2,
    );
  }
  return { cls, dir };
}

/**
 * Checks the class folder, or a named file in it, against the vault rules and returns its path.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {import("./charter.mjs").ProjectRecord} project
 * @param {string} dir
 * @param {string | null | undefined} name
 */
function preflightClassPath(settings, project, dir, name) {
  const base = join(project.dir, dir);
  if (name) assertValidFileName(name);
  const candidate = name ? join(base, name) : base;
  const preflightTarget = name ? candidate : join(candidate, "probe.md");
  assertVaultPathCompliant(requireVault(settings, project.vault), preflightTarget, { prospective: true });
  return candidate;
}

/**
 * Computes and preflights a canonical artifact path inside a project (`project path`, strictly read-only).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {{ vault?: string | null, artifactClass?: string | null, name?: string | null }} [opts]
 */
export function projectPath(settings, slugOrId, opts = {}) {
  const project = findProject(settings, slugOrId, { vault: opts.vault ?? null, includeArchived: true });
  const { cls, dir } = resolveClassDir(opts.artifactClass, null);
  const candidate = preflightClassPath(settings, project, dir, opts.name);
  const moved = opts.name ? followTrace(settings, project, toPosixRel(project.dir, candidate)) : null;
  const owner = moved?.project ?? project;
  return {
    slug: owner.slug,
    vault: owner.vault,
    artifactClass: cls,
    path: moved?.path ?? candidate,
    sealed: owner.sealed,
    ...(moved ? { movedFrom: candidate } : {}),
  };
}

export const REPOSITORY_PATH_SCHEMA = "projects.repository-path.v1";

/**
 * Finds the active project whose charter names a repository, then answers as `projectPath` does. A repository that
 * leads to no path is an answer with a reason, not an error, so it reaches the caller whole over every transport.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} repo
 * @param {{ vault?: string | null, artifactClass?: string | null, name?: string | null }} [opts]
 */
export function projectPathForRepository(settings, repo, opts = {}) {
  const ref = parseRepository(repo);
  if (!ref) throw errorFromKey("invalid_argument", { name: "--repo", detail: "names no repository" }, 2);
  const { cls, dir } = resolveClassDir(opts.artifactClass, ref.name);
  const { result, projects } = matchRepository(settings, ref, { vault: opts.vault ?? null });
  const only = projects.length === 1 ? projects[0] : undefined;
  const repository = repositoryLabel(ref);
  const claimants = projects.map((p) => `${p.vault}/${p.slug}`).join(", ");
  return {
    schema: REPOSITORY_PATH_SCHEMA,
    result,
    repository,
    artifactClass: cls,
    slug: only?.slug ?? null,
    vault: only?.vault ?? null,
    path: only && result === "matched" ? preflightClassPath(settings, only, dir, opts.name) : null,
    reason: result === "matched" ? null : msg("notices", `repository_${result}`, { repository, projects: claimants }),
    projects: projects.map((p) => ({ slug: p.slug, vault: p.vault })),
  };
}

/**
 * Strictly read-only scan of active projects' live `decisions/*.md` files for duplicate decision IDs per vault.
 * Ignores archived projects, `evidence/`, symlinks, dotfiles, and non-Markdown entries, and writes zero bytes.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {readonly import("./charter.mjs").ProjectRecord[]} projects
 * @returns {string[]}
 */
function checkLiveDuplicateDecisions(settings, projects) {
  /** @type {Map<string, { vault: string, id: string, entries: { path: string, digest: string }[] }>} */
  const groups = new Map();

  for (const p of projects) {
    if (p.archived) continue;
    const decisionsDir = join(p.dir, "decisions");
    if (!existsSync(decisionsDir)) continue;
    try {
      const dirSt = lstatSync(decisionsDir);
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue;
    } catch {
      continue;
    }

    /** @type {import("node:fs").Dirent[]} */
    let entries;
    try {
      entries = readdirSync(decisionsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }

    for (const ent of entries) {
      if (ent.name.startsWith(".") || !ent.name.endsWith(".md")) continue;
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      const fullPath = join(decisionsDir, ent.name);
      /** @type {Buffer} */
      let raw;
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        raw = readFileSync(fullPath);
      } catch {
        continue;
      }
      const parsed = parseDecisionRecord(
        raw.toString("utf8"),
        { vault: p.vault, projectSlug: p.slug, archived: false, filename: ent.name },
        settings.decisionParser,
      );
      if (!parsed.decisionId) continue;
      const groupKey = `${p.vault}\0${parsed.decisionId}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { vault: p.vault, id: parsed.decisionId, entries: [] };
        groups.set(groupKey, group);
      }
      group.entries.push({ path: fullPath, digest: sha256(raw) });
    }
  }

  /** @type {string[]} */
  const warnings = [];
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key);
    if (!group || group.entries.length <= 1) continue;
    group.entries.sort((a, b) => a.path.localeCompare(b.path));
    const firstDigest = group.entries[0]?.digest;
    const identical = group.entries.every((e) => e.digest === firstDigest);
    warnings.push(
      msg("warnings", identical ? "check_duplicate_decision_id_identical" : "check_duplicate_decision_id_differing", {
        id: group.id,
        vault: group.vault,
        count: group.entries.length,
        paths: group.entries.map((e) => e.path).join(", "),
      }),
    );
  }
  return warnings;
}

/**
 * Lists what sits outside a project's layout: entries in work/ that are not filed runs, and root entries that are
 * neither a standard folder nor a signpost. Dot entries are operational and never listed.
 * @param {string} dir
 * @param {string} label
 * @returns {string[]}
 */
function projectLayoutNotes(dir, label) {
  /** @type {string[]} */
  const notes = [];
  const standardFolders = new Set(projectDirsForCreation().map((d) => d.split("/")[0]));
  /** @param {string} name A signpost must be a file and a standard folder a folder, following symlinks. */
  const standardRoot = (name) => {
    if (!SIGNPOSTS.has(name) && !standardFolders.has(name)) return false;
    try {
      const st = statSync(join(dir, name));
      return SIGNPOSTS.has(name) ? st.isFile() : st.isDirectory();
    } catch {
      return false;
    }
  };
  /** @param {string} path */
  const visibleEntries = (path) => {
    try {
      return readdirSync(path)
        .filter((name) => !name.startsWith("."))
        .sort();
    } catch {
      return [];
    }
  };
  for (const name of visibleEntries(dir)) {
    if (!standardRoot(name)) notes.push(msg("notices", "check_root_nonstandard", { project: label, name }));
  }
  const work = join(dir, "work");
  for (const name of visibleEntries(work)) {
    if (name.endsWith(TRACE_SUFFIX) && readTrace(dir, join(work, name.slice(0, -TRACE_SUFFIX.length)))) continue;
    if (name === "runs-index.jsonl" || existsSync(join(work, name, MANIFEST_FILENAME))) continue;
    notes.push(msg("notices", "check_work_not_run", { project: label, name }));
  }
  return notes;
}

/**
 * Strictly read-only health check across configured vaults (`project check`).
 * Acquires zero locks and writes zero bytes.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ vault?: string | null }} [opts]
 */
export function projectCheck(settings, opts = {}) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const notes = [];

  const {
    projects: allProjects,
    tickets: allTickets,
    malformed: malformedTickets,
  } = readTickets(() => listCanonicalProjects(settings, { includeArchived: true }));
  const scopedProjects = opts.vault ? allProjects.filter((p) => p.vault === opts.vault) : allProjects;

  /** @type {Map<string, string>} */
  const seenKeys = new Map();
  /** @type {Map<string, string>} */
  const seenIds = new Map();
  let sealedChecked = 0;

  for (const p of allProjects) {
    const label = `${p.vault}/${p.slug}${p.archived ? " (archived)" : ""}`;
    if (p.key) {
      const k = p.key.toLowerCase();
      const prev = seenKeys.get(k);
      if (prev) errors.push(msg("errors", "check_duplicate_project_key", { key: k, first: prev, second: label }));
      else seenKeys.set(k, label);
    }
    if (p.projectId) {
      const pid = p.projectId.toLowerCase();
      const prev = seenIds.get(pid);
      if (prev) errors.push(msg("errors", "check_duplicate_project_id", { id: pid, first: prev, second: label }));
      else seenIds.set(pid, label);
    }
  }

  for (const { first, second, repository } of sharedRepositories(allProjects, settings.repositoryOwners)) {
    warnings.push(
      msg("warnings", "check_shared_repository", {
        first: `${first.vault}/${first.slug}`,
        second: `${second.vault}/${second.slug}`,
        repository,
      }),
    );
  }

  for (const p of scopedProjects) {
    const label = `${p.vault}/${p.slug}`;
    const vaultCfg = settings.vaults[p.vault];
    if (p.yamlErrors) {
      errors.push(
        msg("errors", "check_invalid_charter_frontmatter", { path: p.charterPath, detail: p.yamlErrors[0] ?? "" }),
      );
    }
    if (!p.schemaMatched) {
      warnings.push(msg("warnings", "check_schema_mismatch", { project: label }));
    }
    if (!p.archived && !p.sealed) {
      if (!p.key) warnings.push(msg("warnings", "check_missing_key", { project: label }));
      if (!p.projectId) warnings.push(msg("warnings", "check_missing_project_id", { project: label }));
    }
    if (vaultCfg) {
      try {
        assertVaultPathCompliant(vaultCfg, p.charterPath, { prospective: false });
      } catch (err) {
        errors.push(
          msg("errors", "check_vault_path", {
            project: label,
            detail: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    if (!p.archived && !p.sealed) notes.push(...projectLayoutNotes(p.dir, label));
    if (p.sealed) {
      sealedChecked += 1;
      const manifestCheck = verifySealedManifest(p.dir);
      if (!manifestCheck.ok) {
        for (const e of manifestCheck.errors) {
          errors.push(msg("errors", "check_sealed_project", { project: label, detail: e }));
        }
      }
    }
  }

  // Global ticket uniqueness across active, archived, and sealed projects, plus malformed ticket frontmatter in scope.
  const scopedProjectKeys = new Set(scopedProjects.map((p) => `${p.vault}/${p.slug}`));
  for (const m of malformedTickets) {
    if (!scopedProjectKeys.has(`${m.vault}/${m.project}`)) continue;
    if (m.reason === "unclosed") {
      errors.push(msg("errors", "check_ticket_frontmatter_unclosed", { path: m.path }));
    } else if (m.reason === "not_mapping") {
      errors.push(msg("errors", "check_ticket_frontmatter_not_mapping", { path: m.path }));
    } else if (m.detail) {
      errors.push(msg("errors", "check_invalid_ticket_frontmatter", { path: m.path, detail: m.detail }));
    } else {
      errors.push(msg("errors", "check_ticket_frontmatter_unparseable", { path: m.path }));
    }
  }
  /** @type {Map<string, string>} */
  const seenTickets = new Map();
  for (const t of allTickets) {
    const prev = seenTickets.get(t.id);
    if (prev) {
      errors.push(msg("errors", "check_duplicate_ticket_id", { id: t.id, first: prev, second: t.path }));
    } else {
      seenTickets.set(t.id, t.path);
    }
  }

  for (const w of checkLiveDuplicateDecisions(settings, scopedProjects)) {
    warnings.push(w);
  }

  // Pending ops & unassigned items counts (read-only).
  const pendingOps = listOps(settings.stateDir, { status: "pending" });
  if (pendingOps.length > 0) {
    warnings.push(msg("warnings", "check_pending_ops", { count: pendingOps.length }));
  }

  const unassigned = unassignedList(settings);
  if (unassigned.items.length > 0) {
    warnings.push(msg("warnings", "check_unassigned_items", { count: unassigned.items.length }));
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    notes,
    stats: {
      projectsChecked: scopedProjects.length,
      sealedChecked,
      ticketsChecked: allTickets.length,
      pendingOps: pendingOps.length,
      unassignedItems: unassigned.items.length,
    },
  };
}

/**
 * Strictly read-only listing of unassigned inbox entries across trust-domain buckets.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ bucket?: string | null }} [opts]
 */
export function unassignedList(settings, opts = {}) {
  const root = settings.unassignedRoot;
  /** @type {Record<string, unknown>[]} */
  const items = [];
  if (!existsSync(root)) return { root, items };

  const buckets = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .filter((name) => !opts.bucket || name === opts.bucket)
    .sort();

  for (const bucket of buckets) {
    const idxPath = join(root, bucket, "unassigned-index.jsonl");
    if (!existsSync(idxPath)) continue;
    const rows = readJsonl(idxPath, { ignoreCorrupt: true });
    for (const row of rows) {
      items.push({ bucket, ...row });
    }
  }

  return { root, items };
}

/**
 * Creates a new canonical project directory skeleton and charter (`project new`).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   slug: string,
 *   vault?: string | null,
 *   key?: string | null,
 *   projectId?: string | null,
 *   status?: string | null,
 *   owner?: string | null,
 *   purpose?: string | null,
 *   repo?: string | null,
 *   codePath?: string | null,
 * }} input
 * @param {import("./ops.mjs").MutationInput} [request]
 */
export async function projectNew(settings, input, request = {}) {
  const identity = mutationIdentity("project.new", input, request);
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw errorFromKey("invalid_argument", { name: "slug", detail: "must be lowercase kebab-case" }, 2);
  }
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing) {
      if (existing.status === "committed") assertReplayProjectUnsealed(settings, existing);
      const complete = existing.status === "committed" ? existing : finishPendingProjectNew(settings, existing);
      return /** @type {import("./charter.mjs").ProjectRecord} */ (complete.result);
    }
    const vaultName = (input.vault?.trim() || settings.defaultVault).trim();
    const vaultCfg = settings.vaults[vaultName];
    if (!vaultCfg) {
      throw errorFromKey("invalid_argument", { name: "--vault", detail: `unknown vault ${vaultName}` }, 2);
    }
    const projectDir = join(vaultCfg.root, vaultCfg.projectsDir, slug);
    const charterPath = join(projectDir, "PROJECT.md");
    if (lstatSync(projectDir, { throwIfNoEntry: false })) {
      throw errorFromKey("project_exists", { slug, vault: vaultName }, 2);
    }
    assertOwnedPath(vaultCfg.root, join(vaultCfg.root, vaultCfg.projectsDir), charterPath);
    assertVaultPathCompliant(vaultCfg, charterPath, { prospective: true });

    const allProjects = listCanonicalProjects(settings, { includeArchived: true });
    const usedKeys = new Map();
    const usedIds = new Map();
    for (const p of allProjects) {
      if (p.key) usedKeys.set(p.key.toLowerCase(), `${p.vault}/${p.slug}`);
      if (p.projectId) usedIds.set(p.projectId.toLowerCase(), `${p.vault}/${p.slug}`);
    }

    let key = null;
    if (input.key) {
      key = input.key.trim().toLowerCase();
      if (!PROJECT_KEY_RE.test(key)) {
        throw errorFromKey("invalid_argument", { name: "--key", detail: "must match ^[a-z]{2,6}$" }, 2);
      }
      const holder = usedKeys.get(key);
      if (holder) throw errorFromKey("key_in_use", { key, owner: holder }, 2);
    }

    let projectId = input.projectId?.trim().toLowerCase() || null;
    if (projectId) {
      if (!PROJECT_ID_RE.test(projectId)) {
        throw errorFromKey("invalid_argument", { name: "--project-id", detail: "must match ^prj-[a-z0-9]{12,32}$" }, 2);
      }
      const holder = usedIds.get(projectId);
      if (holder) throw errorFromKey("project_id_in_use", { projectId, owner: holder }, 2);
    } else {
      projectId = generateProjectId(new Set(usedIds.keys()));
    }

    const status = input.status?.trim() || "active";
    if (!VALID_PROJECT_STATUSES.has(status)) {
      throw errorFromKey(
        "invalid_argument",
        { name: "status", detail: `must be one of ${[...VALID_PROJECT_STATUSES].join(", ")}` },
        2,
      );
    }

    /** @type {Record<string, unknown>} */
    const fm = {
      schema: settings.defaultCharterSchema.schema,
      ...(settings.defaultCharterSchema.extraFields ?? {}),
      project_id: projectId,
      slug,
      ...(key ? { key } : {}),
      status,
      created: todayUtcDate(),
      ...(input.owner ? { owner: input.owner.trim() } : {}),
      ...(input.purpose ? { purpose: input.purpose.trim() } : {}),
      ...(input.repo ? { repo: input.repo.trim() } : {}),
      ...(input.codePath ? { code_path: input.codePath.trim() } : {}),
      knowledge_pointers: [],
      related_projects: [],
    };
    const yamlBlock = stringify(fm, { lineWidth: 0 }).replace(/\r?\n$/, "");
    const title = slug;
    const purposeText = input.purpose?.trim() || "Describe the project purpose and scope here.";
    const content = `---\n${yamlBlock}\n---\n\n# ${title}\n\n${purposeText}\n`;

    const result = readProjectDir(vaultName, slug, projectDir, false, settings.charterSchemas, content);
    if (!result) throw errorFromKey("target_conflict", { path: charterPath }, 4);
    const intent = {
      schema: OP_INTENT_SCHEMA,
      ...identity,
      ...writeOpPayload(settings.stateDir, identity.opId, content),
      status: "pending",
      phase: "staging",
      createdAt: nowIsoUtc(),
      vault: vaultName,
      projectSlug: slug,
      projectDir,
      includeDoneDir: settings.moveClosedTickets,
      projectDirs: projectDirsForCreation(settings.moveClosedTickets),
      result,
    };
    writeOpIntent(settings.stateDir, intent);
    finishPendingProjectNew(settings, intent);
    return result;
  });
}

/**
 * Finalizes a published project creation before another command changes its recorded identity.
 * Caller holds vault-write.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {import("./charter.mjs").ProjectRecord} project
 */
function finishPublishedProjectCreation(settings, project) {
  for (const intent of listOps(settings.stateDir, { status: "pending" })) {
    if (intent.op === "project.new" && intent.projectDir === project.dir) finishPendingProjectNew(settings, intent);
  }
}

/**
 * Updates managed charter fields under `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {Parameters<typeof planProjectCharterUpdate>[2]} patch
 * @param {import("./ops.mjs").MutationInput} [request]
 */
export async function charterSet(settings, slugOrId, patch, request = {}) {
  const identity = mutationIdentity("charter.set", { slug: slugOrId, patch }, request);
  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing) {
      if (existing.status === "committed") assertReplayProjectUnsealed(settings, existing);
      const complete = existing.status === "committed" ? existing : finishPendingFileReplacement(settings, existing);
      return /** @type {import("./charter.mjs").ProjectRecord} */ (complete.result);
    }
    if (listOps(settings.stateDir, { status: "pending" }).some((intent) => intent.op === "charter.set")) {
      const { charterPath } = findProject(settings, slugOrId, { vault: patch.vault ?? null, includeArchived: false });
      await finishEarlierWrites(settings, (i) => i.op === "charter.set" && i.targetPath === charterPath);
    }
    const { target, raw, rendered, result } = planProjectCharterUpdate(settings, slugOrId, patch);
    if (raw !== rendered && (target.projectId !== result.projectId || target.key !== result.key)) {
      finishPublishedProjectCreation(settings, target);
    }
    return replaceFileWithIntent(settings, identity, {
      owner: operationProjectOwner(target),
      targetPath: target.charterPath,
      raw,
      rendered,
      result,
    });
  });
}

/**
 * Archives an active unsealed project with a durable intent journal (`moving` -> `updating_charter` -> `committed`).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {{ vault?: string | null, reason?: string | null, opId?: string | null, requestDigest?: string }} [opts]
 * @returns {Promise<any>}
 */
export async function projectArchive(settings, slugOrId, opts = {}) {
  const opId = opts.opId == null ? newOpId() : validateMutationOpId(opts.opId);
  const digest =
    opts.requestDigest ??
    payloadDigest({
      op: "project.archive",
      slugOrId: slugOrId.trim().toLowerCase(),
      vault: opts.vault ?? null,
      reason: opts.reason ?? null,
    });

  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, { opId, op: "project.archive", payloadDigest: digest });
    if (existing) {
      if (existing.status === "committed") {
        assertReplayProjectUnsealed(settings, existing);
        return existing.result;
      }
      const done = finishPendingArchiveOp(settings, existing);
      return done.result;
    }

    const project = findProject(settings, slugOrId, { vault: opts.vault ?? null, includeArchived: false });
    if (project.sealed) {
      throw errorFromKey("project_sealed", { slug: project.slug }, 3);
    }
    const vaultCfg = settings.vaults[project.vault];
    if (!vaultCfg) {
      throw errorFromKey(
        "invalid_settings",
        { path: settings.configPath, detail: `vault ${project.vault} missing` },
        2,
      );
    }

    finishPublishedProjectCreation(settings, project);
    await finishFilingsInto(settings, project);
    const archivePath = join(vaultCfg.root, vaultCfg.archiveDir, project.slug);
    assertOwnedPath(vaultCfg.root, join(vaultCfg.root, vaultCfg.archiveDir), archivePath);
    if (existsSync(archivePath)) {
      throw errorFromKey("project_exists", { slug: project.slug, vault: `${project.vault}/archive` }, 2);
    }
    assertVaultPathCompliant(vaultCfg, join(archivePath, "PROJECT.md"), { prospective: true });
    const charterPath = assertOwnedPath(vaultCfg.root, project.dir, project.charterPath);
    const raw = readFileSync(charterPath);
    const split = splitFrontmatter(raw.toString("utf8"));
    if (!split) {
      throw errorFromKey("invalid_argument", { name: charterPath, detail: "missing YAML frontmatter" }, 2);
    }
    const rendered = patchYamlFrontmatter(split, [["status", "archived"]], charterPath);
    const { contentSha256 } = writeOpPayload(settings.stateDir, opId, rendered);

    const intent = {
      schema: OP_INTENT_SCHEMA,
      opId,
      op: "project.archive",
      payloadDigest: digest,
      status: "pending",
      phase: "moving",
      slug: project.slug,
      vault: project.vault,
      srcPath: project.dir,
      archivePath,
      projectDirIdentity: statIdentity(project.dir),
      sourceSha256: sha256(raw),
      contentSha256,
      reason: opts.reason ?? null,
      createdAt: nowIsoUtc(),
    };
    writeOpIntent(settings.stateDir, intent);
    const committed = finishPendingArchiveOp(settings, intent);
    return committed.result;
  });
}

/**
 * Strictly read-only ticket listing for a project (or all projects when slugOrId is null).
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string | null} slugOrId
 * @param {{ vault?: string | null, status?: string | null, includeArchived?: boolean }} [opts]
 */
export function ticketList(settings, slugOrId, opts = {}) {
  let { tickets } = readTickets(() =>
    slugOrId ? [projectShow(settings, slugOrId, opts)] : listCanonicalProjects(settings, { ...opts, scopedRead: true }),
  );
  if (opts.status) {
    const st = opts.status.trim().toLowerCase();
    tickets = tickets.filter((t) => t.status === st);
  }
  return tickets;
}

/**
 * Allocates a new ticket with pending-op ID reservation and durable `<op_id>.payload` + `<op_id>.json` intent.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {{
 *   vault?: string | null,
 *   title: string,
 *   kind?: string | null,
 *   body?: string | null,
 *   owner?: string | null,
 *   priority?: string | null,
 *   blockedBy?: string[],
 *   relatedDecisions?: string[],
 *   opId?: string | null,
 *   requestDigest?: string,
 * }} input
 * @returns {Promise<any>}
 */
export async function ticketNew(settings, slugOrId, input) {
  const title = input.title?.trim();
  if (!title) {
    throw errorFromKey("missing_argument", { name: "--title" }, 2);
  }
  const kind = (input.kind?.trim() || "build").toLowerCase();
  if (!KEBAB_SEGMENT_RE.test(kind)) {
    throw errorFromKey("invalid_argument", { name: "--kind", detail: "must be lowercase kebab-case" }, 2);
  }
  const opId = input.opId == null ? newOpId() : validateMutationOpId(input.opId);
  const digest =
    input.requestDigest ??
    payloadDigest({
      op: "ticket.new",
      slugOrId: slugOrId.trim().toLowerCase(),
      vault: input.vault ?? null,
      title,
      kind,
      body: input.body ?? "",
      owner: input.owner ?? null,
      priority: input.priority ?? null,
      blockedBy: input.blockedBy ?? [],
      relatedDecisions: input.relatedDecisions ?? [],
    });

  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, { opId, op: "ticket.new", payloadDigest: digest });
    if (existing) {
      if (existing.status === "committed") {
        assertReplayProjectUnsealed(settings, existing);
        return existing.result;
      }
      const done = finishPendingFilePublishOp(settings, existing);
      return done.result;
    }

    const project = findProject(settings, slugOrId, { vault: input.vault ?? null, includeArchived: false });
    if (project.sealed) {
      throw errorFromKey("project_sealed", { slug: project.slug }, 3);
    }
    if (!project.key) {
      throw errorFromKey(
        "invalid_argument",
        {
          name: "project.key",
          detail: `project ${project.slug} has no ticket key; set one with "project charter set"`,
        },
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

    const keyLower = project.key.toLowerCase();
    const allProjects = listCanonicalProjects(settings, { includeArchived: true });
    const inventory = scanTicketInventoryForProjects(allProjects);
    const { tickets: allTickets, malformed: malformedTickets } = inventory;

    let maxNum = 0n;
    for (const t of allTickets) {
      const parts = parseTicketIdBigInt(t.id);
      if (parts && parts.prefix === keyLower && parts.num > maxNum) {
        maxNum = parts.num;
      }
    }
    for (const m of malformedTickets) {
      const parts = m.id ? parseTicketIdBigInt(m.id) : null;
      if (parts && parts.prefix === keyLower && parts.num > maxNum) {
        maxNum = parts.num;
      }
    }
    for (const pendingId of listPendingReservedTicketIds(settings.stateDir)) {
      const parts = parseTicketIdBigInt(pendingId);
      if (parts && parts.prefix === keyLower && parts.num > maxNum) {
        maxNum = parts.num;
      }
    }

    const ticketId = `${keyLower}-${(maxNum + 1n).toString()}`;
    const fileSlug = toKebabSlug(title, 56);
    const fileName = `${ticketId}-${fileSlug}.md`;
    const targetPath = join(project.dir, "tickets", kind, fileName);
    assertOwnedPath(vaultCfg.root, join(project.dir, "tickets"), targetPath);
    assertVaultPathCompliant(vaultCfg, targetPath, { prospective: true });

    const extra = settings.defaultTicketSchema.extraFields
      ? structuredClone(settings.defaultTicketSchema.extraFields)
      : {};
    const ownerKey = resolveTicketOwnerField(settings);
    const createdKey = resolveTicketCreatedField(settings);
    const decisionsKey = resolveTicketDecisionsField(settings);
    const includeTitle = settings.defaultTicketSchema.fields?.includeTitle !== false;
    if (!includeTitle) delete extra.title;
    const trimmedOwner = input.owner?.trim() || null;
    /** @type {Record<string, unknown>} */
    const fm = {
      schema: settings.defaultTicketSchema.schema,
      ...extra,
      id: ticketId,
      project: project.slug,
      kind,
      status: "open",
      ...(includeTitle ? { title } : {}),
      [createdKey]: todayUtcDate(),
      ...(trimmedOwner ? { [ownerKey]: trimmedOwner } : {}),
      ...(input.priority ? { priority: input.priority.trim() } : {}),
      ...(input.blockedBy && input.blockedBy.length > 0 ? { blocked_by: input.blockedBy } : {}),
      ...(input.relatedDecisions && input.relatedDecisions.length > 0
        ? { [decisionsKey]: input.relatedDecisions }
        : {}),
    };
    const yamlBlock = stringify(fm, { lineWidth: 0 }).replace(/\r?\n$/, "");
    const bodyText = input.body?.trim()
      ? `${input.body.trim()}\n`
      : "Describe the scope, acceptance criteria, and verification steps.\n";
    const rendered = `---\n${yamlBlock}\n---\n\n# ${ticketId}: ${title}\n\n${bodyText}`;

    const { payloadFile, contentSha256 } = writeOpPayload(settings.stateDir, opId, rendered);
    const result = {
      id: ticketId,
      project: project.slug,
      vault: project.vault,
      kind,
      status: "open",
      path: targetPath,
      sha256: contentSha256,
    };
    const intent = {
      schema: OP_INTENT_SCHEMA,
      opId,
      op: "ticket.new",
      payloadDigest: digest,
      status: "pending",
      vault: project.vault,
      projectSlug: project.slug,
      projectDir: project.dir,
      projectDirIdentity: statIdentity(project.dir),
      ticketId,
      targetPath,
      contentSha256,
      payloadFile,
      createdAt: nowIsoUtc(),
      result,
    };
    writeOpIntent(settings.stateDir, intent);

    const committed = finishPendingFilePublishOp(settings, intent, inventory);
    return committed.result;
  });
}

/**
 * Resolves which frontmatter field stores a ticket's owner (`claimed_by` or `owner`),
 * honoring an existing field on the ticket or `defaultTicketSchema.extraFields`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown> | null} [frontmatter]
 * @returns {"owner" | "claimed_by"}
 */
function resolveTicketOwnerField(settings, frontmatter = null) {
  if (frontmatter) {
    const hasOwner = Object.hasOwn(frontmatter, "owner");
    const hasClaimedBy = Object.hasOwn(frontmatter, "claimed_by");
    if (hasClaimedBy && !hasOwner) return "claimed_by";
    if (hasOwner && !hasClaimedBy) return "owner";
    if (hasOwner && hasClaimedBy) {
      const ownerVal = typeof frontmatter.owner === "string" && frontmatter.owner.trim();
      const claimedByVal = typeof frontmatter.claimed_by === "string" && frontmatter.claimed_by.trim();
      return !ownerVal && claimedByVal ? "claimed_by" : "owner";
    }
  }
  if (settings.defaultTicketSchema.fields?.owner) return settings.defaultTicketSchema.fields.owner;
  const extra = settings.defaultTicketSchema.extraFields;
  if (extra && Object.hasOwn(extra, "claimed_by") && !Object.hasOwn(extra, "owner")) {
    return "claimed_by";
  }
  return "owner";
}

/**
 * Resolves the creation-date frontmatter key (`date` or `created`) for new tickets.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @returns {"created" | "date"}
 */
function resolveTicketCreatedField(settings) {
  if (settings.defaultTicketSchema.fields?.created) return settings.defaultTicketSchema.fields.created;
  const extra = settings.defaultTicketSchema.extraFields;
  if (extra && Object.hasOwn(extra, "date") && !Object.hasOwn(extra, "created")) {
    return "date";
  }
  return "created";
}

/**
 * Resolves the related-decisions frontmatter key (`decisions` or `related_decisions`) for new tickets.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @returns {"related_decisions" | "decisions"}
 */
function resolveTicketDecisionsField(settings) {
  if (settings.defaultTicketSchema.fields?.decisions) return settings.defaultTicketSchema.fields.decisions;
  const extra = settings.defaultTicketSchema.extraFields;
  if (extra && Object.hasOwn(extra, "decisions") && !Object.hasOwn(extra, "related_decisions")) {
    return "decisions";
  }
  return "related_decisions";
}

/**
 * Returns the project that holds a ticket. An archived one is refused, even when its slug is active again.
 * @param {import("./charter.mjs").ProjectRecord[]} projects
 * @param {import("./ticket-inventory.mjs").TicketRecord} ticket
 */
function liveOwner(projects, ticket) {
  const owner = projects.find(
    (p) => p.slug === ticket.project && p.vault === ticket.vault && p.archived === ticket.archivedProject,
  );
  if (!owner) throw errorFromKey("project_not_found", { slug: ticket.project }, 1);
  if (owner.archived) throw errorFromKey("project_archived", { slug: owner.slug }, 1);
  return owner;
}

/** @param {import("./settings.mjs").ResolvedSettings} settings @param {string} id */
async function finishTicketWritesBeforeEdit(settings, id) {
  await finishEarlierWrites(
    settings,
    (intent) =>
      (intent.op === "ticket.claim" && /** @type {{ id?: unknown }} */ (intent.result)?.id === id) ||
      (intent.op === "ticket.close" && intent.ticketId === id),
  );
  for (const intent of listOps(settings.stateDir, { status: "pending" })) {
    if (intent.op === "ticket.new" && intent.ticketId === id) finishPendingFilePublishOp(settings, intent);
    if (intent.op === "project.move" && intent.itemKind === "ticket" && intent.itemId === id) {
      const { finishPendingMoveOp } = await import("./move.mjs");
      await finishPendingMoveOp(settings, intent);
    }
  }
}

/**
 * Claims an open ticket, checking cross-vault `blocked_by` references and sealed status.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} ticketId
 * @param {import("./ops.mjs").MutationInput & { owner?: string | null, status?: string | null, force?: boolean }} [opts]
 */
export async function ticketClaim(settings, ticketId, opts = {}) {
  const targetId = ticketId.trim().toLowerCase();
  const nextStatus = (opts.status?.trim() || "in-progress").toLowerCase();
  const identity = mutationIdentity(
    "ticket.claim",
    { ticketId: targetId, status: nextStatus, owner: opts.owner ?? null, force: opts.force === true },
    opts,
  );

  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, identity);
    if (existing) {
      if (existing.status === "committed") assertReplayProjectUnsealed(settings, existing);
      const complete = existing.status === "committed" ? existing : finishPendingFileReplacement(settings, existing);
      return /** @type {{ id: string, project: string, vault: string, status: string, owner: string | null, path: string }} */ (
        complete.result
      );
    }
    await finishTicketWritesBeforeEdit(settings, targetId);
    const allProjects = listCanonicalProjects(settings, { includeArchived: true });
    const allTickets = scanTicketsForProjects(allProjects);
    const ticket = allTickets.find((t) => t.id === targetId);
    if (!ticket) {
      throw errorFromKey("ticket_not_found", { id: ticketId }, 1);
    }
    if (ticket.sealedProject) {
      throw errorFromKey("project_sealed", { slug: ticket.project }, 3);
    }
    if (CLOSED_TICKET_STATUSES.has(ticket.status) && !opts.force) {
      throw errorFromKey("ticket_closed", { id: ticket.id, status: ticket.status }, 2);
    }
    if (LIVE_CLAIM_STATUSES.has(ticket.status) && !opts.force) {
      throw errorFromKey(
        "ticket_already_claimed",
        { id: ticket.id, status: ticket.status, owner: ticket.owner ?? "unknown" },
        2,
      );
    }

    if (ticket.blockedBy.length > 0 && !opts.force) {
      /** @type {string[]} */
      const openBlockers = [];
      for (const bId of ticket.blockedBy) {
        const blocker = allTickets.find((t) => t.id === bId);
        if (!blocker || !CLOSED_TICKET_STATUSES.has(blocker.status)) {
          openBlockers.push(blocker ? `${bId} (${blocker.status})` : `${bId} (missing)`);
        }
      }
      if (openBlockers.length > 0) {
        throw errorFromKey("ticket_blocked", { id: ticket.id, blockers: openBlockers.join(", ") }, 2);
      }
    }

    const owningProject = liveOwner(allProjects, ticket);
    if (owningProject.sealed) {
      throw errorFromKey("project_sealed", { slug: owningProject.slug }, 3);
    }
    const safeTicketPath = assertOwnedPath(
      requireVault(settings, owningProject.vault).root,
      join(owningProject.dir, "tickets"),
      ticket.path,
    );
    const raw = readFileSync(safeTicketPath, "utf8");
    const split = splitFrontmatter(raw);
    if (!split) {
      throw errorFromKey("invalid_argument", { name: safeTicketPath, detail: "missing YAML frontmatter" }, 2);
    }
    const ownerKey = resolveTicketOwnerField(settings, ticket.frontmatter);
    const trimmedOwner = opts.owner?.trim() || null;
    /** @type {Array<[string, unknown]>} */
    const updates = [
      ["status", nextStatus],
      ["claimed_at", nowIsoUtc()],
    ];
    if (trimmedOwner) updates.push([ownerKey, trimmedOwner]);
    const rendered = patchYamlFrontmatter(split, updates, safeTicketPath);
    return replaceFileWithIntent(settings, identity, {
      owner: operationProjectOwner(owningProject),
      targetPath: safeTicketPath,
      raw,
      rendered,
      result: {
        id: ticket.id,
        project: ticket.project,
        vault: ticket.vault,
        status: nextStatus,
        owner: trimmedOwner ?? ticket.owner,
        path: safeTicketPath,
      },
    });
  });
}

/**
 * Closes a ticket with a durable `ticket.close` intent and optionally moves it from its `tickets/<kind>/`
 * folder to `tickets/done/`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} ticketId
 * @param {{ status?: string | null, resolution?: string | null, moveToDone?: boolean | null, force?: boolean, opId?: string | null, requestDigest?: string }} [opts]
 * @returns {Promise<{ id: string, project: string, vault: string, status: string, resolution: string | null, path: string }>}
 */
export async function ticketClose(settings, ticketId, opts = {}) {
  const targetId = ticketId.trim().toLowerCase();
  const nextStatus = (opts.status?.trim() || "done").toLowerCase();
  if (!CLOSED_TICKET_STATUSES.has(nextStatus)) {
    throw errorFromKey(
      "invalid_argument",
      { name: "--status", detail: `must be one of ${[...CLOSED_TICKET_STATUSES].join(", ")}` },
      2,
    );
  }
  const trimmedResolution = opts.resolution?.trim() || null;
  const shouldMove = typeof opts.moveToDone === "boolean" ? opts.moveToDone : settings.moveClosedTickets;
  const force = opts.force === true;
  const opId = opts.opId == null ? newOpId() : validateMutationOpId(opts.opId);
  const digest =
    opts.requestDigest ??
    payloadDigest({
      op: "ticket.close",
      ticketId: targetId,
      status: nextStatus,
      resolution: trimmedResolution,
      moveToDone: shouldMove,
      ...(force ? { force: true } : {}),
    });

  return withLock(settings.stateDir, "vault", "vault-write", async () => {
    const existing = checkOpId(settings.stateDir, {
      opId,
      op: "ticket.close",
      payloadDigest: digest,
    });
    if (existing) {
      if (existing.status === "committed") {
        assertReplayProjectUnsealed(settings, existing);
        return /** @type {any} */ (existing.result);
      }
      const done = finishPendingTicketCloseOp(settings, existing);
      return /** @type {any} */ (done.result);
    }

    await finishTicketWritesBeforeEdit(settings, targetId);
    const allProjects = listCanonicalProjects(settings, { includeArchived: true });
    const allTickets = scanTicketsForProjects(allProjects);
    const ticket = allTickets.find((t) => t.id === targetId);
    if (!ticket) {
      throw errorFromKey("ticket_not_found", { id: ticketId }, 1);
    }
    if (ticket.sealedProject) {
      throw errorFromKey("project_sealed", { slug: ticket.project }, 3);
    }
    const owningProject = liveOwner(allProjects, ticket);
    if (owningProject.sealed) {
      throw errorFromKey("project_sealed", { slug: owningProject.slug }, 3);
    }
    if (CLOSED_TICKET_STATUSES.has(ticket.status) && !force) {
      throw errorFromKey("ticket_already_closed", { id: ticket.id, status: ticket.status }, 2);
    }

    const ticketsRoot = join(owningProject.dir, "tickets");
    const vaultCfg = requireVault(settings, owningProject.vault);
    const safeSrcPath = assertOwnedPath(vaultCfg.root, ticketsRoot, ticket.path);
    const raw = readFileSync(safeSrcPath);
    const split = splitFrontmatter(raw.toString("utf8"));
    if (!split) {
      throw errorFromKey("invalid_argument", { name: safeSrcPath, detail: "missing YAML frontmatter" }, 2);
    }
    /** @type {Array<[string, unknown]>} */
    const updates = [
      ["status", nextStatus],
      ["closed_at", nowIsoUtc()],
    ];
    if (trimmedResolution) updates.push(["resolution", trimmedResolution]);
    const rendered = patchYamlFrontmatter(split, updates, safeSrcPath);

    let finalPath = safeSrcPath;
    const parentName = basename(dirname(safeSrcPath));
    if (shouldMove && parentName !== "done") {
      const doneDir = join(ticketsRoot, "done");
      const candidate = assertOwnedPath(vaultCfg.root, ticketsRoot, join(doneDir, basename(safeSrcPath)));
      assertVaultPathCompliant(vaultCfg, candidate, { prospective: true });
      if (existsSync(candidate)) {
        throw errorFromKey("target_conflict", { path: candidate }, 4);
      }
      finalPath = candidate;
    }

    const { payloadFile, contentSha256 } = writeOpPayload(settings.stateDir, opId, rendered);
    const result = {
      id: ticket.id,
      project: ticket.project,
      vault: ticket.vault,
      status: nextStatus,
      resolution: trimmedResolution,
      path: finalPath,
    };
    const intent = {
      schema: OP_INTENT_SCHEMA,
      opId,
      op: "ticket.close",
      payloadDigest: digest,
      status: "pending",
      vault: owningProject.vault,
      projectSlug: owningProject.slug,
      projectDir: owningProject.dir,
      projectDirIdentity: statIdentity(owningProject.dir),
      ticketId: ticket.id,
      srcPath: safeSrcPath,
      targetPath: finalPath,
      sourceSha256: sha256(raw),
      contentSha256,
      payloadFile,
      createdAt: nowIsoUtc(),
      result,
    };
    writeOpIntent(settings.stateDir, intent);

    const committed = finishPendingTicketCloseOp(settings, intent);
    return /** @type {typeof result} */ (committed.result);
  });
}
