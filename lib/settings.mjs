// XDG configuration and state resolution, settings schema defaults, validation, and folderMap matching.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { SEMANTIC_DEFAULTS } from "./decision-classifier.mjs";
import { normalizeDecisionParserConfig } from "./decision-parser-config.mjs";
import {
  expandHome,
  isPathInside,
  pathNamesOverlap,
  pathsOverlap,
  resolveGitCommonRoot,
  resolveWithExistingRealpath,
} from "./io.mjs";
import { errorFromKey, msg } from "./messages.mjs";
import { validateReservedDirDenyUsers } from "./reserved-dir.mjs";
import { SLUG_RE } from "./vault-guard.mjs";

export const SETTINGS_SCHEMA = "projects.settings.v1";

/**
 * @typedef {{ schema: string, requiredFields?: Record<string, string> }} CharterSchemaRule
 * @typedef {{ schema: string, extraFields?: Record<string, unknown> }} SchemaTemplate
 * @typedef {{
 *   owner?: "owner" | "claimed_by",
 *   created?: "created" | "date",
 *   decisions?: "related_decisions" | "decisions",
 *   includeTitle?: boolean,
 * }} TicketSchemaFields
 * @typedef {{ schema: string, extraFields?: Record<string, unknown>, fields?: TicketSchemaFields }} TicketSchemaTemplate
 * @typedef {{
 *   root: string,
 *   kind: "system" | "personal" | "company" | "generic",
 *   projectsDir: string,
 *   projectPaths?: string[],
 *   archiveDir: string,
 *   recordsDir: string,
 * }} VaultConfig
 * @typedef {{ path: string, project: string, vault: string }} FolderMapEntry
 * @typedef {{
 *   host: string,
 *   identityFile: string,
 *   knownHostsFile: string | null,
 *   remoteCommand: string,
 *   connectTimeoutSeconds: number | null,
 * }} RemoteConfig
 * @typedef {{
 *   command: string[],
 *   limit: number,
 *   weakScore: number | null,
 *   vaultPlaces: Record<string, string>,
 * }} PassageSearchConfig
 *
 * @typedef {{
 *   since: string,
 *   judges: { name: string, maker: string, command: string[] }[],
 *   vaults: string[],
 *   projects: string[] | null,
 *   candidates: number,
 *   propose: "all" | "agreed",
 *   labelParts: boolean,
 *   sample: number,
 *   schedule: { time: string, reportDay: string } | null,
 * }} DecisionReviewConfig
 * @typedef {{
 *   schema: string,
 *   transport: { mode: "local" | "ssh" },
 *   defaultVault: string,
 *   recordsVault: string | null,
 *   unassignedRoot: string,
 *   hostRecoveryRoots: string[],
 *   charterSchemas: CharterSchemaRule[],
 *   defaultCharterSchema: SchemaTemplate,
 *   defaultTicketSchema: TicketSchemaTemplate,
 *   moveClosedTickets: boolean,
 *   decisionParser: import("./decision-parser-config.mjs").DecisionParserConfig,
 *   defaultLimit: number,
 *   listDefaultLimit: number,
 *   maxLimit: number,
 *   recencyTieBand: number,
 *   snippetMaxChars: number,
 *   maxAmendmentDepth: number,
 *   replacedDecisions: "line" | "hide" | "full",
 *   indexOpenMaxRetries: number,
 *   decisionReadConcurrency: number,
 *   reservedDirDenyUsers: string[],
 *   repositoryOwners: string[],
 *   classifier: unknown,
 *   passageSearch: PassageSearchConfig | null,
 *   decisionReview: DecisionReviewConfig | null,
 *   vaults: Record<string, VaultConfig>,
 *   folderMap: FolderMapEntry[],
 *   remote: RemoteConfig | null,
 *   configPath: string,
 *   stateDir: string,
 *   usingCwdDefault: boolean,
 * }} ResolvedSettings
 */

/**
 * Returns the configured vault, not a property inherited from the object prototype.
 * @param {ResolvedSettings} settings
 * @param {string} name
 * @returns {VaultConfig}
 */
export function requireVault(settings, name) {
  const vault = Object.hasOwn(settings.vaults, name) ? settings.vaults[name] : undefined;
  if (!vault) {
    throw errorFromKey("invalid_settings", { path: settings.configPath, detail: `vault ${name} is not configured` }, 2);
  }
  return vault;
}

export const SETTINGS_DEFAULTS = {
  transport: { mode: "local" },
  defaultVault: "default",
  recordsVault: "default",
  unassignedRoot: null,
  hostRecoveryRoots: [],
  charterSchemas: [{ schema: "projects.charter.v1" }],
  defaultCharterSchema: { schema: "projects.charter.v1" },
  defaultTicketSchema: { schema: "projects.ticket.v1" },
  moveClosedTickets: true,
  decisionParser: {
    ownerAnswerHeadings: [],
    questionHeadings: [],
    interpretationHeadings: [],
  },
  defaultLimit: 20,
  listDefaultLimit: 50,
  maxLimit: 100,
  recencyTieBand: 0.05,
  snippetMaxChars: 240,
  maxAmendmentDepth: 16,
  replacedDecisions: /** @type {const} */ ("line"),
  indexOpenMaxRetries: 5,
  decisionReadConcurrency: 32,
  reservedDirDenyUsers: [],
  repositoryOwners: [],
  classifier: null,
  passageSearch: null,
  decisionReview: null,
  vaults: {},
  folderMap: [],
  remote: null,
  agentSkills: true,
};

export const VAULT_FIELDS = ["root", "kind", "projectsDir", "archiveDir", "recordsDir", "projectPaths"];
export const FOLDER_MAP_FIELDS = ["path", "project", "vault"];
export const REMOTE_FIELDS = ["host", "identityFile", "knownHostsFile", "remoteCommand", "connectTimeoutSeconds"];

// The documented keys of the other objects. Vault names, field maps and HTTP headers are free names.
const TOP_LEVEL_FIELDS = ["schema", ...Object.keys(SETTINGS_DEFAULTS)];
const TRANSPORT_FIELDS = ["mode"];
const CHARTER_RULE_FIELDS = ["schema", "requiredFields"];
const CHARTER_TEMPLATE_FIELDS = ["schema", "extraFields"];
const TICKET_TEMPLATE_FIELDS = ["schema", "extraFields", "fields"];
const TICKET_MAP_FIELDS = ["owner", "created", "decisions", "includeTitle"];
const PARSER_FIELDS = ["ownerAnswerHeadings", "questionHeadings", "interpretationHeadings"];
const CLASSIFIER_FIELDS = [
  "transport",
  "url",
  "model",
  "encryptedNetwork",
  "apiKeyEnv",
  "tokenFile",
  "requirePrivateTokenFile",
  "tokenHeader",
  "tokenPrefix",
  "headers",
  "debias",
  ...Object.keys(SEMANTIC_DEFAULTS),
];

export const PASSAGE_SEARCH_FIELDS = ["command", "limit", "weakScore", "vaultPlaces"];
export const DECISION_REVIEW_FIELDS = [
  "since",
  "judges",
  "vaults",
  "projects",
  "candidates",
  "propose",
  "labelParts",
  "sample",
  "schedule",
];
export const DECISION_SCHEDULE_FIELDS = ["time", "reportDay"];
/** As `Date` counts them. */
export const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
export const DECISION_JUDGE_FIELDS = ["name", "maker", "command"];

/** The number of single-letter slips between two words. A swap of two neighbors is one. @param {string} a @param {string} b */
function slips(a, b) {
  const width = b.length + 1;
  const table = new Uint16Array((a.length + 1) * width);
  const at = (/** @type {number} */ i, /** @type {number} */ j) => Number(table[i * width + j]);
  for (let i = 0; i <= a.length; i += 1) {
    for (let j = 0; j <= b.length; j += 1) {
      if (i === 0 || j === 0) {
        table[i * width + j] = i + j;
        continue;
      }
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, at(i - 2, j - 2) + 1);
      table[i * width + j] = best;
    }
  }
  return at(a.length, b.length);
}

/** The one known key that a wrong key most likely means, if there is one. @param {string} key @param {string[]} known */
function closestKey(key, known) {
  const plain = (/** @type {string} */ word) => word.toLowerCase().replace(/[-_]/g, "");
  const near = known
    .map((name) => ({ name, far: slips(plain(key), plain(name)) }))
    .filter(({ name, far }) => far <= (name.length < 8 ? 1 : 2))
    .sort((a, b) => a.far - b.far);
  return near[0] && near[0].far !== near[1]?.far ? near[0].name : null;
}

/**
 * Refuses a key that is not documented.
 * @param {object} object
 * @param {string} prefix
 * @param {string[]} known
 * @param {string} configPath
 */
function requireKnownKeys(object, prefix, known, configPath) {
  const key = Object.keys(object).find((name) => !known.includes(name));
  if (key === undefined) return;
  const closest = closestKey(key, known);
  const detail = msg("errors", closest ? "unknown_setting_hint_detail" : "unknown_setting_detail", {
    name: `${prefix}${key}`,
    closest,
  });
  throw errorFromKey("invalid_settings", { path: configPath, detail }, 2);
}

/** @param {unknown} value */
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Refuses settings with a key that is not documented, in any group. A group with a wrong type is left to the other
 * checks.
 * @param {any} raw
 * @param {string} configPath
 */
export function requireKnownNames(raw, configPath) {
  /** @param {any} group @param {string} prefix @param {string[]} known */
  const check = (group, prefix, known) => {
    if (isPlainObject(group)) requireKnownKeys(group, prefix, known, configPath);
  };
  const entries = (/** @type {unknown} */ list) => (Array.isArray(list) ? list : []);
  if (!isPlainObject(raw)) return;
  check(raw, "", TOP_LEVEL_FIELDS);
  check(raw.transport, "transport.", TRANSPORT_FIELDS);
  check(raw.classifier, "classifier.", CLASSIFIER_FIELDS);
  if (isPlainObject(raw.vaults))
    for (const [name, vault] of Object.entries(raw.vaults)) check(vault, `vaults.${name}.`, VAULT_FIELDS);
  for (const entry of entries(raw.folderMap)) check(entry, "folderMap.", FOLDER_MAP_FIELDS);
  for (const entry of entries(raw.charterSchemas)) check(entry, "charterSchemas.", CHARTER_RULE_FIELDS);
  check(raw.defaultCharterSchema, "defaultCharterSchema.", CHARTER_TEMPLATE_FIELDS);
  check(raw.defaultTicketSchema, "defaultTicketSchema.", TICKET_TEMPLATE_FIELDS);
  check(raw.defaultTicketSchema?.fields, "defaultTicketSchema.fields.", TICKET_MAP_FIELDS);
  check(raw.decisionParser, "decisionParser.", PARSER_FIELDS);
  check(raw.remote, "remote.", REMOTE_FIELDS);
}

/** The test for each type name, and the words that name it in a message. */
const TYPE_TESTS = {
  string: ["a string", (/** @type {unknown} */ v) => typeof v === "string"],
  "string|null": ["a string or null", (/** @type {unknown} */ v) => v === null || typeof v === "string"],
  object: ["an object", isPlainObject],
  "object|null": ["an object or null", (/** @type {unknown} */ v) => v === null || isPlainObject(v)],
  array: ["an array", Array.isArray],
  strings: [
    "an array of strings",
    (/** @type {unknown} */ v) => Array.isArray(v) && v.every((i) => typeof i === "string"),
  ],
};

// Keys with their own check further down, such as numbers and schema templates, are not listed.
/** @type {Record<string, keyof typeof TYPE_TESTS>} */
const TOP_LEVEL_TYPES = {
  transport: "object",
  defaultVault: "string",
  recordsVault: "string|null",
  unassignedRoot: "string",
  hostRecoveryRoots: "strings",
  charterSchemas: "array",
  classifier: "object|null",
  passageSearch: "object|null",
  decisionReview: "object|null",
  vaults: "object",
  folderMap: "array",
  remote: "object|null",
};
/** @type {Record<string, keyof typeof TYPE_TESTS>} */
const VAULT_TYPES = {
  root: "string",
  kind: "string",
  projectsDir: "string",
  archiveDir: "string",
  recordsDir: "string",
  projectPaths: "array",
};
/** @type {Record<string, keyof typeof TYPE_TESTS>} */
const REMOTE_TYPES = { knownHostsFile: "string|null", remoteCommand: "string" };

/**
 * Refuses a key that is present with the wrong type.
 * @param {Record<string, any>} object
 * @param {string} prefix
 * @param {Record<string, keyof typeof TYPE_TESTS>} types
 * @param {string} configPath
 */
function requireTypes(object, prefix, types, configPath) {
  for (const [key, type] of Object.entries(types)) {
    const [words, test] = /** @type {[string, (value: unknown) => boolean]} */ (TYPE_TESTS[type]);
    if (object[key] === undefined || test(object[key])) continue;
    const detail = msg("errors", "setting_type_detail", { name: `${prefix}${key}`, type: words });
    throw errorFromKey("invalid_settings", { path: configPath, detail }, 2);
  }
}

/**
 * Resolves the config file path honoring explicit override, `PROJECTS_CONFIG`, and `XDG_CONFIG_HOME`.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, configPath?: string }} [opts]
 * @returns {string}
 */
export function resolveConfigPath(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? env.HOME ?? homedir();
  if (opts.configPath) return expandHome(opts.configPath, home);
  if (env.PROJECTS_CONFIG?.trim()) return expandHome(env.PROJECTS_CONFIG.trim(), home);
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() ? expandHome(env.XDG_CONFIG_HOME.trim(), home) : join(home, ".config");
  return join(xdgConfig, "projects", "settings.json");
}

/**
 * Resolves the private runtime state directory honoring explicit override, `PROJECTS_STATE_DIR`, and `XDG_STATE_HOME`.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, stateDir?: string }} [opts]
 * @returns {string}
 */
export function resolveStateDir(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? env.HOME ?? homedir();
  if (opts.stateDir) return expandHome(opts.stateDir, home);
  if (env.PROJECTS_STATE_DIR?.trim()) return expandHome(env.PROJECTS_STATE_DIR.trim(), home);
  const xdgState = env.XDG_STATE_HOME?.trim()
    ? expandHome(env.XDG_STATE_HOME.trim(), home)
    : join(home, ".local", "state");
  return join(xdgState, "projects");
}

/**
 * Validates vault zone directory configuration against strict vault-kind rules.
 * @param {string} name
 * @param {VaultConfig} vault
 * @param {string} configPath
 */
function validateVaultConfig(name, vault, configPath) {
  if (!vault.root) {
    throw errorFromKey("invalid_settings", { path: configPath, detail: `vault ${name} requires root` }, 2);
  }
  if (name === "unknown" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw errorFromKey("invalid_settings", { path: configPath, detail: `invalid vault name ${name}` }, 2);
  }
  for (const field of /** @type {const} */ (["projectsDir", "archiveDir", "recordsDir"])) {
    const value = vault[field].replace(/\/+$/, "");
    if (value.includes("\\") || value.includes("\0") || value.split("/").some((p) => !p || p === "." || p === "..")) {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: `vault ${name} requires a relative ${field}` },
        2,
      );
    }
    vault[field] = value;
  }
  const zones = [vault.projectsDir, vault.archiveDir, vault.recordsDir].map((dir) => join(vault.root, dir));
  if (zones.some((dir, i) => zones.slice(i + 1).some((other) => pathNamesOverlap(dir, other)))) {
    throw errorFromKey(
      "invalid_settings",
      { path: configPath, detail: `layout directories overlap in vault ${name}` },
      2,
    );
  }

  if (vault.kind === "system") {
    if (vault.projectsDir !== "projects") {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: `system vault ${name} must use projectsDir "projects"` },
        2,
      );
    }
    if (vault.archiveDir !== "archive/projects") {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: `system vault ${name} must use archiveDir "archive/projects"` },
        2,
      );
    }
    if (vault.recordsDir !== "records") {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: `system vault ${name} must use recordsDir "records"` },
        2,
      );
    }
  } else if (vault.kind === "personal" || vault.kind === "company") {
    if (vault.projectsDir !== "projects" || vault.archiveDir !== "archive/projects") {
      throw errorFromKey(
        "invalid_settings",
        {
          path: configPath,
          detail: `${vault.kind} vault ${name} must use projectsDir "projects" and archiveDir "archive/projects"`,
        },
        2,
      );
    }
  }
}

/** The name of a place, which can neither be read as an option nor leave its vault. @param {unknown} place */
const isPlace = (place) =>
  typeof place === "string" &&
  !place.startsWith("-") &&
  place.split("/").every((part) => /^(?!\.\.?$)[^\0]+$/.test(part));

/**
 * Reads a command as a list: the program, by name or absolute path, and its first arguments.
 * @param {unknown} raw @param {string} home @param {(type: string) => Error} wrongType
 * @returns {string[]}
 */
function parseProgram(raw, home, wrongType) {
  const command = Array.isArray(raw) ? raw : [];
  const [program] = command;
  // A path with a slash that is not absolute would start a program of the folder that is open.
  if (
    !command.every((part) => typeof part === "string" && !part.includes("\0")) ||
    !program?.trim() ||
    (program.includes("/") && !isAbsolute(program) && !program.startsWith("~/"))
  ) {
    throw wrongType(msg("errors", "command_type"));
  }
  return [program.startsWith("~/") ? expandHome(program, home) : program, ...command.slice(1)];
}

/**
 * Reads the program that decision search asks, or null when none is set.
 * @param {Record<string, unknown> | null | undefined} raw
 * @param {{ home: string, configPath: string, vaults: Record<string, VaultConfig> | null }} context `vaults` is null
 *   when the vaults are on another computer.
 * @returns {PassageSearchConfig | null}
 */
function parsePassageSearch(raw, { home, configPath, vaults }) {
  if (!raw) return null;
  const refuse = (/** @type {string} */ detail) => errorFromKey("invalid_settings", { path: configPath, detail }, 2);
  const wrongType = (/** @type {string} */ name, /** @type {string} */ type) =>
    refuse(msg("errors", "setting_type_detail", { name: `passageSearch.${name}`, type }));
  requireKnownKeys(raw, "passageSearch.", PASSAGE_SEARCH_FIELDS, configPath);

  const command = parseProgram(raw.command, home, (type) => wrongType("command", type));
  const limit = raw.limit ?? 30;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0) {
    throw wrongType("limit", "a positive integer");
  }
  const weakScore = raw.weakScore ?? null;
  if (weakScore !== null && typeof weakScore !== "number") throw wrongType("weakScore", "a number or null");

  requireTypes(raw, "passageSearch.", { vaultPlaces: "object" }, configPath);
  const vaultPlaces = /** @type {Record<string, string>} */ ({ ...(raw.vaultPlaces ?? {}) });
  for (const [vault, place] of Object.entries(vaultPlaces)) {
    if (vaults && !Object.hasOwn(vaults, vault)) {
      throw refuse(msg("errors", "passage_search_vault_detail", { vault }));
    }
    if (!isPlace(place)) throw wrongType(`vaultPlaces.${vault}`, msg("errors", "passage_search_place_type"));
  }
  return { command, limit, weakScore, vaultPlaces };
}

/** A day of the calendar, such as 2026-01-31. @param {string} value */
const isDay = (value) => {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : Number.NaN;
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
};

/** @param {unknown} value @returns {value is string} */
const isName = (value) => typeof value === "string" && value.trim() !== "";

/**
 * Reads the settings of the look for replaced decisions, or null when it is off.
 * @param {Record<string, unknown> | null | undefined} raw
 * @param {{ home: string, configPath: string, vaults: Record<string, VaultConfig> | null, defaultVault: string }} context
 * @returns {DecisionReviewConfig | null}
 */
function parseDecisionReview(raw, { home, configPath, vaults, defaultVault }) {
  if (!raw) return null;
  requireKnownKeys(raw, "decisionReview.", DECISION_REVIEW_FIELDS, configPath);
  const wrongType = (/** @type {string} */ name, /** @type {string} */ type) => {
    const detail = msg("errors", "setting_type_detail", { name: `decisionReview.${name}`, type });
    return errorFromKey("invalid_settings", { path: configPath, detail }, 2);
  };
  const { since } = raw;
  if (typeof since !== "string" || !isDay(since)) throw wrongType("since", msg("errors", "decision_review_since_type"));
  const candidates = raw.candidates ?? 25;
  if (typeof candidates !== "number" || !Number.isSafeInteger(candidates) || candidates <= 0) {
    throw wrongType("candidates", "a positive integer");
  }
  const propose = raw.propose ?? "agreed";
  if (propose !== "all" && propose !== "agreed") throw wrongType("propose", '"all" or "agreed"');
  const labelParts = raw.labelParts ?? true;
  if (typeof labelParts !== "boolean") throw wrongType("labelParts", "true or false");
  const sample = raw.sample ?? 3;
  if (typeof sample !== "number" || !Number.isSafeInteger(sample) || sample < 0) {
    throw wrongType("sample", "a whole number, 0 or more");
  }
  const schedule = /** @type {Record<string, unknown> | null} */ (raw.schedule ?? null);
  if (schedule !== null) {
    if (!isPlainObject(schedule)) throw wrongType("schedule", "an object or null");
    requireKnownKeys(schedule, "decisionReview.schedule.", DECISION_SCHEDULE_FIELDS, configPath);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(schedule.time))) {
      throw wrongType("schedule.time", msg("errors", "schedule_time_type"));
    }
    if (!DAYS.includes(String(schedule.reportDay ?? "sunday"))) {
      throw wrongType("schedule.reportDay", msg("errors", "schedule_day_type"));
    }
  }
  const names = (/** @type {string} */ name) => {
    const list = raw[name];
    if (list === undefined || list === null) return null;
    if (!Array.isArray(list) || list.length === 0 || !list.every(isName)) throw wrongType(name, "a list of names");
    return /** @type {string[]} */ (list);
  };
  const reviewed = names("vaults") ?? [defaultVault];
  for (const vault of reviewed) {
    if (!vaults || Object.hasOwn(vaults, vault) || (vault === defaultVault && raw.vaults == null)) continue;
    const detail = msg("errors", "decision_review_vault_detail", { vault });
    throw errorFromKey("invalid_settings", { path: configPath, detail }, 2);
  }
  const judges = raw.judges ?? [];
  if (!Array.isArray(judges)) throw wrongType("judges", "an array");
  /** @type {Set<string>} */
  const seen = new Set();
  return {
    since,
    judges: judges.map((judge, index) => {
      const at = `judges[${index}]`;
      if (!isPlainObject(judge)) throw wrongType(at, "an object");
      requireKnownKeys(judge, `decisionReview.${at}.`, DECISION_JUDGE_FIELDS, configPath);
      const { name, maker } = judge;
      if (!isName(name) || seen.has(name)) throw wrongType(`${at}.name`, "a name that no other judge has");
      seen.add(name);
      if (!isName(maker)) throw wrongType(`${at}.maker`, "the name of the model's maker");
      return { name, maker, command: parseProgram(judge.command, home, (type) => wrongType(`${at}.command`, type)) };
    }),
    vaults: reviewed,
    projects: names("projects"),
    candidates,
    propose,
    labelParts,
    sample,
    schedule: schedule && { time: String(schedule.time), reportDay: String(schedule.reportDay ?? "sunday") },
  };
}

/**
 * Checks the trust domains before any canonical writes can take place.
 * @param {ResolvedSettings} settings
 * @param {boolean} implicitVault
 * @returns {ResolvedSettings}
 */
function validateTrustDomains(settings, implicitVault, projectRead = false) {
  const { stateDir, unassignedRoot, vaults, configPath } = settings;
  const invalid = (/** @type {string} */ detail) => errorFromKey("invalid_settings", { path: configPath, detail }, 2);
  if (
    isPathInside(resolveWithExistingRealpath(unassignedRoot), resolveWithExistingRealpath(stateDir)) ||
    ["ops", "locks", "pins", "runs", "staging", "decision-index", "decision-reports", "install-manifest.json"].some(
      (name) => pathsOverlap(join(stateDir, name), unassignedRoot),
    )
  ) {
    throw invalid("unassignedRoot overlaps runtime state");
  }
  const entries = Object.entries(vaults);
  for (const [i, [name, vault]] of entries.entries()) {
    if (entries.slice(i + 1).some(([, other]) => pathsOverlap(vault.root, other.root))) {
      throw invalid(`vault ${name} overlaps another vault`);
    }
    // Selected readers have no reason or permission to resolve other project areas.
    // Validate the physical layout of every area for setup and any possible write.
    const scoped =
      projectRead &&
      settings.transport.mode === "local" &&
      (vault.projectPaths !== undefined || settings.recordsVault === null);
    const physical = [vault.projectsDir, vault.archiveDir, vault.recordsDir]
      .filter((dir) => {
        if (!scoped) return true;
        if (dir === vault.recordsDir) return settings.recordsVault === name;
        return !vault.projectPaths || vault.projectPaths.some((path) => path.startsWith(`${dir}/`));
      })
      .map((dir) => join(vault.root, dir));
    if (!implicitVault && physical.some((dir, j) => physical.slice(j + 1).some((other) => pathsOverlap(dir, other)))) {
      throw invalid(`layout directories overlap in vault ${name}`);
    }
    const zones = implicitVault
      ? [vault.projectsDir, vault.archiveDir, vault.recordsDir].map((dir) => join(vault.root, dir))
      : [vault.root];
    if (zones.some((zone) => pathsOverlap(zone, stateDir) || pathsOverlap(zone, unassignedRoot))) {
      throw invalid(`runtime state or unassignedRoot overlaps vault ${name}`);
    }
  }
  if (settings.transport.mode === "local") {
    requireVault(settings, settings.defaultVault);
    if (settings.recordsVault !== null) requireVault(settings, settings.recordsVault);
  }
  return settings;
}

/**
 * Loads and validates settings. Setup may validate a proposed object or a switch to the CWD default (null) without writing.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, cwd?: string, configPath?: string, stateDir?: string, projectRead?: boolean, proposed?: Record<string, unknown> | null, mayBeMissing?: boolean }} [opts]
 * @returns {ResolvedSettings}
 */
export function loadSettings(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? env.HOME ?? homedir();
  const cwd = resolve(opts.cwd ?? process.cwd());
  const configPath = resolveConfigPath({ env, home, configPath: opts.configPath });
  const stateDir = resolveStateDir({ env, home, stateDir: opts.stateDir });

  // Without a settings file, every key takes the default that an empty one would. Only the default path may be missing,
  // because a path that someone named and that is not there is a mistake.
  const missing = opts.proposed === undefined && !existsSync(configPath);
  if (missing && !opts.mayBeMissing && (opts.configPath || env.PROJECTS_CONFIG?.trim())) {
    throw errorFromKey("settings_missing", { path: configPath }, 2);
  }
  const usingCwdDefault = opts.proposed === null || missing;
  let raw;
  try {
    raw = usingCwdDefault ? {} : (opts.proposed ?? JSON.parse(readFileSync(configPath, "utf8")));
  } catch (err) {
    throw errorFromKey(
      "invalid_settings",
      { path: configPath, detail: err instanceof Error ? err.message : String(err) },
      2,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw errorFromKey("invalid_settings", { path: configPath, detail: "root must be a JSON object" }, 2);
  }
  if (raw.schema !== undefined && raw.schema !== SETTINGS_SCHEMA) {
    throw errorFromKey("invalid_settings", { path: configPath, detail: `unsupported schema ${String(raw.schema)}` }, 2);
  }

  requireKnownNames(raw, configPath);
  requireTypes(raw, "", TOP_LEVEL_TYPES, configPath);
  if (raw.agentSkills !== undefined && typeof raw.agentSkills !== "boolean") {
    throw errorFromKey("invalid_settings", { path: configPath, detail: msg("errors", "agent_skills_detail") }, 2);
  }

  const mode = raw.transport?.mode === undefined ? "local" : raw.transport.mode;
  if (mode !== "local" && mode !== "ssh") {
    throw errorFromKey("invalid_settings", { path: configPath, detail: `invalid transport.mode ${String(mode)}` }, 2);
  }

  /** @type {Record<string, VaultConfig>} */
  const vaults = Object.create(null);
  for (const [vName, vVal] of Object.entries(/** @type {Record<string, any>} */ (raw.vaults ?? {}))) {
    if (!vVal || typeof vVal !== "object" || Array.isArray(vVal)) {
      throw errorFromKey("invalid_settings", { path: configPath, detail: `vault ${vName} must be an object` }, 2);
    }
    requireTypes(vVal, `vaults.${vName}.`, VAULT_TYPES, configPath);
    const root = vVal.root?.trim();
    if (root && !isAbsolute(root) && !root.startsWith("~/")) {
      const detail = msg("errors", "relative_vault_root_detail", { vault: vName, root });
      throw errorFromKey("invalid_settings", { path: configPath, detail }, 2);
    }
    const kind = vVal.kind === undefined ? "generic" : vVal.kind;
    if (!["system", "personal", "company", "generic"].includes(kind)) {
      throw errorFromKey("invalid_settings", { path: configPath, detail: `invalid vault kind ${String(kind)}` }, 2);
    }
    /** @type {VaultConfig} */
    const vc = {
      root: typeof vVal.root === "string" && vVal.root.trim() ? expandHome(vVal.root.trim(), home) : "",
      kind,
      projectsDir: typeof vVal.projectsDir === "string" ? vVal.projectsDir : "projects",
      archiveDir: typeof vVal.archiveDir === "string" ? vVal.archiveDir : "archive/projects",
      recordsDir: typeof vVal.recordsDir === "string" ? vVal.recordsDir : "records",
    };
    validateVaultConfig(vName, vc, configPath);
    if (mode === "local" && vVal.projectPaths !== undefined) {
      const paths = vVal.projectPaths;
      const zones = [vc.projectsDir, vc.archiveDir];
      if (
        !Array.isArray(paths) ||
        !paths.every(
          (p) =>
            typeof p === "string" && zones.some((z) => p.startsWith(`${z}/`) && SLUG_RE.test(p.slice(z.length + 1))),
        )
      ) {
        throw errorFromKey(
          "invalid_settings",
          { path: configPath, detail: msg("errors", "project_paths_detail", { vault: vName }) },
          2,
        );
      }
      vc.projectPaths = [...new Set(paths)].sort();
    }
    vaults[vName] = vc;
  }

  const implicitVault = mode === "local" && Object.keys(vaults).length === 0;
  if (implicitVault) {
    vaults.default = {
      root: cwd,
      kind: "generic",
      projectsDir: "projects",
      archiveDir: "archive/projects",
      recordsDir: "records",
    };
  }

  /** @type {FolderMapEntry[]} */
  const folderMap = [];
  if (Array.isArray(raw.folderMap)) {
    for (const entry of raw.folderMap) {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.path !== "string" ||
        typeof entry.project !== "string" ||
        typeof entry.vault !== "string"
      ) {
        throw errorFromKey(
          "invalid_settings",
          { path: configPath, detail: "folderMap entries require path, project, and vault strings" },
          2,
        );
      }
      folderMap.push({
        path: expandHome(entry.path.trim(), home),
        project: entry.project.trim(),
        vault: entry.vault.trim(),
      });
    }
  }

  /** @type {CharterSchemaRule[]} */
  const charterSchemas =
    Array.isArray(raw.charterSchemas) && raw.charterSchemas.length > 0
      ? raw.charterSchemas.map((/** @type {unknown} */ item) => {
          if (typeof item === "string") return { schema: item };
          if (
            item &&
            typeof item === "object" &&
            typeof (/** @type {{ schema?: unknown }} */ (item).schema) === "string"
          ) {
            const obj = /** @type {{ schema: string, requiredFields?: Record<string, string> }} */ (item);
            requireTypes(obj, "charterSchemas.", { requiredFields: "object" }, configPath);
            return obj.requiredFields
              ? { schema: obj.schema, requiredFields: { ...obj.requiredFields } }
              : { schema: obj.schema };
          }
          throw errorFromKey("invalid_settings", { path: configPath, detail: "invalid charterSchemas entry" }, 2);
        })
      : [{ schema: "projects.charter.v1" }];

  const parseExtraFields = (/** @type {unknown} */ val, /** @type {string} */ fieldName) => {
    if (val === undefined) return undefined;
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      throw errorFromKey("invalid_settings", { path: configPath, detail: `${fieldName} must be an object` }, 2);
    }
    return structuredClone(/** @type {Record<string, unknown>} */ (val));
  };

  const parseTicketFields = (/** @type {unknown} */ val) => {
    if (val === undefined) return undefined;
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: "defaultTicketSchema.fields must be an object" },
        2,
      );
    }
    const obj = /** @type {Record<string, unknown>} */ (val);
    /** @type {TicketSchemaFields} */
    const out = {};
    if (obj.owner !== undefined) {
      if (obj.owner !== "owner" && obj.owner !== "claimed_by") {
        throw errorFromKey(
          "invalid_settings",
          { path: configPath, detail: 'defaultTicketSchema.fields.owner must be "owner" or "claimed_by"' },
          2,
        );
      }
      out.owner = obj.owner;
    }
    if (obj.created !== undefined) {
      if (obj.created !== "created" && obj.created !== "date") {
        throw errorFromKey(
          "invalid_settings",
          { path: configPath, detail: 'defaultTicketSchema.fields.created must be "created" or "date"' },
          2,
        );
      }
      out.created = obj.created;
    }
    if (obj.decisions !== undefined) {
      if (obj.decisions !== "related_decisions" && obj.decisions !== "decisions") {
        throw errorFromKey(
          "invalid_settings",
          {
            path: configPath,
            detail: 'defaultTicketSchema.fields.decisions must be "related_decisions" or "decisions"',
          },
          2,
        );
      }
      out.decisions = obj.decisions;
    }
    if (obj.includeTitle !== undefined) {
      if (typeof obj.includeTitle !== "boolean") {
        throw errorFromKey(
          "invalid_settings",
          { path: configPath, detail: "defaultTicketSchema.fields.includeTitle must be a boolean" },
          2,
        );
      }
      out.includeTitle = obj.includeTitle;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  /** @type {SchemaTemplate} */
  let defaultCharterSchema = { schema: charterSchemas[0]?.schema ?? "projects.charter.v1" };
  if (raw.defaultCharterSchema !== undefined) {
    if (typeof raw.defaultCharterSchema === "string" && raw.defaultCharterSchema.trim()) {
      defaultCharterSchema = { schema: raw.defaultCharterSchema.trim() };
    } else if (
      raw.defaultCharterSchema &&
      typeof raw.defaultCharterSchema === "object" &&
      !Array.isArray(raw.defaultCharterSchema) &&
      typeof raw.defaultCharterSchema.schema === "string" &&
      raw.defaultCharterSchema.schema.trim()
    ) {
      const extraFields = parseExtraFields(raw.defaultCharterSchema.extraFields, "defaultCharterSchema.extraFields");
      defaultCharterSchema = extraFields
        ? { schema: raw.defaultCharterSchema.schema.trim(), extraFields }
        : { schema: raw.defaultCharterSchema.schema.trim() };
    } else {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: "defaultCharterSchema must be a non-empty string or an object with schema" },
        2,
      );
    }
  }

  /** @type {TicketSchemaTemplate} */
  let defaultTicketSchema = { schema: "projects.ticket.v1" };
  if (raw.defaultTicketSchema !== undefined) {
    if (typeof raw.defaultTicketSchema === "string" && raw.defaultTicketSchema.trim()) {
      defaultTicketSchema = { schema: raw.defaultTicketSchema.trim() };
    } else if (
      raw.defaultTicketSchema &&
      typeof raw.defaultTicketSchema === "object" &&
      !Array.isArray(raw.defaultTicketSchema) &&
      typeof raw.defaultTicketSchema.schema === "string" &&
      raw.defaultTicketSchema.schema.trim()
    ) {
      const extraFields = parseExtraFields(raw.defaultTicketSchema.extraFields, "defaultTicketSchema.extraFields");
      const fields = parseTicketFields(raw.defaultTicketSchema.fields);
      defaultTicketSchema = {
        schema: raw.defaultTicketSchema.schema.trim(),
        ...(extraFields ? { extraFields } : {}),
        ...(fields ? { fields } : {}),
      };
    } else {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: "defaultTicketSchema must be a non-empty string or an object with schema" },
        2,
      );
    }
  }

  if (raw.moveClosedTickets !== undefined && typeof raw.moveClosedTickets !== "boolean") {
    throw errorFromKey("invalid_settings", { path: configPath, detail: "moveClosedTickets must be a boolean" }, 2);
  }
  const moveClosedTickets = raw.moveClosedTickets ?? true;

  /**
   * @param {unknown} value
   * @param {string} name
   * @param {number} fallback
   */
  const parsePosInt = (value, name, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw errorFromKey("invalid_settings", { path: configPath, detail: `${name} must be a positive integer` }, 2);
    }
    return value;
  };

  /**
   * @param {unknown} value
   * @param {string} name
   * @param {number} fallback
   */
  const parseUnitFloat = (value, name, fallback) => {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
      throw errorFromKey("invalid_settings", { path: configPath, detail: `${name} must be a number in (0, 1]` }, 2);
    }
    return value;
  };

  /** @param {unknown} rawParser */
  const parseDecisionParser = (rawParser) => {
    if (rawParser === undefined) return normalizeDecisionParserConfig();
    if (!isPlainObject(rawParser)) {
      throw errorFromKey("invalid_settings", { path: configPath, detail: "decisionParser must be an object" }, 2);
    }
    const obj = /** @type {Record<string, unknown>} */ (rawParser);
    for (const [k, v] of Object.entries(obj)) {
      if (!Array.isArray(v) || v.some((item) => typeof item !== "string" || !item.trim())) {
        throw errorFromKey(
          "invalid_settings",
          { path: configPath, detail: `decisionParser.${k} must be an array of non-empty strings` },
          2,
        );
      }
    }
    return normalizeDecisionParserConfig(
      /** @type {import("./decision-parser-config.mjs").DecisionParserInput} */ (obj),
    );
  };

  const decisionParser = parseDecisionParser(raw.decisionParser);
  const maxLimit = parsePosInt(raw.maxLimit, "maxLimit", SETTINGS_DEFAULTS.maxLimit);
  const defaultLimit = parsePosInt(
    raw.defaultLimit,
    "defaultLimit",
    Math.min(SETTINGS_DEFAULTS.defaultLimit, maxLimit),
  );
  const listDefaultLimit = parsePosInt(
    raw.listDefaultLimit,
    "listDefaultLimit",
    Math.min(SETTINGS_DEFAULTS.listDefaultLimit, maxLimit),
  );
  if (defaultLimit > maxLimit) {
    throw errorFromKey("invalid_settings", { path: configPath, detail: "defaultLimit cannot exceed maxLimit" }, 2);
  }
  if (listDefaultLimit > maxLimit) {
    throw errorFromKey("invalid_settings", { path: configPath, detail: "listDefaultLimit cannot exceed maxLimit" }, 2);
  }
  const recencyTieBand = parseUnitFloat(raw.recencyTieBand, "recencyTieBand", SETTINGS_DEFAULTS.recencyTieBand);
  const snippetMaxChars = parsePosInt(raw.snippetMaxChars, "snippetMaxChars", SETTINGS_DEFAULTS.snippetMaxChars);
  const maxAmendmentDepth = parsePosInt(
    raw.maxAmendmentDepth,
    "maxAmendmentDepth",
    SETTINGS_DEFAULTS.maxAmendmentDepth,
  );
  const replacedDecisions = raw.replacedDecisions ?? SETTINGS_DEFAULTS.replacedDecisions;
  if (!["line", "hide", "full"].includes(replacedDecisions)) {
    const detail = msg("errors", "setting_type_detail", {
      name: "replacedDecisions",
      type: '"line", "hide" or "full"',
    });
    throw errorFromKey("invalid_settings", { path: configPath, detail }, 2);
  }
  const indexOpenMaxRetries = parsePosInt(
    raw.indexOpenMaxRetries,
    "indexOpenMaxRetries",
    SETTINGS_DEFAULTS.indexOpenMaxRetries,
  );
  const decisionReadConcurrency = parsePosInt(
    raw.decisionReadConcurrency,
    "decisionReadConcurrency",
    SETTINGS_DEFAULTS.decisionReadConcurrency,
  );
  const reservedDirDenyUsers = validateReservedDirDenyUsers(raw.reservedDirDenyUsers, configPath);

  const rawOwners = raw.repositoryOwners === undefined ? SETTINGS_DEFAULTS.repositoryOwners : raw.repositoryOwners;
  if (!Array.isArray(rawOwners) || rawOwners.some((name) => typeof name !== "string" || !name.trim())) {
    throw errorFromKey(
      "invalid_settings",
      { path: configPath, detail: "repositoryOwners must be an array of non-empty strings" },
      2,
    );
  }
  const repositoryOwners = rawOwners.map((name) => name.trim().toLowerCase());

  /** @type {RemoteConfig | null} */
  let remote = null;
  if (raw.remote) {
    requireTypes(raw.remote, "remote.", REMOTE_TYPES, configPath);
    if (typeof raw.remote.host !== "string" || !raw.remote.host.trim()) {
      throw errorFromKey("invalid_settings", { path: configPath, detail: "remote.host must be a non-empty string" }, 2);
    }
    if (typeof raw.remote.identityFile !== "string" || !raw.remote.identityFile.trim()) {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: "remote.identityFile must be a non-empty string" },
        2,
      );
    }
    const timeoutVal = raw.remote.connectTimeoutSeconds ?? null;
    if (timeoutVal !== null && (typeof timeoutVal !== "number" || !Number.isInteger(timeoutVal) || timeoutVal <= 0)) {
      throw errorFromKey(
        "invalid_settings",
        { path: configPath, detail: "remote.connectTimeoutSeconds must be null or a positive integer" },
        2,
      );
    }
    remote = {
      host: raw.remote.host.trim(),
      identityFile: expandHome(raw.remote.identityFile.trim(), home),
      knownHostsFile:
        typeof raw.remote.knownHostsFile === "string" && raw.remote.knownHostsFile.trim()
          ? expandHome(raw.remote.knownHostsFile.trim(), home)
          : null,
      remoteCommand:
        typeof raw.remote.remoteCommand === "string" && raw.remote.remoteCommand.trim()
          ? raw.remote.remoteCommand.trim()
          : "project-rpc",
      connectTimeoutSeconds: timeoutVal,
    };
  } else if (mode === "ssh") {
    throw errorFromKey(
      "invalid_settings",
      { path: configPath, detail: "transport.mode ssh requires remote config" },
      2,
    );
  }

  const vaultNames = Object.keys(vaults);
  const defaultVault =
    typeof raw.defaultVault === "string" && raw.defaultVault.trim()
      ? raw.defaultVault.trim()
      : (vaultNames[0] ?? "default");
  const recordsVault =
    mode === "local" && raw.recordsVault === null
      ? null
      : typeof raw.recordsVault === "string" && raw.recordsVault.trim()
        ? raw.recordsVault.trim()
        : defaultVault;

  const unassignedRoot =
    typeof raw.unassignedRoot === "string" && raw.unassignedRoot.trim()
      ? expandHome(raw.unassignedRoot.trim(), home)
      : join(stateDir, "unassigned");

  const hostRecoveryRoots = Array.isArray(raw.hostRecoveryRoots)
    ? raw.hostRecoveryRoots
        .filter((/** @type {unknown} */ p) => typeof p === "string" && p.trim())
        .map((/** @type {string} */ p) => expandHome(p.trim(), home))
    : [];

  return validateTrustDomains(
    {
      schema: SETTINGS_SCHEMA,
      transport: { mode },
      defaultVault,
      recordsVault,
      unassignedRoot,
      hostRecoveryRoots,
      charterSchemas,
      defaultCharterSchema,
      defaultTicketSchema,
      moveClosedTickets,
      decisionParser,
      defaultLimit,
      listDefaultLimit,
      maxLimit,
      recencyTieBand,
      snippetMaxChars,
      maxAmendmentDepth,
      replacedDecisions,
      indexOpenMaxRetries,
      decisionReadConcurrency,
      reservedDirDenyUsers,
      repositoryOwners,
      classifier: raw.classifier ?? SETTINGS_DEFAULTS.classifier,
      passageSearch: parsePassageSearch(raw.passageSearch, {
        home,
        configPath,
        vaults: mode === "local" ? vaults : null,
      }),
      decisionReview: parseDecisionReview(raw.decisionReview, {
        home,
        configPath,
        vaults: mode === "local" ? vaults : null,
        defaultVault,
      }),
      vaults,
      folderMap,
      remote,
      configPath,
      stateDir,
      // Settings without vaults leave each command in the folder it runs in, as no settings do.
      usingCwdDefault: mode === "local" && Object.keys(raw.vaults ?? {}).length === 0,
    },
    implicitVault,
    opts.projectRead,
  );
}

/**
 * Finds the longest path-component match in `folderMap` for `inputDir` (also resolving Git worktrees).
 * `/repo` never matches `/repo-two`.
 * @param {string | null | undefined} inputDir
 * @param {FolderMapEntry[]} folderMap
 * @returns {{ vault: string, project: string, matchedPath: string } | null}
 */
export function matchFolderMap(inputDir, folderMap) {
  if (!inputDir?.trim()) return null;
  const candidates = [resolveWithExistingRealpath(inputDir)];
  const gitRoot = resolveGitCommonRoot(inputDir);
  if (gitRoot && !candidates.includes(gitRoot)) {
    candidates.push(gitRoot);
  }

  /** @type {{ vault: string, project: string, matchedPath: string, len: number } | null} */
  let best = null;
  for (const entry of folderMap) {
    const mapRoot = resolveWithExistingRealpath(entry.path);
    for (const candidate of candidates) {
      if (isPathInside(mapRoot, candidate)) {
        if (!best || mapRoot.length > best.len) {
          best = { vault: entry.vault, project: entry.project, matchedPath: mapRoot, len: mapRoot.length };
        }
      }
    }
  }
  return best ? { vault: best.vault, project: best.project, matchedPath: best.matchedPath } : null;
}

/**
 * Checks whether `inputDir` lies inside one of the configured vault roots.
 * @param {string | null | undefined} inputDir
 * @param {Record<string, VaultConfig>} vaults
 * @returns {string | null}
 */
export function findVaultContainingPath(inputDir, vaults) {
  if (!inputDir?.trim()) return null;
  const resolved = resolveWithExistingRealpath(inputDir);
  /** @type {{ name: string, len: number } | null} */
  let best = null;
  for (const [name, vault] of Object.entries(vaults)) {
    const vRoot = resolveWithExistingRealpath(vault.root);
    if (isPathInside(vRoot, resolved)) {
      if (!best || vRoot.length > best.len) {
        best = { name, len: vRoot.length };
      }
    }
  }
  return best?.name ?? null;
}

/**
 * Summarizes the active user-output backend for `script/setup --check`.
 * @param {ResolvedSettings} settings
 * @returns {string}
 */
export function describeActiveBackend(settings) {
  if (settings.usingCwdDefault) {
    return "cwd (default current working directory)";
  }
  if (settings.transport.mode === "ssh") {
    return `ssh (${settings.remote?.host ?? "unconfigured"})`;
  }
  const roots = Object.entries(settings.vaults)
    .map(([k, v]) => `${k}=${v.root}`)
    .join(", ");
  return `local (${roots || "cwd"})`;
}
