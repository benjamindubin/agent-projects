// Loads user-facing error, warning, and notice strings from root messages.json and formats placeholders cleanly.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG = JSON.parse(readFileSync(join(ROOT, "messages.json"), "utf8"));

/** @typedef {"errors" | "warnings" | "notices"} MessageGroup */

/**
 * Formats a catalog message by group and key, substituting `{name}` placeholders.
 * @param {MessageGroup} group
 * @param {string} key
 * @param {Record<string, string | number | null | undefined>} [vars]
 * @returns {string}
 */
export function msg(group, key, vars = {}) {
  const bucket = /** @type {Record<string, string> | undefined} */ (CATALOG[group]);
  const template = bucket?.[key];
  if (typeof template !== "string") {
    throw new Error(`Missing message key: ${group}.${key}`);
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => {
    const value = vars[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

/**
 * Typed domain error carrying an exit code and optional machine-readable code.
 */
export class ProjectsError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {number} [exitCode]
   */
  constructor(code, message, exitCode = 1) {
    super(message);
    this.name = "ProjectsError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

/**
 * Creates a ProjectsError formatted from messages.json.
 * @param {string} key
 * @param {Record<string, string | number | null | undefined>} [vars]
 * @param {number} [exitCode]
 * @returns {ProjectsError}
 */
export function errorFromKey(key, vars = {}, exitCode = 1) {
  return new ProjectsError(key, msg("errors", key, vars), exitCode);
}
