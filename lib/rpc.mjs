// Canonical-host SSH RPC endpoint (project-rpc) and non-interactive SSH client.
// Enforces a strict operation allowlist and two-phase commit-ack NDJSON framing for run.file.
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { assertVaultFilter } from "./charter.mjs";
import { decisionList, decisionShow } from "./decision-query.mjs";
import { listReports, showReport } from "./decision-report.mjs";
import { decideReview, listDecided, listDecisionReview } from "./decision-review.mjs";
import { decisionSearch } from "./decision-search.mjs";
import { fileDecisionCanonical, previewDecisionRouteCanonical } from "./decisions.mjs";
import { assertPathInside, newOpId, payloadDigest } from "./io.mjs";
import { errorFromKey, ProjectsError } from "./messages.mjs";
import { projectMove } from "./move.mjs";
import { lookupOpId, readOpIntent, recoverOps, validateMutationOpId, validateOpId } from "./ops.mjs";
import { findProgram } from "./programs.mjs";
import { recordCreate, recordList, recordResolve } from "./records.mjs";
import { projectRename } from "./rename.mjs";
import { fileReviewCanonical } from "./reviews.mjs";
import { validateRunManifest } from "./run-verify.mjs";
import {
  closeRunStage,
  completeRunStage,
  openRunStage,
  previewRunRouteCanonical,
  publishStagedRun,
  rebuildProjectRunIndex,
  runFilePayloadDigest,
  runFilingRequest,
  verifyRunCanonical,
} from "./runs.mjs";
import {
  charterSet,
  projectArchive,
  projectCheck,
  projectList,
  projectNew,
  projectOpen,
  projectPath,
  projectPathForRepository,
  projectShow,
  ticketClaim,
  ticketClose,
  ticketList,
  ticketNew,
  unassignedList,
} from "./tickets.mjs";
import { unassignedAssign } from "./unassigned.mjs";

export const RPC_SCHEMA = "projects.rpc.v1";
const CHUNK_SIZE_BYTES = 256 * 1024;

export const ALLOWED_RPC_OPS = new Set([
  "ping",
  "op.status",
  "ops.recover",
  "project.list",
  "project.show",
  "project.open",
  "project.new",
  "project.path",
  "project.check",
  "project.archive",
  "project.rename",
  "project.move",
  "unassigned.list",
  "unassigned.assign",
  "charter.set",
  "ticket.new",
  "ticket.list",
  "ticket.claim",
  "ticket.close",
  "record.error",
  "record.carry",
  "record.resolve",
  "record.list",
  "decision.file",
  "decision.preview",
  "decision.search",
  "decision.list",
  "decision.show",
  "decision.review_list",
  "decision.review_report",
  "decision.review_confirm",
  "decision.review_decline",
  "decision.review_undo",
  "review.file",
  "run.file",
  "run.preview",
  "run.verify",
  "run.rebuild_index",
]);

export const JOURNALED_SINGLE_MUTATIONS = new Set([
  "ops.recover",
  "project.new",
  "project.archive",
  "project.rename",
  "project.move",
  "unassigned.assign",
  "charter.set",
  "ticket.new",
  "ticket.claim",
  "ticket.close",
  "record.error",
  "record.carry",
  "record.resolve",
  "decision.file",
  "decision.review_confirm",
  "decision.review_decline",
  "decision.review_undo",
  "review.file",
  "run.rebuild_index",
]);

/**
 * Gives unary mutations the same request identity when dispatched locally or over SSH.
 * @param {string} op
 * @param {Record<string, unknown>} params
 */
export function identifyCanonicalRequest(op, params) {
  if (!JOURNALED_SINGLE_MUTATIONS.has(op)) return params;
  const { opId, payloadDigest: _digest, ...args } = params;
  // Omitted object values must hash identically before and after transport JSON serialization.
  const wireArgs = JSON.parse(JSON.stringify(args));
  return {
    ...wireArgs,
    opId: opId == null ? newOpId() : validateMutationOpId(opId),
    payloadDigest: payloadDigest({ op, params: wireArgs }),
  };
}

/**
 * Serializes an error into an RPC error response envelope.
 * @param {unknown} err
 */
function serializeRpcError(err) {
  if (err instanceof ProjectsError) {
    return { ok: false, code: err.code, exitCode: err.exitCode, error: err.message };
  }
  return {
    ok: false,
    code: "internal_error",
    exitCode: 1,
    error: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Dispatches a single non-streaming RPC request against canonical local settings.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} op
 * @param {Record<string, unknown>} params
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function dispatchRpcOp(settings, op, params = {}, options = {}) {
  if (!ALLOWED_RPC_OPS.has(op)) {
    throw errorFromKey("rpc_disallowed_op", { op }, 2);
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw errorFromKey("invalid_argument", { name: "params", detail: "must be a JSON object" }, 2);
  }
  /** @type {{ opId: string, requestDigest: string } | undefined} */
  let identity;
  if (JOURNALED_SINGLE_MUTATIONS.has(op)) {
    const { opId, payloadDigest: supplied, ...args } = params;
    if (op === "ticket.close") {
      if (args.moveToDone !== undefined && args.moveToDone !== null && typeof args.moveToDone !== "boolean") {
        throw errorFromKey("invalid_argument", { name: "moveToDone", detail: "must be a boolean or null" }, 2);
      }
      if (args.force !== undefined && typeof args.force !== "boolean") {
        throw errorFromKey("invalid_argument", { name: "force", detail: "must be a boolean" }, 2);
      }
    }
    const requestDigest = payloadDigest({ op, params: args });
    if (supplied !== requestDigest) {
      throw errorFromKey("invalid_argument", { name: "payloadDigest", detail: "does not match the request" }, 2);
    }
    identity = { opId: validateMutationOpId(opId), requestDigest };
    lookupOpId(settings.stateDir, { opId: identity.opId, op, payloadDigest: requestDigest });
    params = args;
  }
  switch (op) {
    case "ping":
      return { ok: true, schema: RPC_SCHEMA, mode: settings.transport.mode, vaults: Object.keys(settings.vaults) };
    case "op.status": {
      const opId = validateOpId(params.opId);
      return readOpIntent(settings.stateDir, opId);
    }
    case "ops.recover": {
      const targetOpId = params.targetOpId == null ? undefined : validateOpId(params.targetOpId);
      return recoverOps(settings, { opId: targetOpId }, identity);
    }
    case "project.list":
      assertVaultFilter(settings, typeof params.vault === "string" ? params.vault : null);
      return projectList(settings, {
        vault: typeof params.vault === "string" ? params.vault : null,
        includeArchived: Boolean(params.includeArchived),
      });
    case "project.show":
      return projectShow(settings, String(params.slug ?? ""), {
        vault: typeof params.vault === "string" ? params.vault : null,
        includeArchived: params.includeArchived !== false,
      });
    case "project.open":
      return projectOpen(settings, String(params.slug ?? ""), {
        vault: typeof params.vault === "string" ? params.vault : null,
      });
    case "project.new":
      return projectNew(settings, /** @type {any} */ (params), identity);
    case "project.path": {
      const opts = {
        vault: typeof params.vault === "string" ? params.vault : null,
        artifactClass: typeof params.artifactClass === "string" ? params.artifactClass : null,
        name: typeof params.name === "string" ? params.name : null,
      };
      return typeof params.repo === "string"
        ? projectPathForRepository(settings, params.repo, opts)
        : projectPath(settings, String(params.slug ?? ""), opts);
    }
    case "project.check":
      assertVaultFilter(settings, typeof params.vault === "string" ? params.vault : null);
      return projectCheck(settings, { vault: typeof params.vault === "string" ? params.vault : null });
    case "project.archive":
      return projectArchive(settings, String(params.slug ?? ""), {
        vault: typeof params.vault === "string" ? params.vault : null,
        reason: typeof params.reason === "string" ? params.reason : null,
        ...identity,
      });
    case "project.rename":
      return projectRename(settings, String(params.slug ?? ""), String(params.newSlug ?? ""), {
        vault: typeof params.vault === "string" ? params.vault : null,
        key: typeof params.key === "string" ? params.key : null,
        ...identity,
      });
    case "project.move":
      if (params.dryRun !== undefined && typeof params.dryRun !== "boolean") {
        throw errorFromKey("invalid_argument", { name: "dryRun", detail: "must be a boolean" }, 2);
      }
      return projectMove(
        settings,
        {
          item: String(params.item ?? ""),
          to: String(params.to ?? ""),
          from: typeof params.from === "string" ? params.from : null,
          vault: typeof params.vault === "string" ? params.vault : null,
          dryRun: params.dryRun === true,
        },
        identity,
      );
    case "unassigned.list":
      return unassignedList(settings, { bucket: typeof params.bucket === "string" ? params.bucket : null });
    case "unassigned.assign":
      return unassignedAssign(
        settings,
        {
          id: String(params.id ?? ""),
          project: String(params.project ?? ""),
          vault: typeof params.vault === "string" ? params.vault : null,
          bucket: typeof params.bucket === "string" ? params.bucket : null,
          kind: typeof params.kind === "string" ? params.kind : null,
          producer: typeof params.producer === "string" ? params.producer : null,
        },
        identity,
      );
    case "charter.set":
      return charterSet(settings, String(params.slug ?? ""), /** @type {any} */ (params.patch ?? {}), identity);
    case "ticket.new":
      return ticketNew(settings, String(params.slug ?? ""), /** @type {any} */ ({ ...params, ...identity }));
    case "ticket.list":
      assertVaultFilter(settings, typeof params.vault === "string" ? params.vault : null);
      return ticketList(settings, typeof params.slug === "string" ? params.slug : null, {
        vault: typeof params.vault === "string" ? params.vault : null,
        status: typeof params.status === "string" ? params.status : null,
        includeArchived: Boolean(params.includeArchived),
      });
    case "ticket.claim":
      return ticketClaim(settings, String(params.ticketId ?? ""), {
        owner: typeof params.owner === "string" ? params.owner : null,
        status: typeof params.status === "string" ? params.status : null,
        force: Boolean(params.force),
        ...identity,
      });
    case "ticket.close":
      return ticketClose(settings, String(params.ticketId ?? ""), {
        status: typeof params.status === "string" ? params.status : null,
        resolution: typeof params.resolution === "string" ? params.resolution : null,
        moveToDone: typeof params.moveToDone === "boolean" ? params.moveToDone : null,
        force: params.force === true,
        ...identity,
      });
    case "record.error":
      return recordCreate(settings, "error", /** @type {any} */ ({ ...params, ...identity }));
    case "record.carry":
      return recordCreate(settings, "carry", /** @type {any} */ ({ ...params, ...identity }));
    case "record.resolve":
      return recordResolve(settings, String(params.id ?? ""), {
        status: typeof params.status === "string" ? params.status : null,
        resolution: typeof params.resolution === "string" ? params.resolution : null,
        evidence: typeof params.evidence === "string" ? params.evidence : null,
        ...identity,
      });
    case "record.list":
      return recordList(settings, {
        kind: params.kind === "error" || params.kind === "carry" ? params.kind : null,
        status: typeof params.status === "string" ? params.status : null,
        project: typeof params.project === "string" ? params.project : null,
      });
    case "decision.file":
      return fileDecisionCanonical(settings, /** @type {any} */ (params), identity);
    case "review.file":
      return fileReviewCanonical(settings, /** @type {any} */ (params), identity);
    case "decision.preview":
      return previewDecisionRouteCanonical(settings, /** @type {any} */ (params));
    case "decision.search":
    case "decision.list": {
      const optString = (/** @type {unknown} */ val, /** @type {string} */ name) => {
        if (val === undefined || val === null) return null;
        if (typeof val !== "string") {
          throw errorFromKey("invalid_argument", { name, detail: "must be a string or null" }, 2);
        }
        return val;
      };
      const optBool = (/** @type {unknown} */ val, /** @type {string} */ name) => {
        if (val === undefined || val === null) return false;
        if (typeof val !== "boolean") {
          throw errorFromKey("invalid_argument", { name, detail: "must be a boolean or null" }, 2);
        }
        return val;
      };
      const vault = optString(params.vault, "vault");
      if (vault !== null && !vault.trim()) {
        throw errorFromKey("invalid_argument", { name: "vault", detail: "must be a non-empty string" }, 2);
      }
      if (params.projects !== undefined && params.projects !== null) {
        if (!Array.isArray(params.projects) || params.projects.some((p) => typeof p !== "string" || !p.trim())) {
          throw errorFromKey(
            "invalid_argument",
            { name: "projects", detail: "must be an array of non-empty strings" },
            2,
          );
        }
      }
      if (
        params.limit !== undefined &&
        params.limit !== null &&
        typeof params.limit !== "number" &&
        typeof params.limit !== "string"
      ) {
        throw errorFromKey("invalid_argument", { name: "limit", detail: "must be a positive integer or null" }, 2);
      }
      const scope = {
        vault,
        projects: Array.isArray(params.projects) ? /** @type {string[]} */ (params.projects) : null,
        includeArchived: optBool(params.includeArchived, "includeArchived"),
        since: optString(params.since, "since"),
        until: optString(params.until, "until"),
        work: optString(params.work, "work"),
        limit: params.limit ?? null,
      };
      if (op === "decision.search") {
        return decisionSearch(settings, optString(params.query, "query") ?? "", {
          ...scope,
          sort: optString(params.sort, "sort"),
          ...(params.semantic == null ? {} : { semantic: optBool(params.semantic, "semantic") }),
          deep: optBool(params.deep, "deep"),
          allVaults: optBool(params.allVaults, "allVaults"),
          signal: options.signal,
        });
      }
      return decisionList(settings, scope);
    }
    case "decision.show": {
      if (typeof params.id !== "string" || !params.id.trim()) {
        throw errorFromKey("invalid_argument", { name: "id", detail: "must be a non-empty string" }, 2);
      }
      if (params.vault !== undefined && params.vault !== null) {
        if (typeof params.vault !== "string" || !params.vault.trim()) {
          throw errorFromKey("invalid_argument", { name: "vault", detail: "must be a non-empty string or null" }, 2);
        }
      }
      if (params.raw !== undefined && params.raw !== null && typeof params.raw !== "boolean") {
        throw errorFromKey("invalid_argument", { name: "raw", detail: "must be a boolean or null" }, 2);
      }
      return decisionShow(settings, params.id, {
        vault: typeof params.vault === "string" ? params.vault : null,
        raw: params.raw === true,
      });
    }
    case "decision.review_list": {
      const { vault = null } = params;
      if (vault !== null && (typeof vault !== "string" || !vault.trim())) {
        throw errorFromKey("invalid_argument", { name: "vault", detail: "must be a non-empty string or null" }, 2);
      }
      return params.done === true ? listDecided(settings, { vault }) : listDecisionReview(settings, { vault });
    }
    case "decision.review_report": {
      const { id = null } = params;
      if (id !== null && typeof id !== "string") {
        throw errorFromKey("invalid_argument", { name: "id", detail: "must be a string or null" }, 2);
      }
      return params.list === true ? listReports(settings) : showReport(settings, id);
    }
    case "decision.review_confirm":
    case "decision.review_decline":
    case "decision.review_undo": {
      const { ids, vault = null, as = null, falls = null, reason = null } = params;
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
        throw errorFromKey("invalid_argument", { name: "ids", detail: "must be an array of strings" }, 2);
      }
      for (const [name, value] of Object.entries({ vault, as, falls, reason })) {
        if (value !== null && typeof value !== "string") {
          throw errorFromKey("invalid_argument", { name, detail: "must be a string or null" }, 2);
        }
      }
      const action =
        op === "decision.review_confirm" ? "confirm" : op === "decision.review_decline" ? "decline" : "undo";
      return decideReview(settings, /** @type {any} */ ({ action, ids, vault, as, falls, reason }), identity);
    }
    case "run.preview":
      return previewRunRouteCanonical(settings, /** @type {any} */ (params));
    case "run.verify":
      return verifyRunCanonical(settings, /** @type {any} */ (params));
    case "run.rebuild_index":
      return rebuildProjectRunIndex(settings, String(params.slug ?? ""), {
        vault: typeof params.vault === "string" ? params.vault : null,
        ...identity,
      });
    default:
      throw errorFromKey("rpc_disallowed_op", { op }, 2);
  }
}

/**
 * Runs the canonical-host NDJSON `project-rpc` server over `input` and `output` streams.
 * Supports single-request ops and two-phase `run.file` streaming (`init` -> `chunk`* -> `stage-verify` -> `commit` | `abort`).
 * Premature EOF cleans up any active staging directory and commits nothing.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {NodeJS.ReadableStream} input
 * @param {NodeJS.WritableStream} output
 */
export async function runRpcServer(settings, input, output) {
  /** @param {Record<string, unknown>} obj */
  const send = (obj) => {
    output.write(`${JSON.stringify(obj)}\n`);
  };

  /**
   * Active two-phase run.file staging session (at most one per RPC connection).
   * @type {{
   *   stage: import("./runs.mjs").StagedRun,
   *   expectedFiles: Map<string, { size: number, received: number, fd: number | null }>,
   *   staged: boolean,
   * } | null}
   */
  let activeRun = null;

  const cleanupActiveRun = () => {
    if (!activeRun) return;
    for (const info of activeRun.expectedFiles.values()) {
      if (info.fd !== null) {
        try {
          closeSync(info.fd);
        } catch {
          // Ignore.
        }
        info.fd = null;
      }
    }
    closeRunStage(settings, activeRun.stage);
    activeRun = null;
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  try {
    for await (const rawLine of { [Symbol.asyncIterator]: () => lines }) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        send({ ok: false, code: "invalid_json", exitCode: 2, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        send({ ok: false, code: "invalid_request", exitCode: 2, error: "RPC line must be a JSON object" });
        continue;
      }

      const op = String(msg.op ?? "");
      if (!ALLOWED_RPC_OPS.has(op)) {
        send(serializeRpcError(errorFromKey("rpc_disallowed_op", { op }, 2)));
        continue;
      }

      if (op === "decision.search" && msg.schema === RPC_SCHEMA && msg.cancellable === true) {
        const controller = new AbortController();
        let finished = false;
        let disconnected = false;
        const disconnect = () => {
          if (finished) return;
          disconnected = true;
          controller.abort();
        };
        input.once("close", disconnect);
        output.once("close", disconnect);
        const watch = async () => {
          try {
            while (!finished) {
              const next = await lines.next();
              if (finished) return;
              if (next.done) {
                disconnect();
                return;
              }
              try {
                const frame = JSON.parse(next.value);
                if (frame?.schema === RPC_SCHEMA && frame.op === "cancel") controller.abort();
              } catch {
                // Ignore non-cancel lines on this single-request connection.
              }
            }
          } catch {
            disconnect();
          }
        };
        const watching = watch();
        try {
          const result = await dispatchRpcOp(settings, op, msg.params === undefined ? {} : msg.params, {
            signal: controller.signal,
          });
          if (!disconnected) send({ ok: true, result });
        } catch (err) {
          if (!disconnected) send(serializeRpcError(err));
        } finally {
          finished = true;
          input.off("close", disconnect);
          output.off("close", disconnect);
          rl.close();
          await watching;
        }
        return;
      }

      if (op !== "run.file") {
        try {
          const result = await dispatchRpcOp(settings, op, msg.params === undefined ? {} : msg.params);
          send({ ok: true, result });
        } catch (err) {
          send(serializeRpcError(err));
        }
        continue;
      }

      // Two-phase run.file framing.
      const phase = String(msg.phase ?? "");
      const p = msg.params && typeof msg.params === "object" ? msg.params : {};
      try {
        if (phase === "abort") {
          cleanupActiveRun();
          send({ ok: true, phase: "aborted" });
          continue;
        }

        if (phase === "init") {
          cleanupActiveRun();
          const opId = validateMutationOpId(p.opId);
          const producer = typeof p.producer === "string" ? p.producer.trim() : "";
          const id = typeof p.id === "string" ? p.id.trim() : "";
          if (!producer) throw errorFromKey("missing_argument", { name: "producer" }, 2);
          if (!id) throw errorFromKey("missing_argument", { name: "id" }, 2);
          const manifestSha256 = typeof p.manifestSha256 === "string" ? p.manifestSha256 : "";
          const manifest = validateRunManifest(p.manifest, { producer, id, manifestSha256 });
          const request = runFilingRequest({ ...p, opId, producer, id, manifest, manifestSha256 });
          if (p.payloadDigest !== runFilePayloadDigest(request)) {
            throw errorFromKey("invalid_argument", { name: "payloadDigest", detail: "does not match the request" }, 2);
          }

          const { replay, run: stage } = await openRunStage(settings, request);
          if (replay) {
            send({ ok: true, phase: "committed_and_indexed", result: replay });
            continue;
          }
          /** @type {Map<string, { size: number, received: number, fd: number | null }>} */
          const expectedFiles = new Map();
          for (const entry of manifest.entries) {
            if (entry.type === "file") {
              expectedFiles.set(entry.stored_relpath, { size: entry.size, received: 0, fd: null });
            }
          }
          activeRun = { stage, expectedFiles, staged: false };
          send({ ok: true, phase: "ready", opId });
          continue;
        }

        if (phase === "chunk") {
          const chunkOpId = validateOpId(p.opId);
          if (!activeRun || activeRun.stage.opId !== chunkOpId) {
            throw new Error("Unexpected chunk without active run.file init");
          }
          const rel = String(p.stored_relpath ?? "");
          const info = activeRun.expectedFiles.get(rel);
          if (!info) {
            throw errorFromKey("path_escape", { path: rel }, 2);
          }
          const offset = Number(p.offset ?? -1);
          if (offset !== info.received) {
            throw new Error(`Non-sequential chunk offset for ${rel}: expected ${info.received}, got ${offset}`);
          }
          const buf = Buffer.from(String(p.data_b64 ?? ""), "base64");
          if (info.received + buf.length > info.size) {
            throw new Error(`Chunk exceeds declared size for ${rel}`);
          }
          const full = join(activeRun.stage.stagingDir, ...rel.split("/"));
          assertPathInside(activeRun.stage.stagingDir, full);
          if (info.fd === null) {
            mkdirSync(dirname(full), { recursive: true });
            info.fd = openSync(full, "wx", 0o600);
          }
          let written = 0;
          while (written < buf.length) {
            written += writeSync(info.fd, buf, written, buf.length - written);
          }
          info.received += buf.length;
          if (info.received === info.size) {
            closeSync(info.fd);
            info.fd = null;
          }
          send({ ok: true, phase: "chunk_ack", stored_relpath: rel, received: info.received });
          continue;
        }

        if (phase === "stage-verify") {
          const stageOpId = validateOpId(p.opId);
          if (!activeRun || activeRun.stage.opId !== stageOpId) {
            throw new Error("Unexpected stage-verify without active run.file init");
          }
          const { stagingDir } = activeRun.stage;
          for (const [rel, info] of activeRun.expectedFiles) {
            if (info.received !== info.size) {
              throw new Error(`Incomplete file staged for ${rel}: received ${info.received} of ${info.size}`);
            }
            if (info.size > 0) continue;
            // An empty file needs no chunk, so it may not exist yet.
            const full = join(stagingDir, ...rel.split("/"));
            assertPathInside(stagingDir, full);
            mkdirSync(dirname(full), { recursive: true });
            closeSync(openSync(full, "a", 0o600));
          }

          const entriesVerified = completeRunStage(settings, activeRun.stage);
          activeRun.staged = true;
          send({ ok: true, phase: "staged", entriesVerified });
          continue;
        }

        if (phase === "commit") {
          const commitOpId = validateOpId(p.opId);
          if (!activeRun?.staged || activeRun.stage.opId !== commitOpId) {
            throw new Error("Cannot commit before successful stage-verify");
          }
          const result = await publishStagedRun(settings, activeRun.stage);
          cleanupActiveRun();
          send({ ok: true, phase: "committed_and_indexed", result });
          continue;
        }

        throw new Error(`Unknown run.file phase: ${phase}`);
      } catch (err) {
        cleanupActiveRun();
        send(serializeRpcError(err));
      }
    }
  } finally {
    // Premature EOF deletes active staging directory and commits nothing.
    cleanupActiveRun();
  }
}

/**
 * Builds the SSH arguments. SSH never prompts and uses no key agent. It gets a connect timeout only from the settings.
 * @param {import("./settings.mjs").RemoteConfig} remote
 * @returns {string[]}
 */
export function buildSshArgs(remote) {
  const args = [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "StrictHostKeyChecking=yes",
    "-i",
    remote.identityFile,
  ];
  if (remote.knownHostsFile) {
    args.push("-o", `UserKnownHostsFile=${remote.knownHostsFile}`);
  }
  if (remote.connectTimeoutSeconds !== null) {
    args.push("-o", `ConnectTimeout=${remote.connectTimeoutSeconds}`);
  }
  args.push(remote.host, remote.remoteCommand);
  return args;
}

/**
 * Starts SSH to the canonical host. The ends of the process and of its pipes arrive as events in any order, so callers
 * get one description of a lost connection, with what SSH itself said.
 * @param {import("./settings.mjs").RemoteConfig} remote
 */
function startSsh(remote) {
  const ssh = findProgram("ssh");
  const child = spawn(ssh.file, buildSshArgs(remote), { env: ssh.env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  // The end of the process reports a failure, even when its input pipe closes first.
  child.stdin.on("error", () => {});
  /** Resolves when the connection is over. @type {Promise<string>} */
  const ended = new Promise((resolvePromise) => {
    child.on("error", (err) => resolvePromise(err.message));
    child.on("close", (code) => resolvePromise(`SSH closed (exit ${String(code)}): ${stderr.trim() || "no response"}`));
  });
  return { child, ended, said: () => stderr.trim() };
}

/**
 * Executes a single request/response RPC operation over non-interactive SSH.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {string} op
 * @param {Record<string, unknown>} [params]
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<any>}
 */
export async function callSshRpc(settings, op, params = {}, options = {}) {
  if (!settings.remote) {
    throw errorFromKey(
      "invalid_settings",
      { path: settings.configPath, detail: "missing remote config for ssh mode" },
      2,
    );
  }
  const wireParams = identifyCanonicalRequest(op, params);
  const { child, ended } = startSsh(settings.remote);

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responsePromise = new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    rl.once("line", (line) => {
      settled = true;
      try {
        resolvePromise(JSON.parse(line));
      } catch (err) {
        rejectPromise(errorFromKey("rpc_failed", { op, detail: `invalid JSON response: ${String(err)}` }, 1));
      }
    });
    ended.then((detail) => {
      if (!settled) {
        settled = true;
        rejectPromise(errorFromKey("rpc_failed", { op, detail }, 1));
      }
    });
  });

  const cancellable = op === "decision.search";
  const cancel = () => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify({ schema: RPC_SCHEMA, op: "cancel" })}\n`);
  };
  child.stdin.write(
    `${JSON.stringify({ schema: RPC_SCHEMA, op, params: wireParams, ...(cancellable ? { cancellable: true } : {}) })}\n`,
  );
  if (cancellable) {
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
  } else {
    child.stdin.end();
  }

  let resp;
  try {
    resp = await responsePromise;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    if (cancellable) child.stdin.end();
    rl.close();
  }
  if (!resp?.ok) {
    const exitCode = typeof resp?.exitCode === "number" ? resp.exitCode : 1;
    const code = typeof resp?.code === "string" ? resp.code : "rpc_failed";
    throw new ProjectsError(code, String(resp?.error ?? "RPC call failed"), exitCode);
  }
  return resp.result;
}

/** Errors that mean the other end went away, as opposed to an answer from it. @type {WeakSet<Error>} */
const lostConnections = new WeakSet();

/**
 * Executes the full two-phase `run.file` stream (`init` -> `chunk`* -> `stage-verify` -> `commit`)
 * over a bidirectional NDJSON stream pair (used by SSH client AND integration tests).
 * @param {NodeJS.WritableStream} writable
 * @param {NodeJS.ReadableStream} readable
 * @param {Record<string, unknown>} params
 */
export async function streamRunOverNdjson(writable, readable, params) {
  const rl = createInterface({ input: readable, crlfDelay: Infinity });
  const iter = rl[Symbol.asyncIterator]();

  /** @param {Record<string, unknown>} frame */
  const request = async (frame) => {
    writable.write(`${JSON.stringify(frame)}\n`);
    const next = await iter.next();
    if (next.done) {
      const lost = errorFromKey("rpc_failed", { op: "run.file", detail: "unexpected EOF from canonical endpoint" }, 1);
      lostConnections.add(lost);
      throw lost;
    }
    const resp = JSON.parse(next.value);
    if (!resp?.ok) {
      const exitCode = typeof resp?.exitCode === "number" ? resp.exitCode : 1;
      const code = typeof resp?.code === "string" ? resp.code : "rpc_failed";
      throw new ProjectsError(code, String(resp?.error ?? "run.file failed"), exitCode);
    }
    return resp;
  };

  const manifest = /** @type {import("./run-verify.mjs").RunManifest} */ (params.manifest);
  const sourcePath = String(params.sourcePath);
  const opId = String(params.opId);
  const producer = String(params.producer).trim();
  const id = String(params.id).trim();
  const manifestSha256 = String(params.manifestSha256);

  try {
    const initResp = await request({
      schema: RPC_SCHEMA,
      op: "run.file",
      phase: "init",
      params: {
        opId,
        manifest,
        manifestSha256,
        producer,
        id,
        payloadDigest: runFilePayloadDigest({
          .../** @type {Parameters<typeof runFilePayloadDigest>[0]} */ (params),
          producer,
          id,
          manifestSha256,
        }),
        state: params.state,
        startedAt: params.startedAt,
        endedAt: params.endedAt,
        explicitVault: params.explicitVault,
        explicitProject: params.explicitProject,
        attestedCwd: params.attestedCwd,
        attestedSession: params.attestedSession,
        attestedCwdGitRoot: params.attestedCwdGitRoot,
        attestedSessionGitRoot: params.attestedSessionGitRoot,
        originFolderMap: params.originFolderMap,
      },
    });
    if (initResp.phase === "committed_and_indexed") {
      return initResp.result;
    }

    const buf = Buffer.alloc(CHUNK_SIZE_BYTES);
    for (const entry of manifest.entries) {
      if (entry.type !== "file" || entry.size === 0) continue;
      const full = join(sourcePath, ...entry.original_relpath.split("/"));
      const fd = openSync(full, "r");
      try {
        let offset = 0;
        while (offset < entry.size) {
          const n = readSync(fd, buf, 0, Math.min(CHUNK_SIZE_BYTES, entry.size - offset), offset);
          if (n <= 0) throw new Error(`Short read on ${entry.original_relpath} at offset ${offset}`);
          await request({
            schema: RPC_SCHEMA,
            op: "run.file",
            phase: "chunk",
            params: {
              opId,
              stored_relpath: entry.stored_relpath,
              offset,
              data_b64: buf.subarray(0, n).toString("base64"),
            },
          });
          offset += n;
        }
      } finally {
        closeSync(fd);
      }
    }

    await request({ schema: RPC_SCHEMA, op: "run.file", phase: "stage-verify", params: { opId } });
    const commitResp = await request({ schema: RPC_SCHEMA, op: "run.file", phase: "commit", params: { opId } });
    return commitResp.result;
  } catch (err) {
    try {
      writable.write(`${JSON.stringify({ schema: RPC_SCHEMA, op: "run.file", phase: "abort", params: { opId } })}\n`);
    } catch {
      // Ignore write error on dead pipe.
    }
    throw err;
  } finally {
    rl.close();
  }
}

/**
 * Streams a run folder to the canonical host over non-interactive SSH two-phase `run.file` framing.
 * @param {import("./settings.mjs").ResolvedSettings} settings
 * @param {Record<string, unknown>} params
 */
export async function commitRunOverSsh(settings, params) {
  if (!settings.remote) {
    throw errorFromKey(
      "invalid_settings",
      { path: settings.configPath, detail: "missing remote config for ssh mode" },
      2,
    );
  }
  const { child, ended, said } = startSsh(settings.remote);
  try {
    const result = await streamRunOverNdjson(child.stdin, child.stdout, params);
    child.stdin.end();
    return result;
  } catch (err) {
    child.stdin.end();
    if (err instanceof Error && lostConnections.has(err)) {
      throw errorFromKey("rpc_failed", { op: "run.file", detail: await ended }, 1);
    }
    if (err instanceof ProjectsError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw errorFromKey("rpc_failed", { op: "run.file", detail: said() ? `${detail} (${said()})` : detail }, 1);
  }
}
