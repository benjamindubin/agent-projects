// Verified descriptor-relative decision reader and POSIX flock generation lease adapter.
// Delegates openat/O_NOFOLLOW/O_NONBLOCK/fstat/kernel-fd-path checks and flock leases to lib/decision-fs-helper.py.
import { execFileSync, spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { resolveWithExistingRealpath } from "./io.mjs";
import { findProgram } from "./programs.mjs";
import { SETTINGS_DEFAULTS } from "./settings.mjs";

const HELPER_PATH = join(dirname(fileURLToPath(import.meta.url)), "decision-fs-helper.py");

/**
 * @typedef {{
 *   recordKey: string,
 *   vault: string,
 *   archived: boolean,
 *   projectSlug: string,
 *   filename: string,
 *   relPath: string,
 *   canonicalPath: string,
 *   dev: string,
 *   ino: string,
 *   mtimeNs: string,
 *   ctimeNs: string,
 *   sizeBytes: number,
 * }} VerifiedLeafStat
 *
 * @typedef {{
 *   path: string,
 *   recordKey: string | null,
 *   projectSlug: string | null,
 *   archived: boolean,
 *   code: string,
 *   message: string,
 * }} DecisionScanError
 *
 * @typedef {{
 *   ok: boolean,
 *   code?: string,
 *   message?: string,
 *   vaultRootReal?: string,
 *   rootDev?: string | null,
 *   rootIno?: string | null,
 *   verified: VerifiedLeafStat[],
 *   unverifiedKeys: string[],
 *   unverifiedSubtrees: { archived: boolean, projectSlug: string, code: string, message: string }[],
 *   enumeratedZones: boolean[],
 *   confirmedAbsentProjects: { archived: boolean, projectSlug: string }[],
 *   enumeratedSubtrees: { archived: boolean, projectSlug: string, filenames: string[] }[],
 *   scanErrors: DecisionScanError[],
 * }} VaultDecisionScanResult
 *
 * @typedef {{
 *   ok: true,
 *   sha256: string,
 *   content: string,
 *   contentBase64?: string,
 *   canonicalPath: string,
 *   dev: string,
 *   ino: string,
 *   mtimeNs: string,
 *   ctimeNs: string,
 *   sizeBytes: number,
 * } | {
 *   ok: false,
 *   code: string,
 *   message: string,
 * }} VerifiedDecisionReadResult
 */

/**
 * Builds the unique zone-qualified synthetic key for a decision file.
 * @param {string} vaultName
 * @param {boolean} archived
 * @param {string} projectSlug
 * @param {string} filename
 * @returns {string}
 */
export function makeDecisionRecordKey(vaultName, archived, projectSlug, filename) {
  return `file:${vaultName}:${archived ? "archived" : "active"}:${projectSlug}/${filename}`;
}

/**
 * Parses a zone-qualified synthetic key (`file:<vault>:<active|archived>:<slug>/<filename>`).
 * @param {string} recordKey
 * @returns {{ vault: string, archived: boolean, projectSlug: string, filename: string } | null}
 */
export function parseDecisionRecordKey(recordKey) {
  const m = /^file:([^:]+):(active|archived):([^/]+)\/([^/]+)$/.exec(recordKey);
  if (!m?.[1] || !m[2] || !m[3] || !m[4]) return null;
  return {
    vault: m[1],
    archived: m[2] === "archived",
    projectSlug: m[3],
    filename: m[4],
  };
}

/**
 * Resolves links in the folders above `vaultRoot`, but never a link at `vaultRoot` itself, so
 * `open_pinned_root(..., O_NOFOLLOW)` always rejects a symlinked vault root. A root that is not a link gets the
 * spelling stored on disk, because the helper compares it with the kernel's path byte for byte.
 * @param {string} vaultRoot
 * @returns {string}
 */
export function canonicalVaultRoot(vaultRoot) {
  const abs = resolve(vaultRoot);
  const parent = dirname(abs);
  if (parent === abs) return abs;
  const spelled = join(resolveWithExistingRealpath(parent), basename(abs));
  try {
    const before = lstatSync(spelled, { bigint: true });
    if (before.isSymbolicLink()) return spelled;
    const real = realpathSync.native(spelled);
    const after = lstatSync(real, { bigint: true });
    // A link put in place of the root between these calls leads to another folder. Keep the refusal for it.
    return after.dev === before.dev && after.ino === before.ino ? real : spelled;
  } catch {
    // The root is missing or closed to this user. The caller's own check reports that.
    return spelled;
  }
}

/**
 * @param {string} vaultRoot
 * @param {boolean} hasPinnedIdentity
 * @returns {string}
 */
function prepareRootForHelper(vaultRoot, hasPinnedIdentity) {
  return hasPinnedIdentity ? vaultRoot : canonicalVaultRoot(vaultRoot);
}

/**
 * How to start the helper. `-I` keeps Python from loading modules named by PYTHONPATH or found beside the script.
 * The helper imports only the standard library.
 * @param {string[]} args
 */
function helperCommand(args) {
  const { file, env } = findProgram("python3");
  return { file, args: ["-I", HELPER_PATH, ...args], env };
}

/**
 * Invokes the Python 3 descriptor-relative helper synchronously with JSON stdin/stdout.
 * Fails closed if python3 is unavailable or returns invalid output.
 * @param {"scan" | "scan-projects" | "read-batch" | "try-reclaim"} mode
 * @param {Record<string, unknown>} payload
 * @returns {any}
 */
function runHelperSync(mode, payload) {
  try {
    const helper = helperCommand([mode]);
    const out = execFileSync(helper.file, helper.args, {
      env: helper.env,
      input: JSON.stringify(payload),
      encoding: "utf8",
      maxBuffer: Number.POSITIVE_INFINITY,
    });
    return JSON.parse(out.trim());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, code: "helper_failed", message: msg };
  }
}

/**
 * Scans a single vault's project decision directories via verified descriptor-relative openat traversal.
 * @param {{
 *   vaultName: string,
 *   vaultRoot: string,
 *   expectedRootDev?: string | null,
 *   expectedRootIno?: string | null,
 *   projectsDir: string,
 *   archiveDir: string,
 *   projectPaths?: string[],
 *   includeArchived?: boolean,
 *   cachedProjects?: { archived: boolean, projectSlug: string }[],
 *   readConcurrency?: number,
 *   testHooks?: Record<string, unknown>,
 * }} opts `readConcurrency` is `decisionReadConcurrency` of the settings
 * @returns {VaultDecisionScanResult}
 */
export function scanVaultDecisions(opts) {
  const hasPinned = opts.expectedRootDev != null || opts.expectedRootIno != null;
  const raw = runHelperSync("scan", {
    vaultName: opts.vaultName,
    vaultRoot: prepareRootForHelper(opts.vaultRoot, hasPinned),
    ...(opts.expectedRootDev != null ? { expectedRootDev: opts.expectedRootDev } : {}),
    ...(opts.expectedRootIno != null ? { expectedRootIno: opts.expectedRootIno } : {}),
    projectsDir: opts.projectsDir,
    archiveDir: opts.archiveDir,
    projectPaths: opts.projectPaths,
    includeArchived: Boolean(opts.includeArchived),
    cachedProjects: opts.cachedProjects ?? [],
    readConcurrency: opts.readConcurrency ?? SETTINGS_DEFAULTS.decisionReadConcurrency,
    ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
  });
  if (raw?.ok !== true) {
    return {
      ok: false,
      code: String(raw?.code ?? "helper_failed"),
      message: String(raw?.message ?? "descriptor-relative scan failed"),
      verified: [],
      unverifiedKeys: [],
      unverifiedSubtrees: [],
      enumeratedZones: [],
      confirmedAbsentProjects: [],
      enumeratedSubtrees: [],
      scanErrors: [],
    };
  }
  return raw;
}

/**
 * Confined descriptor-relative scan of `PROJECT.md` charters in one vault (refusing symlinks and FIFOs).
 * @param {{
 *   vaultRoot: string,
 *   expectedRootDev?: string | null,
 *   expectedRootIno?: string | null,
 *   projectsDir: string,
 *   archiveDir: string,
 *   projectPaths?: string[],
 *   includeArchived?: boolean,
 *   testHooks?: Record<string, unknown>,
 * }} opts
 * @returns {{
 *   ok: boolean,
 *   code?: string,
 *   message?: string,
 *   vaultRootReal?: string,
 *   rootDev?: string | null,
 *   rootIno?: string | null,
 *   projects: { slug: string, archived: boolean, rawCharter: string }[],
 * }}
 */
export function scanVaultProjectCharters(opts) {
  const hasPinned = opts.expectedRootDev != null || opts.expectedRootIno != null;
  const raw = runHelperSync("scan-projects", {
    vaultRoot: prepareRootForHelper(opts.vaultRoot, hasPinned),
    ...(opts.expectedRootDev != null ? { expectedRootDev: opts.expectedRootDev } : {}),
    ...(opts.expectedRootIno != null ? { expectedRootIno: opts.expectedRootIno } : {}),
    projectsDir: opts.projectsDir,
    archiveDir: opts.archiveDir,
    projectPaths: opts.projectPaths,
    includeArchived: Boolean(opts.includeArchived),
    ...(opts.testHooks ? { testHooks: opts.testHooks } : {}),
  });
  if (raw?.ok !== true) {
    return {
      ok: false,
      code: String(raw?.code ?? "helper_failed"),
      message: String(raw?.message ?? "confined project charter scan failed"),
      projects: [],
    };
  }
  return raw;
}

/**
 * Reads a batch of verified decision files through descriptor-relative openat/fstat/kernel-fd-path checks.
 * Uses `maxBuffer: Infinity` so no file or batch size limit refuses a valid read.
 * @param {{
 *   vaultRoot: string,
 *   expectedRootDev?: string | null,
 *   expectedRootIno?: string | null,
 *   includeRawBase64?: boolean,
 *   items: {
 *     zoneDir: string,
 *     projectSlug: string,
 *     filename: string,
 *     testHookRenameAncestor?: { from: string, to: string },
 *   }[],
 * }} opts
 * @returns {{ ok: boolean, code?: string, message?: string, results: VerifiedDecisionReadResult[] }}
 */
export function readVerifiedDecisionBatch(opts) {
  if (opts.items.length === 0) {
    return { ok: true, results: [] };
  }
  const hasPinned = opts.expectedRootDev != null || opts.expectedRootIno != null;
  const raw = runHelperSync("read-batch", {
    vaultRoot: prepareRootForHelper(opts.vaultRoot, hasPinned),
    ...(opts.expectedRootDev != null ? { expectedRootDev: opts.expectedRootDev } : {}),
    ...(opts.expectedRootIno != null ? { expectedRootIno: opts.expectedRootIno } : {}),
    ...(opts.includeRawBase64 ? { includeRawBase64: true } : {}),
    items: opts.items.map((it) => ({
      zoneDir: it.zoneDir,
      projectSlug: it.projectSlug,
      filename: it.filename,
      ...(it.testHookRenameAncestor ? { testHookRenameAncestor: it.testHookRenameAncestor } : {}),
    })),
  });
  if (raw?.ok !== true || !Array.isArray(raw.results)) {
    return {
      ok: false,
      code: String(raw?.code ?? "helper_failed"),
      message: String(raw?.message ?? "descriptor-relative read batch failed"),
      results: [],
    };
  }
  return { ok: true, results: raw.results };
}

/**
 * Streams a batch of verified decision files one NDJSON line at a time over `spawn` so neither Python nor Node
 * buffers an entire vault in memory and no output-size limit can fail large vaults.
 * Callers must only commit side effects after this resolves with `{ ok: true }` (after final root recheck).
 * @param {{
 *   vaultRoot: string,
 *   expectedRootDev?: string | null,
 *   expectedRootIno?: string | null,
 *   includeRawBase64?: boolean,
 *   readConcurrency?: number,
 *   items: {
 *     zoneDir: string,
 *     projectSlug: string,
 *     filename: string,
 *     testHookRenameAncestor?: { from: string, to: string },
 *   }[],
 * }} opts `readConcurrency` is `decisionReadConcurrency` of the settings
 * @param {(index: number, result: VerifiedDecisionReadResult) => void} onItem
 * @returns {Promise<{ ok: boolean, code?: string, message?: string, vaultRootReal?: string, rootDev?: string | null, rootIno?: string | null }>}
 */
export async function streamVerifiedDecisionBatch(opts, onItem) {
  if (opts.items.length === 0) {
    return { ok: true };
  }
  const hasPinned = opts.expectedRootDev != null || opts.expectedRootIno != null;
  const payload = {
    vaultRoot: prepareRootForHelper(opts.vaultRoot, hasPinned),
    ...(opts.expectedRootDev != null ? { expectedRootDev: opts.expectedRootDev } : {}),
    ...(opts.expectedRootIno != null ? { expectedRootIno: opts.expectedRootIno } : {}),
    ...(opts.includeRawBase64 ? { includeRawBase64: true } : {}),
    readConcurrency: opts.readConcurrency ?? SETTINGS_DEFAULTS.decisionReadConcurrency,
    items: opts.items.map((it) => ({
      zoneDir: it.zoneDir,
      projectSlug: it.projectSlug,
      filename: it.filename,
      ...(it.testHookRenameAncestor ? { testHookRenameAncestor: it.testHookRenameAncestor } : {}),
    })),
  };

  const helper = helperCommand(["read-stream"]);
  const child = spawn(helper.file, helper.args, {
    env: helper.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  /** @type {string[]} */
  const stderrChunks = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrChunks.push(String(chunk));
  });

  /** @type {Error | null} */
  let spawnErr = null;
  const closePromise = new Promise((resolveClose) => {
    child.once("error", (err) => {
      spawnErr = err;
      resolveClose({ code: null, signal: null });
    });
    child.once("close", (code, signal) => {
      resolveClose({ code, signal });
    });
  });

  child.stdin.on("error", () => {
    // Child may exit early on open error before reading full stdin.
  });
  child.stdin.end(JSON.stringify(payload), "utf8");

  let receivedItems = 0;
  /** @type {{ ok?: boolean, code?: string, message?: string, vaultRootReal?: string, rootDev?: string | null, rootIno?: string | null } | null} */
  let doneFrame = null;
  /** @type {string | null} */
  let protocolErr = null;
  let readToEnd = false;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (err) {
        protocolErr = err instanceof Error ? err.message : String(err);
        break;
      }
      if (
        frame?.type === "item" &&
        typeof frame.index === "number" &&
        frame.result &&
        typeof frame.result === "object"
      ) {
        onItem(frame.index, frame.result);
        receivedItems += 1;
      } else if (frame?.type === "done") {
        doneFrame = frame;
      } else {
        protocolErr = "unexpected frame from read-stream helper";
        break;
      }
    }
    readToEnd = protocolErr === null;
  } finally {
    rl.close();
    if (!readToEnd) {
      // Nobody reads the pipe any more, so a helper that still writes to it would wait forever.
      child.stdout.destroy();
      child.kill();
      await closePromise;
    }
  }

  const exitInfo = await closePromise;
  if (spawnErr) {
    const err = /** @type {Error} */ (spawnErr);
    return { ok: false, code: "helper_failed", message: err.message };
  }
  if (protocolErr) {
    return { ok: false, code: "helper_failed", message: protocolErr };
  }
  if (doneFrame?.ok !== true) {
    const stderrText = stderrChunks.join("").trim();
    return {
      ok: false,
      code: String(doneFrame?.code ?? "helper_failed"),
      message: String(doneFrame?.message ?? (stderrText || `helper exited (${exitInfo.code ?? exitInfo.signal})`)),
    };
  }
  if (receivedItems !== opts.items.length) {
    return {
      ok: false,
      code: "helper_failed",
      message: `expected ${opts.items.length} streamed file results, received ${receivedItems}`,
    };
  }
  return {
    ok: true,
    ...(doneFrame.vaultRootReal !== undefined ? { vaultRootReal: doneFrame.vaultRootReal } : {}),
    ...(doneFrame.rootDev !== undefined ? { rootDev: doneFrame.rootDev } : {}),
    ...(doneFrame.rootIno !== undefined ? { rootIno: doneFrame.rootIno } : {}),
  };
}

/**
 * Reads a single verified decision file directly from disk through the race-safe descriptor-relative helper.
 * Used for `project decision show --raw` and targeted verification.
 * @param {{
 *   vaultRoot: string,
 *   expectedRootDev?: string | null,
 *   expectedRootIno?: string | null,
 *   zoneDir: string,
 *   projectSlug: string,
 *   filename: string,
 *   includeRawBase64?: boolean,
 *   testHookRenameAncestor?: { from: string, to: string },
 * }} opts
 * @returns {VerifiedDecisionReadResult}
 */
export function readVerifiedDecisionFile(opts) {
  const batch = readVerifiedDecisionBatch({
    vaultRoot: opts.vaultRoot,
    ...(opts.expectedRootDev != null ? { expectedRootDev: opts.expectedRootDev } : {}),
    ...(opts.expectedRootIno != null ? { expectedRootIno: opts.expectedRootIno } : {}),
    ...(opts.includeRawBase64 ? { includeRawBase64: true } : {}),
    items: [
      {
        zoneDir: opts.zoneDir,
        projectSlug: opts.projectSlug,
        filename: opts.filename,
        ...(opts.testHookRenameAncestor ? { testHookRenameAncestor: opts.testHookRenameAncestor } : {}),
      },
    ],
  });
  if (!batch.ok) {
    return {
      ok: false,
      code: batch.code ?? "helper_failed",
      message: batch.message ?? "descriptor-relative read failed",
    };
  }
  return batch.results[0] ?? { ok: false, code: "ENOENT", message: "no result returned for file" };
}

/**
 * Acquires a shared advisory `flock(LOCK_SH)` lease on a generation `.lock` file, held by a lightweight
 * helper child process until `release()` is called (or the parent process exits, releasing the OS lock).
 * @param {string} lockPath
 * @returns {Promise<{ ok: true, pid: number | undefined, release: () => Promise<void> } | { ok: false, code: string, message: string }>}
 */
export function acquireSharedGenerationLease(lockPath) {
  return new Promise((resolvePromise) => {
    const helper = helperCommand(["lease-shared", lockPath]);
    const child = spawn(helper.file, helper.args, {
      env: helper.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false;
    let exited = false;
    let stdoutBuf = "";

    const exitPromise = new Promise((done) => {
      const markExited = () => {
        exited = true;
        done(undefined);
      };
      child.once("exit", markExited);
      child.once("error", markExited);
    });

    const release = async () => {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        child.stdin.end();
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          return;
        }
      }
      await exitPromise;
    };

    /** @param {{ ok: true, pid: number | undefined, release: () => Promise<void> } | { ok: false, code: string, message: string }} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      stdoutBuf += String(chunk);
      const nl = stdoutBuf.indexOf("\n");
      if (nl < 0) return;
      const line = stdoutBuf.slice(0, nl).trim();
      try {
        const msg = JSON.parse(line);
        if (msg?.ok === true) {
          finish({ ok: true, pid: child.pid, release });
        } else {
          void release();
          finish({
            ok: false,
            code: String(msg?.code ?? "lease_failed"),
            message: String(msg?.message ?? "failed to acquire shared generation lease"),
          });
        }
      } catch (err) {
        void release();
        finish({ ok: false, code: "helper_failed", message: String(err) });
      }
    });

    child.on("error", (err) => {
      finish({ ok: false, code: "helper_failed", message: err.message });
    });

    child.on("exit", (code) => {
      finish({ ok: false, code: "ENOENT", message: `lease helper exited early (${String(code)})` });
    });
  });
}

/**
 * Attempts non-blocking exclusive reclamation (`flock(LOCK_EX | LOCK_NB)`) of a retired SQLite generation.
 * Skips silently (`reclaimed: false`) while any reader still holds `LOCK_SH`.
 * @param {string} lockPath
 * @param {string[]} files
 * @returns {{ ok: boolean, reclaimed: boolean, code?: string, message?: string }}
 */
export function tryReclaimGeneration(lockPath, files) {
  const raw = runHelperSync("try-reclaim", { lockPath, files });
  if (raw?.ok !== true) {
    return {
      ok: false,
      reclaimed: false,
      code: String(raw?.code ?? "helper_failed"),
      message: String(raw?.message ?? "reclaim helper failed"),
    };
  }
  return { ok: true, reclaimed: Boolean(raw.reclaimed) };
}
