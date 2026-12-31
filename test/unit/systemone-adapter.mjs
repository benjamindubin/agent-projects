// The adapter between the shared System One cases and lib/decision-classifier.mjs, for both forms of the client.
// The HTTP form runs in the test process. The fd form needs a socket that it inherits, so this file is also the
// program of a child process: the test connects the Unix socket, as a launcher would, and hands it over.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect as connectSocket } from "node:net";
import { fileURLToPath } from "node:url";
import { candidateAlias, createDecisionClassifier } from "../../lib/decision-classifier.mjs";

// Longer than the test runner's limit, so that a client that ignores a cancel cannot pass by timing out.
const timeoutMs = 600_000;

const KINDS = /** @type {Record<string, string>} */ ({
  http_error: "status",
  malformed_response: "answer",
  redirect_refused: "redirect",
  network_error: "unavailable",
  classifier_timeout: "unavailable",
  cancelled: "cancelled",
});

/** @typedef {{ type: string, instructions: string, criteria: Record<string, string> }} Question */

/**
 * Ask one question in the client's own terms: a `noul` question, or a choice between records and `none`.
 * @param {ReturnType<typeof createDecisionClassifier>} classifier
 * @param {{ state: unknown, question: Question, signal: AbortSignal }} input
 */
async function ask(classifier, { state, question, signal }) {
  const id = candidateAlias(0);
  const options = Object.keys(question.criteria);
  const choice = question.type === "choice";
  const sent = choice
    ? {
        admit: {
          type: "choice",
          instructions: question.instructions,
          criteria: {
            ...Object.fromEntries(options.map((option, i) => [candidateAlias(i), question.criteria[option]])),
            none: "No option fits.",
          },
        },
      }
    : { [id]: { type: "noul", instructions: question.instructions } };
  const body = JSON.stringify({ model: classifier.model, state, questions: sent });
  try {
    if (!choice) return { result: { probability: (await classifier.score(body, [id], signal)).get(id) } };
    const ids = options.map((_, i) => candidateAlias(i));
    const scores = await classifier.scoreChoice(body, ids, signal);
    const probabilities = Object.fromEntries(options.map((option, i) => [option, scores.get(candidateAlias(i))]));
    return { result: { probabilities } };
  } catch (error) {
    const { code, httpStatus, message } = /** @type {Error & { code: string, httpStatus?: number }} */ (error);
    return { error: { kind: KINDS[code] ?? code, status: httpStatus, text: message } };
  }
}

/** @param {{ address: string, model: string, token: { file: string, header: string, prefix: string } }} options */
function connectHttp({ address, model, token }) {
  // One client for all requests of a case, as one search keeps one client for all its batches.
  const classifier = createDecisionClassifier(
    { url: address, model, timeoutMs, tokenFile: token.file, tokenHeader: token.header, tokenPrefix: token.prefix },
    undefined,
  );
  return {
    ask: (/** @type {Parameters<typeof ask>[1]} */ input) => ask(classifier, input),
    close: () => classifier.close(),
  };
}

/**
 * @param {{ socketPath: string, model: string, token: { header: string, prefix: string, value: string } }} options
 * @param {AbortSignal | undefined} testSignal
 */
async function connectFd({ socketPath, model, token }, testSignal) {
  const socket = connectSocket(socketPath);
  await once(socket, "connect");
  socket.pause();
  // The fd form has no token setting. A case's header goes through the client's `headers` setting.
  const settings = { transport: "fd", model, timeoutMs, headers: { [token.header]: `${token.prefix}${token.value}` } };
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify(settings)], {
    env: { ...process.env, PROJECTS_CLASSIFIER_FD: "3" },
    stdio: ["ignore", "inherit", "inherit", socket, "ipc"],
    // A test that is ended takes the program with it, wherever that is stuck.
    signal: testSignal,
    killSignal: "SIGKILL",
  });
  // Its exit says the same, and is waited for below.
  child.on("error", () => {});
  const exited = once(child, "exit");
  const reply = () =>
    Promise.race([
      once(child, "message").then(([message]) => message),
      exited.then(([code]) => Promise.reject(new Error(`the fd client ended with ${code}`))),
    ]);
  await reply();
  socket.destroy();
  return {
    /** @param {Parameters<typeof ask>[1]} input */
    async ask({ state, question, signal }) {
      const answer = reply();
      const cancel = () => child.send({ cancel: true });
      signal.addEventListener("abort", cancel, { once: true });
      child.send({ state, question });
      try {
        return await answer;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    async close() {
      if (child.connected) child.disconnect();
      await exited;
    },
  };
}

/**
 * @param {any} options what the shared cases pass to `connect`
 * @param {AbortSignal | undefined} testSignal the signal of the running test
 */
export function connect(options, testSignal) {
  return options.socketPath ? connectFd(options, testSignal) : connectHttp(options);
}

// Only connectFd gives settings. `node --test` also starts this file, as it does every file under test/, but without any.
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] !== undefined) {
  const classifier = createDecisionClassifier(JSON.parse(process.argv[2]), undefined);
  const control = new AbortController();
  process.on("message", async (/** @type {any} */ message) => {
    if (message.cancel) control.abort();
    else process.send?.(await ask(classifier, { ...message, signal: control.signal }));
  });
  process.on("disconnect", () => classifier.close());
  process.send?.({ ready: true });
}
