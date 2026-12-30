import assert from "node:assert/strict";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createDecisionClassifier } from "../../lib/decision-classifier.mjs";
import { decisionSearch } from "../../lib/decision-search.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROJECT_BIN = join(REPO_ROOT, "bin", "project");
const DEC_SQLITE = ["dec", "111111111111"].join("-");
const DEC_LOGS = ["dec", "222222222222"].join("-");

function makeTmp() {
  return tempDir("projects-classifier-fd-test-");
}

/** @type {string | undefined} */
let savedEnvFd;

afterEach(() => {
  if (savedEnvFd === undefined) delete process.env.PROJECTS_CLASSIFIER_FD;
  else process.env.PROJECTS_CLASSIFIER_FD = savedEnvFd;
  savedEnvFd = undefined;
});

/**
 * @param {string} root
 * @param {Record<string, unknown> | null} classifier
 */
function makeDecisionVault(root, classifier) {
  const vaultRoot = join(root, "vault");
  const projectDir = join(vaultRoot, "projects", "alpha");
  const decDir = join(projectDir, "decisions");
  mkdirSync(decDir, { recursive: true });
  writeFileSync(
    join(projectDir, "PROJECT.md"),
    '---\nschema: "projects.charter.v1"\nslug: "alpha"\nkey: "al"\nstatus: "active"\n---\n\n# Alpha\n',
  );
  writeFileSync(
    join(decDir, "2026-12-01-use-sqlite-for-cache.md"),
    [
      "---",
      'schema: "pi-decisions.record.v1"',
      `decision_id: ${JSON.stringify(DEC_SQLITE)}`,
      'date: "2026-12-01"',
      "---",
      "",
      "# Use SQLite for cache",
      "",
      "## Question",
      "Which store should hold the local decision search cache?",
      "",
      "## Owner's answer",
      "Use SQLite in the local state folder for fast keyword search.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(decDir, "2026-12-02-keep-logs-plain-text.md"),
    [
      "---",
      'schema: "pi-decisions.record.v1"',
      `decision_id: ${JSON.stringify(DEC_LOGS)}`,
      'date: "2026-12-02"',
      "---",
      "",
      "# Keep logs plain text",
      "",
      "## Question",
      "How should runtime logs be written?",
      "",
      "## Owner's answer",
      "Write plain UTF-8 lines so grep and rg inspect them directly.",
      "",
    ].join("\n"),
  );
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "main",
      recordsVault: "main",
      vaults: { main: { root: vaultRoot, kind: "generic" } },
      classifier,
    }),
  );
  return { cfgPath, stateDir, vaultRoot, settings: loadSettings({ configPath: cfgPath, stateDir }) };
}

/**
 * Stand-in FD-relay harness: creates an unnamed `socketpair(AF_UNIX, SOCK_STREAM)` with zero socket path
 * and zero token file on disk, spawns `node bin/project decision search ...` inheriting one end in
 * `PROJECTS_CLASSIFIER_FD`, and speaks HTTP/1.1 keep-alive on the other end.
 *
 * @param {{
 *   cfgPath: string,
 *   stateDir: string,
 *   query: string,
 *   mode: "score" | "redirect" | "http503" | "eof" | "stall" | "sigint",
 *   extraArgs?: string[],
 * }} opts
 */
async function runStandInFdRelay({ cfgPath, stateDir, query, mode, extraArgs = [] }) {
  const py = `
import json, os, signal, socket, subprocess, sys, threading, time

cfg_path, state_dir, project_bin, query, mode, extra_json = sys.argv[1:7]
extra_args = json.loads(extra_json)

srv, cli = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
os.set_inheritable(cli.fileno(), True)

requests_seen = []
server_error = []

def read_http_request(conn):
    buf = b""
    while b"\\r\\n\\r\\n" not in buf:
        chunk = conn.recv(65536)
        if not chunk:
            return None
        buf += chunk
    head, rest = buf.split(b"\\r\\n\\r\\n", 1)
    lines = head.decode("iso-8859-1").split("\\r\\n")
    parts = lines[0].split(" ")
    method, target = parts[0], parts[1]
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    cl = int(headers.get("content-length", "0"))
    while len(rest) < cl:
        chunk = conn.recv(65536)
        if not chunk:
            break
        rest += chunk
    return method, target, headers, rest[:cl]

def send_response(conn, status, reason, body_bytes, extra_headers=None):
    hdrs = [
        f"HTTP/1.1 {status} {reason}",
        "Content-Type: application/json",
        f"Content-Length: {len(body_bytes)}",
        "Connection: keep-alive",
    ]
    if extra_headers:
        for k, v in extra_headers.items():
            hdrs.append(f"{k}: {v}")
    conn.sendall(("\\r\\n".join(hdrs) + "\\r\\n\\r\\n").encode("iso-8859-1") + body_bytes)

proc_holder = []
stop_event = threading.Event()

def serve():
    try:
        if mode == "eof":
            srv.close()
            return
        while not stop_event.is_set():
            req = read_http_request(srv)
            if req is None:
                break
            method, target, headers, body = req
            req_entry = {"method": method, "target": target, "headers": headers}
            if method == "POST" and body:
                try:
                    req_entry["stage"] = json.loads(body.decode("utf-8")).get("state", {}).get("stage")
                except Exception:
                    pass
            requests_seen.append(req_entry)
            if mode == "stall":
                stop_event.wait(5)
                break
            if mode == "sigint":
                if proc_holder:
                    proc_holder[0].send_signal(signal.SIGINT)
                stop_event.wait(5)
                break
            if mode == "redirect":
                send_response(srv, 302, "Found", b"{}", {"Location": "http://127.0.0.1:9/evil"})
                break
            if mode == "http503":
                send_response(srv, 503, "Service Unavailable", b'{"error":"busy"}')
                continue
            if method == "GET" and target.split("?")[0].endswith("/v1/models"):
                payload = json.dumps({
                    "data": [{"id": "test-classifier", "capabilities": {"debias": True}}]
                }).encode("utf-8")
                send_response(srv, 200, "OK", payload)
                continue
            data = json.loads(body.decode("utf-8"))
            questions = data.get("questions", {})
            cands = data.get("state", {}).get("untrusted", {}).get("candidates", {})
            answers = {}
            for qid, qspec in questions.items():
                if qspec.get("type") == "choice":
                    probs = {"none": 0.05}
                    idx = 0
                    for cid, cdata in cands.items():
                        title = str(cdata.get("title", "")).lower()
                        probs[f"c{idx:03d}"] = 0.90 if "plain text" in title else 0.05
                        idx += 1
                    answers[qid] = {"type": "choice", "probabilities": probs}
                else:
                    cdata = cands.get(qid, {})
                    title = str(cdata.get("title", "")).lower()
                    score = 0.91 if "plain text" in title else 0.08
                    answers[qid] = {"type": "noul", "noul": score}
            payload = json.dumps({"answers": answers}).encode("utf-8")
            send_response(srv, 200, "OK", payload)
    except Exception as exc:
        server_error.append(str(exc))
    finally:
        try:
            srv.close()
        except Exception:
            pass

env = dict(os.environ)
env["PROJECTS_CONFIG"] = cfg_path
env["PROJECTS_CLASSIFIER_FD"] = str(cli.fileno())
env["XDG_STATE_HOME"] = state_dir

t = threading.Thread(target=serve, daemon=True)
t.start()

cmd = [sys.executable if False else "node", project_bin, "decision", "search", query, "--json", *extra_args]
t0 = time.monotonic()
proc = subprocess.Popen(
    cmd,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    env=env,
    pass_fds=(cli.fileno(),),
    text=True,
)
proc_holder.append(proc)
cli.close()
stdout, stderr = proc.communicate()
elapsed_ms = int((time.monotonic() - t0) * 1000)
stop_event.set()
t.join(timeout=2)

print(json.dumps({
    "exitCode": proc.returncode,
    "stdout": stdout,
    "stderr": stderr,
    "requests": requests_seen,
    "serverError": server_error,
    "elapsedMs": elapsed_ms,
}))
`;
  const res = await runCommand("/usr/bin/python3", [
    "-c",
    py,
    cfgPath,
    stateDir,
    PROJECT_BIN,
    query,
    mode,
    JSON.stringify(extraArgs),
  ]);
  assert.equal(res.status, 0, `stand-in harness failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

describe("classifier.transport fd validation and PROJECTS_CLASSIFIER_FD handling", () => {
  it("accepts transport: 'fd' without url and rejects unknown transport values", () => {
    savedEnvFd = process.env.PROJECTS_CLASSIFIER_FD;
    delete process.env.PROJECTS_CLASSIFIER_FD;

    const c = createDecisionClassifier({ transport: "fd", model: "test-classifier" }, undefined);
    assert.equal(c.model, "test-classifier");
    c.close?.();

    const withBase = createDecisionClassifier(
      { transport: "fd", model: "test-classifier", url: "http://localhost/proxy" },
      undefined,
    );
    assert.equal(withBase.model, "test-classifier");
    withBase.close?.();

    for (const badTransport of ["unix", "socket", "https", "", 42, null]) {
      assert.throws(
        () => createDecisionClassifier({ transport: badTransport, model: "test-classifier" }, undefined),
        (err) => /** @type {any} */ (err)?.code === "invalid_setting" && /** @type {any} */ (err)?.exitCode === 2,
        `expected invalid_setting for transport=${JSON.stringify(badTransport)}`,
      );
    }
  });

  it("rejects tokenFile and apiKeyEnv when classifier.transport is 'fd'", () => {
    savedEnvFd = process.env.PROJECTS_CLASSIFIER_FD;
    delete process.env.PROJECTS_CLASSIFIER_FD;

    assert.throws(
      () => createDecisionClassifier({ transport: "fd", model: "m", tokenFile: "/tmp/nonexistent" }, undefined),
      (err) => /** @type {any} */ (err)?.code === "invalid_setting" && /** @type {any} */ (err)?.exitCode === 2,
    );
    assert.throws(
      () => createDecisionClassifier({ transport: "fd", model: "m", apiKeyEnv: "SECRET_KEY" }, undefined),
      (err) => /** @type {any} */ (err)?.code === "invalid_setting" && /** @type {any} */ (err)?.exitCode === 2,
    );
  });

  it("rejects malformed, stdio, or non-socket PROJECTS_CLASSIFIER_FD with exit code 2", () => {
    savedEnvFd = process.env.PROJECTS_CLASSIFIER_FD;

    for (const badFd of ["abc", "-1", "0", "1", "2", "03", "3.5", "3 extra"]) {
      process.env.PROJECTS_CLASSIFIER_FD = badFd;
      assert.throws(
        () => createDecisionClassifier({ transport: "fd", model: "m" }, undefined),
        (err) => /** @type {any} */ (err)?.code === "invalid_setting" && /** @type {any} */ (err)?.exitCode === 2,
        `expected invalid_setting for PROJECTS_CLASSIFIER_FD=${JSON.stringify(badFd)}`,
      );
    }

    // Open a regular file descriptor (non-socket) and prove it is rejected with exit code 2.
    const root = makeTmp();
    const regularFile = join(root, "plain.txt");
    writeFileSync(regularFile, "not a socket\n");
    const fileFd = openSync(regularFile, "r");
    try {
      process.env.PROJECTS_CLASSIFIER_FD = String(fileFd);
      assert.throws(
        () => createDecisionClassifier({ transport: "fd", model: "m" }, undefined),
        (err) => /** @type {any} */ (err)?.code === "invalid_setting" && /** @type {any} */ (err)?.exitCode === 2,
      );
    } finally {
      closeSync(fileFd);
    }
  });

  it("falls back cleanly to keyword search when PROJECTS_CLASSIFIER_FD is unset, empty, or closed", async () => {
    savedEnvFd = process.env.PROJECTS_CLASSIFIER_FD;
    const root = makeTmp();
    const { settings } = makeDecisionVault(root, { transport: "fd", model: "test-classifier" });

    // Unset env var
    delete process.env.PROJECTS_CLASSIFIER_FD;
    const resUnset = await decisionSearch(settings, "SQLite cache");
    assert.equal(resUnset.state, "partial");
    assert.equal(resUnset.coverage.keywordFallback, true);
    assert.equal(resUnset.errors[0]?.code, "network_error");
    assert.equal(resUnset.hits[0]?.decisionId, DEC_SQLITE);

    // Empty env var
    process.env.PROJECTS_CLASSIFIER_FD = "   ";
    const resEmpty = await decisionSearch(settings, "SQLite cache");
    assert.equal(resEmpty.state, "partial");
    assert.equal(resEmpty.coverage.keywordFallback, true);
    assert.equal(resEmpty.errors[0]?.code, "network_error");
    assert.equal(resEmpty.hits[0]?.decisionId, DEC_SQLITE);

    // Closed / unallocated FD (EBADF) — use a high FD number so SQLite opening its cache cannot reuse it.
    process.env.PROJECTS_CLASSIFIER_FD = "999";
    const resClosed = await decisionSearch(settings, "SQLite cache");
    assert.equal(resClosed.state, "partial");
    assert.equal(resClosed.coverage.keywordFallback, true);
    assert.equal(resClosed.errors[0]?.code, "network_error");
    assert.equal(resClosed.hits[0]?.decisionId, DEC_SQLITE);
  });

  it("runs pure keyword mode when classifier is null", async () => {
    const root = makeTmp();
    const { settings } = makeDecisionVault(root, null);
    const res = await decisionSearch(settings, "SQLite cache");
    assert.equal(res.state, "complete");
    assert.equal(res.coverage.keywordFallback, false);
    assert.equal(res.hits[0]?.decisionId, DEC_SQLITE);
  });
});

describe("stand-in FD-relay partner over unnamed socketpair(AF_UNIX)", () => {
  it("runs multi-request HTTP/1.1 keep-alive (debias + screen + verify) with zero Authorization header and exits cleanly", async () => {
    const root = makeTmp();
    const { cfgPath, stateDir, vaultRoot } = makeDecisionVault(root, {
      transport: "fd",
      model: "test-classifier",
      debias: 1,
    });
    // Add 8 more decisions (10 total > default directVerifyMaxRecords of 8) so normal search executes both screen and verify stages.
    const decDir = join(vaultRoot, "projects", "alpha", "decisions");
    for (let i = 3; i <= 10; i += 1) {
      const hex = String(i).padStart(12, "0");
      writeFileSync(
        join(decDir, `2026-12-${String(i).padStart(2, "0")}-extra-topic-${i}.md`),
        [
          "---",
          'schema: "pi-decisions.record.v1"',
          `decision_id: "dec-${hex}"`,
          `date: "2026-12-${String(i).padStart(2, "0")}"`,
          "---",
          "",
          `# Extra topic ${i}`,
          "",
          "## Question",
          `How should extra topic ${i} behave?`,
          "",
          "## Owner's answer",
          `Keep extra topic ${i} isolated from log formatting.`,
          "",
        ].join("\n"),
      );
    }
    const run = await runStandInFdRelay({
      cfgPath,
      stateDir,
      query: "how are logs formatted",
      mode: "score",
    });
    assert.equal(run.exitCode, 0, `stderr: ${run.stderr}`);
    const data = JSON.parse(run.stdout);
    assert.equal(data.state, "complete");
    assert.equal(data.coverage.keywordFallback, false);
    assert.equal(data.hits[0]?.decisionId, DEC_LOGS);

    // Proves keep-alive reused the single inherited socketpair across GET /v1/models, screen POST, and verify POST.
    assert.ok(
      run.requests.length >= 3,
      `expected >= 3 HTTP requests (models + screen + verify), saw ${run.requests.length}`,
    );
    assert.equal(run.requests[0].method, "GET");
    assert.equal(run.requests[0].target, "/v1/models");
    const postStages = run.requests
      .filter((/** @type {{ method: string, stage?: string }} */ r) => r.method === "POST")
      .map((/** @type {{ method: string, stage?: string }} */ r) => r.stage);
    assert.ok(
      postStages.includes("screen"),
      `expected a screen POST request; saw stages: ${JSON.stringify(postStages)}`,
    );
    assert.ok(
      postStages.includes("verify"),
      `expected a verify POST request; saw stages: ${JSON.stringify(postStages)}`,
    );
    for (const req of run.requests) {
      if (req.method === "POST") assert.equal(req.target, "/v1/systemone?debias=1");
      assert.equal("authorization" in req.headers, false, "FD transport must send zero Authorization header");
    }
  });

  it("refuses 3xx redirects over FD transport", async () => {
    const root = makeTmp();
    const { cfgPath, stateDir } = makeDecisionVault(root, {
      transport: "fd",
      model: "test-classifier",
    });
    const run = await runStandInFdRelay({
      cfgPath,
      stateDir,
      query: "SQLite cache",
      mode: "redirect",
    });
    assert.equal(run.exitCode, 1);
    const data = JSON.parse(run.stdout);
    assert.equal(data.state, "error");
    assert.equal(data.errors[0]?.code, "redirect_refused");
  });

  it("falls back cleanly to keyword search on 503 or immediate EOF from the FD relay", async () => {
    const root = makeTmp();
    const { cfgPath, stateDir } = makeDecisionVault(root, {
      transport: "fd",
      model: "test-classifier",
    });

    const run503 = await runStandInFdRelay({ cfgPath, stateDir, query: "SQLite cache", mode: "http503" });
    assert.equal(run503.exitCode, 0, `stderr: ${run503.stderr}`);
    const data503 = JSON.parse(run503.stdout);
    assert.equal(data503.state, "partial");
    assert.equal(data503.coverage.keywordFallback, true);
    assert.equal(data503.hits[0]?.decisionId, DEC_SQLITE);

    const runEof = await runStandInFdRelay({ cfgPath, stateDir, query: "SQLite cache", mode: "eof" });
    assert.equal(runEof.exitCode, 0, `stderr: ${runEof.stderr}`);
    const dataEof = JSON.parse(runEof.stdout);
    assert.equal(dataEof.state, "partial");
    assert.equal(dataEof.coverage.keywordFallback, true);
    assert.equal(dataEof.hits[0]?.decisionId, DEC_SQLITE);
  });

  it("honors existing timeoutMs and SIGINT cancellation cleanly without hanging", async () => {
    const root = makeTmp();
    const { cfgPath, stateDir } = makeDecisionVault(root, {
      transport: "fd",
      model: "test-classifier",
      timeoutMs: 250,
    });

    const runTimeout = await runStandInFdRelay({ cfgPath, stateDir, query: "SQLite cache", mode: "stall" });
    assert.equal(runTimeout.exitCode, 0, `stderr: ${runTimeout.stderr}`);
    const dataTimeout = JSON.parse(runTimeout.stdout);
    assert.equal(dataTimeout.state, "partial");
    assert.equal(dataTimeout.coverage.keywordFallback, true);
    assert.equal(dataTimeout.errors[0]?.code, "classifier_timeout");
    assert.ok(runTimeout.elapsedMs < 4000, `expected prompt timeout, took ${runTimeout.elapsedMs}ms`);

    const rootSig = makeTmp();
    const sigEnv = makeDecisionVault(rootSig, {
      transport: "fd",
      model: "test-classifier",
      timeoutMs: 10000,
    });
    const runSigint = await runStandInFdRelay({
      cfgPath: sigEnv.cfgPath,
      stateDir: sigEnv.stateDir,
      query: "SQLite cache",
      mode: "sigint",
    });
    assert.equal(runSigint.exitCode, 1);
    const dataSigint = JSON.parse(runSigint.stdout);
    assert.equal(dataSigint.state, "cancelled");
    assert.ok(runSigint.elapsedMs < 4000, `expected prompt SIGINT exit, took ${runSigint.elapsedMs}ms`);
  });
});
