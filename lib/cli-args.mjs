import { errorFromKey } from "./messages.mjs";

/**
 * `alone` lists the options that work only as the command's one argument. The parser does not know them.
 * @typedef {{options: readonly string[], alone?: readonly string[], subcommands: Readonly<Record<string, CliCommand>>}} CliCommand
 */

/**
 * @template {Record<string, CliCommand>} Children
 * @param {string[]} options
 * @param {Children} subcommands
 */
function command(options, subcommands) {
  return Object.freeze({ options: Object.freeze(options), subcommands: Object.freeze(subcommands) });
}

/** @param {string[]} options */
function leaf(...options) {
  return command(options, {});
}

const HELP_ALIAS = "-h";
const COMMON_OPTIONS = ["--help", HELP_ALIAS, "--json", "--config", "--state-dir"];
const RECORD_CREATE_OPTIONS = [
  "--title",
  "--body",
  "--project",
  "--source",
  "--severity",
  "--evidence",
  "--id",
  "--op-id",
];

/**
 * @template {CliCommand} Node
 * @param {Node} node
 * @param {string[]} alone
 */
const withAlone = (node, alone) => Object.freeze({ ...node, alone: Object.freeze(alone) });

// Options at a command node also apply to its descendants.
export const CLI_CAPABILITIES = Object.freeze({
  project: withAlone(
    command(COMMON_OPTIONS, {
      list: leaf("--vault", "--archived"),
      show: leaf("--vault"),
      open: leaf("--vault"),
      new: leaf(
        "--vault",
        "--key",
        "--project-id",
        "--status",
        "--owner",
        "--purpose",
        "--repo",
        "--code-path",
        "--op-id",
      ),
      path: leaf("--vault", "--class", "--name", "--repo"),
      check: leaf("--vault"),
      archive: leaf("--vault", "--reason", "--op-id"),
      rename: leaf("--vault", "--key", "--op-id"),
      move: leaf("--to", "--from", "--vault", "--dry-run", "--op-id"),
      unassigned: command([], {
        list: leaf("--bucket"),
        assign: leaf("--project", "--vault", "--bucket", "--kind", "--producer", "--op-id"),
      }),
      charter: command([], {
        set: leaf(
          "--vault",
          "--key",
          "--force-key",
          "--project-id",
          "--generate-project-id",
          "--force-project-id",
          "--status",
          "--owner",
          "--purpose",
          "--repo",
          "--code-path",
          "--add-knowledge-pointer",
          "--remove-knowledge-pointer",
          "--add-related",
          "--remove-related",
          "--add-alias",
          "--remove-alias",
          "--add-repo",
          "--remove-repo",
          "--op-id",
        ),
      }),
      ticket: command([], {
        new: leaf(
          "--vault",
          "--title",
          "--kind",
          "--body",
          "--body-file",
          "--owner",
          "--priority",
          "--blocked-by",
          "--related-decision",
          "--op-id",
        ),
        list: leaf("--vault", "--status", "--archived"),
        claim: leaf("--owner", "--status", "--force", "--op-id"),
        close: leaf("--status", "--resolution", "--no-move", "--force", "--op-id"),
      }),
      decision: command([], {
        search: leaf(
          "--vault",
          "--project",
          "--archived",
          "--since",
          "--until",
          "--work",
          "--sort",
          "--limit",
          "--semantic",
          "--keyword",
          "--deep",
        ),
        list: leaf("--vault", "--project", "--archived", "--since", "--until", "--work", "--limit"),
        show: leaf("--vault", "--raw"),
        review: command([], {
          run: leaf("--vault", "--project", "--since", "--dry-run", "--report", "--report-day"),
          report: leaf(),
          list: leaf("--vault", "--done"),
          confirm: leaf("--vault", "--as", "--falls", "--reason", "--op-id"),
          decline: leaf("--vault", "--reason", "--op-id"),
          undo: leaf("--vault", "--reason", "--op-id"),
        }),
      }),
      "extract-run": leaf("--to", "--force"),
      "rebuild-run-index": leaf("--vault", "--op-id"),
      "recover-ops": leaf("--op-id"),
      "recover-runs": leaf(),
      "reconcile-decisions": leaf("--source-dir", "--dry-run", "--apply", "--delete-source", "--origin-cwd"),
      "reconcile-runs": leaf(
        "--source-dir",
        "--dry-run",
        "--apply",
        "--delete-source",
        "--origin-cwd",
        "--project",
        "--vault",
      ),
    }),
    ["--version"],
  ),
  "project-record": command(COMMON_OPTIONS, {
    error: leaf(...RECORD_CREATE_OPTIONS),
    carry: leaf(...RECORD_CREATE_OPTIONS, "--dedup-key"),
    resolve: leaf("--status", "--resolution", "--evidence", "--op-id"),
    list: leaf("--kind", "--status", "--project"),
  }),
  "project-file-decision": leaf(),
  "project-file-run": leaf(),
  "project-file-review": leaf(),
  "project-rpc": leaf("--help", HELP_ALIAS, "--config", "--state-dir"),
});

/**
 * Generic strict CLI flag parser returning positional args, single flags, and repeated multi-value flags.
 * @param {string[]} argv
 * @param {{ boolFlags?: Set<string>, multiFlags?: Set<string>, knownFlags?: Set<string> }} [spec]  An option outside
 *   `knownFlags` that lacks a value is reported as unknown.
 */
export function parseArgs(argv, spec = {}) {
  const boolFlags = spec.boolFlags ?? new Set();
  const multiFlags = spec.multiFlags ?? new Set();
  /** @type {string[]} */
  const positional = [];
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  /** @type {Record<string, string[]>} */
  const multi = {};

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i] ?? "";
    if (tok === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      if (!name) {
        throw errorFromKey("invalid_argument", { name: tok, detail: "empty flag name" }, 2);
      }
      if (boolFlags.has(name)) {
        if (eq >= 0) {
          const rawBool = tok.slice(eq + 1);
          if (rawBool !== "true" && rawBool !== "false") {
            throw errorFromKey("invalid_argument", { name: `--${name}`, detail: "must be true or false" }, 2);
          }
          flags[name] = rawBool === "true";
        } else {
          flags[name] = true;
        }
        continue;
      }
      const val = eq >= 0 ? tok.slice(eq + 1) : argv[++i];
      if (val === undefined || (eq < 0 && val.startsWith("-") && val.length > 1)) {
        if (spec.knownFlags && !spec.knownFlags.has(name)) {
          throw errorFromKey("invalid_argument", { name: `--${name}`, detail: "unknown option" }, 2);
        }
        throw errorFromKey(val === undefined ? "missing_argument" : "missing_dash_value", { name: `--${name}` }, 2);
      }
      if (multiFlags.has(name)) {
        if (!multi[name]) multi[name] = [];
        multi[name].push(val);
      } else {
        flags[name] = val;
      }
      continue;
    }
    if (tok === HELP_ALIAS) {
      flags.help = true;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      throw errorFromKey("invalid_argument", { name: tok, detail: "unknown option" }, 2);
    }
    positional.push(tok);
  }
  return { positional, flags, multi };
}

/** @param {CliCommand} parent @param {string | undefined} name */
export function findSubcommand(parent, name) {
  return name !== undefined && Object.hasOwn(parent.subcommands, name) ? parent.subcommands[name] : undefined;
}

/**
 * Rejects any parsed `--flag` not explicitly allowed for the dispatched command (exit 2).
 * @param {ReturnType<typeof parseArgs>} parsed
 * @param {string} cmdLabel
 * @param {CliCommand[]} path
 */
export function assertAllowedFlags(parsed, cmdLabel, ...path) {
  const allowed = new Set(path.flatMap((entry) => entry.options));
  for (const key of [...Object.keys(parsed.flags), ...Object.keys(parsed.multi)]) {
    if (!allowed.has(`--${key}`)) {
      throw errorFromKey("invalid_argument", { name: `--${key}`, detail: `unknown option for ${cmdLabel}` }, 2);
    }
  }
}

/**
 * Rejects extra unexpected positional arguments for a dispatched command (exit 2).
 * @param {ReturnType<typeof parseArgs>} parsed
 * @param {number} maxPositional
 * @param {string} cmdLabel
 */
export function assertMaxPositional(parsed, maxPositional, cmdLabel) {
  if (parsed.positional.length > maxPositional) {
    throw errorFromKey(
      "invalid_argument",
      {
        name: parsed.positional[maxPositional] ?? "argument",
        detail: `unexpected extra argument for ${cmdLabel}`,
      },
      2,
    );
  }
}
