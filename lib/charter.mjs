// Direct canonical project enumeration, structured charter schema matching, AST-preserving YAML frontmatter edits,
// and read-only sealed historical manifest SHA-256 verification.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, parseDocument, stringify } from "yaml";
import { scanVaultProjectCharters } from "./decision-reader.mjs";
import { assertRealPathInside, resolveWithExistingRealpath, sha256File } from "./io.mjs";
import { errorFromKey } from "./messages.mjs";
import { requireVault } from "./settings.mjs";
import { PROJECT_ID_RE, PROJECT_KEY_RE, SLUG_RE } from "./vault-guard.mjs";

export const SEALED_MANIFEST_FILE = ".sealed-historical-manifest.json";
export const VALID_PROJECT_STATUSES = new Set(["active", "complete", "paused", "archived"]);

/** A present or unreadable marker seals the project, regardless of what it points to. @param {string} dir */
export function hasSealMarker(dir) {
  try {
    lstatSync(join(dir, SEALED_MANIFEST_FILE));
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT";
  }
}

/**
 * Finds a seal on the physical path, even when this host has no matching vault configuration.
 * @param {string} path
 */
export function sealedAncestor(path) {
  let dir = resolveWithExistingRealpath(path);
  for (;;) {
    let stat;
    try {
      stat = lstatSync(dir, { throwIfNoEntry: false });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOTDIR") throw error;
    }
    if (stat?.isDirectory() && hasSealMarker(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** @param {string} path */
export function assertOutsideSeal(path) {
  const sealed = sealedAncestor(path);
  if (sealed) throw errorFromKey("project_sealed", { slug: basename(sealed) }, 3);
}

/**
 * @typedef {{ path: string, why: string }} KnowledgePointer
 * @typedef {{
 *   slug: string,
 *   vault: string,
 *   archived: boolean,
 *   sealed: boolean,
 *   dir: string,
 *   charterPath: string,
 *   schema: string | null,
 *   schemaMatched: boolean,
 *   key: string | null,
 *   projectId: string | null,
 *   status: string | null,
 *   owner: string | null,
 *   purpose: string | null,
 *   repo: string | null,
 *   repos: string[],
 *   repoField: "repo" | "repository",
 *   vaultField: "vault" | "domain",
 *   codePath: string | null,
 *   aliases: string[],
 *   knowledgePointers: KnowledgePointer[],
 *   relatedProjects: string[],
 *   frontmatter: Record<string, unknown>,
 *   unreadable?: boolean,
 *   yamlErrors?: string[],
 * }} ProjectRecord
 */

/**
 * Splits leading YAML frontmatter (`---\n...\n---`) from the Markdown body byte-for-byte.
 * @param {string} raw
 * @returns {{ yamlText: string, delimiterEnd: string, body: string, eol: string } | null}
 */
export function splitFrontmatter(raw) {
  const start = /^---(\r?\n)/.exec(raw);
  if (!start?.[1]) return null;
  const eol = start[1];
  const afterOpen = raw.slice(start[0].length);
  const immediateClose = /^---(\r?\n|$)/.exec(afterOpen);
  if (immediateClose) {
    return {
      yamlText: "",
      delimiterEnd: immediateClose[1] ?? "",
      body: afterOpen.slice(immediateClose[0].length),
      eol,
    };
  }
  const m = /^([\s\S]*?)\r?\n---(\r?\n|$)/.exec(afterOpen);
  if (!m) return null;
  return {
    yamlText: m[1] ?? "",
    delimiterEnd: m[2] ?? "",
    body: afterOpen.slice(m[0].length),
    eol,
  };
}

/**
 * Checks whether parsed frontmatter matches any configured `charterSchemas` rule.
 * @param {Record<string, unknown>} fm
 * @param {import("./settings.mjs").CharterSchemaRule[]} rules
 * @returns {boolean}
 */
export function matchesCharterSchemas(fm, rules) {
  const schema = typeof fm.schema === "string" ? fm.schema : null;
  if (!schema) return false;
  for (const rule of rules) {
    if (rule.schema !== schema) continue;
    if (rule.requiredFields) {
      let ok = true;
      for (const [k, expected] of Object.entries(rule.requiredFields)) {
        if (String(fm[k] ?? "") !== expected) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    return true;
  }
  return false;
}

/**
 * Reads a charter field that holds one value or a list, dropping blanks and anything that is not text.
 * @param {unknown} value
 * @returns {string[]}
 */
export function stringValues(value) {
  return (Array.isArray(value) ? value : [value])
    .filter((v) => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Returns a field's items as written: a list as it is, one value as a list of one.
 * @param {unknown} value
 * @returns {unknown[]}
 */
function listOf(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** @param {string} path */
function isRegularFile(path) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Parses a single canonical project directory.
 * @param {string} vaultName
 * @param {string} slug
 * @param {string} dir
 * @param {boolean} archived
 * @param {import("./settings.mjs").CharterSchemaRule[]} schemaRules
 * @param {string} [proposedCharter]
 * @returns {ProjectRecord | null}
 */
export function readProjectDir(vaultName, slug, dir, archived, schemaRules, proposedCharter) {
  const charterPath = join(dir, "PROJECT.md");
  // A symbolic link could point anywhere, so it is not read as a charter.
  if (proposedCharter === undefined && !isRegularFile(charterPath)) return null;
  let raw = proposedCharter;
  if (raw === undefined) {
    try {
      raw = readFileSync(charterPath, "utf8");
    } catch (error) {
      // The folder moved after it was listed.
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return null;
      throw error;
    }
  }
  const split = splitFrontmatter(raw);
  /** @type {Record<string, unknown>} */
  let fm = {};
  /** @type {{ unreadable?: boolean, yamlErrors?: string[] }} */
  const problems = {};
  if (split) {
    try {
      const doc = parseDocument(split.yamlText);
      if (doc.errors.length > 0) problems.yamlErrors = doc.errors.map((e) => e.message);
      const js = doc.toJS();
      if (js && typeof js === "object" && !Array.isArray(js)) {
        fm = /** @type {Record<string, unknown>} */ (js);
      }
    } catch (error) {
      // One charter that cannot be read must not stop commands on other projects.
      problems.unreadable = true;
      problems.yamlErrors = [error instanceof Error ? error.message : String(error)];
    }
  }
  const sealed = hasSealMarker(dir);
  const repoValues = stringValues(fm.repo);
  const repoField =
    Object.hasOwn(fm, "repository") && (!Object.hasOwn(fm, "repo") || repoValues.length === 0) ? "repository" : "repo";
  const repos = repoField === "repo" ? repoValues : stringValues(fm.repository);
  const vaultField = Object.hasOwn(fm, "domain") && !Object.hasOwn(fm, "vault") ? "domain" : "vault";
  const strOrNull = (/** @type {unknown} */ v) => (typeof v === "string" && v.trim() ? v.trim() : null);

  const aliases = stringValues(fm.aliases);

  /** @type {KnowledgePointer[]} */
  const knowledgePointers = listOf(fm.knowledge_pointers)
    .map((item) => {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const o = /** @type {Record<string, unknown>} */ (item);
        if (typeof o.path === "string" && o.path.trim()) {
          return { path: o.path.trim(), why: typeof o.why === "string" ? o.why.trim() : "" };
        }
      }
      if (typeof item === "string" && item.trim()) {
        return { path: item.trim(), why: "" };
      }
      return null;
    })
    .filter((x) => x !== null);

  const relatedProjects = stringValues(fm.related_projects);

  return {
    slug,
    vault: vaultName,
    archived,
    sealed,
    dir,
    charterPath,
    schema: strOrNull(fm.schema),
    schemaMatched: matchesCharterSchemas(fm, schemaRules),
    key: strOrNull(fm.key),
    projectId: strOrNull(fm.project_id),
    status: strOrNull(fm.status),
    owner: strOrNull(fm.owner),
    purpose: strOrNull(fm.purpose),
    repo: repos[0] ?? null,
    repos,
    repoField,
    vaultField,
    codePath: strOrNull(fm.code_path),
    aliases,
    knowledgePointers,
    relatedProjects,
    frontmatter: fm,
    ...problems,
  };
}

/**
 * A `--vault` filter that names no vault is a mistake, not an empty result.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string | null | undefined} vault
 */
export function assertVaultFilter(settings, vault) {
  if (vault) requireVault(settings, vault);
}

/**
 * Enumerates ONLY direct canonical project children under each vault's `projectsDir` (and optionally `archiveDir`).
 * Historical nested PROJECT.md files (e.g. `artifacts/PROJECT.md`) are never enumerated.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ vault?: string | null, includeArchived?: boolean, scopedRead?: boolean }} [opts]
 * @returns {ProjectRecord[]}
 */
export function listCanonicalProjects(settings, opts = {}) {
  const first = scanCanonicalProjects(settings, opts);
  // A project that moved during the scan can be missing or listed twice, so scan once more.
  if (!first.vanished && first.results.every((p) => existsSync(p.dir))) return first.results;
  return scanCanonicalProjects(settings, opts).results;
}

/**
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{ vault?: string | null, includeArchived?: boolean, scopedRead?: boolean }} opts
 */
function scanCanonicalProjects(settings, opts) {
  let vanished = false;
  /** @type {ProjectRecord[]} */
  const results = [];
  for (const [vName, vault] of Object.entries(settings.vaults)) {
    if (opts.vault && opts.vault !== vName) continue;
    // Mutations still need the complete inventory for uniqueness checks and routing.
    if (opts.scopedRead && vault.projectPaths !== undefined) {
      if (vault.projectPaths.length === 0) continue;
      const scan = scanVaultProjectCharters({
        vaultRoot: vault.root,
        projectsDir: vault.projectsDir,
        archiveDir: vault.archiveDir,
        projectPaths: vault.projectPaths,
        includeArchived: opts.includeArchived,
      });
      if (!scan.ok) {
        throw errorFromKey("decision_reader_failed", { path: vault.root, detail: scan.message ?? scan.code }, 1);
      }
      for (const { slug, archived, rawCharter } of scan.projects) {
        const dir = join(vault.root, archived ? vault.archiveDir : vault.projectsDir, slug);
        const rec = readProjectDir(vName, slug, dir, archived, settings.charterSchemas, rawCharter);
        if (rec) results.push(rec);
      }
      continue;
    }
    const scanZone = (/** @type {string} */ relDir, /** @type {boolean} */ archived) => {
      const base = join(vault.root, relDir);
      assertRealPathInside(vault.root, base);
      if (!existsSync(base)) return;
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const projDir = join(base, entry.name);
        const rec = readProjectDir(vName, entry.name, projDir, archived, settings.charterSchemas);
        if (rec) results.push(rec);
        else if (!existsSync(projDir)) vanished = true;
      }
    };
    scanZone(vault.projectsDir, false);
    if (opts.includeArchived) {
      scanZone(vault.archiveDir, true);
    }
  }
  results.sort((a, b) => a.vault.localeCompare(b.vault) || a.slug.localeCompare(b.slug));
  return { results, vanished };
}

/**
 * Keeps the best matches for a name. An exact match beats an alias, then an active project beats an archived one.
 * @template {{ archived?: boolean }} T
 * @param {T[]} projects
 * @param {(project: T) => unknown} isExact
 * @param {(project: T) => unknown} isAlias
 * @returns {T[]}
 */
export function preferredMatches(projects, isExact, isAlias) {
  const ranked = [];
  for (const project of projects) {
    const exact = Boolean(isExact(project));
    if (!exact && !isAlias(project)) continue;
    ranked.push({ project, rank: (exact ? 0 : 2) + (project.archived === true ? 1 : 0) });
  }
  const best = Math.min(...ranked.map((r) => r.rank));
  return ranked.filter((r) => r.rank === best).map((r) => r.project);
}

/**
 * Finds a single project by slug, project_id, or alias.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} identifier
 * @param {{ vault?: string | null, includeArchived?: boolean, scopedRead?: boolean }} [opts]
 * @returns {ProjectRecord}
 */
export function findProject(settings, identifier, opts = {}) {
  const all = listCanonicalProjects(settings, opts);
  const q = identifier.trim().toLowerCase();
  const matches = preferredMatches(
    all,
    (p) => p.slug.toLowerCase() === q || p.projectId?.toLowerCase() === q,
    (p) => p.aliases.some((a) => a.toLowerCase() === q),
  );
  if (matches.length === 0) {
    assertVaultFilter(settings, opts.vault);
    throw errorFromKey("project_not_found", { slug: identifier }, 1);
  }
  if (matches.length > 1) {
    throw errorFromKey(
      "invalid_argument",
      {
        name: "project",
        detail: `ambiguous identifier ${identifier} matched ${matches.map((m) => `${m.vault}/${m.slug}`).join(", ")}; pass --vault`,
      },
      2,
    );
  }
  const match = /** @type {ProjectRecord} */ (matches[0]);
  if (match.unreadable) {
    throw errorFromKey("charter_unreadable", { path: match.charterPath, detail: match.yamlErrors?.[0] ?? "" }, 1);
  }
  return match;
}

/**
 * Generates a fresh globally unique `prj-<26-hex/base32>` identifier.
 * @param {Set<string>} existingIds
 * @returns {string}
 */
export function generateProjectId(existingIds) {
  for (let i = 0; i < 64; i += 1) {
    const id = `prj-${randomBytes(13).toString("hex")}`;
    if (!existingIds.has(id)) return id;
  }
  throw new Error("Could not generate unique project_id");
}

/**
 * Patches ONLY the specified top-level YAML frontmatter keys by replacing their exact source ranges,
 * keeping every untouched byte (including comments, quoting, spacing, and CRLF line endings) intact.
 * @param {{ yamlText: string, eol: string, delimiterEnd: string, body: string }} split
 * @param {Array<[string, unknown]>} updates
 * @param {string} [file] The file being edited, named when the edit is refused.
 * @returns {string}
 */
export function patchYamlFrontmatter(split, updates, file = "PROJECT.md") {
  if (updates.length === 0) {
    return `---${split.eol}${split.yamlText}${split.eol}---${split.delimiterEnd}${split.body}`;
  }
  const src = split.yamlText;
  const doc = parseDocument(src);
  const invalid = () =>
    errorFromKey("invalid_argument", { name: file, detail: "cannot safely edit this YAML frontmatter" }, 2);
  const contents = doc.contents;
  if (doc.errors.length || (contents !== null && (!isMap(contents) || contents.flow))) throw invalid();

  /** @type {Map<string, { start: number, end: number }>} */
  const ranges = new Map();
  for (const pair of contents?.items ?? []) {
    const key = pair.key;
    if (!isScalar(key) || typeof key.value !== "string" || !key.range) throw invalid();
    const start = key.range[0];
    // The replacement is a top-level block entry, not an indented or explicit key.
    if (start > 0 && src[start - 1] !== "\n") throw invalid();
    const value = pair.value;
    if (!value || typeof value !== "object" || !("range" in value) || !Array.isArray(value.range)) throw invalid();
    let end = value.range[1];
    // Block nodes can end at the next key's first byte. Leave their final newline in place.
    if (src[end - 1] === "\n") {
      end -= src[end - 2] === "\r" ? 2 : 1;
    }
    if (end < key.range[1]) throw invalid();
    ranges.set(key.value, { start, end });
  }

  /** @type {Array<{ start: number, end: number, text: string }>} */
  const edits = [];
  /** @type {string[]} */
  const appends = [];
  /** @type {Map<string, unknown>} */
  const deduped = new Map();
  for (const [k, v] of updates) {
    deduped.set(k, v);
  }

  for (const [key, val] of deduped) {
    const formatted = stringify({ [key]: val }, { lineWidth: 0 })
      .replace(/\r?\n$/, "")
      .replace(/\n/g, split.eol);
    const existing = ranges.get(key);
    if (existing) {
      const separator = src[existing.end] === "#" ? " " : "";
      edits.push({ start: existing.start, end: existing.end, text: `${formatted}${separator}` });
    } else {
      appends.push(formatted);
    }
  }

  let nextYaml = src;
  edits.sort((a, b) => b.start - a.start);
  for (const edit of edits) {
    nextYaml = `${nextYaml.slice(0, edit.start)}${edit.text}${nextYaml.slice(edit.end)}`;
  }
  if (appends.length > 0) {
    const prefix = nextYaml.length > 0 ? `${nextYaml}${split.eol}` : "";
    nextYaml = `${prefix}${appends.join(split.eol)}`;
  }

  const next = parseDocument(nextYaml);
  const expected = Object.fromEntries([...Object.entries(doc.toJS() ?? {}), ...deduped]);
  if (next.errors.length || !isDeepStrictEqual(next.toJS(), expected)) throw invalid();
  return `---${split.eol}${nextYaml}${split.eol}---${split.delimiterEnd}${split.body}`;
}

/**
 * Plans a change to the managed frontmatter fields of a project's `PROJECT.md`, preserving untouched lines,
 * comments, unknown fields, and Markdown body bytes byte-for-byte. Writing it needs the `vault-write` lock.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} slugOrId
 * @param {Record<string, any>} patch
 */
export function planProjectCharterUpdate(settings, slugOrId, patch) {
  const target = findProject(settings, slugOrId, { vault: patch.vault ?? null, includeArchived: false });
  if (target.sealed) {
    throw errorFromKey("project_sealed", { slug: target.slug }, 3);
  }
  assertRealPathInside(requireVault(settings, target.vault).root, target.charterPath);

  // Enumerate active, archived, AND sealed projects for global uniqueness checks BEFORE writing.
  const allProjects = listCanonicalProjects(settings, { includeArchived: true });
  const existingKeys = new Map();
  const existingIds = new Map();
  for (const p of allProjects) {
    if (p.charterPath === target.charterPath) continue;
    if (p.key) existingKeys.set(p.key.toLowerCase(), `${p.vault}/${p.slug}`);
    if (p.projectId) existingIds.set(p.projectId.toLowerCase(), `${p.vault}/${p.slug}`);
  }

  const raw = readFileSync(target.charterPath, "utf8");
  const split = splitFrontmatter(raw);
  if (!split) {
    throw errorFromKey("invalid_argument", { name: target.charterPath, detail: "missing YAML frontmatter block" }, 2);
  }
  /** @type {Array<[string, unknown]>} */
  const updates = [];

  if (patch.key !== undefined && patch.key !== null) {
    const k = patch.key.trim().toLowerCase();
    if (!PROJECT_KEY_RE.test(k)) {
      throw errorFromKey("invalid_argument", { name: "key", detail: "must match ^[a-z]{2,6}$" }, 2);
    }
    if (target.key && target.key.toLowerCase() !== k && !patch.forceKey) {
      throw errorFromKey("key_exists", { slug: target.slug, key: target.key }, 2);
    }
    const holder = existingKeys.get(k);
    if (holder) {
      throw errorFromKey("key_in_use", { key: k, owner: holder }, 2);
    }
    if (!target.key || patch.forceKey) updates.push(["key", k]);
  }

  if (patch.projectId !== undefined && patch.projectId !== null) {
    const pid = patch.projectId.trim().toLowerCase();
    if (!PROJECT_ID_RE.test(pid)) {
      throw errorFromKey("invalid_argument", { name: "project_id", detail: "must match ^prj-[a-z0-9]{12,32}$" }, 2);
    }
    if (target.projectId && target.projectId.toLowerCase() !== pid && !patch.forceProjectId) {
      throw errorFromKey("project_id_exists", { slug: target.slug, projectId: target.projectId }, 2);
    }
    const holder = existingIds.get(pid);
    if (holder) {
      throw errorFromKey("project_id_in_use", { projectId: pid, owner: holder }, 2);
    }
    if (!target.projectId || patch.forceProjectId) updates.push(["project_id", pid]);
  } else if (patch.generateProjectId && !target.projectId) {
    const usedSet = new Set(existingIds.keys());
    const fresh = generateProjectId(usedSet);
    updates.push(["project_id", fresh]);
  }

  if (patch.status !== undefined && patch.status !== null) {
    const st = patch.status.trim();
    if (!VALID_PROJECT_STATUSES.has(st)) {
      throw errorFromKey(
        "invalid_argument",
        { name: "status", detail: `must be one of ${[...VALID_PROJECT_STATUSES].join(", ")}` },
        2,
      );
    }
    updates.push(["status", st]);
  }

  if (patch.owner !== undefined && patch.owner !== null) updates.push(["owner", patch.owner]);
  if (patch.purpose !== undefined && patch.purpose !== null) updates.push(["purpose", patch.purpose]);
  if (patch.repo !== undefined && patch.repo !== null) updates.push([target.repoField, patch.repo]);
  if ((patch.addRepos?.length ?? 0) > 0 || (patch.removeRepos?.length ?? 0) > 0) {
    const current = patch.repo ? stringValues(patch.repo) : target.repos;
    const removed = new Set(stringValues(patch.removeRepos));
    const next = [...new Set([...current.filter((r) => !removed.has(r)), ...stringValues(patch.addRepos)])];
    if (!isDeepStrictEqual(next, current)) {
      const asList = next.length !== 1 || (!patch.repo && Array.isArray(target.frontmatter[target.repoField]));
      updates.push([target.repoField, asList ? next : next[0]]);
    }
  }
  if (patch.codePath !== undefined && patch.codePath !== null) updates.push(["code_path", patch.codePath]);

  // These lists are edited as written, so values and keys the reader does not use are kept.
  const fm = target.frontmatter;
  /** @param {unknown} item */
  const textOf = (item) => (typeof item === "string" ? item.trim() : item);

  if ((patch.addKnowledgePointers?.length ?? 0) > 0 || (patch.removeKnowledgePointers?.length ?? 0) > 0) {
    /** @param {unknown} item */
    const pathOf = (item) => textOf(/** @type {any} */ (item)?.path ?? item);
    let next = listOf(fm.knowledge_pointers);
    for (const rem of patch.removeKnowledgePointers ?? []) {
      next = next.filter((kp) => pathOf(kp) !== rem);
    }
    for (const add of patch.addKnowledgePointers ?? []) {
      const idx = next.findIndex((kp) => pathOf(kp) === add.path);
      const old = next[idx];
      const pointer = { ...(old && typeof old === "object" ? old : {}), path: add.path, why: add.why };
      if (idx >= 0) next[idx] = pointer;
      else next.push(pointer);
    }
    updates.push(["knowledge_pointers", next]);
  }

  if ((patch.addRelated?.length ?? 0) > 0 || (patch.removeRelated?.length ?? 0) > 0) {
    let next = listOf(fm.related_projects);
    for (const rem of patch.removeRelated ?? []) {
      next = next.filter((r) => textOf(r) !== rem);
    }
    for (const add of patch.addRelated ?? []) {
      if (!next.some((r) => textOf(r) === add)) next.push(add);
    }
    updates.push(["related_projects", next]);
  }

  if ((patch.addAliases?.length ?? 0) > 0 || (patch.removeAliases?.length ?? 0) > 0) {
    let next = listOf(fm.aliases);
    for (const rem of patch.removeAliases ?? []) {
      next = next.filter((a) => textOf(a) !== rem);
    }
    for (const add of patch.addAliases ?? []) {
      const clean = add.trim().toLowerCase();
      if (!SLUG_RE.test(clean)) {
        throw errorFromKey("invalid_argument", { name: "alias", detail: "must be lowercase kebab-case" }, 2);
      }
      if (!next.some((a) => textOf(a) === clean)) next.push(clean);
    }
    updates.push(["aliases", next]);
  }

  const rendered = patchYamlFrontmatter(split, updates, target.charterPath);
  const result = readProjectDir(target.vault, target.slug, target.dir, false, settings.charterSchemas, rendered);
  if (!result) throw new Error(`Failed to parse updated charter at ${target.charterPath}`);
  return { target, raw, rendered, result };
}

/** A file a file browser writes by itself, which is not part of a project. @param {string} rel */
function isDesktopMetadata(rel) {
  return basename(rel) === ".DS_Store";
}

/**
 * Verifies a sealed project's `.sealed-historical-manifest.json` read-only (schema, unique paths, sizes, SHA-256,
 * and no-follow walk catching any unsealed live files or symlinks).
 * @param {string} projectDir
 * @returns {{ ok: boolean, fileCount: number, verified: number, errors: string[] }}
 */
export function verifySealedManifest(projectDir) {
  const manifestPath = join(projectDir, SEALED_MANIFEST_FILE);
  let manifestStat;
  try {
    manifestStat = lstatSync(manifestPath);
  } catch (error) {
    const why = /** @type {NodeJS.ErrnoException} */ (error).code;
    const detail = why === "ENOENT" ? "sealed manifest missing" : `cannot inspect sealed manifest: ${why}`;
    return { ok: false, fileCount: 0, verified: 0, errors: [detail] };
  }
  if (!manifestStat.isFile()) {
    return { ok: false, fileCount: 0, verified: 0, errors: ["sealed manifest is not a regular file"] };
  }
  /** @type {string[]} */
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      fileCount: 0,
      verified: 0,
      errors: [`invalid manifest JSON: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, fileCount: 0, verified: 0, errors: ["sealed manifest must be a JSON object"] };
  }
  if (!Array.isArray(parsed.files)) {
    errors.push("sealed manifest missing files array");
  }
  if (typeof parsed.file_count !== "number" || !Number.isInteger(parsed.file_count) || parsed.file_count < 0) {
    errors.push("sealed manifest missing valid integer file_count");
  }
  const files = Array.isArray(parsed.files) ? parsed.files : [];
  if (typeof parsed.file_count === "number" && parsed.file_count !== files.length) {
    errors.push(`file_count mismatch: declared ${parsed.file_count}, listed ${files.length}`);
  }
  /** @type {Set<string>} */
  const seen = new Set();
  let verified = 0;
  for (const entry of files) {
    if (!entry || typeof entry !== "object" || typeof entry.relpath !== "string" || typeof entry.sha256 !== "string") {
      errors.push("malformed manifest entry");
      continue;
    }
    const rel = entry.relpath;
    if (
      !rel ||
      rel.startsWith("/") ||
      rel.includes("\\") ||
      rel.includes("\0") ||
      rel === SEALED_MANIFEST_FILE ||
      rel.split("/").some((/** @type {string} */ s) => !s || s === "." || s === "..")
    ) {
      errors.push(`invalid sealed relpath: ${rel}`);
      continue;
    }
    if (seen.has(rel)) {
      errors.push(`duplicate sealed manifest entry: ${rel}`);
      continue;
    }
    seen.add(rel);
    if (isDesktopMetadata(rel)) continue;
    if (!/^[0-9a-f]{64}$/.test(entry.sha256)) {
      errors.push(`invalid sha256 for ${rel}`);
      continue;
    }
    let full;
    try {
      full = assertRealPathInside(projectDir, join(projectDir, ...rel.split("/")));
    } catch {
      errors.push(`manifest path escapes project root: ${rel}`);
      continue;
    }
    if (!existsSync(full)) {
      errors.push(`missing sealed file: ${rel}`);
      continue;
    }
    const st = lstatSync(full);
    if (!st.isFile()) {
      errors.push(`sealed entry is not a regular file: ${rel}`);
      continue;
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      errors.push(`invalid size for ${rel}`);
      continue;
    }
    if (st.size !== entry.size) {
      errors.push(`size mismatch for ${rel}: expected ${entry.size}, got ${st.size}`);
      continue;
    }
    const actualSha = sha256File(full);
    if (actualSha !== entry.sha256) {
      errors.push(`sha256 mismatch for ${rel}`);
      continue;
    }
    verified += 1;
  }

  // No-follow live inventory walk to detect extra unsealed files or symlinks.
  const walkLive = (/** @type {string} */ cur, /** @type {string} */ relPrefix) => {
    for (const name of readdirSync(cur).sort()) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (rel === SEALED_MANIFEST_FILE) continue;
      const full = join(cur, name);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        walkLive(full, rel);
      } else if (st.isFile()) {
        if (!seen.has(rel) && !isDesktopMetadata(rel)) {
          errors.push(`extra unsealed file: ${rel}`);
        }
      } else {
        errors.push(`unexpected unsealed entry: ${rel}`);
      }
    }
  };
  walkLive(projectDir, "");

  return { ok: errors.length === 0, fileCount: files.length, verified, errors };
}
