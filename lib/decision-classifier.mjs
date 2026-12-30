import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { Agent as HttpAgent, request as httpRequest, validateHeaderValue } from "node:http";
import { Socket as NetSocket } from "node:net";
import { homedir } from "node:os";
import { expandHome } from "./io.mjs";
import { errorFromKey, msg, ProjectsError } from "./messages.mjs";

export const SEMANTIC_DEFAULTS = Object.freeze({
  directScanMax: 40,
  shortlistMax: 40,
  verifyMaxRecords: 10,
  directVerifyMaxRecords: 8,
  stage1CardMaxBytes: 320,
  verifyRecordMaxBytes: 3072,
  maxRequestTokens: 12288,
  framingReserveTokens: 512,
  bytesPerTokenFloor: 2,
  maxQuestionsPerBatch: 128,
  maxConcurrency: 1,
  lexicalFallbackRows: 5,
  timeoutMs: 30000,
  stage1Threshold: 0.25,
  hitThreshold: 0.55,
});

/** @param {number} index */
export function candidateAlias(index) {
  return `c${String(index).padStart(3, "0")}`;
}

const FORBIDDEN_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "api-key",
  "x-api-key",
  "x-auth-token",
  "cookie",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "content-type",
]);

/** @param {string} field */
function invalidClassifierSetting(field) {
  return errorFromKey("invalid_setting", { name: `classifier.${field}` }, 2);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate the operator-supplied endpoint before any decision text or credential can reach it.
 * @param {unknown} value
 */
function readClassifierEndpoint(value) {
  if (!object(value)) {
    throw errorFromKey("invalid_setting", { name: "classifier" }, 2);
  }
  const { url, model, encryptedNetwork = false, transport: rawTransport = "http" } = value;
  if (rawTransport !== "http" && rawTransport !== "fd") {
    throw invalidClassifierSetting("transport");
  }
  /** @type {"http" | "fd"} */
  const transport = rawTransport;
  if (typeof model !== "string" || !model.trim()) {
    throw errorFromKey("invalid_setting", { name: "classifier.model" }, 2);
  }
  if (typeof encryptedNetwork !== "boolean") {
    throw errorFromKey("invalid_setting", { name: "classifier.encryptedNetwork" }, 2);
  }
  if (transport === "fd" && (url === undefined || url === null)) {
    return { transport, endpoint: new URL("http://localhost"), model: model.trim(), values: value };
  }
  const rawUrl = typeof url === "string" ? url.trim() : "";
  const authority = /^https?:\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(rawUrl)?.[1];
  const endpoint = URL.parse(rawUrl);
  if (!endpoint || !authority || authority.includes("@") || /[?#\\\s]/u.test(rawUrl)) {
    throw errorFromKey("invalid_url", {}, 2);
  }
  if (transport === "http") {
    const loopback =
      endpoint.hostname === "localhost" ||
      endpoint.hostname === "[::1]" ||
      /^127(?:\.\d{1,3}){3}$/u.test(endpoint.hostname);
    if (endpoint.protocol === "http:" && !encryptedNetwork && !loopback) {
      throw errorFromKey("insecure_endpoint", {}, 2);
    }
  }
  return { transport, endpoint, model: model.trim(), values: value };
}

/** @param {string} path */
function readTokenFile(path) {
  try {
    const fd = openSync(expandHome(path, homedir()), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600) throw errorFromKey("invalid_token_file", {}, 2);
      return readFileSync(fd, "utf8").trim();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw errorFromKey("invalid_token_file", {}, 2);
  }
}

/** @param {Record<string, unknown>} values @param {"http" | "fd"} transport */
function requestHeaders(values, transport) {
  const {
    apiKeyEnv = null,
    tokenFile = null,
    requirePrivateTokenFile = true,
    tokenHeader = "Authorization",
    tokenPrefix = "Bearer ",
    headers: configuredHeaders = {},
  } = values;
  if (transport === "fd") {
    if (apiKeyEnv !== null) throw invalidClassifierSetting("apiKeyEnv");
    if (tokenFile !== null) throw invalidClassifierSetting("tokenFile");
  }
  if (apiKeyEnv !== null && (typeof apiKeyEnv !== "string" || !apiKeyEnv.trim())) {
    throw invalidClassifierSetting("apiKeyEnv");
  }
  if (tokenFile !== null && (typeof tokenFile !== "string" || !tokenFile.trim() || apiKeyEnv !== null)) {
    throw invalidClassifierSetting("tokenFile");
  }
  if (requirePrivateTokenFile !== true) throw invalidClassifierSetting("requirePrivateTokenFile");
  if (typeof tokenPrefix !== "string") throw invalidClassifierSetting("tokenPrefix");
  if (typeof tokenHeader !== "string" || !tokenHeader || !object(configuredHeaders)) {
    throw invalidClassifierSetting("headers");
  }
  if (
    FORBIDDEN_HEADERS.has(tokenHeader.toLowerCase()) &&
    tokenHeader.toLowerCase() !== "authorization" &&
    !["api-key", "x-api-key", "x-auth-token"].includes(tokenHeader.toLowerCase())
  ) {
    throw errorFromKey("forbidden_auth_header", {}, 2);
  }
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const [key, value] of Object.entries(configuredHeaders)) {
    const name = key.toLowerCase();
    if (FORBIDDEN_HEADERS.has(name) || name === tokenHeader.toLowerCase()) {
      throw errorFromKey("forbidden_auth_header", {}, 2);
    }
    if (typeof value !== "string") throw invalidClassifierSetting("headers");
    try {
      validateHeaderValue(key, value);
      headers.append(key, value);
    } catch {
      throw invalidClassifierSetting("headers");
    }
  }
  const secret =
    tokenFile !== null ? readTokenFile(tokenFile) : apiKeyEnv !== null ? process.env[apiKeyEnv]?.trim() : null;
  if (tokenFile !== null || apiKeyEnv !== null) {
    if (!secret) throw errorFromKey("missing_credential", {}, 2);
    try {
      const value = `${tokenPrefix}${secret}`;
      validateHeaderValue(tokenHeader, value);
      headers.set(tokenHeader, value);
    } catch {
      throw errorFromKey("missing_credential", {}, 2);
    }
  }
  return headers;
}

/** @param {Record<string, unknown>} values */
function classifierBudgets(values) {
  return /** @type {{ [K in keyof typeof SEMANTIC_DEFAULTS]: number }} */ (
    Object.fromEntries(
      Object.entries(SEMANTIC_DEFAULTS).map(([name, fallback]) => {
        const value = values[name] === undefined ? fallback : values[name];
        const threshold = name.endsWith("Threshold");
        const acceptsZero =
          threshold ||
          [
            "directScanMax",
            "shortlistMax",
            "verifyMaxRecords",
            "directVerifyMaxRecords",
            "framingReserveTokens",
            "lexicalFallbackRows",
          ].includes(name);
        if (
          typeof value !== "number" ||
          (threshold ? !Number.isFinite(value) || value > 1 : !Number.isSafeInteger(value)) ||
          value < (acceptsZero ? 0 : 1)
        )
          throw invalidClassifierSetting(name);
        return [name, value];
      }),
    )
  );
}

const CLASSIFIER_FIELDS = new Set([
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
]);

class ClassifierHttpError extends ProjectsError {
  /** @param {number} status */
  constructor(status) {
    super(
      "http_error",
      msg("errors", "classifier_http_status", { status }),
      status >= 400 && status < 500 && status !== 429 ? 2 : 1,
    );
    this.httpStatus = status;
  }
}

/** @param {ProjectsError & {httpStatus?: number}} error */
export function classifierErrorDisposition(error) {
  if (error.exitCode === 2) return "invalid";
  if (error.code === "cancelled") return "cancelled";
  if (error.code === "redirect_refused" || error.code === "classifier_request_failed") return "rejected";
  if (error.code === "network_error" || error.code === "classifier_timeout") return "unavailable";
  if (error.httpStatus === 429 || error.httpStatus === 503) return "unavailable";
  return "incomplete";
}

const UNREACHABLE_CODES = new Set([
  "EAI_AGAIN",
  "EBADF",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_SOCKET",
]);

/** @param {unknown} cause */
function unavailableConnection(cause) {
  if (cause instanceof AggregateError) {
    return cause.errors.length > 0 && cause.errors.every(unavailableConnection);
  }
  return object(cause) && typeof cause.code === "string" && UNREACHABLE_CODES.has(cause.code);
}

/**
 * Validates and resolves `PROJECTS_CLASSIFIER_FD` for `classifier.transport: "fd"`.
 * Returns `null` when the variable is unset, empty, or points to an already-closed descriptor (`EBADF`),
 * so callers fall back cleanly to keyword search. Rejects malformed values, stdio descriptors (0..2),
 * and non-socket descriptors with exit code 2.
 * @returns {number | null}
 */
function resolveClassifierFd() {
  const raw = process.env.PROJECTS_CLASSIFIER_FD;
  if (raw === undefined || raw.trim() === "") return null;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw errorFromKey("invalid_setting", { name: "PROJECTS_CLASSIFIER_FD" }, 2);
  }
  const fd = Number(raw);
  if (!Number.isSafeInteger(fd) || fd <= 2) {
    throw errorFromKey("invalid_setting", { name: "PROJECTS_CLASSIFIER_FD" }, 2);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isSocket()) {
      throw errorFromKey("invalid_setting", { name: "PROJECTS_CLASSIFIER_FD" }, 2);
    }
    return fd;
  } catch (err) {
    if (err instanceof ProjectsError) throw err;
    if (object(err) && err.code === "EBADF") return null;
    throw errorFromKey("invalid_setting", { name: "PROJECTS_CLASSIFIER_FD" }, 2);
  }
}

/**
 * Single-socket HTTP/1.1 keep-alive Agent over an inherited Unix stream socket descriptor.
 * Never dials a network address or opens a path on disk.
 */
class InheritedFdAgent extends HttpAgent {
  /** @param {number} fd */
  constructor(fd) {
    super({ keepAlive: true, maxSockets: 1 });
    this.fd = fd;
    this.claimed = false;
    this.closed = false;
  }

  /**
   * @override
   * @param {import("node:http").ClientRequestArgs} _options
   * @param {(err: Error | null, stream: import("node:stream").Duplex) => void} [callback]
   * @returns {undefined}
   */
  createConnection(_options, callback) {
    // Node's Agent always passes a callback.
    const done = /** @type {NonNullable<typeof callback>} */ (callback);
    if (this.claimed || this.closed) {
      const err = Object.assign(new Error("Classifier descriptor socket closed"), { code: "ECONNRESET" });
      queueMicrotask(() => done(err, /** @type {any} */ (undefined)));
      return undefined;
    }
    this.claimed = true;
    /** @type {NetSocket} */
    let socket;
    try {
      socket = new NetSocket({ fd: this.fd, readable: true, writable: true });
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      queueMicrotask(() => done(e, /** @type {any} */ (undefined)));
      return undefined;
    }
    queueMicrotask(() => done(null, socket));
    return undefined;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.destroy();
    if (!this.claimed) {
      try {
        closeSync(this.fd);
      } catch {
        // Ignore already-closed descriptor.
      }
    }
  }
}

/**
 * Resolve settings once. The adapter exposes only typed probabilities and local error messages.
 * @param {unknown} raw
 * @param {AbortSignal | undefined} signal
 */
export function createDecisionClassifier(raw, signal) {
  const { transport, endpoint, model, values } = readClassifierEndpoint(raw);
  if (Object.keys(values).some((key) => !CLASSIFIER_FIELDS.has(key))) {
    throw errorFromKey("invalid_setting", { name: "classifier" }, 2);
  }
  const budget = classifierBudgets(values);
  // Built here too, so a bad header or credential stops the search before any decision text is packed.
  const headers = requestHeaders(values, transport);
  const debias = values.debias ?? null;
  if (debias !== null && (typeof debias !== "number" || !Number.isSafeInteger(debias) || debias < 0)) {
    throw invalidClassifierSetting("debias");
  }
  const fd = transport === "fd" ? resolveClassifierFd() : null;
  const fdAgent = transport === "fd" && fd !== null ? new InheritedFdAgent(fd) : null;
  const basePath = endpoint.pathname.replace(/\/+$/u, "").replace(/\/v1\/systemone$/u, "");
  const modelIndex = new URL(endpoint);
  endpoint.pathname = `${basePath}/v1/systemone`;
  modelIndex.pathname = `${basePath}/v1/models`;

  const onOuterAbort = () => {
    fdAgent?.close();
  };
  if (fdAgent && signal) {
    if (signal.aborted) fdAgent.close();
    else signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  function close() {
    if (signal) signal.removeEventListener("abort", onOuterAbort);
    fdAgent?.close();
  }

  /** @param {URL} url @param {{ method: "GET" | "POST", body?: string }} init @param {AbortSignal} [batchSignal] */
  async function requestJsonOverFd(url, init, batchSignal) {
    const timeout = AbortSignal.timeout(budget.timeoutMs);
    const cancelSignals = [signal, batchSignal].filter((value) => value !== undefined);
    const requestSignal = AbortSignal.any([...cancelSignals, timeout]);
    if (!fdAgent) {
      throw requestFailure(cancelSignals, timeout, "network_error");
    }
    if (requestSignal.aborted) {
      throw requestFailure(cancelSignals, timeout, "network_error");
    }
    const bodyBuf = init.body !== undefined ? Buffer.from(init.body, "utf8") : null;
    /** @type {Record<string, string | number>} */
    const reqHeaders = Object.fromEntries(headers.entries());
    reqHeaders.connection = "keep-alive";
    if (bodyBuf !== null) {
      reqHeaders["content-length"] = bodyBuf.length;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      /** @param {Error} err */
      const fail = (err) => {
        if (settled) return;
        settled = true;
        requestSignal.removeEventListener("abort", onRequestAbort);
        reject(err);
      };
      /** @param {unknown} data */
      const succeed = (data) => {
        if (settled) return;
        settled = true;
        requestSignal.removeEventListener("abort", onRequestAbort);
        resolve(data);
      };
      const onRequestAbort = () => {
        fdAgent.close();
        fail(requestFailure(cancelSignals, timeout, "network_error"));
      };
      requestSignal.addEventListener("abort", onRequestAbort, { once: true });

      /** @type {import("node:http").RequestOptions} */
      const reqOptions = {
        agent: fdAgent,
        method: init.method,
        hostname: url.hostname || "localhost",
        path: `${url.pathname}${url.search}`,
        headers: reqHeaders,
        signal: requestSignal,
      };
      const req = httpRequest(reqOptions, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          fdAgent.close();
          fail(errorFromKey("redirect_refused"));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          fail(new ClassifierHttpError(status));
          return;
        }
        /** @type {Buffer[]} */
        const chunks = [];
        res.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("error", (err) => {
          const code =
            unavailableConnection(err) || (err instanceof Error && unavailableConnection(err.cause))
              ? "network_error"
              : "classifier_request_failed";
          fail(requestFailure(cancelSignals, timeout, code));
        });
        res.on("end", () => {
          if (!res.complete) {
            fail(requestFailure(cancelSignals, timeout, "network_error"));
            return;
          }
          try {
            succeed(/** @type {unknown} */ (JSON.parse(Buffer.concat(chunks).toString("utf8"))));
          } catch {
            fail(requestFailure(cancelSignals, timeout, "malformed_response"));
          }
        });
      });
      req.on("error", (err) => {
        const code =
          unavailableConnection(err) || (err instanceof Error && unavailableConnection(err.cause))
            ? "network_error"
            : "classifier_request_failed";
        fail(requestFailure(cancelSignals, timeout, code));
      });
      if (bodyBuf !== null) req.write(bodyBuf);
      req.end();
    });
  }

  /** @param {URL} url @param {{ method: "GET" | "POST", body?: string }} init @param {AbortSignal} [batchSignal] */
  async function requestJson(url, init, batchSignal) {
    if (transport === "fd") {
      return requestJsonOverFd(url, init, batchSignal);
    }
    const timeout = AbortSignal.timeout(budget.timeoutMs);
    const cancelSignals = [signal, batchSignal].filter((value) => value !== undefined);
    const requestSignal = AbortSignal.any([...cancelSignals, timeout]);
    // The token file can change during a search, so each request reads it again.
    const current = requestHeaders(values, transport);
    /** @type {Response} */
    let response;
    try {
      response = await fetch(url, { ...init, headers: current, redirect: "manual", signal: requestSignal });
    } catch (error) {
      // Fetch also rejects for malformed requests and proxy authentication. Only known transport causes are outages.
      const code =
        error instanceof Error && unavailableConnection(error.cause) ? "network_error" : "classifier_request_failed";
      throw requestFailure(cancelSignals, timeout, code);
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {});
      throw errorFromKey("redirect_refused");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ClassifierHttpError(response.status);
    }
    /** @type {string} */
    let text;
    try {
      text = await response.text();
    } catch (error) {
      // An answer that stops halfway is an outage, not a wrong answer.
      const code =
        error instanceof Error && unavailableConnection(error.cause) ? "network_error" : "malformed_response";
      throw requestFailure(cancelSignals, timeout, code);
    }
    try {
      return /** @type {unknown} */ (JSON.parse(text));
    } catch {
      throw requestFailure(cancelSignals, timeout, "malformed_response");
    }
  }

  async function prepare() {
    if (debias === null) return;
    const data = await requestJson(modelIndex, { method: "GET" });
    if (!object(data)) throw errorFromKey("malformed_response");
    const models = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
    const match = models.find((entry) => object(entry) && (entry.id === model || entry.name === model));
    const capability = object(match?.capabilities) ? match.capabilities.debias : undefined;
    const advertised = capability ?? (object(data.capabilities) ? data.capabilities.debias : undefined);
    if (advertised !== true) throw errorFromKey("unsupported_debias", {}, 2);
    endpoint.searchParams.set("debias", String(debias));
  }

  /** @param {string} body @param {string[]} ids @param {AbortSignal} [batchSignal] */
  async function score(body, ids, batchSignal) {
    const data = await requestJson(endpoint, { method: "POST", body }, batchSignal);
    const answers = object(data) && object(data.answers) ? data.answers : null;
    const scores = new Map();
    for (const id of ids) {
      const answer = answers?.[id];
      if (
        !object(answer) ||
        answer.type !== "noul" ||
        typeof answer.noul !== "number" ||
        !Number.isFinite(answer.noul) ||
        answer.noul < 0 ||
        answer.noul > 1
      )
        throw errorFromKey("malformed_response");
      scores.set(id, answer.noul);
    }
    return scores;
  }
  /** @param {string} body @param {string[]} ids @param {AbortSignal} [batchSignal] */
  async function scoreChoice(body, ids, batchSignal) {
    const data = await requestJson(endpoint, { method: "POST", body }, batchSignal);
    const answer = object(data) && object(data.answers) ? data.answers.admit : null;
    if (!object(answer) || answer.type !== "choice" || !object(answer.probabilities)) {
      throw errorFromKey("malformed_response");
    }
    const probabilities = answer.probabilities;
    if (Object.keys(probabilities).length !== ids.length + 1) throw errorFromKey("malformed_response");
    const offered = ["none", ...ids.map((_, i) => candidateAlias(i))];
    if (answer.choice !== undefined && !offered.includes(/** @type {string} */ (answer.choice))) {
      throw errorFromKey("malformed_response");
    }
    const probability = (/** @type {string} */ key) => {
      const value = probabilities[key];
      if (
        !Object.hasOwn(probabilities, key) ||
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 1
      ) {
        throw errorFromKey("malformed_response");
      }
      return value;
    };
    const none = probability("none");
    const scores = new Map();
    for (const [i, id] of ids.entries()) {
      const score = probability(candidateAlias(i));
      if (score > none) scores.set(id, score);
    }
    return scores;
  }
  return { model, budget, prepare, score, scoreChoice, close };
}

/** @param {AbortSignal[]} cancelSignals @param {AbortSignal} timeout @param {string} fallback */
function requestFailure(cancelSignals, timeout, fallback) {
  if (cancelSignals.some((signal) => signal.aborted)) return errorFromKey("cancelled");
  if (timeout.aborted) return errorFromKey("classifier_timeout");
  return errorFromKey(fallback);
}
