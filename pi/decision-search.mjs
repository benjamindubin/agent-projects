// Pi extension: `decision_search` finds a decision that the person already made. It runs `project decision search` from
// this checkout and gives the agent the command's own words, so both always answer the same.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { msg } from "../lib/messages.mjs";

const COMMAND = fileURLToPath(new URL("../bin/project", import.meta.url));
const NAME = "decision_search";

/** @param {string} key */
const text = (key) => ({ type: "string", minLength: 1, description: msg("notices", key) });

/**
 * @param {string[]} args @param {{ cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal }} options
 * @returns {Promise<{ code: number | null, out: string, err: string }>}
 */
function run(args, { cwd, env, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(COMMAND, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const said = { out: "", err: "" };
    child.stdout.setEncoding("utf8").on("data", (data) => {
      said.out += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      said.err += data;
    });
    // The command ends its own search on this signal. A kill would leave the search running.
    const cancel = () => child.kill("SIGINT");
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", cancel);
      resolve({ code, ...said });
    });
  });
}

/** @param {any} pi What Pi passes. Pi's own types are not a dependency. @param {NodeJS.ProcessEnv} [env] */
export default function decisionSearchTool(pi, env = process.env) {
  // An agent has to know this tool before it asks the person something, so it stays in view when Toolshed hides others.
  pi.events.on("toolshed:keep-in-view", (/** @type {unknown} */ keep) => {
    if (typeof keep === "function") keep(NAME);
  });
  pi.registerTool({
    name: NAME,
    label: "Decision Search",
    description: msg("notices", "pi_decision_search"),
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: text("pi_decision_search_query"),
        vault: text("pi_decision_search_vault"),
        project: text("pi_decision_search_project"),
      },
    },
    // In a delegated run, the grants of the run decide about its tools.
    defaultActive: !(env.PI_DELEGATED_RUN || env.PI_DELEGATED_RUN_FOLDER),
    executionMode: "parallel",
    /**
     * @param {string} _id @param {{ query: string, vault?: string, project?: string }} params
     * @param {AbortSignal | undefined} signal @param {unknown} _onUpdate @param {{ cwd: string }} ctx
     */
    async execute(_id, { query, vault, project }, signal, _onUpdate, ctx) {
      const scope = [...(vault ? ["--vault", vault] : []), ...(project ? ["--project", project] : [])];
      const args = ["decision", "search", ...scope, "--", query];
      const { code, out, err } = await run(args, { cwd: ctx.cwd, env, signal });
      const said = `${err}${out}`.trim();
      if (code !== 0) throw new Error(said);
      return { content: [{ type: "text", text: said }], details: {} };
    },
  });
}
