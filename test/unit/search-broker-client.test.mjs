import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { newOpId, payloadDigest } from "../../lib/io.mjs";
import {
  parseSearchBrokerSocket,
  resolveRelayMode,
  SEARCH_BROKER_ALLOWED_OPS,
  SEARCH_BROKER_SCHEMA,
} from "../../lib/search-broker-client.mjs";
import { runCommand, testSignal } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BIN_PROJECT = join(REPO, "bin", "project");
const BIN_RECORD = join(REPO, "bin", "project-record");
const BIN_FILE_DECISION = join(REPO, "bin", "project-file-decision");
const BIN_FILE_RUN = join(REPO, "bin", "project-file-run");
const BIN_RPC = join(REPO, "bin", "project-rpc");
/** A socket's path has a length limit, and the system's temporary folder can be deep. */
const SOCKETS = "/tmp/psb-";

/**
 * Starts a fake `vault-relay.v1` Unix-socket server at a per-run socket path.
 * Each CLI invocation opens its own AF_UNIX SOCK_STREAM connection to `sockPath`.
 * @param {(frame: Record<string, any>, writeFrame: (resp: Record<string, any>) => void) => void} onFrame
 * @param {{ nonListableParent?: boolean }} [opts]
 */
async function startFakeSearchBroker(onFrame, opts = {}) {
  const dir = tempDir("projects-sb-test-");
  const sockRoot = tempDir(SOCKETS);
  const sockDir = opts.nonListableParent ? join(sockRoot, "opaque") : sockRoot;
  if (opts.nonListableParent) {
    mkdirSync(sockDir, { mode: 0o700 });
  }
  const sockPath = join(sockDir, "relay.sock");
  /** @type {Record<string, any>[]} */
  const received = [];
  let connectionCount = 0;

  const server = createServer((conn) => {
    connectionCount += 1;
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const frame = JSON.parse(line);
          received.push(frame);
          onFrame(frame, (resp) => {
            if (!conn.destroyed) {
              conn.write(`${JSON.stringify(resp)}\n`);
            }
          });
        }
        nl = buf.indexOf("\n");
      }
    });
  });

  await new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(sockPath, () => res(undefined));
  });

  if (opts.nonListableParent) {
    chmodSync(sockDir, 0o111);
  }

  return {
    dir,
    sockPath,
    received,
    getConnectionCount: () => connectionCount,
    close: async () => {
      if (opts.nonListableParent) {
        try {
          chmodSync(sockDir, 0o700);
        } catch {
          // ignore
        }
      }
      await new Promise((res) => server.close(() => res(undefined)));
    },
  };
}

/**
 * Spawns one CLI command with explicit environment overrides.
 * @param {string} binPath
 * @param {string[]} args
 * @param {{ env?: Record<string, string | undefined>, cwd?: string }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function runBin(binPath, args, opts = {}) {
  const childEnv = { ...process.env, ...opts.env };
  for (const [k, v] of Object.entries(childEnv)) {
    if (v === undefined) delete childEnv[k];
  }
  const { status, stdout, stderr } = await runCommand(binPath, args, { cwd: opts.cwd ?? REPO, env: childEnv });
  return { code: status ?? 1, stdout, stderr };
}

describe("search-broker relay client mode", () => {
  it("validates PROJECTS_RELAY_MODE and SEARCH_BROKER_SOCKET strictly", () => {
    assert.equal(resolveRelayMode({}), null);
    assert.equal(resolveRelayMode({ PROJECTS_RELAY_MODE: "" }), null);
    assert.equal(resolveRelayMode({ PROJECTS_RELAY_MODE: "search-broker" }), "search-broker");
    assert.throws(
      () => resolveRelayMode({ PROJECTS_RELAY_MODE: "other-mode" }),
      (err) => /** @type {any} */ (err).exitCode === 2,
    );

    assert.equal(parseSearchBrokerSocket({ SEARCH_BROKER_SOCKET: "/tmp/relay.sock" }), "/tmp/relay.sock");
    for (const bad of [undefined, "", "   ", "relay.sock", "./relay.sock", "../relay.sock", "/tmp/bad\0.sock"]) {
      assert.throws(
        () => parseSearchBrokerSocket({ SEARCH_BROKER_SOCKET: bad }),
        (err) => /** @type {any} */ (err).code === "relay_unavailable" && /** @type {any} */ (err).exitCode === 1,
      );
    }
    // Legacy SEARCH_BROKER_FD alone is rejected because FD mode is removed
    assert.throws(
      () => parseSearchBrokerSocket({ SEARCH_BROKER_FD: "3" }),
      (err) => /** @type {any} */ (err).code === "relay_unavailable" && /** @type {any} */ (err).exitCode === 1,
    );
    assert.equal(SEARCH_BROKER_ALLOWED_OPS.size, 9);
  });

  it("executes all 9 allowed commands over SEARCH_BROKER_SOCKET in a non-listable folder without reading settings.json", async () => {
    const broker = await startFakeSearchBroker(
      (frame, reply) => {
        const base = { schema: SEARCH_BROKER_SCHEMA, reqId: frame.reqId, ok: true, status: 200 };
        switch (frame.op) {
          case "project.list":
            reply({
              ...base,
              result: [{ vault: "sys", slug: "demo", key: "dm", status: "active", sealed: false }],
            });
            return;
          case "project.show":
            reply({
              ...base,
              result: { vault: "sys", slug: frame.params.slug, key: "dm", status: "active" },
            });
            return;
          case "ticket.list":
            reply({
              ...base,
              result: [{ id: "dm-1", status: "open", vault: "sys", project: "demo", title: "First task" }],
            });
            return;
          case "decision.search":
            reply({
              ...base,
              result: {
                vault: "sys",
                mode: "keyword",
                state: "complete",
                hits: [],
                supplementalLexical: [],
                relatedNewer: [],
                errors: [],
                coverage: {
                  scanErrors: [],
                  keywordFallback: false,
                  batchesFailed: 0,
                  skippedTooLarge: 0,
                  amendmentTraversalTruncated: false,
                },
              },
            });
            return;
          case "decision.list":
            reply({
              ...base,
              result: { vault: "sys", items: [], coverage: { scanErrors: [] } },
            });
            return;
          case "decision.show":
            reply({
              ...base,
              result: {
                title: "Pick transport",
                decisionId: "dec-abcdefabcdef",
                recordKey: "2026-01-02-pick-transport.md",
                vault: "sys",
                project: "demo",
                archived: false,
                date: "2026-01-02",
                path: "projects/demo/decisions/2026-01-02-pick-transport.md",
                ownerWords: "Use a per-run Unix socket path.",
                rawBase64: Buffer.from("# Raw decision\n", "utf8").toString("base64"),
              },
            });
            return;
          case "record.list":
            reply({
              ...base,
              result: [{ id: "err-alpha", kind: "error", status: "open", title: "Timeout" }],
            });
            return;
          case "record.error":
          case "record.carry":
            reply({
              ...base,
              result: {
                kind: frame.op === "record.error" ? "error" : "carry",
                id: frame.op === "record.error" ? "err-beta" : "car-alpha",
                path: "records/errors/err-beta.md",
              },
            });
            return;
          default:
            reply({
              schema: SEARCH_BROKER_SCHEMA,
              reqId: frame.reqId,
              ok: false,
              status: 403,
              code: "denied",
              exitCode: 2,
              error: "Access denied.",
            });
        }
      },
      { nonListableParent: true },
    );

    try {
      // Plant a broken settings.json AND a local vault in cwd to prove relay mode NEVER reads either.
      const brokenCfg = join(broker.dir, "broken-settings.json");
      writeFileSync(brokenCfg, "{not valid json!!!", "utf8");
      const localVault = join(broker.dir, "local-cwd");
      mkdirSync(join(localVault, "projects", "local-only"), { recursive: true });
      writeFileSync(
        join(localVault, "projects", "local-only", "PROJECT.md"),
        "---\nschema: projects.charter.v1\nslug: local-only\nstatus: active\n---\n# Local\n",
        "utf8",
      );

      const env = {
        PROJECTS_RELAY_MODE: "search-broker",
        SEARCH_BROKER_SOCKET: broker.sockPath,
        PROJECTS_CONFIG: brokenCfg,
        XDG_CONFIG_HOME: broker.dir,
      };
      const opts = { env, cwd: localVault };

      const rList = await runBin(BIN_PROJECT, ["list", "--config", brokenCfg, "--json"], opts);
      assert.equal(rList.code, 0, rList.stderr);
      assert.equal(JSON.parse(rList.stdout)[0].slug, "demo");

      const rShow = await runBin(BIN_PROJECT, ["show", "demo", "--json"], opts);
      assert.equal(rShow.code, 0, rShow.stderr);
      assert.equal(JSON.parse(rShow.stdout).slug, "demo");

      const rTickets = await runBin(BIN_PROJECT, ["ticket", "list", "demo", "--json"], opts);
      assert.equal(rTickets.code, 0, rTickets.stderr);
      assert.equal(JSON.parse(rTickets.stdout)[0].id, "dm-1");

      const rSearch = await runBin(BIN_PROJECT, ["decision", "search", "transport", "--vault", "sys", "--json"], opts);
      assert.equal(rSearch.code, 0, rSearch.stderr);
      assert.deepEqual(JSON.parse(rSearch.stdout).hits, []);

      const rDecList = await runBin(BIN_PROJECT, ["decision", "list", "--vault", "sys", "--json"], opts);
      assert.equal(rDecList.code, 0, rDecList.stderr);
      assert.deepEqual(JSON.parse(rDecList.stdout).items, []);

      const rDecShowRaw = await runBin(BIN_PROJECT, ["decision", "show", "dec-abcdefabcdef", "--raw"], opts);
      assert.equal(rDecShowRaw.code, 0, rDecShowRaw.stderr);
      assert.equal(rDecShowRaw.stdout, "# Raw decision\n");

      const rRecList = await runBin(BIN_RECORD, ["list", "--kind", "error", "--json"], opts);
      assert.equal(rRecList.code, 0, rRecList.stderr);
      assert.equal(JSON.parse(rRecList.stdout)[0].id, "err-alpha");

      const errOpId = newOpId();
      const rRecErr = await runBin(
        BIN_RECORD,
        ["error", "--title", "Disk stall", "--project", "demo", "--op-id", errOpId, "--json"],
        opts,
      );
      assert.equal(rRecErr.code, 0, rRecErr.stderr);
      assert.equal(JSON.parse(rRecErr.stdout).id, "err-beta");

      const carryOpId = newOpId();
      const rRecCarry = await runBin(
        BIN_RECORD,
        ["carry", "--title", "Share helper", "--dedup-key", "share-helper", "--op-id", carryOpId, "--json"],
        opts,
      );
      assert.equal(rRecCarry.code, 0, rRecCarry.stderr);
      assert.equal(JSON.parse(rRecCarry.stdout).id, "car-alpha");

      // Each CLI call opens its own connection and generates a unique reqId
      assert.equal(broker.getConnectionCount(), 9);
      assert.equal(broker.received.length, 9);
      const uniqueReqIds = new Set(broker.received.map((f) => f.reqId));
      assert.equal(uniqueReqIds.size, 9);

      // Verify exact wire opIds and canonical payloadDigests were attached for record.error and record.carry
      const errFrame = broker.received.find((f) => f.op === "record.error");
      assert.ok(errFrame);
      assert.equal(errFrame.schema, SEARCH_BROKER_SCHEMA);
      assert.equal(errFrame.params.opId, errOpId);
      const { opId: _eOp, payloadDigest: eDigest, ...errArgs } = errFrame.params;
      assert.equal(eDigest, payloadDigest({ op: "record.error", params: errArgs }));

      const carryFrame = broker.received.find((f) => f.op === "record.carry");
      assert.ok(carryFrame);
      assert.equal(carryFrame.params.opId, carryOpId);
      const { opId: _cOp, payloadDigest: cDigest, ...carryArgs } = carryFrame.params;
      assert.equal(cDigest, payloadDigest({ op: "record.carry", params: carryArgs }));
      assert.equal(carryFrame.params.dedupKey, "share-helper");
    } finally {
      await broker.close();
    }
  });

  it("fails closed locally with exit 2 and opens zero connections on write and owner-only commands", async () => {
    const broker = await startFakeSearchBroker((_frame, _reply) => {
      throw new Error("no frame should be sent for locally refused commands");
    });

    try {
      const env = { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: broker.sockPath };
      const opts = { env };

      const refusedProjectCmds = [
        ["new", "new-proj"],
        ["archive", "demo"],
        ["rename", "demo", "demo-renamed"],
        ["open", "demo"],
        ["path", "demo"],
        ["check"],
        ["unassigned", "list"],
        ["unassigned", "assign", "id-1", "--project", "demo"],
        ["charter", "set", "demo", "--status", "paused"],
        ["ticket", "new", "demo", "--title", "Nope", "--body-file", "/nonexistent/secret.txt"],
        ["ticket", "claim", "dm-1"],
        ["ticket", "close", "dm-1"],
        ["extract-run", "/tmp/x", "--to", "/tmp/y"],
        ["rebuild-run-index", "demo"],
        ["recover-ops"],
        ["recover-runs"],
        ["reconcile-decisions", "--source-dir", "/tmp/x", "--dry-run"],
        ["reconcile-runs", "--source-dir", "/tmp/x", "--dry-run"],
      ];

      for (const args of refusedProjectCmds) {
        const res = await runBin(BIN_PROJECT, args, opts);
        assert.equal(res.code, 2, `Expected exit 2 for project ${args.join(" ")}, got ${res.code}: ${res.stderr}`);
        assert.match(res.stderr, /Access denied/i);
      }

      const resResolve = await runBin(BIN_RECORD, ["resolve", "err-alpha", "--resolution", "nope"], opts);
      assert.equal(resResolve.code, 2, resResolve.stderr);
      assert.match(resResolve.stderr, /Access denied/i);

      for (const [bin, args] of [
        [BIN_FILE_DECISION, []],
        [BIN_FILE_RUN, ["/tmp/fake-run"]],
        [BIN_RPC, []],
      ]) {
        const res = await runBin(/** @type {string} */ (bin), /** @type {string[]} */ (args), opts);
        assert.equal(res.code, 2, `Expected exit 2 for ${bin}, got ${res.code}: ${res.stderr}`);
        assert.match(res.stderr, /Access denied/i);
      }

      assert.equal(broker.getConnectionCount(), 0);
      assert.equal(broker.received.length, 0);
    } finally {
      await broker.close();
    }
  });

  it("maps uniform 403/400/409/503 errors, fails closed on missing socket, and sends cancel frame on the same connection on SIGINT", async () => {
    // 1. Missing socket path fails closed with exit 1 and zero local fallback even when cwd has a real vault
    const cwdVault = tempDir("projects-sb-nosock-");
    mkdirSync(join(cwdVault, "projects", "secret-local"), { recursive: true });
    writeFileSync(
      join(cwdVault, "projects", "secret-local", "PROJECT.md"),
      "---\nschema: projects.charter.v1\nslug: secret-local\nstatus: active\n---\n# Secret\n",
      "utf8",
    );
    const rMissing = await runBin(BIN_PROJECT, ["list", "--json"], {
      cwd: cwdVault,
      env: { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: undefined },
    });
    assert.equal(rMissing.code, 1);
    assert.equal(rMissing.stdout, "");

    // 2. Status code mapping (403 -> exit 2, 409 -> exit 4, 503 -> exit 1) + SIGINT cancel on same connection
    let cancelSeen = false;
    let searchStartedResolve = /** @type {(() => void) | null} */ (null);
    const searchStarted = new Promise((r) => {
      searchStartedResolve = () => r(undefined);
    });
    const broker = await startFakeSearchBroker((frame, reply) => {
      if (frame.op === "cancel") {
        cancelSeen = true;
        return;
      }
      if (frame.op === "decision.show") {
        reply({
          schema: SEARCH_BROKER_SCHEMA,
          reqId: frame.reqId,
          ok: false,
          status: 403,
          code: "denied",
          exitCode: 2,
          error: "Access denied.",
        });
        return;
      }
      if (frame.op === "record.error") {
        reply({
          schema: SEARCH_BROKER_SCHEMA,
          reqId: frame.reqId,
          ok: false,
          status: 409,
          code: "op_id_conflict",
          exitCode: 4,
          error: "Operation ID conflict.",
        });
        return;
      }
      if (frame.op === "record.carry") {
        reply({
          schema: SEARCH_BROKER_SCHEMA,
          reqId: frame.reqId,
          ok: false,
          status: 400,
          code: "invalid_request",
          exitCode: 2,
          error: "Invalid request.",
        });
        return;
      }
      if (frame.op === "project.list") {
        reply({
          schema: SEARCH_BROKER_SCHEMA,
          reqId: frame.reqId,
          ok: false,
          status: 503,
          code: "unavailable",
          exitCode: 1,
          error: "Service unavailable.",
        });
        return;
      }
      if (frame.op === "decision.search") {
        searchStartedResolve?.();
        // Hold response open until SIGINT cancel frame arrives on the same connection
      }
    });

    try {
      const env = { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: broker.sockPath };
      const opts = { env, cwd: cwdVault };

      // Out-of-scope and nonexistent decision IDs produce identical exit code and stderr
      const rOutOfScope = await runBin(BIN_PROJECT, ["decision", "show", "dec-abcdefabcdef"], opts);
      const rNonexistent = await runBin(BIN_PROJECT, ["decision", "show", "dec-fedcbafedcba"], opts);
      assert.equal(rOutOfScope.code, 2);
      assert.equal(rNonexistent.code, 2);
      assert.equal(rOutOfScope.stderr, rNonexistent.stderr);

      const rConflict = await runBin(BIN_RECORD, ["error", "--title", "Dup op"], opts);
      assert.equal(rConflict.code, 4);

      const rInvalid = await runBin(BIN_RECORD, ["carry", "--title", "Bad carry"], opts);
      assert.equal(rInvalid.code, 2);

      const rUnavail = await runBin(BIN_PROJECT, ["list"], opts);
      assert.equal(rUnavail.code, 1);

      const connectionsBeforeSearch = broker.getConnectionCount();
      // SIGINT during decision.search sends a cancel frame with the same reqId on the same connection before exiting
      const child = spawn(BIN_PROJECT, ["decision", "search", "slow query"], {
        cwd: cwdVault,
        env: { ...process.env, ...env },
        signal: testSignal(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      await searchStarted;
      child.kill("SIGINT");
      const exitCode = await new Promise((r) => child.once("close", (code) => r(code ?? 1)));
      assert.equal(exitCode, 1);
      // Give the fake broker socket a tick to receive the cancel frame
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(cancelSeen, true);
      assert.equal(broker.getConnectionCount(), connectionsBeforeSearch + 1);
      const searchFrame = broker.received.find((f) => f.op === "decision.search");
      // The relay knows which vaults its caller may read, and refuses a field that it does not know.
      assert.deepEqual([searchFrame?.params.vault ?? null, "allVaults" in (searchFrame?.params ?? {})], [null, false]);
      const cancelFrame = broker.received.find((f) => f.op === "cancel");
      assert.ok(searchFrame && cancelFrame);
      assert.equal(cancelFrame.reqId, searchFrame.reqId);
    } finally {
      await broker.close();
    }
  });

  it("fails closed on nonexistent/regular-file/refused sockets and malformed/truncated relay frames, and decodes split UTF-8 chunks", async () => {
    const dir = tempDir(SOCKETS);

    // 1. Nonexistent socket path -> exit 1
    const rMissingPath = await runBin(BIN_PROJECT, ["list", "--json"], {
      env: { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: join(dir, "missing.sock") },
    });
    assert.equal(rMissingPath.code, 1);

    // 2. Relative socket path -> exit 1
    const rRelative = await runBin(BIN_PROJECT, ["list", "--json"], {
      env: { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: "relay.sock" },
    });
    assert.equal(rRelative.code, 1);

    // 3. Regular file at socket path -> exit 1
    const regularPath = join(dir, "not-a-socket.txt");
    writeFileSync(regularPath, "hello\n", "utf8");
    const rFile = await runBin(BIN_PROJECT, ["list", "--json"], {
      env: { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: regularPath },
    });
    assert.equal(rFile.code, 1);

    // 4. Raw socket server testing malformed JSON, wrong schema, wrong reqId, missing result,
    // split multi-byte UTF-8, truncated unterminated response frame, and bare EOF
    const sockPath = join(dir, "edge.sock");
    let step = 0;
    const server = createServer((conn) => {
      let buf = "";
      conn.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const frame = JSON.parse(line);
            step += 1;
            if (step === 1) {
              conn.write("{not-json\n");
            } else if (step === 2) {
              conn.write(`${JSON.stringify({ schema: "wrong.v1", reqId: frame.reqId, ok: true, result: [] })}\n`);
            } else if (step === 3) {
              conn.write(
                `${JSON.stringify({ schema: SEARCH_BROKER_SCHEMA, reqId: "other-req", ok: true, result: [] })}\n`,
              );
            } else if (step === 4) {
              // Success frame missing required result field must be rejected
              conn.write(`${JSON.stringify({ schema: SEARCH_BROKER_SCHEMA, reqId: frame.reqId, ok: true })}\n`);
            } else if (step === 5) {
              // Split a 3-byte UTF-8 character ("日本語") across two raw Buffer writes
              const payload = Buffer.from(
                `${JSON.stringify({
                  schema: SEARCH_BROKER_SCHEMA,
                  reqId: frame.reqId,
                  ok: true,
                  status: 200,
                  result: [{ vault: "sys", slug: "demo", key: "dm", status: "active", purpose: "日本語テスト" }],
                })}\n`,
                "utf8",
              );
              const marker = payload.indexOf(Buffer.from("日本語", "utf8"));
              conn.write(payload.subarray(0, marker + 1));
              setTimeout(() => {
                if (!conn.destroyed) conn.write(payload.subarray(marker + 1));
              }, 15);
            } else if (step === 6) {
              // Truncated/unterminated JSON frame without trailing newline followed by EOF
              conn.end(
                JSON.stringify({
                  schema: SEARCH_BROKER_SCHEMA,
                  reqId: frame.reqId,
                  ok: true,
                  status: 200,
                  result: [],
                }),
              );
            } else if (step === 7) {
              // Bare premature EOF with zero bytes
              conn.destroy();
            }
          }
          nl = buf.indexOf("\n");
        }
      });
    });

    await new Promise((res, rej) => {
      server.once("error", rej);
      server.listen(sockPath, () => res(undefined));
    });

    try {
      const opts = {
        env: { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: sockPath },
      };
      assert.equal((await runBin(BIN_PROJECT, ["list", "--json"], opts)).code, 1);
      assert.equal((await runBin(BIN_PROJECT, ["list", "--json"], opts)).code, 1);
      assert.equal((await runBin(BIN_PROJECT, ["list", "--json"], opts)).code, 1);
      assert.equal((await runBin(BIN_PROJECT, ["list", "--json"], opts)).code, 1);

      const rUtf8 = await runBin(BIN_PROJECT, ["list", "--json"], opts);
      assert.equal(rUtf8.code, 0, rUtf8.stderr);
      assert.equal(JSON.parse(rUtf8.stdout)[0].purpose, "日本語テスト");

      const rTruncated = await runBin(BIN_PROJECT, ["list", "--json"], opts);
      assert.equal(rTruncated.code, 1);
      assert.equal(rTruncated.stdout, "");

      const rEof = await runBin(BIN_PROJECT, ["list", "--json"], opts);
      assert.equal(rEof.code, 1);
      assert.equal(rEof.stdout, "");
    } finally {
      await new Promise((res) => server.close(() => res(undefined)));
    }

    // 5. Existing socket file with no listener (stale socket -> ECONNREFUSED) fails closed with exit 1
    const staleSockPath = join(dir, "stale.sock");
    await new Promise((res, rej) => {
      const killer = spawn(
        process.execPath,
        [
          "-e",
          'const net = require("node:net"); net.createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"));',
          staleSockPath,
        ],
        { signal: testSignal(), stdio: "ignore" },
      );
      killer.once("error", rej);
      killer.once("close", () => res(undefined));
    });
    assert.equal(lstatSync(staleSockPath).isSocket(), true);
    const rRefused = await runBin(BIN_PROJECT, ["list", "--json"], {
      env: { PROJECTS_RELAY_MODE: "search-broker", SEARCH_BROKER_SOCKET: staleSockPath },
    });
    assert.equal(rRefused.code, 1);
  });
});
