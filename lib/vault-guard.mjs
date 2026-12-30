// Vault layout, naming, zone, and no-follow path preflight mirroring strict vault guard rules.
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { assertPathInside } from "./io.mjs";
import { errorFromKey } from "./messages.mjs";

export const KEBAB_SEGMENT_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const KEBAB_FILE_RE = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+)*$/;
export const EXPENSES_YEAR_RE = /^expenses-(\d{4})$/i;
export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const PROJECT_KEY_RE = /^[a-z]{2,6}$/;
export const PROJECT_ID_RE = /^prj-[a-z0-9]{12,32}$/;

export const SIGNPOSTS = new Set(["AGENTS.md", "README.md", "PROJECT.md", "DOMAIN.md", "PROFILE.md", "CONTEXT.md"]);
export const OPERATIONAL_FILES = new Set(["_STATUS", "_STATUS.md"]);
export const FIXED_BRANCH_FOLDERS = new Set(["areas", "sources", "artifacts", "projects", "archive", "knowledge"]);

/** @type {Record<string, { topFolders: Set<string>, signposts: Set<string> }>} */
const KIND_ZONES = {
  system: {
    topFolders: new Set(["knowledge", "learning", "records", "projects", "archive"]),
    signposts: new Set(["AGENTS.md", "README.md", "DOMAIN.md", "CONTEXT.md"]),
  },
  personal: {
    topFolders: new Set(["areas", "sources", "people", "profile", "projects", "learning", "archive"]),
    signposts: new Set(["AGENTS.md", "README.md", "DOMAIN.md", "PROFILE.md", "CONTEXT.md"]),
  },
  company: {
    topFolders: new Set(["areas", "sources", "people", "artifacts", "projects", "learning", "archive"]),
    signposts: new Set(["AGENTS.md", "README.md", "DOMAIN.md", "PROFILE.md", "CONTEXT.md", "PROJECT.md"]),
  },
};

/** @param {string} name */
export const isDotName = (name) => name.startsWith(".");

/**
 * Checks whether a single relative filename/path segment violates global vault bans (`_moc*`, `expenses-YYYY`).
 * @param {string[]} relSegments
 * @returns {string | null}
 */
export function checkGlobalVaultBans(relSegments) {
  const fileName = relSegments.at(-1);
  if (!fileName) return "empty path";
  if (fileName.toLowerCase().startsWith("_moc")) {
    return `map-of-content filename ${fileName} is banned`;
  }
  for (const seg of relSegments) {
    if (EXPENSES_YEAR_RE.test(seg)) {
      return `retired segment ${seg} is banned`;
    }
  }
  return null;
}

/**
 * Checks whether a relative path inside a project work/run folder is vault-naming compliant (outside dot/evidence exemptions).
 * @param {string} relPosix
 * @param {boolean} [isDir]
 * @returns {boolean}
 */
export function isCompliantRunRelPath(relPosix, isDir = false) {
  const parts = relPosix.split("/").filter(Boolean);
  if (parts.length === 0) return false;
  if (checkGlobalVaultBans(parts) !== null) return false;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    if (seg === "." || seg === "..") return false;
    const isLast = i === parts.length - 1;
    if (isDotName(seg)) {
      if (!isLast) return true;
      continue;
    }
    if (!isLast || isDir) {
      if (!KEBAB_SEGMENT_RE.test(seg)) return false;
    } else {
      if (!SIGNPOSTS.has(seg) && !OPERATIONAL_FILES.has(seg) && !KEBAB_FILE_RE.test(seg)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Whether a folder is an active or archived project, or lies inside one.
 * @param {import("./settings.mjs").VaultConfig} vault
 * @param {string[]} dirSegments
 */
function isInsideProject(vault, dirSegments) {
  return [vault.projectsDir, vault.archiveDir].some((dir) => {
    const zone = dir.split("/").filter((segment) => segment && segment !== ".");
    return dirSegments.length > zone.length && zone.every((segment, i) => segment === dirSegments[i]);
  });
}

/**
 * Checks whether a destination path inside a configured vault passes all layout, zone, mixed-folder, and naming rules.
 * Throws ProjectsError("vault_guard_blocked") on violation.
 * @param {import("./settings.mjs").VaultConfig} vault
 * @param {string} candidatePath
 * @param {{ prospective?: boolean }} [opts]
 * @returns {string}
 */
export function assertVaultPathCompliant(vault, candidatePath, opts = {}) {
  const realRoot = assertPathInside(vault.root, vault.root);
  const realCandidate = assertPathInside(realRoot, candidatePath);
  const rel = relative(realRoot, realCandidate);
  if (!rel || rel === ".") {
    throw errorFromKey(
      "vault_guard_blocked",
      { path: candidatePath, reason: "cannot write directly to vault root" },
      2,
    );
  }
  const relSegments = rel.split(sep).filter(Boolean);
  const fileName = relSegments.at(-1) ?? "";

  const ban = checkGlobalVaultBans(relSegments);
  if (ban) {
    throw errorFromKey("vault_guard_blocked", { path: candidatePath, reason: ban }, 2);
  }

  // Zone-root checks for system / personal / company vaults.
  const zoneSpec = KIND_ZONES[vault.kind];
  if (zoneSpec) {
    const top = relSegments[0] ?? "";
    if (relSegments.length === 1) {
      if (!zoneSpec.signposts.has(fileName) && !isDotName(fileName)) {
        throw errorFromKey(
          "vault_guard_blocked",
          { path: candidatePath, reason: `file ${fileName} is not an approved top-level signpost` },
          2,
        );
      }
    } else if (!zoneSpec.topFolders.has(top) && !isDotName(top)) {
      throw errorFromKey(
        "vault_guard_blocked",
        { path: candidatePath, reason: `top-level folder ${top} is not approved for ${vault.kind} vault` },
        2,
      );
    }
  }

  const dirSegments = relSegments.slice(0, -1);
  if (zoneSpec && dirSegments.length === 1 && dirSegments[0] === "learning" && !isDotName(fileName)) {
    throw errorFromKey(
      "vault_guard_blocked",
      {
        path: candidatePath,
        reason: `file ${fileName} is not allowed directly inside learning/. Place it under learning/<topic>/ instead`,
      },
      2,
    );
  }
  const isMixedExempt =
    dirSegments.some(isDotName) ||
    dirSegments.includes("evidence") ||
    isInsideProject(vault, dirSegments) ||
    (vault.kind === "system" && dirSegments[0] === "records");

  if (!SIGNPOSTS.has(fileName) && !isDotName(fileName) && !isMixedExempt) {
    const lastDir = dirSegments.at(-1);
    if (lastDir && FIXED_BRANCH_FOLDERS.has(lastDir)) {
      throw errorFromKey(
        "vault_guard_blocked",
        {
          path: candidatePath,
          reason: `loose file ${fileName} is not allowed directly inside branch folder ${lastDir}/`,
        },
        2,
      );
    }
    const parentDir = dirname(realCandidate);
    if (existsSync(parentDir)) {
      const hasSubdirs = readdirSync(parentDir, { withFileTypes: true }).some(
        (d) => d.isDirectory() && !isDotName(d.name),
      );
      if (hasSubdirs) {
        throw errorFromKey(
          "vault_guard_blocked",
          { path: candidatePath, reason: `loose file ${fileName} is not allowed beside subfolders` },
          2,
        );
      }
    }
  }

  // Mirror reverse mixed-folder rule: creating a first subdirectory beside existing loose non-signpost files.
  if (dirSegments.length >= 2) {
    let cur = realRoot;
    for (let i = 0; i < dirSegments.length; i += 1) {
      const seg = dirSegments[i] ?? "";
      const nextDir = join(cur, seg);
      if (!existsSync(nextDir)) {
        const ancSegments = dirSegments.slice(0, i);
        const ancExempt =
          ancSegments.length === 0 ||
          ancSegments.some(isDotName) ||
          ancSegments.includes("evidence") ||
          isInsideProject(vault, ancSegments) ||
          (vault.kind === "system" && ancSegments[0] === "records");
        if (!ancExempt && existsSync(cur)) {
          const hasLooseFiles = readdirSync(cur, { withFileTypes: true }).some(
            (d) => d.isFile() && !isDotName(d.name) && !SIGNPOSTS.has(d.name) && !OPERATIONAL_FILES.has(d.name),
          );
          if (hasLooseFiles) {
            throw errorFromKey(
              "vault_guard_blocked",
              { path: candidatePath, reason: `subfolder ${seg}/ is not allowed beside existing loose files` },
              2,
            );
          }
        }
        break;
      }
      cur = nextDir;
    }
  }

  const isNamingExempt =
    (dirSegments[0]?.toLowerCase() ?? "") === "archive" || (vault.kind === "system" && dirSegments[0] === "records");

  if (!isNamingExempt && (opts.prospective || !existsSync(realCandidate))) {
    for (let i = 0; i < relSegments.length; i += 1) {
      const seg = relSegments[i] ?? "";
      const isLast = i === relSegments.length - 1;
      if (!isLast && (isDotName(seg) || seg === "evidence")) break;
      if (!isLast) {
        if (!KEBAB_SEGMENT_RE.test(seg)) {
          throw errorFromKey(
            "vault_guard_blocked",
            { path: candidatePath, reason: `folder segment ${seg} must be lowercase kebab-case` },
            2,
          );
        }
      } else if (!SIGNPOSTS.has(seg) && !OPERATIONAL_FILES.has(seg) && !isDotName(seg) && !KEBAB_FILE_RE.test(seg)) {
        throw errorFromKey(
          "vault_guard_blocked",
          { path: candidatePath, reason: `filename ${seg} must be lowercase kebab-case or an approved signpost` },
          2,
        );
      }
    }
  }

  return realCandidate;
}

/**
 * Validates a relative file name supplied to `project path --name` or decision filing.
 * @param {string} name
 * @param {{ requireMarkdown?: boolean }} [opts]
 */
export function assertValidFileName(name, opts = {}) {
  if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
    throw errorFromKey(
      "invalid_argument",
      { name: "fileName", detail: "must be a single filename without separators" },
      2,
    );
  }
  if (name.toLowerCase().startsWith("_moc")) {
    throw errorFromKey("vault_guard_blocked", { path: name, reason: "map-of-content names are banned" }, 2);
  }
  if (opts.requireMarkdown) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*\.md$/.test(name)) {
      throw errorFromKey(
        "invalid_argument",
        { name: "fileName", detail: "must be lowercase kebab-case ending in .md with no double or trailing hyphens" },
        2,
      );
    }
    return;
  }
  if (!SIGNPOSTS.has(name) && !OPERATIONAL_FILES.has(name) && !isDotName(name) && !KEBAB_FILE_RE.test(name)) {
    throw errorFromKey(
      "vault_guard_blocked",
      { path: name, reason: "filename must be lowercase kebab-case or an approved signpost" },
      2,
    );
  }
}
