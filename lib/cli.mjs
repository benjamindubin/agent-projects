// CLI argument parsing and command entry points for all six executables:
// project, project-record, project-file-decision, project-file-run, project-file-review, and project-rpc.
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { assertVaultFilter } from "./charter.mjs";
import { assertAllowedFlags, assertMaxPositional, CLI_CAPABILITIES, findSubcommand, parseArgs } from "./cli-args.mjs";
import { decisionList, decisionShow } from "./decision-query.mjs";
import { isReportDue, listReports, makeReport, showReport } from "./decision-report.mjs";
import { decidedVaults, listDecided, listDecisionReview, reviewDecisions } from "./decision-review.mjs";
import { decisionSearch, emptyDecisionSearchResult } from "./decision-search.mjs";
import { fileDecisionCanonical, reconcileDecisions, validateDecisionEnvelope } from "./decisions.mjs";
import { newOpId, resolveGitCommonRoot, resolveWithExistingRealpath } from "./io.mjs";
import { errorFromKey, msg, ProjectsError } from "./messages.mjs";
import { recordList } from "./records.mjs";
import { validateReviewEnvelope } from "./reviews.mjs";
import {
  callSshRpc,
  commitRunOverSsh,
  dispatchRpcOp,
  identifyCanonicalRequest,
  JOURNALED_SINGLE_MUTATIONS,
  runRpcServer,
} from "./rpc.mjs";
import { extractFiledRun } from "./run-verify.mjs";
import {
  commitRunLocalCanonical,
  fileRunOrigin,
  reconcileRuns,
  recoverRunsOrigin,
  verifyRunCanonical,
} from "./runs.mjs";
import { callSearchBrokerRpc, resolveRelayMode } from "./search-broker-client.mjs";
import { readSessionProject, recordSessionProject, sessionProjectRoute } from "./session-project.mjs";
import { loadSettings } from "./settings.mjs";
import {
  LIVE_CLAIM_STATUSES,
  projectCheck,
  projectList,
  projectOpen,
  projectPath,
  projectPathForRepository,
  projectShow,
  ticketList,
  unassignedList,
} from "./tickets.mjs";

export { CLI_CAPABILITIES, parseArgs };

/**
 * Exit codes of `project path --repo`. 20 and 21 are used nowhere else in this package or by Node itself.
 * @type {Record<string, number>}
 */
const REPOSITORY_EXIT_CODES = { matched: 0, sealed: 3, unmatched: 20, ambiguous: 21 };

/**
 * Filed text can hold control codes that would drive the terminal. All readable output of `project` and
 * `project-record` passes through here, which shows each one as \xNN. Newlines and tabs stay.
 * @param {string} text
 */
const visible = (text) =>
  text.replace(/[^\P{Cc}\n\t]/gu, (code) => `\\x${code.charCodeAt(0).toString(16).padStart(2, "0")}`);
/** @param {string} text */
const say = (text) => process.stdout.write(visible(text));
/** @param {string} text */
const warn = (text) => process.stderr.write(visible(text));

/** A reader that closes the pipe early has all it wants. @param {NodeJS.ErrnoException} error */
function ignoreClosedPipe(error) {
  if (error.code !== "EPIPE") throw error;
}

function endQuietlyOnClosedPipe() {
  for (const stream of [process.stdout, process.stderr]) {
    if (!stream.listeners("error").includes(ignoreClosedPipe)) stream.on("error", ignoreClosedPipe);
  }
}

/**
 * The value of a string option, or null when it was not passed.
 * @param {Record<string, string | boolean>} flags
 * @param {string} name
 */
function stringFlag(flags, name) {
  const value = flags[name];
  return typeof value === "string" ? value : null;
}

/** @param {import("./cli-args.mjs").CliCommand} node @returns {string[]} */
const optionNames = (node) => [...node.options, ...Object.values(node.subcommands).flatMap(optionNames)];
/** @param {keyof typeof CLI_CAPABILITIES} name */
const knownFlags = (name) =>
  new Set(optionNames(CLI_CAPABILITIES[name]).flatMap((option) => (option.startsWith("--") ? [option.slice(2)] : [])));

/**
 * How a run reaches the canonical host, here or over SSH.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 */
function runTransport(settings) {
  const ssh = settings.transport.mode === "ssh";
  return {
    commitFn: ssh
      ? (/** @type {any} */ req) => commitRunOverSsh(settings, req)
      : (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
    verifyFn: ssh
      ? (/** @type {any} */ req) => callSshRpc(settings, "run.verify", req)
      : (/** @type {any} */ req) => verifyRunCanonical(settings, req),
  };
}

/**
 * Formats and writes structured output (`--json` or compact readable text).
 * @param {unknown} data
 * @param {boolean} asJson
 * @param {(d: any) => string} [humanFn]
 */
function printResult(data, asJson, humanFn) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (humanFn) {
    say(`${humanFn(data)}\n`);
    return;
  }
  // JSON already escapes C0 codes. Its own escape for the others keeps this output valid JSON.
  const json = JSON.stringify(data, null, 2).replace(
    /[\u007f-\u009f]/g,
    (code) => `\\u00${code.charCodeAt(0).toString(16)}`,
  );
  say(`${json}\n`);
}

/**
 * Runs a canonical operation over the Search Broker relay, over SSH, or locally.
 * When `settings` is `null`, Search Broker relay mode is active and never falls back to local or SSH.
 * @param {import("./settings.mjs").ResolvedSettings | null} settings
 * @param {string} op
 * @param {Record<string, unknown>} params
 * @param {(() => Promise<any> | any) | null} localFn  Null for a journaled mutation, which is always dispatched.
 * @param {{ signal?: AbortSignal }} [options]
 */
async function callCanonical(settings, op, params, localFn, options) {
  if (settings === null) {
    return callSearchBrokerRpc(op, params, options);
  }
  if (settings.transport.mode === "ssh") {
    return callSshRpc(settings, op, params, options);
  }
  if (JOURNALED_SINGLE_MUTATIONS.has(op)) {
    return dispatchRpcOp(settings, op, identifyCanonicalRequest(op, params));
  }
  return /** @type {() => any} */ (localFn)();
}

/**
 * Uniform error handler returning proper exit code.
 * @param {unknown} err
 * @param {(text: string) => unknown} [write]
 * @returns {number}
 */
export function handleCliError(err, write = (text) => process.stderr.write(text)) {
  if (err instanceof ProjectsError) {
    write(`${err.message}\n`);
    return err.exitCode;
  }
  write(`${err instanceof Error ? err.message : String(err)}\n`);
  return 1;
}

/**
 * @param {{ vault: string, coverage: { scanErrors: { path: string, message: string }[] } }} data
 */
function warnDecisionScan(data) {
  const count = data.coverage.scanErrors.length;
  if (count === 0) return;
  warn(
    `${msg("warnings", "decision_partial_scan", {
      count,
      unit: count === 1 ? "path" : "paths",
      verb: count === 1 ? "was" : "were",
      vault: data.vault,
    })}\n`,
  );
  for (const { path, message } of data.coverage.scanErrors) {
    warn(`${msg("warnings", "decision_partial_scan_path", { path, reason: message })}\n`);
  }
}

/**
 * The paths of one vault that a look over several vaults could not read.
 * @param {{ scanErrors: { vault: string, path: string, message: string }[] }} data
 * @param {string} name
 */
const scanErrorsOf = (data, name) => ({ scanErrors: data.scanErrors.filter(({ vault }) => vault === name) });

/** @param {string} agreement @param {{ verdict?: string }[]} answers */
const agreementText = (agreement, answers) =>
  msg("notices", `decision_review_${new Set(answers.map(({ verdict }) => verdict)).size > 1 ? "differ" : agreement}`);

/** @param {Awaited<ReturnType<typeof listDecisionReview>>} data */
function formatDecisionReview({ groups, notListed }) {
  /** @typedef {typeof groups[number]["newer"]} Shown */
  const head = (/** @type {Shown} */ one) => `${one.date ?? "undated"}  ${one.project}  ${one.title}`;
  const words = (/** @type {Shown} */ one) =>
    one.words ?? msg("notices", "decision_review_no_words", { text: one.text ?? "" });
  const indent = (/** @type {string} */ text) => text.trim().replace(/^/gm, "    ");
  const blocks = groups.map(({ newer, proposals }) =>
    [
      `NEWER  ${head(newer)}`,
      indent(words(newer)),
      `    ${newer.path}`,
      ...proposals.flatMap(({ id, older, order, verdict, agreement, answers }) => [
        "",
        `  ${id}  ${msg("notices", `decision_review_${verdict}`)}, ${agreementText(agreement, answers)}`,
        ...(order === "unclear" ? [`  ${msg("notices", "decision_review_order")}`] : []),
        `  OLDER  ${head(older)}`,
        indent(words(older)),
        `    ${older.path}`,
        ...answers.map((answer) => `  ${msg("notices", `decision_review_answer_${answer.verdict}`, answer)}`),
      ]),
    ].join("\n"),
  );
  if (blocks.length === 0) blocks.push(msg("notices", "decision_review_empty"));
  if (notListed > 0) blocks.push(msg("notices", "decision_review_not_listed", { count: notListed }));
  return blocks.join("\n\n");
}

/** @param {Awaited<ReturnType<typeof showReport>>} data @param {string[]} vaults Those in which an answer looks by itself. */
function formatReport({ task, summary, changed, toDecide, leftOut }, vaults) {
  /** @param {typeof toDecide[number]["newer"]} one */
  const side = (one) =>
    `${one.date ?? "undated"}  ${one.project}  ${one.title}\n${(one.words ?? msg("notices", "decision_review_no_words", { text: one.text ?? "" })).trim().replace(/^/gm, "      ")}\n      ${one.path}`;
  /** @param {string} key @param {typeof toDecide} items */
  const part = (key, items) =>
    items.length === 0
      ? []
      : [
          msg("notices", `decision_report_${key}`),
          ...items.map(
            ({ id, vault, actions, status, verdict, falls, agreement, order, reason, now, older, newer, quotes }) =>
              [
                `  ${id}  ${msg("notices", `decision_report_is_${status}`, { verdict, falls })}`,
                ...(status === "open" && agreement !== "none"
                  ? [`    ${msg("notices", `decision_review_${verdict}`)}, ${agreementText(agreement, quotes)}`]
                  : []),
                ...(actions.length > 0 && !vaults.includes(vault)
                  ? [`    ${msg("notices", "decision_report_vault", { vault })}`]
                  : []),
                ...(now ? [`    ${msg("notices", "decision_report_now", { id: now })}`] : []),
                ...(reason ? [`    ${msg("notices", "decision_review_reason", { reason })}`] : []),
                ...(order === "unclear" ? [`    ${msg("notices", "decision_review_order")}`] : []),
                `    OLDER  ${side(older)}`,
                `    NEWER  ${side(newer)}`,
                ...quotes.map((quote) =>
                  msg("notices", `decision_review_answer_${quote.verdict}`, quote).replace(/^/gm, "    "),
                ),
              ].join("\n"),
          ),
        ];
  return [
    `${task.id}  ${task.title}`,
    msg("notices", "decision_report_unanswered", { count: task.unanswered }),
    ...(summary.notLookedAt > 0 ? [msg("notices", "decision_report_not_looked", { count: summary.notLookedAt })] : []),
    ...part("changed", changed),
    ...part("to_decide", toDecide),
    ...part("left_out", leftOut),
    ...summary.kinds.map(({ verdict, agreement, judged, right }) =>
      msg("notices", "decision_report_kind", {
        kind: `${msg("notices", `decision_report_kind_${verdict}`)}${agreement === "none" ? "" : ` ${msg("notices", `decision_review_${agreement}`)}`}`,
        judged,
        right,
      }),
    ),
  ].join("\n\n");
}

/** @param {Awaited<ReturnType<typeof listReports>>} data */
const formatReports = ({ reports }) =>
  reports.length === 0
    ? msg("errors", "decision_report_none")
    : reports
        .map(
          ({ id, title, unanswered }) =>
            `${id}  ${title}. ${msg("notices", "decision_report_unanswered", { count: unanswered })}`,
        )
        .join("\n");

/** @param {Awaited<ReturnType<typeof listDecided>>} data */
function formatDecided({ decided }) {
  if (decided.length === 0) return msg("notices", "decision_review_none_done");
  return decided
    .map(({ id, action, by, verdict, falls, reason, at, current, newer, older }) => {
      const marked = by === "job" ? "labelled_part" : verdict === "part" ? "marked_part" : "marked_replaced";
      const key = action === "decline" ? "declined" : marked;
      return [
        `${id}  ${at}  ${msg("notices", `decision_review_${key}`, { falls })}`,
        ...(reason ? [`  ${msg("notices", "decision_review_reason", { reason })}`] : []),
        ...(current ? [] : [`  ${msg("notices", "decision_review_not_current")}`]),
        `  OLDER  ${older.title ?? ""}\n    ${older.path}`,
        `  NEWER  ${newer.title ?? ""}\n    ${newer.path}`,
      ].join("\n");
    })
    .join("\n\n");
}

/**
 * Says which decisions the vault search could not look at.
 * @param {import("./decision-search.mjs").PassageCoverage | undefined} coverage
 */
function warnPassageGaps(coverage) {
  const { unknownPlaces = [], unindexedPaths = [] } = coverage ?? {};
  if (unknownPlaces.length > 0) {
    warn(`${msg("warnings", "passage_search_unknown_places", { places: unknownPlaces.join(", ") })}\n`);
  }
  const count = unindexedPaths.length;
  if (count > 0) {
    const unit = count === 1 ? "file" : "files";
    warn(`${msg("warnings", "passage_search_unindexed", { count, unit, path: unindexedPaths[0] })}\n`);
  }
}

/**
 * @typedef {Awaited<ReturnType<typeof decisionList>>["items"][number]} DecisionListItem
 * @param {Pick<DecisionListItem, "date" | "decisionId" | "recordKey" | "vault" | "project" | "archived" | "title" | "ownerAnswerSnippet" | "amends" | "amendedBy" | "citedByNewer" | "path"> & Partial<import("./decision-changes.mjs").Marks> & { score?: number }} item
 * @param {number} index
 */
function formatDecisionItem(item, index) {
  const idLabel = item.decisionId ?? item.recordKey;
  const tags = [];
  if (item.archived) tags.push("[ARCHIVED]");
  if (item.amendedBy.length) {
    tags.push(`[AMENDED BY ${item.amendedBy.map((link) => link.decisionId ?? link.recordKey).join(", ")}]`);
  }
  if (item.citedByNewer.length) {
    tags.push(`[CITED BY NEWER ${item.citedByNewer.map((link) => link.decisionId ?? link.recordKey).join(", ")}]`);
  }
  const score =
    item.score === undefined ? "" : `  ${msg("notices", "decision_search_score", { score: item.score.toFixed(3) })}`;
  const lines = [
    `${index + 1}. ${item.date ?? "undated"}  ${idLabel}  ${item.vault}/${item.project}${score}${tags.length ? `  ${tags.join(" ")}` : ""}`,
    `   ${item.title}`,
    `   ${item.ownerAnswerSnippet ?? "(no verbatim owner section)"}`,
  ];
  lines.push(...formatChanges(item).map((line) => `   ${line}`));
  if (item.amends.length) lines.push(`   Amends: ${item.amends.join(", ")}`);
  lines.push(`   Path: ${item.path}`);
  return lines.join("\n");
}

/** @param {import("./decision-query.mjs").DecisionLinkSummary} one */
const linkText = (one) => `${one.date ?? "undated"} ${one.decisionId ?? one.recordKey} "${one.title}"`;

/**
 * What the person said about a decision: replaced, or changed in part. An older host sends nothing about it.
 * @param {Partial<import("./decision-changes.mjs").Marks>} item
 */
function formatChanges({ changes = [], replacedBy = [] }) {
  const lines = replacedBy.length > 0 ? [msg("notices", "decision_replaced_by", { by: listOf(replacedBy) })] : [];
  for (const { verdict, falls, state, confirmed, by } of changes) {
    if (!by) lines.push(msg("notices", "decision_change_unavailable"));
    else if (state === "words-changed") lines.push(msg("notices", "decision_change_outdated", { by: linkText(by) }));
    else if (verdict === "part") {
      const change = msg("notices", "decision_changed_in_part", { by: linkText(by), falls });
      lines.push(confirmed === false ? msg("notices", "decision_change_by_look", { change }) : change);
    }
  }
  return lines;
}

/** @param {import("./decision-changes.mjs").Marks["replacedBy"]} chain @param {typeof linkText} [text] */
const listOf = (chain, text = linkText) => chain.map(text).join(msg("notices", "decision_replaced_then"));

/**
 * @param {Awaited<ReturnType<typeof decisionSearch>>} data
 */
function formatDecisionSearch(data) {
  const parts = [];
  if (data.state === "complete" || data.state === "partial") {
    const method =
      data.coverage.keywordFallback || data.mode === "keyword"
        ? "decision_search_method_keyword"
        : data.mode === "passages"
          ? "decision_search_method_passages"
          : "decision_search_method_classifier";
    parts.push(msg("notices", method));
    if (data.coverage.passageSearch?.weak) parts.push(msg("notices", "decision_search_weak"));
    if (data.hits.length > 0) parts.push(data.hits.map(formatDecisionItem).join("\n\n"));
    else if (!data.replaced?.length) parts.push(msg("notices", "no_decisions_found"));
  }
  if (data.replaced?.length > 0) {
    const lines = data.replaced.map((one) =>
      msg("notices", "decision_replaced_line", {
        date: one.date ?? "undated",
        id: one.decisionId ?? one.recordKey,
        title: one.title,
        // The successor follows in full, so a file key would only repeat its path.
        by: listOf(one.replacedBy, ({ date, decisionId, title }) =>
          [date ?? "undated", ...(decisionId ? [decisionId] : []), `"${title}"`].join(" "),
        ),
        path: one.path,
      }),
    );
    parts.push([msg("notices", "decision_replaced_heading"), ...lines].join("\n"));
  }
  if (data.replacedLeftOut > 0) {
    parts.push(msg("notices", "decision_replaced_left_out", { count: data.replacedLeftOut }));
  }
  if (data.supplementalLexical.length > 0) {
    parts.push(
      `${msg("notices", "decision_lexical_fallback")}\n${data.supplementalLexical.map(formatDecisionItem).join("\n\n")}`,
    );
  }
  if (data.relatedNewer.length > 0) {
    parts.push(
      `${msg("notices", "decision_related_newer")}\n${data.relatedNewer.map(formatDecisionItem).join("\n\n")}`,
    );
  }
  if (data.coverage.amendmentTraversalTruncated) parts.push(msg("notices", "decision_amendments_truncated"));
  return parts.join("\n\n");
}

/** @param {Awaited<ReturnType<typeof import("./move.mjs").projectMove>>} data */
function formatMove(data) {
  const lines = [
    msg("notices", data.dryRun ? "move_planned" : "move_done", {
      item: `${data.kind} ${data.id ?? data.fromPath}`,
      from: `${data.vault}/${data.from}`,
      to: `${data.vault}/${data.to}`,
      path: data.path,
    }),
    msg("notices", "move_trace", { path: data.tracePath }),
  ];
  if (data.removedTracePath) lines.push(msg("notices", "move_trace_removed", { path: data.removedTracePath }));
  if (data.projectFieldUpdated) lines.push(msg("notices", "move_project_field", { slug: data.to }));
  if (data.pinUpdated) lines.push(msg("notices", "move_pin"));
  if (data.runIndexUpdated) lines.push(msg("notices", "move_run_index", { from: data.from, to: data.to }));
  for (const link of data.updatedLinks) lines.push(msg("notices", "move_link_updated", link));
  for (const link of data.brokenLinks) lines.push(msg("notices", "move_link_broken", link));
  return lines.join("\n");
}

/**
 * Entry point for `bin/project`.
 * @param {string[]} argv
 */
export async function mainProject(argv) {
  endQuietlyOnClosedPipe();
  try {
    if (argv.length === 1 && CLI_CAPABILITIES.project.alone?.includes(argv[0] ?? "")) {
      say(`${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version}\n`);
      return 0;
    }
    const parsed = parseArgs(argv, {
      boolFlags: new Set([
        "help",
        "json",
        "archived",
        "force",
        "force-key",
        "force-project-id",
        "generate-project-id",
        "no-move",
        "dry-run",
        "apply",
        "delete-source",
        "raw",
        "done",
        "report",
        "semantic",
        "keyword",
        "deep",
      ]),
      multiFlags: new Set([
        "project",
        "add-knowledge-pointer",
        "remove-knowledge-pointer",
        "add-related",
        "remove-related",
        "add-alias",
        "remove-alias",
        "add-repo",
        "remove-repo",
        "blocked-by",
        "related-decision",
      ]),
      knownFlags: knownFlags("project"),
    });

    const cmd = parsed.positional[0];
    if (!cmd || parsed.flags.help) {
      say(msg("notices", "help_project", { decisionSearch: msg("notices", "decision_search_usage") }));
      return 0;
    }

    const asJson = Boolean(parsed.flags.json);
    const relayMode = resolveRelayMode();
    const configPath = stringFlag(parsed.flags, "config") ?? undefined;
    const stateDir = stringFlag(parsed.flags, "state-dir") ?? undefined;
    const vault = stringFlag(parsed.flags, "vault");
    const opId = stringFlag(parsed.flags, "op-id");

    const project = CLI_CAPABILITIES.project;
    const command = findSubcommand(project, cmd);
    const sub = parsed.positional[1];
    const projectRead =
      command === project.subcommands.list ||
      command === project.subcommands.show ||
      (command === project.subcommands.ticket &&
        findSubcommand(project.subcommands.ticket, sub) === project.subcommands.ticket.subcommands.list) ||
      (command === project.subcommands.decision &&
        (findSubcommand(project.subcommands.decision, sub) === project.subcommands.decision.subcommands.search ||
          findSubcommand(project.subcommands.decision, sub) === project.subcommands.decision.subcommands.list ||
          findSubcommand(project.subcommands.decision, sub) === project.subcommands.decision.subcommands.show));
    if (relayMode === "search-broker" && !projectRead) {
      if (!command) throw errorFromKey("unknown_command", { command: cmd }, 2);
      throw errorFromKey("relay_denied", {}, 2);
    }
    const settings = relayMode === "search-broker" ? null : loadSettings({ configPath, stateDir, projectRead });
    const reqSettings = () => {
      if (!settings) throw errorFromKey("relay_denied", {}, 2);
      return settings;
    };
    if (command === project.subcommands.list) {
      assertAllowedFlags(parsed, "project list", project, command);
      assertMaxPositional(parsed, 1, "project list");
      const includeArchived = Boolean(parsed.flags.archived);
      const data = await callCanonical(settings, "project.list", { vault, includeArchived }, () => {
        assertVaultFilter(reqSettings(), vault);
        return projectList(reqSettings(), { vault, includeArchived });
      });
      printResult(data, asJson, (rows) =>
        rows.length === 0
          ? "No projects found."
          : rows
              .map(
                (/** @type {any} */ r) =>
                  `${r.vault}/${r.slug}  key=${r.key ?? "-"}  status=${r.status ?? "-"}${r.repos?.length ? `  repo=${r.repos.join(", ")}` : ""}${r.sealed ? " [sealed]" : ""}`,
              )
              .join("\n"),
      );
      return 0;
    }

    if (command === project.subcommands.show) {
      assertAllowedFlags(parsed, "project show", project, command);
      assertMaxPositional(parsed, 2, "project show");
      const slug = parsed.positional[1];
      if (!slug) throw errorFromKey("missing_argument", { name: "slug" }, 2);
      const data = await callCanonical(settings, "project.show", { slug, vault }, () =>
        projectShow(reqSettings(), slug, { vault }),
      );
      printResult(data, asJson);
      return 0;
    }

    if (command === project.subcommands.open) {
      assertAllowedFlags(parsed, "project open", project, command);
      assertMaxPositional(parsed, 2, "project open");
      const slug = parsed.positional[1];
      if (!slug) throw errorFromKey("missing_argument", { name: "slug" }, 2);
      const data = await callCanonical(settings, "project.open", { slug, vault }, () =>
        projectOpen(reqSettings(), slug, { vault }),
      );
      // Filing starts on this computer, so keep the session record here, not in a vault.
      const sessionRecorded = recordSessionProject(reqSettings().stateDir, process.env.PI_SESSION_ID, {
        project: data.slug,
        vault: data.vault,
      });
      printResult({ ...data, sessionRecorded }, asJson, (d) =>
        [
          `${d.vault}/${d.slug} (${d.status ?? "unknown"})${d.sealed ? " [SEALED]" : ""}`,
          `Key: ${d.key ?? "-"}  Project ID: ${d.projectId ?? "-"}`,
          `Directory: ${d.dir}`,
          `Open tickets: ${d.openTicketsCount}  Decisions: ${d.decisionCount}`,
          d.newestHandoff ? `Newest handoff: ${d.newestHandoff}` : "Newest handoff: none",
          msg("notices", d.sessionRecorded ? "session_project_recorded" : "session_project_not_recorded"),
        ].join("\n"),
      );
      return 0;
    }

    if (command === project.subcommands.new) {
      assertAllowedFlags(parsed, "project new", project, command);
      assertMaxPositional(parsed, 2, "project new");
      const slug = parsed.positional[1];
      if (!slug) throw errorFromKey("missing_argument", { name: "slug" }, 2);
      const params = {
        slug,
        vault,
        key: stringFlag(parsed.flags, "key"),
        projectId: stringFlag(parsed.flags, "project-id"),
        status: stringFlag(parsed.flags, "status"),
        owner: stringFlag(parsed.flags, "owner"),
        purpose: stringFlag(parsed.flags, "purpose"),
        repo: stringFlag(parsed.flags, "repo"),
        codePath: stringFlag(parsed.flags, "code-path"),
      };
      const data = await callCanonical(settings, "project.new", { ...params, opId }, null);
      printResult(data, asJson, (d) => `Created ${d.vault}/${d.slug} at ${d.dir}`);
      return 0;
    }

    if (command === project.subcommands.path) {
      assertAllowedFlags(parsed, "project path", project, command);
      const repo = stringFlag(parsed.flags, "repo");
      // --repo stands in for the slug.
      assertMaxPositional(parsed, repo === null ? 2 : 1, "project path");
      const slug = parsed.positional[1];
      if (!slug && repo === null) throw errorFromKey("missing_argument", { name: "slug" }, 2);
      const target = {
        vault,
        artifactClass: stringFlag(parsed.flags, "class") ?? "root",
        name: stringFlag(parsed.flags, "name"),
      };
      const data =
        repo === null
          ? await callCanonical(settings, "project.path", { slug, ...target }, () =>
              projectPath(reqSettings(), String(slug), target),
            )
          : await callCanonical(settings, "project.path", { repo, ...target }, () =>
              projectPathForRepository(reqSettings(), repo, target),
            );
      if (data.artifactClass === "work") warn(`${msg("notices", "path_work_note")}\n`);
      if (data.movedFrom) {
        warn(`${msg("notices", "path_moved", { from: data.movedFrom, to: data.path })}\n`);
      }
      if (data.path === null && !asJson) warn(`${data.reason}\n`);
      else printResult(data, asJson, (d) => d.path);
      return repo === null ? 0 : (REPOSITORY_EXIT_CODES[data.result] ?? 1);
    }

    if (command === project.subcommands.check) {
      assertAllowedFlags(parsed, "project check", project, command);
      assertMaxPositional(parsed, 1, "project check");
      const data = await callCanonical(settings, "project.check", { vault }, () => {
        assertVaultFilter(reqSettings(), vault);
        return projectCheck(reqSettings(), { vault });
      });
      printResult(data, asJson, (d) => {
        const lines = [
          `Check ${d.ok ? "PASS" : "FAIL"}: projects=${d.stats.projectsChecked} sealed=${d.stats.sealedChecked} tickets=${d.stats.ticketsChecked} pendingOps=${d.stats.pendingOps} unassigned=${d.stats.unassignedItems}`,
        ];
        for (const e of d.errors) lines.push(`ERROR: ${e}`);
        for (const w of d.warnings) lines.push(`WARN: ${w}`);
        for (const n of d.notes ?? []) lines.push(`NOTE: ${n}`);
        return lines.join("\n");
      });
      return data.ok ? 0 : 1;
    }

    if (command === project.subcommands.archive) {
      assertAllowedFlags(parsed, "project archive", project, command);
      assertMaxPositional(parsed, 2, "project archive");
      const slug = parsed.positional[1];
      if (!slug) throw errorFromKey("missing_argument", { name: "slug" }, 2);
      const params = {
        slug,
        vault,
        reason: stringFlag(parsed.flags, "reason"),
        opId: opId ?? newOpId(),
      };
      const data = await callCanonical(settings, "project.archive", params, null);
      printResult(data, asJson, (d) => `Archived ${d.vault}/${d.slug} to ${d.archivePath}`);
      return 0;
    }

    if (command === project.subcommands.rename) {
      assertAllowedFlags(parsed, "project rename", project, command);
      assertMaxPositional(parsed, 3, "project rename");
      const slug = parsed.positional[1];
      const newSlug = parsed.positional[2];
      if (!slug) throw errorFromKey("missing_argument", { name: "old-slug" }, 2);
      if (!newSlug) throw errorFromKey("missing_argument", { name: "new-slug" }, 2);
      const params = {
        slug,
        newSlug,
        vault,
        key: stringFlag(parsed.flags, "key"),
        opId: opId ?? newOpId(),
      };
      const data = await callCanonical(settings, "project.rename", params, null);
      printResult(data, asJson, (d) =>
        msg("notices", "project_renamed", {
          vault: d.vault,
          oldSlug: d.oldSlug,
          newSlug: d.newSlug,
          dir: d.dir,
          linksUpdated: d.linksUpdated,
          chartersUpdated: d.chartersUpdated,
        }),
      );
      return 0;
    }

    if (command === project.subcommands.move) {
      assertAllowedFlags(parsed, "project move", project, command);
      assertMaxPositional(parsed, 2, "project move");
      const given = parsed.positional[1];
      const to = stringFlag(parsed.flags, "to");
      const from = stringFlag(parsed.flags, "from");
      if (!given) throw errorFromKey("missing_argument", { name: "item" }, 2);
      if (!to) throw errorFromKey("missing_argument", { name: "--to" }, 2);
      // Without --from, a relative path means this folder. The canonical host cannot see it, so ssh mode sends it as is.
      const item = given.includes("/") && !from && reqSettings().transport.mode === "local" ? resolve(given) : given;
      const params = { item, to, from, vault, dryRun: Boolean(parsed.flags["dry-run"]) };
      const data = await callCanonical(settings, "project.move", { ...params, opId }, null);
      printResult(data, asJson, formatMove);
      return 0;
    }

    const unassigned = project.subcommands.unassigned;
    if (command === unassigned) {
      const sub = parsed.positional[1];
      const child = findSubcommand(unassigned, sub);
      if (child === unassigned.subcommands.list) {
        assertAllowedFlags(parsed, "project unassigned list", project, command, child);
        assertMaxPositional(parsed, 2, "project unassigned list");
        const bucket = stringFlag(parsed.flags, "bucket");
        const data = await callCanonical(settings, "unassigned.list", { bucket }, () =>
          unassignedList(reqSettings(), { bucket }),
        );
        printResult(data, asJson, (d) =>
          d.items.length === 0
            ? "Unassigned inbox is empty."
            : d.items
                .map((/** @type {any} */ i) => `[${i.bucket}] ${i.kind} ${i.id} (${i.reason}) -> ${i.stored_path}`)
                .join("\n"),
        );
        return 0;
      }
      if (child === unassigned.subcommands.assign) {
        assertAllowedFlags(parsed, "project unassigned assign", project, command, child);
        assertMaxPositional(parsed, 3, "project unassigned assign");
        const id = parsed.positional[2];
        if (!id) throw errorFromKey("missing_argument", { name: "id" }, 2);
        const projectFlags = parsed.multi.project ?? [];
        if (projectFlags.length > 1) {
          throw errorFromKey("invalid_argument", { name: "--project", detail: "may only be passed once" }, 2);
        }
        const targetProject = projectFlags[0] ?? "";
        if (!targetProject) throw errorFromKey("missing_argument", { name: "--project" }, 2);
        const params = {
          id,
          project: targetProject,
          vault,
          bucket: stringFlag(parsed.flags, "bucket"),
          kind: stringFlag(parsed.flags, "kind"),
          producer: stringFlag(parsed.flags, "producer"),
        };
        const data = await callCanonical(settings, "unassigned.assign", { ...params, opId }, null);
        printResult(
          data,
          asJson,
          (d) => `Assigned ${d.kind} ${d.id} from ${d.fromBucket} to ${d.vault}/${d.project}: ${d.destPath}`,
        );
        return 0;
      }
      throw errorFromKey("unknown_command", { command: `unassigned ${sub ?? ""}`.trim() }, 2);
    }

    const charter = project.subcommands.charter;
    if (command === charter) {
      const sub = parsed.positional[1];
      const slug = parsed.positional[2];
      const child = findSubcommand(charter, sub);
      if (child !== charter.subcommands.set) {
        throw errorFromKey("unknown_command", { command: `charter ${sub ?? ""}`.trim() }, 2);
      }
      assertAllowedFlags(parsed, "project charter set", project, command, child);
      assertMaxPositional(parsed, 3, "project charter set");
      if (!slug) throw errorFromKey("missing_argument", { name: "slug" }, 2);

      const addKnowledgePointers = (parsed.multi["add-knowledge-pointer"] ?? []).map((raw) => {
        const sepIdx = raw.indexOf("|");
        if (sepIdx >= 0) return { path: raw.slice(0, sepIdx).trim(), why: raw.slice(sepIdx + 1).trim() };
        return { path: raw.trim(), why: "" };
      });
      const patch = {
        vault,
        key: stringFlag(parsed.flags, "key"),
        forceKey: Boolean(parsed.flags["force-key"]),
        projectId: stringFlag(parsed.flags, "project-id"),
        generateProjectId: Boolean(parsed.flags["generate-project-id"]),
        forceProjectId: Boolean(parsed.flags["force-project-id"]),
        status: stringFlag(parsed.flags, "status"),
        owner: stringFlag(parsed.flags, "owner"),
        purpose: stringFlag(parsed.flags, "purpose"),
        repo: stringFlag(parsed.flags, "repo"),
        codePath: stringFlag(parsed.flags, "code-path"),
        addKnowledgePointers,
        removeKnowledgePointers: parsed.multi["remove-knowledge-pointer"] ?? [],
        addRelated: parsed.multi["add-related"] ?? [],
        removeRelated: parsed.multi["remove-related"] ?? [],
        addAliases: parsed.multi["add-alias"] ?? [],
        removeAliases: parsed.multi["remove-alias"] ?? [],
        // Sent only when passed, so a retry of a request made before these options existed keeps its digest.
        ...(parsed.multi["add-repo"] ? { addRepos: parsed.multi["add-repo"] } : {}),
        ...(parsed.multi["remove-repo"] ? { removeRepos: parsed.multi["remove-repo"] } : {}),
      };
      const data = await callCanonical(settings, "charter.set", { slug, patch, opId }, null);
      printResult(
        data,
        asJson,
        (d) => `Updated charter ${d.vault}/${d.slug} (key=${d.key ?? "-"}, project_id=${d.projectId ?? "-"})`,
      );
      return 0;
    }

    const ticket = project.subcommands.ticket;
    if (command === ticket) {
      const sub = parsed.positional[1];
      const child = findSubcommand(ticket, sub);
      if (child === ticket.subcommands.new) {
        assertAllowedFlags(parsed, "project ticket new", project, command, child);
        assertMaxPositional(parsed, 3, "project ticket new");
        const slug = parsed.positional[2];
        if (!slug) throw errorFromKey("missing_argument", { name: "slug" }, 2);
        const bodyFile = stringFlag(parsed.flags, "body-file");
        const body = bodyFile ? readFileSync(bodyFile, "utf8") : stringFlag(parsed.flags, "body");
        const params = {
          slug,
          vault,
          title: stringFlag(parsed.flags, "title") ?? "",
          kind: stringFlag(parsed.flags, "kind") ?? "build",
          body,
          owner: stringFlag(parsed.flags, "owner"),
          priority: stringFlag(parsed.flags, "priority"),
          blockedBy: parsed.multi["blocked-by"] ?? [],
          relatedDecisions: parsed.multi["related-decision"] ?? [],
          opId: opId ?? newOpId(),
        };
        const data = await callCanonical(settings, "ticket.new", params, null);
        printResult(data, asJson, (d) => `Created ticket ${d.id} at ${d.path}`);
        return 0;
      }
      if (child === ticket.subcommands.list) {
        assertAllowedFlags(parsed, "project ticket list", project, command, child);
        assertMaxPositional(parsed, 3, "project ticket list");
        const slug = parsed.positional[2] ?? null;
        const params = {
          slug,
          vault,
          status: stringFlag(parsed.flags, "status"),
          includeArchived: Boolean(parsed.flags.archived),
        };
        const data = await callCanonical(settings, "ticket.list", params, () => {
          assertVaultFilter(reqSettings(), vault);
          return ticketList(reqSettings(), slug, params);
        });
        printResult(data, asJson, (rows) =>
          rows.length === 0
            ? "No tickets found."
            : rows
                .map((/** @type {any} */ t) => `${t.id}  [${t.status}]  ${t.vault}/${t.project}  ${t.title ?? ""}`)
                .join("\n"),
        );
        return 0;
      }
      if (child === ticket.subcommands.claim) {
        assertAllowedFlags(parsed, "project ticket claim", project, command, child);
        assertMaxPositional(parsed, 3, "project ticket claim");
        const ticketId = parsed.positional[2];
        if (!ticketId) throw errorFromKey("missing_argument", { name: "ticketId" }, 2);
        const params = {
          ticketId,
          owner: stringFlag(parsed.flags, "owner"),
          status: stringFlag(parsed.flags, "status") ?? "in-progress",
          force: Boolean(parsed.flags.force),
          opId,
        };
        const data = await callCanonical(settings, "ticket.claim", params, null);
        printResult(data, asJson, (d) => `Claimed ${d.id} (${d.status})`);
        if (!LIVE_CLAIM_STATUSES.has(data.status))
          warn(`${msg("warnings", "claim_not_held", { id: data.id, status: data.status })}\n`);
        return 0;
      }
      if (child === ticket.subcommands.close) {
        assertAllowedFlags(parsed, "project ticket close", project, command, child);
        assertMaxPositional(parsed, 3, "project ticket close");
        const ticketId = parsed.positional[2];
        if (!ticketId) throw errorFromKey("missing_argument", { name: "ticketId" }, 2);
        const params = {
          ticketId,
          status: stringFlag(parsed.flags, "status") ?? "done",
          resolution: stringFlag(parsed.flags, "resolution"),
          moveToDone: parsed.flags["no-move"] ? false : null,
          ...(parsed.flags.force ? { force: true } : {}),
          opId: stringFlag(parsed.flags, "op-id"),
        };
        const data = await callCanonical(settings, "ticket.close", params, null);
        printResult(data, asJson, (d) => `Closed ${d.id} (${d.status}) -> ${d.path}`);
        return 0;
      }
      throw errorFromKey("unknown_command", { command: `ticket ${sub ?? ""}`.trim() }, 2);
    }

    const decision = project.subcommands.decision;
    if (command === decision) {
      const sub = parsed.positional[1];
      const child = findSubcommand(decision, sub);
      if (child === decision.subcommands.search || child === decision.subcommands.list) {
        const search = child === decision.subcommands.search;
        const label = search ? "project decision search" : "project decision list";
        assertAllowedFlags(parsed, label, project, command, child);
        assertMaxPositional(parsed, search ? 3 : 2, label);
        const scope = {
          vault,
          projects: parsed.multi.project ?? null,
          includeArchived: Boolean(parsed.flags.archived),
          since: stringFlag(parsed.flags, "since"),
          until: stringFlag(parsed.flags, "until"),
          work: stringFlag(parsed.flags, "work"),
          limit: stringFlag(parsed.flags, "limit"),
        };
        if (search) {
          const params = {
            ...scope,
            sort: stringFlag(parsed.flags, "sort"),
            ...(parsed.flags.keyword ? { semantic: false } : parsed.flags.semantic ? { semantic: true } : {}),
            ...(parsed.flags.deep ? { deep: true } : {}),
            // A relay knows itself which vaults its caller may read, and takes no such field.
            ...(settings !== null && vault === null ? { allVaults: true } : {}),
          };
          const controller = new AbortController();
          const cancel = () => controller.abort();
          process.once("SIGINT", cancel);
          /** @type {Awaited<ReturnType<typeof decisionSearch>>} */
          let data;
          try {
            const query = parsed.positional[2];
            if (query === undefined) throw errorFromKey("missing_argument", { name: "query" }, 2);
            data = await callCanonical(
              settings,
              "decision.search",
              { ...params, query },
              () => decisionSearch(reqSettings(), query, { ...params, signal: controller.signal }),
              { signal: controller.signal },
            );
          } catch (caught) {
            const error =
              controller.signal.aborted && caught instanceof ProjectsError && caught.exitCode !== 2
                ? errorFromKey("cancelled")
                : caught;
            if (!asJson || !(error instanceof ProjectsError) || (!params.semantic && !params.deep)) throw error;
            data = {
              ...emptyDecisionSearchResult(vault ?? settings?.defaultVault ?? "default", params),
              state: error.code === "cancelled" ? "cancelled" : "error",
              errors: [{ code: error.code, message: error.message, exitCode: error.exitCode }],
            };
          } finally {
            process.off("SIGINT", cancel);
          }
          // An older host or a relay may send no `errors`.
          const unanswered = (data.errors ?? []).find(({ code }) => code === "passage_search_failed");
          if (unanswered) warn(`${unanswered.message}\n`);
          if (data.state === "partial") {
            warnDecisionScan(data);
            warnPassageGaps(data.coverage.passageSearch);
            if (data.coverage.keywordFallback) {
              warn(`${msg("warnings", "decision_classifier_unavailable")}\n`);
            } else if (data.coverage.batchesFailed > 0 || data.coverage.skippedTooLarge > 0) {
              warn(`${msg("warnings", "decision_partial_classifier")}\n`);
            }
          }
          if (data.state === "complete" || data.state === "partial") {
            printResult(data, asJson, formatDecisionSearch);
            return 0;
          }
          const code = data.state === "error" ? data.errors.reduce((max, item) => Math.max(max, item.exitCode), 1) : 1;
          if (asJson) {
            printResult(data, true);
          } else {
            for (const issue of data.errors) {
              if (issue === unanswered) continue;
              const primary = data.state === "error" ? issue.exitCode === code : issue.code === data.state;
              if (primary) warn(`${issue.message}\n`);
            }
            // An older host sends no replaced ones.
            const more = data.supplementalLexical.length + (data.replaced?.length ?? 0) + (data.replacedLeftOut ?? 0);
            if (more > 0) printResult(data, false, formatDecisionSearch);
          }
          return code;
        } else {
          const data = await callCanonical(settings, "decision.list", scope, () => decisionList(reqSettings(), scope));
          warnDecisionScan(data);
          printResult(data, asJson, (d) =>
            d.items.length === 0 ? msg("notices", "no_decisions_found") : d.items.map(formatDecisionItem).join("\n\n"),
          );
        }
        return 0;
      }
      if (child === decision.subcommands.review) {
        const { review } = decision.subcommands;
        const action = parsed.positional[2];
        const chosen = findSubcommand(review, action);
        const label = `project decision review ${action ?? ""}`.trim();
        if (!chosen) throw errorFromKey("unknown_command", { command: label.replace("project ", "") }, 2);
        assertAllowedFlags(parsed, label, project, command, review, chosen);
        const { confirm, decline, undo } = review.subcommands;
        if (chosen === confirm || chosen === decline || chosen === undo) {
          const params = {
            ids: parsed.positional.slice(3),
            vault,
            ...(chosen === confirm
              ? { as: stringFlag(parsed.flags, "as"), falls: stringFlag(parsed.flags, "falls") }
              : {}),
            reason: stringFlag(parsed.flags, "reason"),
            opId,
          };
          const data = await callCanonical(settings, `decision.review_${action}`, params, null);
          printResult(data, asJson, ({ results }) =>
            results
              .map((/** @type {any} */ { id, ok, status, message }) =>
                ok ? msg("notices", "decision_review_done", { id, status }) : message,
              )
              .join("\n"),
          );
          return data.results.every((/** @type {any} */ { ok }) => ok) ? 0 : 1;
        }
        if (chosen === review.subcommands.report) {
          assertMaxPositional(parsed, 4, label);
          const id = parsed.positional[3] ?? null;
          if (id === "list") {
            const data = await callCanonical(settings, "decision.review_report", { list: true }, () =>
              listReports(reqSettings()),
            );
            printResult(data, asJson, formatReports);
            return 0;
          }
          const data = await callCanonical(settings, "decision.review_report", { id }, () =>
            showReport(reqSettings(), id),
          );
          for (const name of data.vaults) warnDecisionScan({ vault: name, coverage: scanErrorsOf(data, name) });
          printResult(data, asJson, (one) => formatReport(one, decidedVaults(reqSettings(), null)));
          return 0;
        }
        assertMaxPositional(parsed, 3, label);
        if (chosen === review.subcommands.list && parsed.flags.done) {
          const data = await callCanonical(settings, "decision.review_list", { vault, done: true }, () =>
            listDecided(reqSettings(), { vault }),
          );
          for (const name of data.vaults) warnDecisionScan({ vault: name, coverage: scanErrorsOf(data, name) });
          printResult(data, asJson, formatDecided);
          return 0;
        }
        if (chosen === review.subcommands.list) {
          const data = await callCanonical(settings, "decision.review_list", { vault }, () =>
            listDecisionReview(reqSettings(), { vault }),
          );
          for (const name of data.vaults) warnDecisionScan({ vault: name, coverage: scanErrorsOf(data, name) });
          printResult(data, asJson, formatDecisionReview);
          return 0;
        }
        const own = reqSettings();
        if (own.transport.mode === "ssh") throw errorFromKey("decision_review_elsewhere", {}, 2);
        const reportDay = stringFlag(parsed.flags, "report-day");
        const dryRun = Boolean(parsed.flags["dry-run"]);
        // A dry run changes nothing, so it makes no report either.
        const wantsReport =
          !dryRun && (Boolean(parsed.flags.report) || (reportDay !== null && isReportDue(own, reportDay)));
        const controller = new AbortController();
        const cancel = () => controller.abort();
        process.once("SIGINT", cancel);
        const scope = { vault, projects: parsed.multi.project ?? null, since: stringFlag(parsed.flags, "since") };
        try {
          let data;
          try {
            data = await reviewDecisions(own, {
              ...scope,
              dryRun,
              signal: controller.signal,
            });
          } catch (error) {
            // The person still gets what was found, and how much is left.
            if (wantsReport && !controller.signal.aborted) {
              const { left } = await reviewDecisions(own, { ...scope, dryRun: true });
              const id = await makeReport(own, { notLookedAt: left, vault });
              if (id) warn(`${msg("notices", "decision_report_made", { id })}\n`);
            }
            throw error;
          }
          const report = wantsReport ? await makeReport(own, { notLookedAt: data.left, vault }) : null;
          for (const name of data.vaults) warnDecisionScan({ vault: name, coverage: scanErrorsOf(data, name) });
          if (data.onlyLinks) warn(`${msg("warnings", "decision_review_only_links")}\n`);
          if (data.gaps > 0) warn(`${msg("warnings", "decision_review_gaps", { count: data.gaps })}\n`);
          for (const { title, path, judge } of data.unread) {
            warn(`${msg("warnings", "decision_review_unread", { title, path, judge })}\n`);
          }
          const made = report
            ? msg("notices", "decision_report_made", { id: report })
            : msg("notices", "decision_report_nothing_new");
          printResult(wantsReport ? { ...data, report } : data, asJson, (run) =>
            [msg("notices", "decision_review_run", run), ...(wantsReport ? [made] : [])].join("\n"),
          );
          return data.unread.length > 0 ? 1 : 0;
        } catch (error) {
          throw controller.signal.aborted ? errorFromKey("decision_review_cancelled") : error;
        } finally {
          process.off("SIGINT", cancel);
        }
      }
      if (child === decision.subcommands.show) {
        assertAllowedFlags(parsed, "project decision show", project, command, child);
        assertMaxPositional(parsed, 3, "project decision show");
        const id = parsed.positional[2];
        if (!id) throw errorFromKey("missing_argument", { name: "decision-id-or-key" }, 2);
        const raw = Boolean(parsed.flags.raw);
        const params = { id, vault, raw };
        const data = await callCanonical(settings, "decision.show", params, () =>
          decisionShow(reqSettings(), id, { vault, raw }),
        );
        if (raw && !asJson) {
          if (typeof data.rawBase64 === "string") {
            process.stdout.write(Buffer.from(data.rawBase64, "base64"));
          } else {
            process.stdout.write(String(data.rawMarkdown ?? ""));
          }
          return 0;
        }
        printResult(data, asJson, (d) => {
          const lines = [
            `${d.title}`,
            `ID: ${d.decisionId ?? "-"}  Key: ${d.recordKey}`,
            `Vault: ${d.vault}  Project: ${d.project}${d.archived ? " [ARCHIVED]" : ""}  Date: ${d.date ?? "undated"}`,
            `Path: ${d.path}`,
          ];
          if (d.movedFrom) lines.push(`Moved from: ${d.movedFrom}`);
          if (d.amends?.length) lines.push(`Amends: ${d.amends.join(", ")}`);
          if (d.amendedBy?.length) {
            lines.push(
              `Amended by: ${d.amendedBy.map((/** @type {any} */ a) => `${a.decisionId ?? a.recordKey} (${a.date ?? "undated"})`).join(", ")}`,
            );
          }
          lines.push(...formatChanges(d));
          if (d.citedByNewer?.length) {
            lines.push(
              `Cited by newer: ${d.citedByNewer.map((/** @type {any} */ c) => `${c.decisionId ?? c.recordKey} (${c.date ?? "undated"})`).join(", ")}`,
            );
          }
          if (d.questionText) lines.push("", "Question:", d.questionText);
          lines.push("", "Owner's words:", d.ownerWords ?? "(no verbatim owner section)");
          if (d.ownerNote) lines.push("", `Note: ${d.ownerNote}`);
          if (d.interpretations?.length) {
            lines.push("", "Interpretations:", d.interpretations.join("\n\n"));
          }
          if (d.unstructuredBody) lines.push("", "Unstructured body:", d.unstructuredBody);
          return lines.join("\n");
        });
        return 0;
      }
      throw errorFromKey("unknown_command", { command: `decision ${sub ?? ""}`.trim() }, 2);
    }

    if (command === project.subcommands["extract-run"]) {
      assertAllowedFlags(parsed, "project extract-run", project, command);
      assertMaxPositional(parsed, 2, "project extract-run");
      const filedDir = parsed.positional[1];
      const toDir = stringFlag(parsed.flags, "to");
      if (!filedDir) throw errorFromKey("missing_argument", { name: "filed-run-dir" }, 2);
      if (!toDir) throw errorFromKey("missing_argument", { name: "--to" }, 2);
      const data = extractFiledRun(filedDir, toDir, { force: Boolean(parsed.flags.force) });
      printResult(
        data,
        asJson,
        (d) =>
          `Extracted ${d.producer}/${d.id} to ${d.extractedTo} (files=${d.files}, dirs=${d.dirs}, symlinks=${d.symlinks})`,
      );
      return 0;
    }

    if (command === project.subcommands["rebuild-run-index"]) {
      assertAllowedFlags(parsed, "project rebuild-run-index", project, command);
      assertMaxPositional(parsed, 2, "project rebuild-run-index");
      const slug = parsed.positional[1];
      if (!slug) throw errorFromKey("missing_argument", { name: "slug" }, 2);
      const data = await callCanonical(settings, "run.rebuild_index", { slug, vault, opId }, null);
      printResult(data, asJson, (d) =>
        [
          `Rebuilt ${d.indexPath} (${d.count} runs)`,
          ...d.skipped.map((/** @type {string} */ detail) => msg("notices", "run_index_skipped", { detail })),
        ].join("\n"),
      );
      return 0;
    }

    if (command === project.subcommands["recover-ops"]) {
      assertAllowedFlags(parsed, "project recover-ops", project, command);
      assertMaxPositional(parsed, 1, "project recover-ops");
      const data = await callCanonical(settings, "ops.recover", { opId }, null);
      printResult(data, asJson, (d) =>
        [
          `Recovered ${d.recovered.length} op(s), failed ${d.failed.length}`,
          ...d.recovered.flatMap((/** @type {{ notices?: string[] }} */ { notices }) => notices ?? []),
        ].join("\n"),
      );
      return data.failed.length === 0 ? 0 : 1;
    }

    if (command === project.subcommands["recover-runs"]) {
      assertAllowedFlags(parsed, "project recover-runs", project, command);
      assertMaxPositional(parsed, 1, "project recover-runs");
      const localSettings = reqSettings();
      const data = await recoverRunsOrigin(localSettings, runTransport(localSettings));
      printResult(
        data,
        asJson,
        (d) => `Recovered ${d.recovered.length} run(s), skipped ${d.skipped.length}, failed ${d.failed.length}`,
      );
      return data.failed.length === 0 ? 0 : 1;
    }

    if (command === project.subcommands["reconcile-decisions"]) {
      assertAllowedFlags(parsed, "project reconcile-decisions", project, command);
      assertMaxPositional(parsed, 1, "project reconcile-decisions");
      const localSettings = reqSettings();
      const sourceDir = stringFlag(parsed.flags, "source-dir");
      if (!sourceDir) throw errorFromKey("missing_argument", { name: "--source-dir" }, 2);
      const dryRun = Boolean(parsed.flags["dry-run"]);
      const apply = Boolean(parsed.flags.apply);
      const deleteSource = Boolean(parsed.flags["delete-source"]);
      if (dryRun === apply) {
        throw errorFromKey("invalid_argument", { name: "mode", detail: "pass exactly one of --dry-run or --apply" }, 2);
      }
      if (deleteSource && !apply) {
        throw errorFromKey("invalid_argument", { name: "--delete-source", detail: "requires --apply" }, 2);
      }
      const originCwd = stringFlag(parsed.flags, "origin-cwd");
      const fileFn =
        localSettings.transport.mode === "ssh"
          ? (/** @type {any} */ p) => callSshRpc(localSettings, "decision.file", p)
          : (/** @type {any} */ p) => fileDecisionCanonical(localSettings, p);
      const previewFn =
        localSettings.transport.mode === "ssh"
          ? (/** @type {any} */ p) => callSshRpc(localSettings, "decision.preview", p)
          : undefined;
      const data = await reconcileDecisions(localSettings, {
        sourceDir,
        dryRun,
        deleteSource,
        originCwd,
        fileFn,
        previewFn,
      });
      printResult(data, asJson);
      return data.conflicts.length === 0 ? 0 : 1;
    }

    if (command === project.subcommands["reconcile-runs"]) {
      assertAllowedFlags(parsed, "project reconcile-runs", project, command);
      assertMaxPositional(parsed, 1, "project reconcile-runs");
      const localSettings = reqSettings();
      const sourceDir = stringFlag(parsed.flags, "source-dir");
      if (!sourceDir) throw errorFromKey("missing_argument", { name: "--source-dir" }, 2);
      const dryRun = Boolean(parsed.flags["dry-run"]);
      const apply = Boolean(parsed.flags.apply);
      const deleteSource = Boolean(parsed.flags["delete-source"]);
      if (dryRun === apply) {
        throw errorFromKey("invalid_argument", { name: "mode", detail: "pass exactly one of --dry-run or --apply" }, 2);
      }
      if (deleteSource && !apply) {
        throw errorFromKey("invalid_argument", { name: "--delete-source", detail: "requires --apply" }, 2);
      }
      const originCwd = stringFlag(parsed.flags, "origin-cwd");
      const runProjectFlags = parsed.multi.project ?? [];
      if (runProjectFlags.length > 1) {
        throw errorFromKey("invalid_argument", { name: "--project", detail: "may only be passed once" }, 2);
      }
      const explicitProject = runProjectFlags[0] ?? null;
      const { commitFn, verifyFn } = runTransport(localSettings);
      const previewFn =
        localSettings.transport.mode === "ssh"
          ? (/** @type {any} */ req) => callSshRpc(localSettings, "run.preview", req)
          : undefined;
      const lookupOpFn =
        localSettings.transport.mode === "ssh"
          ? (/** @type {string} */ opId) => callSshRpc(localSettings, "op.status", { opId })
          : undefined;
      const data = await reconcileRuns(localSettings, {
        sourceDir,
        dryRun,
        deleteSource,
        originCwd,
        explicitProject,
        explicitVault: vault,
        commitFn,
        verifyFn,
        previewFn,
        lookupOpFn,
      });
      printResult(data, asJson);
      return data.failed.length === 0 ? 0 : 1;
    }

    throw errorFromKey("unknown_command", { command: cmd }, 2);
  } catch (err) {
    return handleCliError(err, warn);
  }
}

/**
 * Entry point for `bin/project-record`.
 * @param {string[]} argv
 */
export async function mainProjectRecord(argv) {
  endQuietlyOnClosedPipe();
  try {
    const parsed = parseArgs(argv, {
      boolFlags: new Set(["help", "json"]),
      knownFlags: knownFlags("project-record"),
    });
    const cmd = parsed.positional[0];
    if (!cmd || parsed.flags.help) {
      say(msg("notices", "help_project_record", { routingGuidance: msg("notices", "routing_guidance") }));
      return 0;
    }

    const asJson = Boolean(parsed.flags.json);
    const relayMode = resolveRelayMode();
    const configPath = stringFlag(parsed.flags, "config") ?? undefined;
    const stateDir = stringFlag(parsed.flags, "state-dir") ?? undefined;
    const opId = stringFlag(parsed.flags, "op-id") ?? newOpId();

    const record = CLI_CAPABILITIES["project-record"];
    const command = findSubcommand(record, cmd);
    if (relayMode === "search-broker") {
      if (!command) throw errorFromKey("unknown_command", { command: cmd }, 2);
      if (command === record.subcommands.resolve) {
        throw errorFromKey("relay_denied", {}, 2);
      }
    }
    const settings = relayMode === "search-broker" ? null : loadSettings({ configPath, stateDir });
    const reqSettings = () => {
      if (!settings) throw errorFromKey("relay_denied", {}, 2);
      return settings;
    };
    if (command === record.subcommands.error || command === record.subcommands.carry) {
      const kind = command === record.subcommands.error ? "error" : "carry";
      assertAllowedFlags(parsed, `project-record ${cmd}`, record, command);
      assertMaxPositional(parsed, 1, `project-record ${cmd}`);
      const params = {
        title: stringFlag(parsed.flags, "title") ?? "",
        body: stringFlag(parsed.flags, "body"),
        project: stringFlag(parsed.flags, "project"),
        source: stringFlag(parsed.flags, "source"),
        severity: stringFlag(parsed.flags, "severity"),
        evidence: stringFlag(parsed.flags, "evidence"),
        id: stringFlag(parsed.flags, "id"),
        ...(kind === "carry" && parsed.flags["dedup-key"] !== undefined
          ? { dedupKey: stringFlag(parsed.flags, "dedup-key") ?? "" }
          : {}),
        opId,
      };
      const op = kind === "error" ? "record.error" : "record.carry";
      const data = await callCanonical(settings, op, params, null);
      printResult(data, asJson, (d) => `Logged ${d.kind} ${d.id} at ${d.path}`);
      return 0;
    }

    if (command === record.subcommands.resolve) {
      assertAllowedFlags(parsed, "project-record resolve", record, command);
      assertMaxPositional(parsed, 2, "project-record resolve");
      const id = parsed.positional[1];
      if (!id) throw errorFromKey("missing_argument", { name: "id" }, 2);
      const params = {
        id,
        status: stringFlag(parsed.flags, "status"),
        resolution: stringFlag(parsed.flags, "resolution"),
        evidence: stringFlag(parsed.flags, "evidence"),
        opId,
      };
      const data = await callCanonical(settings, "record.resolve", params, null);
      printResult(data, asJson, (d) => `Resolved ${d.id} (${d.status})`);
      return 0;
    }

    if (command === record.subcommands.list) {
      assertAllowedFlags(parsed, "project-record list", record, command);
      assertMaxPositional(parsed, 1, "project-record list");
      let kind = /** @type {"error" | "carry" | null} */ (null);
      if (parsed.flags.kind !== undefined) {
        if (parsed.flags.kind !== "error" && parsed.flags.kind !== "carry") {
          throw errorFromKey("invalid_argument", { name: "--kind", detail: "must be error or carry" }, 2);
        }
        kind = parsed.flags.kind;
      }
      const params = {
        kind,
        status: stringFlag(parsed.flags, "status"),
        project: stringFlag(parsed.flags, "project"),
      };
      const data = await callCanonical(settings, "record.list", params, () => recordList(reqSettings(), params));
      printResult(data, asJson, (rows) =>
        rows.length === 0
          ? "No operational records found."
          : rows.map((/** @type {any} */ r) => `${r.id}  [${r.kind}:${r.status}]  ${r.title}`).join("\n"),
      );
      return 0;
    }

    throw errorFromKey("unknown_command", { command: cmd }, 2);
  } catch (err) {
    return handleCliError(err, warn);
  }
}

/**
 * Runs a filing callback that reads one JSON request from stdin and prints exactly ONE receipt JSON line on stdout.
 * @template {{ id: string }} Envelope
 * @param {{
 *   op: string,
 *   invalidJson: (detail: string) => Error,
 *   validate: (raw: unknown) => Envelope,
 *   request: (envelope: Envelope, settings: import("./settings.mjs").ResolvedSettings) => Record<string, unknown>,
 *   unassigned: (envelope: Envelope, params: { bucket: string, reason: string, location: string }) => string,
 *   notice?: boolean,
 * }} callback `notice` also puts the inbox warning into the receipt, for a producer that reads stderr only after a failure.
 */
async function runFilingCallback(callback) {
  try {
    if (resolveRelayMode() === "search-broker") {
      throw errorFromKey("relay_denied", {}, 2);
    }
    const rawStdin = readFileSync(0, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(rawStdin);
    } catch (err) {
      throw callback.invalidJson(`invalid stdin JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const envelope = callback.validate(parsed);
    const settings = loadSettings();
    const req = callback.request(envelope, settings);
    const res = await callCanonical(settings, callback.op, req, null);
    const { schema, id, location, bytes, sha256 } = res.receipt;
    let warning = null;
    if (res.bucketType === "unassigned") {
      warning = callback.unassigned(envelope, {
        bucket: res.unassignedBucket ?? "unknown",
        reason: res.reason,
        location,
      });
      process.stderr.write(`${warning}\n`);
    }
    // Print strictly the 5 receipt fields, and the notice where there is one, as one JSON object on one line.
    const notice = callback.notice && warning !== null ? { notice: warning } : {};
    process.stdout.write(`${JSON.stringify({ schema, id, location, bytes, sha256, ...notice })}\n`);
    return 0;
  } catch (err) {
    return handleCliError(err);
  }
}

/**
 * Entry point for `bin/project-file-decision` (internal pi-decisions.filing.v1 callback).
 */
export function mainProjectFileDecision() {
  return runFilingCallback({
    op: "decision.file",
    invalidJson: (detail) => errorFromKey("decision_invalid_envelope", { detail }, 2),
    validate: validateDecisionEnvelope,
    request: (envelope, settings) => {
      const attestedCwd = resolveWithExistingRealpath(process.cwd());
      const attestedCwdGitRoot = resolveGitCommonRoot(attestedCwd);
      const route =
        envelope.op === "write"
          ? sessionProjectRoute({
              explicitProject: envelope.front.project,
              explicitVault: envelope.front.vault,
              attestedCwd,
              // The caller runs this command in its session's folder, so the project the session opened beats that folder's.
              attestedSession: attestedCwd,
              sessionProject: readSessionProject(settings.stateDir, process.env.PI_SESSION_ID),
              settings,
            })
          : null;
      // The producer's frontmatter and hash must agree, so the opened project travels as map entries for this request.
      // The longest match wins and a worktree also matches by its main clone, so both paths need one.
      const routed = route
        ? [...new Set([attestedCwd, attestedCwdGitRoot])]
            .filter((path) => path !== null)
            .map((path) => ({ path, project: route.explicitProject, vault: route.explicitVault }))
        : [];
      return {
        envelope,
        attestedCwd,
        attestedCwdGitRoot,
        originFolderMap: [...routed, ...settings.folderMap],
      };
    },
    unassigned: ({ id }, params) => msg("warnings", "decision_unassigned", { id, ...params }),
    notice: true,
  });
}

/**
 * Entry point for `bin/project-file-review` (internal projects.review-filing.v1 callback).
 */
export function mainProjectFileReview() {
  return runFilingCallback({
    op: "review.file",
    invalidJson: (detail) => errorFromKey("review_invalid_envelope", { detail }, 2),
    validate: validateReviewEnvelope,
    request: (envelope) => ({ envelope, attestedCwd: resolveWithExistingRealpath(process.cwd()) }),
    unassigned: ({ producer, id }, params) => msg("warnings", "review_unassigned", { producer, id, ...params }),
  });
}

/**
 * Entry point for `bin/project-file-run` (internal delegated-run.v1 callback).
 * Accepts strictly one positional absolute run folder argument.
 * @param {string[]} argv
 */
export async function mainProjectFileRun(argv) {
  try {
    if (resolveRelayMode() === "search-broker") {
      throw errorFromKey("relay_denied", {}, 2);
    }
    if (argv.length !== 1) {
      throw errorFromKey(
        "run_invalid_invocation",
        { detail: `expected exactly one positional run folder argument, got ${argv.length}` },
        2,
      );
    }
    const runArg = argv[0] ?? "";
    if (!runArg || runArg.startsWith("-") || !isAbsolute(runArg)) {
      throw errorFromKey("run_invalid_invocation", { detail: `argument must be an absolute path: ${runArg}` }, 2);
    }
    const settings = loadSettings();
    const { commitFn, verifyFn } = runTransport(settings);

    const res = await fileRunOrigin(settings, {
      runFolder: resolve(runArg),
      mode: "callback",
      env: process.env,
      commitFn,
      verifyFn,
    });
    if (res.bucketType === "unassigned") {
      process.stderr.write(
        `${msg("warnings", "run_unassigned", { producer: res.producer, id: res.id, bucket: res.unassignedBucket ?? "unknown", reason: res.reason ?? "unassigned", location: res.destDir ?? "" })}\n`,
      );
    }
    return 0;
  } catch (err) {
    return handleCliError(err);
  }
}

/**
 * Entry point for `bin/project-rpc` (internal canonical-host SSH transport endpoint).
 * Supports `--config PATH` and `--state-dir PATH` for isolated canary testing.
 * @param {string[]} argv
 */
export async function mainProjectRpc(argv) {
  try {
    if (resolveRelayMode() === "search-broker") {
      throw errorFromKey("relay_denied", {}, 2);
    }
    const parsed = parseArgs(argv, { boolFlags: new Set(["help"]), knownFlags: knownFlags("project-rpc") });
    assertAllowedFlags(parsed, "project-rpc", CLI_CAPABILITIES["project-rpc"]);
    assertMaxPositional(parsed, 0, "project-rpc");
    if (parsed.flags.help) {
      process.stdout.write(msg("notices", "help_project_rpc"));
      return 0;
    }
    const configPath = stringFlag(parsed.flags, "config") ?? undefined;
    const stateDir = stringFlag(parsed.flags, "state-dir") ?? undefined;
    const settings = loadSettings({ configPath, stateDir });
    await runRpcServer(settings, process.stdin, process.stdout);
    return 0;
  } catch (err) {
    return handleCliError(err);
  }
}
