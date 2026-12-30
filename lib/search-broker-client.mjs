// Client for `vault-relay.v1` over a per-run Unix socket at `SEARCH_BROKER_SOCKET`.
// Activated exclusively when `PROJECTS_RELAY_MODE=search-broker`; fails closed with zero local or SSH fallback.
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { errorFromKey, msg, ProjectsError } from "./messages.mjs";
import { identifyCanonicalRequest } from "./rpc.mjs";

export const SEARCH_BROKER_SCHEMA = "vault-relay.v1";
const SEARCH_BROKER_MODE = "search-broker";

export const SEARCH_BROKER_ALLOWED_OPS = new Set([
  "project.list",
  "project.show",
  "ticket.list",
  "decision.search",
  "decision.list",
  "decision.show",
  "record.list",
  "record.error",
  "record.carry",
]);

/**
 * Resolves `PROJECTS_RELAY_MODE`.
 * Returns `null` when unset/empty, `"search-broker"` when active, or throws exit 2 on unknown values.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {"search-broker" | null}
 */
export function resolveRelayMode(env = process.env) {
  const raw = env.PROJECTS_RELAY_MODE;
  if (raw === undefined || raw === "") return null;
  if (raw === SEARCH_BROKER_MODE) return SEARCH_BROKER_MODE;
  throw errorFromKey("relay_invalid_mode", { value: raw }, 2);
}

/**
 * Validates `SEARCH_BROKER_SOCKET` as a non-empty absolute path with no NUL bytes.
 * Fails closed with `relay_unavailable` (exit 1) when missing or malformed.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function parseSearchBrokerSocket(env = process.env) {
  const raw = env.SEARCH_BROKER_SOCKET;
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0") || !isAbsolute(raw)) {
    throw errorFromKey("relay_unavailable", {}, 1);
  }
  return raw;
}

/**
 * Maps a `vault-relay.v1` failure response frame to a `ProjectsError` with the contract exit code.
 * @param {Record<string, unknown>} frame
 * @returns {ProjectsError}
 */
function errorFromRelayFrame(frame) {
  const status = typeof frame.status === "number" ? frame.status : null;
  const code = typeof frame.code === "string" && frame.code ? frame.code : "unavailable";
  const rawMessage = typeof frame.error === "string" && frame.error.trim() ? frame.error.trim() : null;

  if (status === 409 || code === "op_id_conflict") {
    return new ProjectsError("op_id_conflict", rawMessage ?? msg("errors", "relay_op_id_conflict"), 4);
  }
  if (status === 503 || code === "unavailable") {
    return new ProjectsError("relay_unavailable", rawMessage ?? msg("errors", "relay_unavailable"), 1);
  }
  if (status === 403 || code === "denied") {
    return new ProjectsError("relay_denied", rawMessage ?? msg("errors", "relay_denied"), 2);
  }
  if (status === 400 || code === "invalid_request") {
    return new ProjectsError("relay_invalid_request", rawMessage ?? msg("errors", "relay_invalid_request"), 2);
  }
  const exitCode =
    typeof frame.exitCode === "number" && Number.isInteger(frame.exitCode) && frame.exitCode > 0 ? frame.exitCode : 1;
  return new ProjectsError(code, rawMessage ?? msg("errors", "relay_unavailable"), exitCode);
}

/**
 * Opens an AF_UNIX SOCK_STREAM connection to `SEARCH_BROKER_SOCKET`, sends one `vault-relay.v1` request frame,
 * reads one response frame with the matching `reqId`, and closes the connection.
 * @param {string} op
 * @param {Record<string, unknown>} params
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined>, signal?: AbortSignal }} [options]
 * @returns {Promise<any>}
 */
export async function callSearchBrokerRpc(op, params, options = {}) {
  if (!SEARCH_BROKER_ALLOWED_OPS.has(op)) {
    throw errorFromKey("relay_denied", {}, 2);
  }
  if (options.signal?.aborted) {
    throw errorFromKey("cancelled");
  }
  const socketPath = parseSearchBrokerSocket(options.env);

  const wireParams = identifyCanonicalRequest(op, params);
  const reqId = `r-${randomUUID()}`;
  const requestLine = `${JSON.stringify({
    schema: SEARCH_BROKER_SCHEMA,
    reqId,
    op,
    params: wireParams,
  })}\n`;

  /** @type {import("node:net").Socket} */
  let socket;
  try {
    socket = createConnection({ path: socketPath });
    socket.setEncoding("utf8");
  } catch {
    throw errorFromKey("relay_unavailable", {}, 1);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    let buf = "";

    const cleanup = () => {
      options.signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
    };

    /** @param {unknown} err */
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    /** @param {unknown} val */
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      const finishCancel = () => {
        socket.removeAllListeners();
        if (!socket.destroyed) socket.destroy();
        reject(errorFromKey("cancelled"));
      };
      if (!connected || socket.destroyed || !socket.writable) {
        finishCancel();
        return;
      }
      const cancelLine = `${JSON.stringify({
        schema: SEARCH_BROKER_SCHEMA,
        reqId,
        op: "cancel",
      })}\n`;
      socket.once("error", finishCancel);
      try {
        socket.end(cancelLine, "utf8", finishCancel);
      } catch {
        finishCancel();
      }
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("error", () => {
      fail(errorFromKey("relay_unavailable", {}, 1));
    });

    socket.on("end", () => {
      fail(errorFromKey("relay_unavailable", {}, 1));
    });

    socket.on("close", () => {
      fail(errorFromKey("relay_unavailable", {}, 1));
    });

    socket.on("data", (chunk) => {
      if (settled) return;
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          /** @type {unknown} */
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            fail(errorFromKey("relay_unavailable", {}, 1));
            return;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            fail(errorFromKey("relay_unavailable", {}, 1));
            return;
          }
          const frame = /** @type {Record<string, unknown>} */ (parsed);
          if (frame.schema !== SEARCH_BROKER_SCHEMA || frame.reqId !== reqId || typeof frame.ok !== "boolean") {
            fail(errorFromKey("relay_unavailable", {}, 1));
            return;
          }
          if (frame.ok) {
            if (!Object.hasOwn(frame, "result") || frame.result === undefined) {
              fail(errorFromKey("relay_unavailable", {}, 1));
              return;
            }
            succeed(frame.result);
          } else {
            fail(errorFromRelayFrame(frame));
          }
          return;
        }
        nl = buf.indexOf("\n");
      }
    });

    socket.once("connect", () => {
      if (settled) return;
      connected = true;
      try {
        socket.write(requestLine, "utf8", (err) => {
          if (err) fail(errorFromKey("relay_unavailable", {}, 1));
        });
      } catch {
        fail(errorFromKey("relay_unavailable", {}, 1));
      }
    });
  });
}
