// Vault-read-only decision query operations (`decisionList`, `decisionShow`) over pinned verified SQLite snapshots.
import { basename, join } from "node:path";
import { parseDocument } from "yaml";
import { listCanonicalProjects, splitFrontmatter } from "./charter.mjs";
import { decisionCacheIdentity, openVerifiedDecisionSnapshot } from "./decision-index.mjs";
import { clipOwnerAnswerSnippet } from "./decision-parser.mjs";
import {
  makeDecisionRecordKey,
  parseDecisionRecordKey,
  readVerifiedDecisionFile,
  scanVaultProjectCharters,
} from "./decision-reader.mjs";
import { errorFromKey } from "./messages.mjs";
import { requireVault } from "./settings.mjs";
import { followTrace, readTrace } from "./trace.mjs";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/i;
const DECISION_ID_RE = /^dec-[0-9a-f]{12}$/i;

/**
 * @typedef {{
 *   record_key: string,
 *   decision_id: string | null,
 *   vault: string,
 *   project_slug: string,
 *   frontmatter_project: string | null,
 *   archived: number,
 *   rel_path: string,
 *   canonical_path: string,
 *   mtime_ns: string,
 *   sha256: string,
 *   date: string | null,
 *   answered_at: string | null,
 *   title: string,
 *   work_ids_json: string,
 *   affects_json: string,
 *   amends_json: string,
 *   supersedes_json: string,
 *   superseded_by_json: string,
 *   question_text: string,
 *   owner_words: string | null,
 *   owner_note: string | null,
 *   interpretations_json: string,
 *   interpretation_text: string,
 *   unstructured_body: string,
 *   metadata_tokens: string,
 *   parse_warning: string | null,
 * }} DecisionDbRow
 *
 * @typedef {{
 *   recordKey: string,
 *   decisionId: string | null,
 *   date: string | null,
 *   project: string,
 *   archived: boolean,
 *   title: string,
 *   path: string,
 * }} DecisionLinkSummary
 *
 * @typedef {{
 *   slug: string,
 *   archived: boolean,
 * }} ScopedProjectTarget
 */

/**
 * Validates a strict calendar `YYYY-MM-DD` date string (exit 2 on invalid input).
 * @param {unknown} value
 * @param {string} flagName
 * @returns {string | null}
 */
export function validateIsoDateOption(value, flagName) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw errorFromKey("invalid_argument", { name: flagName, detail: "must be YYYY-MM-DD" }, 2);
  }
  const trimmed = value.trim();
  const m = ISO_DATE_RE.exec(trimmed);
  if (!m) {
    throw errorFromKey("invalid_argument", { name: flagName, detail: "must be YYYY-MM-DD" }, 2);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) {
    throw errorFromKey("invalid_argument", { name: flagName, detail: `${trimmed} is not a valid calendar date` }, 2);
  }
  return trimmed;
}

/**
 * Parses a validated ISO-8601 UTC/offset timestamp into `{ utcSec, frac }` with exact arbitrary-precision
 * fractional digits (trailing zeros stripped), or returns `null` if missing, invalid, or lacking an explicit offset.
 * @param {string | null | undefined} value
 * @returns {{ utcSec: bigint, frac: string } | null}
 */
export function parseValidatedInstant(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const m = ISO_INSTANT_RE.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7] ?? "";
  const tzSign = m[9];
  const tzHour = m[10] ? Number(m[10]) : 0;
  const tzMin = m[11] ? Number(m[11]) : 0;

  if (hour > 23 || minute > 59 || second > 59 || tzHour > 23 || tzMin > 59) return null;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }

  let utcSec = BigInt(Math.trunc(check.getTime() / 1000));
  if (tzSign) {
    const offsetSec = BigInt((tzHour * 60 + tzMin) * 60);
    utcSec = tzSign === "+" ? utcSec - offsetSec : utcSec + offsetSec;
  }
  let end = fracRaw.length;
  while (end > 0 && fracRaw.charCodeAt(end - 1) === 48) {
    end -= 1;
  }
  const frac = end === fracRaw.length ? fracRaw : fracRaw.slice(0, end);
  return { utcSec, frac };
}

/**
 * Compares two validated arbitrary-precision instants (`< 0` if `a < b`, `> 0` if `a > b`, `0` if equal).
 * @param {{ utcSec: bigint, frac: string }} a
 * @param {{ utcSec: bigint, frac: string }} b
 * @returns {number}
 */
function compareValidatedInstants(a, b) {
  if (a.utcSec !== b.utcSec) return a.utcSec > b.utcSec ? 1 : -1;
  if (a.frac === b.frac) return 0;
  return a.frac > b.frac ? 1 : -1;
}

/**
 * Validates a positive integer `--limit` option bounded by `maxLimit` (exit 2 on invalid input).
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} maxLimit
 * @returns {number}
 */
export function validateLimitOption(value, fallback, maxLimit) {
  if (value === undefined || value === null) return Math.min(fallback, maxLimit);
  if (typeof value === "boolean") {
    throw errorFromKey(
      "invalid_argument",
      { name: "--limit", detail: `must be an integer between 1 and ${maxLimit}` },
      2,
    );
  }
  const str = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^\d+$/.test(str)) {
    throw errorFromKey(
      "invalid_argument",
      { name: "--limit", detail: `must be an integer between 1 and ${maxLimit}` },
      2,
    );
  }
  const num = Number(str);
  if (!Number.isInteger(num) || num < 1 || num > maxLimit) {
    throw errorFromKey(
      "invalid_argument",
      { name: "--limit", detail: `must be an integer between 1 and ${maxLimit}` },
      2,
    );
  }
  return num;
}

/**
 * Parses charter selector metadata (`key`, `projectId`, `aliases`) from raw `PROJECT.md` text.
 * @param {string} slug
 * @param {boolean} archived
 * @param {string} rawCharter
 */
function parseCharterSelectorMeta(slug, archived, rawCharter) {
  const split = splitFrontmatter(rawCharter);
  /** @type {Record<string, unknown>} */
  let fm = {};
  if (split) {
    try {
      const js = parseDocument(split.yamlText).toJS();
      if (js && typeof js === "object" && !Array.isArray(js)) {
        fm = /** @type {Record<string, unknown>} */ (js);
      }
    } catch {
      // Malformed charter frontmatter still allows slug matching.
    }
  }
  const strOrNull = (/** @type {unknown} */ v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const aliases = Array.isArray(fm.aliases)
    ? fm.aliases.filter((a) => typeof a === "string" && a.trim()).map((a) => a.trim())
    : [];
  return {
    slug,
    archived,
    key: strOrNull(fm.key),
    projectId: strOrNull(fm.project_id),
    aliases,
  };
}

/**
 * The names of every project in a vault.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vaultName
 * @param {boolean} includeArchived
 * @param {ReturnType<typeof decisionCacheIdentity>} [pinnedIdentity]
 */
function projectsInVault(settings, vaultName, includeArchived, pinnedIdentity) {
  const vault = requireVault(settings, vaultName);
  const identity = pinnedIdentity ?? decisionCacheIdentity(settings, vaultName);
  const scan = scanVaultProjectCharters({
    vaultRoot: identity.vaultRootReal,
    expectedRootDev: identity.rootDev,
    expectedRootIno: identity.rootIno,
    projectsDir: vault.projectsDir,
    archiveDir: vault.archiveDir,
    projectPaths: vault.projectPaths,
    includeArchived,
  });
  if (!scan.ok) {
    throw errorFromKey(
      "decision_reader_failed",
      { path: identity.vaultRootReal, detail: scan.message ?? scan.code ?? "project scan failed" },
      1,
    );
  }
  if (
    identity.rootDev !== null &&
    ((scan.rootDev ?? null) !== identity.rootDev || (scan.rootIno ?? null) !== identity.rootIno)
  ) {
    throw errorFromKey(
      "decision_reader_failed",
      { path: identity.vaultRootReal, detail: "vault root identity changed during project scan" },
      1,
    );
  }
  // If vault root was absent at initial lstat and appeared before charter scan, adopt its acquired identity!
  if (pinnedIdentity && pinnedIdentity.rootDev === null && scan.rootDev != null && scan.rootIno != null) {
    pinnedIdentity.rootDev = scan.rootDev;
    pinnedIdentity.rootIno = scan.rootIno;
  }
  return scan.projects.map((p) => parseCharterSelectorMeta(p.slug, p.archived, p.rawCharter));
}

/** The projects that a name means. An exact match beats an alias. The active and the archived project of one name both count.
 * @param {ReturnType<typeof projectsInVault>} inVault @param {string} name */
function projectsNamed(inVault, name) {
  const q = name.trim().toLowerCase();
  const exact = inVault.filter((p) => [p.slug, p.key, p.projectId].some((one) => one?.toLowerCase() === q));
  return exact.length > 0 ? exact : inVault.filter((p) => p.aliases.some((a) => a.toLowerCase() === q));
}

/** Whether a vault has a project of this name. @param {import("./settings.mjs").ResolvedSettings} settings @param {string} vaultName @param {string} name @param {boolean} includeArchived */
export const hasProject = (settings, vaultName, name, includeArchived) =>
  projectsNamed(projectsInVault(settings, vaultName, includeArchived), name).length > 0;

/**
 * Resolves zero, one, or more `--project` identifiers strictly inside `vaultName` by slug, key, project_id, or alias
 * using the confined descriptor-relative charter scanner (never following symlinks or hanging on FIFOs),
 * preserving zone-qualified `(archived, slug)` targets so an alias in one zone never leaks into the other zone.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} vaultName
 * @param {string[] | null | undefined} rawProjects
 * @param {boolean} includeArchived
 * @param {ReturnType<typeof decisionCacheIdentity>} [pinnedIdentity]
 * @returns {ScopedProjectTarget[]}
 */
export function resolveScopedProjects(settings, vaultName, rawProjects, includeArchived, pinnedIdentity) {
  if (!rawProjects || rawProjects.length === 0) return [];
  const inVault = projectsInVault(settings, vaultName, includeArchived, pinnedIdentity);

  /** @type {ScopedProjectTarget[]} */
  const resolved = [];
  /** @type {Set<string>} */
  const seen = new Set();

  for (const raw of rawProjects) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw errorFromKey(
        "invalid_argument",
        { name: "--project", detail: "must be a non-empty project identifier" },
        2,
      );
    }
    const matches = projectsNamed(inVault, raw);
    if (matches.length === 0) {
      throw errorFromKey(
        "invalid_argument",
        {
          name: "--project",
          detail: includeArchived
            ? `project "${raw}" not found in vault "${vaultName}"`
            : `active project "${raw}" not found in vault "${vaultName}" (pass --archived to include archived projects)`,
        },
        2,
      );
    }
    const uniqueSlugs = [...new Set(matches.map((m) => m.slug))];
    if (uniqueSlugs.length > 1) {
      throw errorFromKey(
        "invalid_argument",
        {
          name: "--project",
          detail: `ambiguous project "${raw}" in vault "${vaultName}": ${uniqueSlugs.join(", ")}`,
        },
        2,
      );
    }
    for (const m of matches) {
      const zoneKey = `${m.archived ? 1 : 0}:${m.slug}`;
      if (!seen.has(zoneKey)) {
        seen.add(zoneKey);
        resolved.push({ slug: m.slug, archived: m.archived });
      }
    }
  }
  return resolved;
}

/**
 * Deterministic newest-first comparator: `date` desc (nulls last), validated `answered_at` instant desc
 * (null/invalid last), then `record_key` asc.
 * @param {{ date: string | null, answered_at: string | null, record_key: string }} a
 * @param {{ date: string | null, answered_at: string | null, record_key: string }} b
 * @returns {number}
 */
export function compareDecisionRecency(a, b) {
  if (a.date !== b.date) {
    if (a.date === null) return 1;
    if (b.date === null) return -1;
    return b.date.localeCompare(a.date);
  }
  const aInst = parseValidatedInstant(a.answered_at);
  const bInst = parseValidatedInstant(b.answered_at);
  if (aInst !== bInst) {
    if (aInst === null) return 1;
    if (bInst === null) return -1;
    const cmp = compareValidatedInstants(bInst, aInst);
    if (cmp !== 0) return cmp;
  }
  return a.record_key.localeCompare(b.record_key);
}

/**
 * Comparator for `amendedBy` entries: `(archived asc, date desc, answered_at instant desc, record_key asc)`.
 * @param {{ archived: number, date: string | null, answered_at: string | null, record_key: string }} a
 * @param {{ archived: number, date: string | null, answered_at: string | null, record_key: string }} b
 * @returns {number}
 */
function compareAmendedBy(a, b) {
  if (a.archived !== b.archived) return a.archived - b.archived;
  return compareDecisionRecency(a, b);
}

/**
 * Deterministic earliest-file comparator for byte-identical decision copies:
 * active before archived, earliest modification time (`mtime_ns`), then `record_key` ascending.
 * @param {{ archived: number, mtime_ns: string, record_key: string }} a
 * @param {{ archived: number, mtime_ns: string, record_key: string }} b
 * @returns {number}
 */
function compareEarliestDecisionFile(a, b) {
  if (a.archived !== b.archived) return a.archived - b.archived;
  const aMtime = BigInt(a.mtime_ns);
  const bMtime = BigInt(b.mtime_ns);
  if (aMtime !== bMtime) return aMtime < bMtime ? -1 : 1;
  return a.record_key.localeCompare(b.record_key);
}

/**
 * Resolves a non-empty group of verified rows sharing one `decision_id` when every copy is byte-identical.
 * Prefers a copy whose project folder matches the record's frontmatter `project`, otherwise the earliest file.
 * Returns `null` when copies have different SHA-256 digests.
 * @template {{ project_slug: string, frontmatter_project: string | null, archived: number, mtime_ns: string, sha256: string, record_key: string }} T
 * @param {readonly T[]} rows
 * @returns {T | null}
 */
function resolveIdenticalDecisionMatches(rows) {
  const first = rows[0];
  if (!first) return null;
  if (rows.length === 1) return first;
  if (!rows.every((r) => r.sha256 === first.sha256)) return null;
  const fmProject = first.frontmatter_project?.trim().toLowerCase() ?? null;
  const fmMatches = fmProject ? rows.filter((r) => r.project_slug.toLowerCase() === fmProject) : [];
  const pool = fmMatches.length > 0 ? [...fmMatches] : [...rows];
  pool.sort(compareEarliestDecisionFile);
  return pool[0] ?? null;
}

/**
 * Collapses groups of byte-identical verified rows sharing a non-null `decision_id` to their canonical copy.
 * Rows without a `decision_id`, and groups whose copies differ in bytes, are kept intact in original order.
 * @template {{ decision_id: string | null, project_slug: string, frontmatter_project: string | null, archived: number, mtime_ns: string, sha256: string, record_key: string }} T
 * @param {readonly T[]} rows
 * @returns {{ kept: T[], aliasToCanonical: Map<string, string> }}
 */
export function collapseIdenticalDecisionRows(rows) {
  /** @type {Map<string, T[]>} */
  const byId = new Map();
  for (const row of rows) {
    if (!row.decision_id) continue;
    const list = byId.get(row.decision_id) ?? [];
    list.push(row);
    byId.set(row.decision_id, list);
  }

  /** @type {Set<string>} */
  const droppedKeys = new Set();
  /** @type {Map<string, string>} */
  const aliasToCanonical = new Map();
  for (const group of byId.values()) {
    if (group.length <= 1) continue;
    const winner = resolveIdenticalDecisionMatches(group);
    if (!winner) continue;
    for (const row of group) {
      if (row.record_key !== winner.record_key) {
        droppedKeys.add(row.record_key);
        aliasToCanonical.set(row.record_key, winner.record_key);
      }
    }
  }

  return {
    kept: rows.filter((r) => !droppedKeys.has(r.record_key)),
    aliasToCanonical,
  };
}

/**
 * Returns true strictly when `citing` is provably newer than `target` (never true when either lacks a date,
 * or shares a day without two validated timezone-qualified instants).
 * @param {{ date: string | null, answered_at: string | null }} citing
 * @param {{ date: string | null, answered_at: string | null }} target
 * @returns {boolean}
 */
function isProvablyNewer(citing, target) {
  if (!citing.date || !target.date) return false;
  if (citing.date > target.date) return true;
  if (citing.date === target.date) {
    const citingInst = parseValidatedInstant(citing.answered_at);
    const targetInst = parseValidatedInstant(target.answered_at);
    if (citingInst !== null && targetInst !== null) {
      return compareValidatedInstants(citingInst, targetInst) > 0;
    }
  }
  return false;
}

/**
 * Computes verified outgoing `amends` targets for `sourceKey` inside an open WAL read snapshot.
 * Includes targets declared under frontmatter `amends`, `supersedes`, and inverted `superseded_by` links.
 * Strictly excludes unverified rows (and archived rows unless `includeArchived` is true).
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Set<string>} verifiedKeys
 * @param {string} sourceKey
 * @param {boolean} includeArchived
 * @returns {string[]}
 */
export function loadVerifiedOutgoingAmends(db, verifiedKeys, sourceKey, includeArchived) {
  const rows = /** @type {{ record_key: string, decision_id: string | null, archived: number }[]} */ (
    db
      .prepare(
        `SELECT d.record_key, d.decision_id, d.archived
         FROM decision_refs r
         JOIN decisions d ON d.record_key = r.target_key
         WHERE r.source_key = ? AND r.ref_kind = 'amends'
         ORDER BY r.target_key`,
      )
      .all(sourceKey)
  );
  /** @type {Set<string>} */
  const amends = new Set();
  for (const r of rows) {
    if (!verifiedKeys.has(r.record_key)) continue;
    if (!includeArchived && r.archived !== 0) continue;
    amends.add(r.decision_id ?? r.record_key);
  }
  return [...amends];
}

/**
 * Computes `amendedBy` and `citedByNewer` for a verified decision row inside an open WAL read snapshot.
 * Strictly excludes unverified rows (and archived rows unless `includeArchived` is true).
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {Set<string>} verifiedKeys
 * @param {Pick<DecisionDbRow, "record_key" | "date" | "answered_at">} target
 * @param {boolean} includeArchived
 * @returns {{ amendedBy: DecisionLinkSummary[], citedByNewer: DecisionLinkSummary[] }}
 */
export function loadVerifiedReverseLinks(db, verifiedKeys, target, includeArchived) {
  const rows =
    /** @type {{ ref_kind: string, record_key: string, decision_id: string | null, date: string | null, answered_at: string | null, project_slug: string, frontmatter_project: string | null, archived: number, mtime_ns: string, sha256: string, title: string, canonical_path: string }[]} */ (
      db
        .prepare(
          `SELECT r.ref_kind, d.record_key, d.decision_id, d.date, d.answered_at, d.project_slug,
                  d.frontmatter_project, d.archived, d.mtime_ns, d.sha256, d.title, d.canonical_path
           FROM decision_refs r
           JOIN decisions d ON d.record_key = r.source_key
           WHERE r.target_key = ?`,
        )
        .all(target.record_key)
    );

  /** @type {typeof rows} */
  const rawAmendsRows = [];
  /** @type {Set<string>} */
  const amendsKeys = new Set();
  for (const r of rows) {
    if (r.ref_kind !== "amends") continue;
    if (!verifiedKeys.has(r.record_key)) continue;
    if (!includeArchived && r.archived !== 0) continue;
    if (amendsKeys.has(r.record_key)) continue;
    amendsKeys.add(r.record_key);
    rawAmendsRows.push(r);
  }
  const amendsRows = collapseIdenticalDecisionRows(rawAmendsRows).kept;
  amendsRows.sort(compareAmendedBy);

  /** @type {typeof rows} */
  const rawCitesRows = [];
  /** @type {Set<string>} */
  const citesKeys = new Set();
  for (const r of rows) {
    if (r.ref_kind !== "cites") continue;
    if (!verifiedKeys.has(r.record_key)) continue;
    if (!includeArchived && r.archived !== 0) continue;
    if (amendsKeys.has(r.record_key) || citesKeys.has(r.record_key)) continue;
    if (!isProvablyNewer(r, target)) continue;
    citesKeys.add(r.record_key);
    rawCitesRows.push(r);
  }
  const citesRows = collapseIdenticalDecisionRows(rawCitesRows).kept;
  citesRows.sort(compareAmendedBy);

  /** @param {typeof amendsRows[number]} r @returns {DecisionLinkSummary} */
  const toSummary = (r) => ({
    recordKey: r.record_key,
    decisionId: r.decision_id,
    date: r.date,
    project: r.project_slug,
    archived: r.archived === 1,
    title: r.title,
    path: r.canonical_path,
  });

  return {
    amendedBy: amendsRows.map(toSummary),
    citedByNewer: citesRows.map(toSummary),
  };
}

/**
 * Lists verified decisions in one vault sorted newest-first.
 * Zero bytes written inside any vault root.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {{
 *   vault?: string | null,
 *   projects?: string[] | null,
 *   includeArchived?: boolean,
 *   since?: string | null,
 *   until?: string | null,
 *   work?: string | null,
 *   limit?: number | string | null,
 *   testHooks?: Record<string, unknown>,
 * }} [opts]
 */
export async function decisionList(settings, opts = {}) {
  const started = Date.now();
  const vaultName = opts.vault ?? settings.defaultVault;
  requireVault(settings, vaultName);
  const includeArchived = Boolean(opts.includeArchived);
  const since = validateIsoDateOption(opts.since, "--since");
  const until = validateIsoDateOption(opts.until, "--until");
  if (since && until && since > until) {
    throw errorFromKey("invalid_argument", { name: "--since", detail: `${since} is after --until ${until}` }, 2);
  }
  const workFilter =
    opts.work === undefined || opts.work === null ? null : typeof opts.work === "string" ? opts.work.trim() : "";
  if (opts.work !== undefined && opts.work !== null && !workFilter) {
    throw errorFromKey("invalid_argument", { name: "--work", detail: "must be a non-empty ticket or work id" }, 2);
  }
  const limit = validateLimitOption(opts.limit, settings.listDefaultLimit, settings.maxLimit);
  // Pin one single vault root identity and carry it through both --project resolution and decision snapshot!
  const rootIdentity = decisionCacheIdentity(settings, vaultName);
  const scopedTargets = resolveScopedProjects(settings, vaultName, opts.projects, includeArchived, rootIdentity);
  const targetZoneSlugSet =
    scopedTargets.length > 0 ? new Set(scopedTargets.map((t) => `${t.archived ? 1 : 0}:${t.slug}`)) : null;
  const resolvedProjectSlugs = [...new Set(scopedTargets.map((t) => t.slug))];

  const snapshot = await openVerifiedDecisionSnapshot(settings, {
    vault: vaultName,
    includeArchived,
    rootIdentity,
    ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
  });

  try {
    const allRows = /** @type {DecisionDbRow[]} */ (snapshot.db.prepare("SELECT * FROM decisions").all());
    const workLower = workFilter ? workFilter.toLowerCase() : null;

    const matched = allRows.filter((row) => {
      if (!snapshot.verifiedKeys.has(row.record_key)) return false;
      if (!includeArchived && row.archived !== 0) return false;
      if (targetZoneSlugSet && !targetZoneSlugSet.has(`${row.archived}:${row.project_slug}`)) return false;
      if (since && (!row.date || row.date < since)) return false;
      if (until && (!row.date || row.date > until)) return false;
      if (workLower) {
        /** @type {string[]} */
        const works = JSON.parse(row.work_ids_json);
        if (!works.some((w) => w.toLowerCase() === workLower)) return false;
      }
      return true;
    });

    matched.sort(compareDecisionRecency);
    const totalInScope = matched.length;
    const parseWarningsCount = matched.filter((r) => r.parse_warning !== null).length;
    const sliced = matched.slice(0, limit);

    const items = sliced.map((row) => {
      const links = loadVerifiedReverseLinks(snapshot.db, snapshot.verifiedKeys, row, includeArchived);
      return {
        recordKey: row.record_key,
        decisionId: row.decision_id,
        date: row.date,
        answeredAt: row.answered_at,
        vault: row.vault,
        project: row.project_slug,
        archived: row.archived === 1,
        title: row.title,
        ownerAnswerSnippet: clipOwnerAnswerSnippet(row.owner_words, settings.snippetMaxChars),
        amends: loadVerifiedOutgoingAmends(snapshot.db, snapshot.verifiedKeys, row.record_key, includeArchived),
        amendedBy: links.amendedBy,
        citedByNewer: links.citedByNewer,
        workIds: /** @type {string[]} */ (JSON.parse(row.work_ids_json)),
        path: row.canonical_path,
        parseWarning: row.parse_warning,
      };
    });

    return {
      state: snapshot.scanErrors.length > 0 ? "partial" : "complete",
      vault: vaultName,
      projects: resolvedProjectSlugs,
      archivedIncluded: includeArchived,
      total: totalInScope,
      items,
      coverage: {
        totalInScope,
        scanErrors: snapshot.scanErrors,
      },
      errors: [],
      elapsedMs: Date.now() - started,
      parseWarningsCount,
    };
  } finally {
    await snapshot.release();
  }
}

/**
 * Follows the trace of a moved decision from its old file key to its present one. Returns null without a trace.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {NonNullable<ReturnType<typeof parseDecisionRecordKey>>} key
 * @returns {string | null}
 */
function movedDecisionKey(settings, key) {
  const vault = requireVault(settings, key.vault);
  const dir = join(vault.root, key.archived ? vault.archiveDir : vault.projectsDir, key.projectSlug);
  if (!readTrace(dir, join(dir, "decisions", key.filename))) return null;
  // A scoped reader follows a trace only from and to the projects it may read.
  const project = listCanonicalProjects(settings, { vault: key.vault, includeArchived: true, scopedRead: true }).find(
    (p) => p.slug === key.projectSlug && p.archived === key.archived,
  );
  const moved = project && followTrace(settings, project, `decisions/${key.filename}`, { scopedRead: true });
  if (!moved) return null;
  return makeDecisionRecordKey(key.vault, moved.project.archived, moved.project.slug, basename(moved.path));
}

/**
 * Names each path that failed verification, with the reason.
 * @param {import("./decision-reader.mjs").DecisionScanError[]} scanErrors
 */
function scanErrorDetail(scanErrors) {
  return scanErrors.map((e) => `${e.path}: ${e.message}`).join("; ");
}

/**
 * Shows one verified decision record by `dec-[0-9a-f]{12}` ID or exact `file:<vault>:<active|archived>:<slug>/<filename>` key.
 * An invalid or ambiguous ID exits with 2. When a file that could not be verified may hold the record, it exits with 1
 * (`scan_verification_failed`). A verified record is shown even when other files failed: `coverage.scanErrors` names them.
 * When `raw: true`, reads exact UTF-8 bytes directly from disk through the descriptor-relative reader
 * and verifies that the pinned root identity and file SHA-256 match the verified snapshot row.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} idOrKey
 * @param {{
 *   vault?: string | null,
 *   raw?: boolean,
 *   testHooks?: Record<string, unknown>,
 * }} [opts]
 */
async function showDecisionRecord(settings, idOrKey, opts = {}) {
  const vaultName = opts.vault ?? settings.defaultVault;
  const vault = requireVault(settings, vaultName);
  const rawId = typeof idOrKey === "string" ? idOrKey.trim() : "";
  if (!rawId) {
    throw errorFromKey("missing_argument", { name: "decision-id-or-key" }, 2);
  }

  const parsedKey = parseDecisionRecordKey(rawId);
  const isDecId = DECISION_ID_RE.test(rawId);
  if (!parsedKey && !isDecId) {
    throw errorFromKey(
      "invalid_argument",
      {
        name: "decision-id-or-key",
        detail: "must be a dec-<12-hex> id or a file:<vault>:<active|archived>:<slug>/<filename> key",
      },
      2,
    );
  }
  if (parsedKey && parsedKey.vault !== vaultName) {
    throw errorFromKey(
      "invalid_argument",
      {
        name: "decision-id-or-key",
        detail: `record key belongs to vault "${parsedKey.vault}", not target vault "${vaultName}"`,
      },
      2,
    );
  }

  const snapshot = await openVerifiedDecisionSnapshot(settings, {
    vault: vaultName,
    includeArchived: true,
    ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
  });

  /** @type {DecisionDbRow | undefined} */
  let targetRow;
  /** @type {{ amendedBy: DecisionLinkSummary[], citedByNewer: DecisionLinkSummary[] }} */
  let links;

  try {
    if (parsedKey) {
      // Return a verified target first, even when a sibling file in the same project failed verification!
      if (snapshot.verifiedKeys.has(rawId)) {
        targetRow = /** @type {DecisionDbRow | undefined} */ (
          snapshot.db.prepare("SELECT * FROM decisions WHERE record_key = ?").get(rawId)
        );
        if (!targetRow) {
          throw errorFromKey("decision_not_found", { vault: vaultName, id: rawId }, 1);
        }
      } else {
        // Not verified: match scan errors at their exact scope (exact leaf, project subtree, or whole zone).
        const targetErrors = snapshot.scanErrors.filter((e) => {
          if (e.recordKey != null) return e.recordKey === rawId;
          if (e.archived !== parsedKey.archived) return false;
          return e.projectSlug == null || e.projectSlug === parsedKey.projectSlug;
        });
        if (snapshot.unverifiedKeys.has(rawId) || targetErrors.length > 0) {
          throw errorFromKey(
            "scan_verification_failed",
            {
              id: rawId,
              vault: vaultName,
              detail: scanErrorDetail(targetErrors) || "target subtree or file failed verification",
            },
            1,
          );
        }
        throw errorFromKey("decision_not_found", { vault: vaultName, id: rawId }, 1);
      }
    } else {
      const normalizedId = rawId.toLowerCase();
      const rows = /** @type {DecisionDbRow[]} */ (
        snapshot.db.prepare("SELECT * FROM decisions WHERE decision_id = ?").all(normalizedId)
      );
      // Filter strictly to verified records so unverified retained rows are never returned or disclosed!
      const verifiedMatches = rows.filter((r) => snapshot.verifiedKeys.has(r.record_key));
      if (verifiedMatches.length > 1) {
        const resolved = resolveIdenticalDecisionMatches(verifiedMatches);
        if (resolved) {
          targetRow = resolved;
        } else {
          verifiedMatches.sort((a, b) => a.record_key.localeCompare(b.record_key));
          const matchList = verifiedMatches.map((m) => `${m.record_key} (${m.canonical_path})`).join(", ");
          throw errorFromKey("decision_ambiguous", { vault: vaultName, id: normalizedId, matches: matchList }, 2);
        }
      } else if (verifiedMatches.length === 0) {
        if (snapshot.scanErrors.length > 0) {
          throw errorFromKey(
            "scan_verification_failed",
            { id: normalizedId, vault: vaultName, detail: scanErrorDetail(snapshot.scanErrors) },
            1,
          );
        }
        throw errorFromKey("decision_not_found", { vault: vaultName, id: normalizedId }, 1);
      } else {
        targetRow = verifiedMatches[0];
      }
    }

    if (!targetRow) {
      throw errorFromKey("decision_not_found", { vault: vaultName, id: rawId }, 1);
    }

    /** @type {string | undefined} */
    let rawMarkdown;
    /** @type {string | undefined} */
    let rawBase64;
    if (opts.raw) {
      if (typeof opts.testHooks?.onBeforeRawRead === "function") {
        opts.testHooks.onBeforeRawRead(targetRow);
      }
      const parsedTarget = parseDecisionRecordKey(targetRow.record_key);
      if (!parsedTarget) {
        throw errorFromKey(
          "scan_verification_failed",
          { id: rawId, vault: vaultName, detail: "invalid canonical record key" },
          1,
        );
      }
      const diskRead = readVerifiedDecisionFile({
        vaultRoot: snapshot.vaultRootReal,
        expectedRootDev: snapshot.rootDev,
        expectedRootIno: snapshot.rootIno,
        zoneDir: parsedTarget.archived ? vault.archiveDir : vault.projectsDir,
        projectSlug: parsedTarget.projectSlug,
        filename: parsedTarget.filename,
        includeRawBase64: true,
      });
      if (!diskRead.ok) {
        throw errorFromKey(
          "scan_verification_failed",
          { id: rawId, vault: vaultName, detail: diskRead.message ?? diskRead.code },
          1,
        );
      }
      if (diskRead.sha256 !== targetRow.sha256) {
        throw errorFromKey(
          "scan_verification_failed",
          { id: rawId, vault: vaultName, detail: "file digest changed after snapshot verification" },
          1,
        );
      }
      rawMarkdown = diskRead.content;
      rawBase64 = diskRead.contentBase64;
    }

    links = loadVerifiedReverseLinks(snapshot.db, snapshot.verifiedKeys, targetRow, true);

    return {
      state: "complete",
      recordKey: targetRow.record_key,
      decisionId: targetRow.decision_id,
      date: targetRow.date,
      answeredAt: targetRow.answered_at,
      vault: targetRow.vault,
      project: targetRow.project_slug,
      archived: targetRow.archived === 1,
      title: targetRow.title,
      questionText: targetRow.question_text,
      ownerWords: targetRow.owner_words,
      ownerNote: targetRow.owner_note,
      interpretations: /** @type {string[]} */ (JSON.parse(targetRow.interpretations_json)),
      unstructuredBody: targetRow.unstructured_body,
      amends: loadVerifiedOutgoingAmends(snapshot.db, snapshot.verifiedKeys, targetRow.record_key, true),
      amendedBy: links.amendedBy,
      citedByNewer: links.citedByNewer,
      workIds: /** @type {string[]} */ (JSON.parse(targetRow.work_ids_json)),
      affects: /** @type {string[]} */ (JSON.parse(targetRow.affects_json)),
      path: targetRow.canonical_path,
      parseWarning: targetRow.parse_warning,
      ...(rawMarkdown !== undefined ? { rawMarkdown } : {}),
      ...(rawBase64 !== undefined ? { rawBase64 } : {}),
      coverage: {
        scanErrors: snapshot.scanErrors,
      },
    };
  } finally {
    await snapshot.release();
  }
}

/**
 * Shows one decision, as `showDecisionRecord` does. The file key of a moved decision shows the record at its new
 * place, with the old key in `movedFrom`.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} idOrKey
 * @param {Parameters<typeof showDecisionRecord>[2]} [opts]
 * @returns {Promise<Awaited<ReturnType<typeof showDecisionRecord>> & { movedFrom?: string }>}
 */
export async function decisionShow(settings, idOrKey, opts = {}) {
  const key = typeof idOrKey === "string" ? parseDecisionRecordKey(idOrKey.trim()) : null;
  const movedKey = key?.vault === (opts.vault ?? settings.defaultVault) ? movedDecisionKey(settings, key) : null;
  if (!movedKey) return showDecisionRecord(settings, idOrKey, opts);
  return { ...(await showDecisionRecord(settings, movedKey, opts)), movedFrom: idOrKey.trim() };
}
