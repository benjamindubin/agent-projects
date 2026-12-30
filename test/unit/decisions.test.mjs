import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import {
  ANSWER_HEADING,
  DECISION_FILING_SCHEMA,
  DECISION_RECORD_SCHEMA,
  fileDecisionCanonical,
  INTERPRETATION_HEADING,
  onlyAddsInterpretation,
  previewDecisionRouteCanonical,
  reconcileDecisions,
} from "../../lib/decisions.mjs";
import { newOpId, readJsonl, sha256, statIdentity, writeJsonlAtomic } from "../../lib/io.mjs";
import { opPayloadPath, readOpIntent, recoverOps } from "../../lib/ops.mjs";
import { dispatchRpcOp, identifyCanonicalRequest } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectArchive, projectNew } from "../../lib/tickets.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTmp() {
  return tempDir("projects-decisions-test-");
}

/** @param {{ id: string, project?: string | null, vault?: string | null, work?: string | null, answer?: string, extra?: string }} o */
function makeDecisionMd({ id, project = null, vault = null, work = null, answer = "Option A", extra = "" }) {
  return `${[
    "---",
    `schema: ${JSON.stringify(DECISION_RECORD_SCHEMA)}`,
    `decision_id: ${JSON.stringify(id)}`,
    'date: "2026-01-01"',
    `project: ${JSON.stringify(project)}`,
    `vault: ${JSON.stringify(vault)}`,
    `work: ${JSON.stringify(work)}`,
    "---",
    "",
    "# Choose storage layout",
    "",
    "## Question",
    "",
    "> Which layout should we use?",
    "",
    ANSWER_HEADING,
    "",
    `> ${answer}`,
    "",
    "Note: none",
    extra,
  ]
    .filter((l) => l !== undefined)
    .join("\n")}\n`;
}

/** @param {"write" | "interpret"} op @param {string} id @param {string} fileName @param {string} markdown @param {Record<string, unknown>} [front] */
function makeEnvelope(op, id, fileName, markdown, front = {}) {
  const buf = Buffer.from(markdown, "utf8");
  return {
    schema: DECISION_FILING_SCHEMA,
    op,
    id,
    fileName,
    markdown,
    bytes: buf.length,
    sha256: sha256(buf),
    front,
  };
}

describe("decision filing, immutable answer interpret, sealed handling, and reconciliation", () => {
  it("does not publish decision metadata until the canonical bytes pass readback", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const id = `dec-${newOpId().slice(-12)}`;
    const fileName = `decision-${id}.md`;
    const markdown = makeDecisionMd({ id });
    const opId = newOpId();
    const req = { envelope: makeEnvelope("write", id, fileName, markdown) };
    const rename = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      rename(src, dst);
      if (dst.endsWith(`/${fileName}`)) writeFileSync(dst, "Unexpected bytes");
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => fileDecisionCanonical(settings, req, { opId }), { code: "target_conflict" });
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    const pending = readOpIntent(settings.stateDir, opId);
    assert.equal(pending?.status, "pending");
    assert.equal(existsSync(String(pending?.indexPath)), false);
    assert.equal(existsSync(join(settings.stateDir, "pins", "decisions", `${id}.json`)), false);
    writeFileSync(String(pending?.targetPath), markdown);
    assert.equal((await recoverOps(settings, { opId })).recovered.length, 1);
  });

  it("preserves a physically sealed decision source even when the origin has no configured vault", async () => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const project = await projectNew(settings, { slug: "alpha" });
    const id = `dec-${newOpId().slice(-12)}`;
    const sourceDir = join(project.dir, "decisions");
    const path = join(sourceDir, `decision-${id}.md`);
    const markdown = makeDecisionMd({ id, project: project.slug });
    writeFileSync(path, markdown);
    writeFileSync(join(project.dir, SEALED_MANIFEST_FILE), "{}");
    const originState = join(root, "origin-state");
    const origin = { ...settings, vaults: {}, stateDir: originState, unassignedRoot: join(originState, "unassigned") };
    const copy = {
      sourceDir,
      dryRun: false,
      fileFn: (/** @type {Parameters<typeof fileDecisionCanonical>[1]} */ req) => fileDecisionCanonical(settings, req),
    };
    const refused = await reconcileDecisions(origin, { ...copy, deleteSource: true });
    assert.equal(refused.deleted.length, 0);
    assert.equal(refused.conflicts.length, 1);
    assert.equal(readFileSync(path, "utf8"), markdown);
    const copied = await reconcileDecisions(origin, { ...copy, deleteSource: false });
    assert.equal(copied.filed[0]?.reason, "sealed-project");
    assert.equal(readFileSync(path, "utf8"), markdown);

    const seal = join(project.dir, SEALED_MANIFEST_FILE);
    rmSync(seal);
    const sealedDuringFiling = await reconcileDecisions(origin, {
      ...copy,
      deleteSource: true,
      fileFn: async (req) => {
        const receipt = await copy.fileFn(req);
        writeFileSync(seal, "{}");
        return receipt;
      },
    });
    assert.equal(sealedDuringFiling.filed.length, 1);
    assert.equal(sealedDuringFiling.deleted.length, 0);
    assert.equal(sealedDuringFiling.conflicts.length, 1);
    assert.equal(readFileSync(path, "utf8"), markdown);
  });

  it("preserves the owning directory and refuses a replaced decision leaf even with identical content", async () => {
    for (const symlink of [true, false]) {
      const root = makeTmp();
      const settings = loadSettings({
        cwd: join(root, "vault"),
        env: { HOME: root },
        stateDir: join(root, "state"),
      });
      const sourceDir = join(root, "backlog");
      mkdirSync(sourceDir);
      const id = `dec-${newOpId().slice(-12)}`;
      const source = join(sourceDir, `decision-${id}.md`);
      const saved = join(root, "original.md");
      const markdown = makeDecisionMd({ id });
      writeFileSync(source, markdown);
      const result = await reconcileDecisions(settings, {
        sourceDir,
        dryRun: false,
        deleteSource: true,
        fileFn: async (req) => {
          const receipt = await fileDecisionCanonical(settings, req);
          fs.renameSync(source, saved);
          if (symlink) {
            symlinkSync(saved, source);
            writeFileSync(join(sourceDir, SEALED_MANIFEST_FILE), "{}");
          } else {
            writeFileSync(source, markdown);
          }
          return receipt;
        },
      });
      assert.equal(result.filed.length, 1);
      assert.deepEqual(result.deleted, []);
      assert.equal(result.conflicts.length, 1);
      assert.match(String(result.conflicts[0]?.error), symlink ? /sealed/ : /source drifted/);
      assert.equal(fs.lstatSync(source).isSymbolicLink(), symlink);
      assert.equal(readFileSync(source, "utf8"), markdown);
      assert.equal(readFileSync(saved, "utf8"), markdown);
    }
  });

  it("keeps one scanned decision inode open through the deletion decision", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const sourceDir = join(fs.realpathSync(root), "backlog");
    mkdirSync(sourceDir);
    const records = new Map(
      ["first", "second"].map((name) => [
        join(sourceDir, `${name}.md`),
        makeDecisionMd({ id: `dec-${newOpId().slice(-12)}` }),
      ]),
    );
    for (const [path, bytes] of records) writeFileSync(path, bytes);
    /** @type {Map<number, string>} */
    const active = new Map();
    const open = fs.openSync;
    const close = fs.closeSync;
    const watchOpen = t.mock.method(
      fs,
      "openSync",
      (
        /** @type {string | Buffer | URL} */ path,
        /** @type {string | number} */ flags,
        /** @type {number | undefined} */ mode,
      ) => {
        const fd = open(path, flags, mode);
        if (typeof path === "string" && records.has(path)) active.set(fd, path);
        return fd;
      },
    );
    const watchClose = t.mock.method(fs, "closeSync", (/** @type {number} */ fd) => {
      close(fd);
      active.delete(fd);
    });
    syncBuiltinESMExports();
    try {
      const result = await reconcileDecisions(settings, {
        sourceDir,
        dryRun: false,
        deleteSource: true,
        fileFn: async (req) => {
          const receipt = await fileDecisionCanonical(settings, req);
          assert.equal(active.size, 1);
          const [fd, path] = [...active][0] ?? [];
          assert.ok(fd !== undefined && path);
          const identity = fs.fstatSync(fd);
          assert.equal(identity.ino, fs.lstatSync(path).ino);
          fs.unlinkSync(path);
          assert.equal(fs.fstatSync(fd).nlink, 0);
          writeFileSync(path, req.envelope.markdown);
          assert.notEqual(fs.lstatSync(path).ino, identity.ino);
          return receipt;
        },
      });
      assert.equal(result.scanned, 2);
      assert.equal(result.filed.length, 2);
      assert.equal(result.conflicts.length, 2);
      assert.deepEqual(result.deleted, []);
      assert.equal(active.size, 0);
      for (const [path, bytes] of records) assert.equal(readFileSync(path, "utf8"), bytes);
    } finally {
      watchOpen.mock.restore();
      watchClose.mock.restore();
      syncBuiltinESMExports();
    }
  });

  for (const phase of ["before filing", "before unlink"]) {
    it(`confines decision reconciliation when a source directory is redirected ${phase}`, async () => {
      const root = fs.realpathSync(makeTmp());
      const settings = loadSettings({
        cwd: join(root, "vault"),
        env: { HOME: root },
        stateDir: join(root, "state"),
      });
      const sourceDir = join(root, "backlog");
      const nested = join(sourceDir, "nested");
      const retained = join(root, "isolated-sibling");
      mkdirSync(nested, { recursive: true });
      const firstId = `dec-${newOpId().slice(-12)}`;
      const nestedId = `dec-${newOpId().slice(-12)}`;
      const first = join(sourceDir, "first.md");
      const nestedBytes = makeDecisionMd({ id: nestedId });
      writeFileSync(first, makeDecisionMd({ id: firstId }));
      writeFileSync(join(nested, "record.md"), nestedBytes);
      const result = await reconcileDecisions(settings, {
        sourceDir,
        dryRun: false,
        deleteSource: true,
        fileFn: async (req) => {
          const receipt = await fileDecisionCanonical(settings, req);
          if (req.envelope.id === (phase === "before filing" ? firstId : nestedId)) {
            fs.renameSync(nested, retained);
            symlinkSync(retained, nested);
          }
          return receipt;
        },
      });
      assert.equal(result.scanned, 2);
      assert.equal(result.filed.length, phase === "before filing" ? 1 : 2);
      assert.deepEqual(result.deleted, [first]);
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.conflicts[0]?.sourcePath, join(nested, "record.md"));
      assert.match(String(result.conflicts[0]?.error), /source drifted/);
      assert.equal(readFileSync(join(retained, "record.md"), "utf8"), nestedBytes);
    });
  }

  it("continues after a queued decision source disappears and reports completed work", async () => {
    const root = fs.realpathSync(makeTmp());
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const sourceDir = join(root, "backlog");
    mkdirSync(sourceDir);
    const [first, missing, last] = ["a.md", "b.md", "c.md"].map((name) => join(sourceDir, name));
    assert.ok(first && missing && last);
    const firstId = `dec-${newOpId().slice(-12)}`;
    writeFileSync(first, makeDecisionMd({ id: firstId }));
    writeFileSync(missing, makeDecisionMd({ id: `dec-${newOpId().slice(-12)}` }));
    writeFileSync(last, makeDecisionMd({ id: `dec-${newOpId().slice(-12)}` }));
    const result = await reconcileDecisions(settings, {
      sourceDir,
      dryRun: false,
      deleteSource: true,
      fileFn: async (req) => {
        const receipt = await fileDecisionCanonical(settings, req);
        if (req.envelope.id === firstId) rmSync(missing);
        return receipt;
      },
    });
    assert.equal(result.scanned, 3);
    assert.equal(result.filed.length, 2);
    assert.deepEqual(result.deleted, [first, last]);
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0]?.sourcePath, missing);
    assert.match(String(result.conflicts[0]?.error), /source drifted/);
  });

  it("refuses a queued decision candidate replaced by another file before it is opened", async () => {
    const root = fs.realpathSync(makeTmp());
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const sourceDir = join(root, "backlog");
    mkdirSync(sourceDir);
    const first = join(sourceDir, "a.md");
    const queued = join(sourceDir, "b.md");
    const firstId = `dec-${newOpId().slice(-12)}`;
    const originalId = `dec-${newOpId().slice(-12)}`;
    const replacementId = `dec-${newOpId().slice(-12)}`;
    const replacementBytes = makeDecisionMd({ id: replacementId, answer: "Replacement" });
    writeFileSync(first, makeDecisionMd({ id: firstId }));
    writeFileSync(queued, makeDecisionMd({ id: originalId }));
    const result = await reconcileDecisions(settings, {
      sourceDir,
      dryRun: false,
      deleteSource: true,
      fileFn: async (req) => {
        const receipt = await fileDecisionCanonical(settings, req);
        if (req.envelope.id === firstId) {
          fs.renameSync(queued, join(root, "original-queued.md"));
          writeFileSync(queued, replacementBytes);
        }
        return receipt;
      },
    });
    assert.equal(result.scanned, 2);
    assert.equal(result.filed.length, 1);
    assert.equal(result.filed[0]?.id, firstId);
    assert.deepEqual(result.deleted, [first]);
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0]?.sourcePath, queued);
    assert.match(String(result.conflicts[0]?.error), /source drifted/);
    assert.equal(readFileSync(queued, "utf8"), replacementBytes);
  });

  for (const mode of ["dry-run", "copy-only"]) {
    it(`reports a vanished queued candidate during ${mode} reconciliation`, async () => {
      const root = fs.realpathSync(makeTmp());
      const settings = loadSettings({
        cwd: join(root, "vault"),
        env: { HOME: root },
        stateDir: join(root, "state"),
      });
      const sourceDir = join(root, "backlog");
      mkdirSync(sourceDir);
      const first = join(sourceDir, "a.md");
      const vanished = join(sourceDir, "b.md");
      const moved = join(root, "moved.md");
      const firstId = `dec-${newOpId().slice(-12)}`;
      const secondId = `dec-${newOpId().slice(-12)}`;
      writeFileSync(first, makeDecisionMd({ id: firstId }));
      writeFileSync(vanished, makeDecisionMd({ id: secondId }));
      const result = await reconcileDecisions(settings, {
        sourceDir,
        dryRun: mode === "dry-run",
        deleteSource: false,
        previewFn:
          mode === "dry-run"
            ? async (req) => {
                const route = previewDecisionRouteCanonical(settings, /** @type {any} */ (req));
                if (req.id === firstId) fs.renameSync(vanished, moved);
                return route;
              }
            : undefined,
        fileFn: async (req) => {
          const receipt = await fileDecisionCanonical(settings, req);
          if (req.envelope.id === firstId) fs.renameSync(vanished, moved);
          return receipt;
        },
      });
      assert.equal(result.scanned, 2);
      if (mode === "dry-run") {
        assert.equal(result.planned?.length, 1);
        assert.equal(result.planned?.[0]?.id, firstId);
      } else {
        assert.equal(result.filed.length, 1);
        assert.equal(result.filed[0]?.id, firstId);
      }
      assert.deepEqual(result.deleted, []);
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.conflicts[0]?.sourcePath, vanished);
      assert.match(String(result.conflicts[0]?.error), /source drifted/);
    });
  }

  it("isolates a candidate stat error and skips vanished non-Markdown files during enumeration", async (t) => {
    const root = fs.realpathSync(makeTmp());
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const sourceDir = join(root, "backlog");
    mkdirSync(sourceDir);
    const bad = join(sourceDir, "a.md");
    const ignored = join(sourceDir, "b.txt");
    const good = join(sourceDir, "z.md");
    const goodId = `dec-${newOpId().slice(-12)}`;
    writeFileSync(bad, makeDecisionMd({ id: `dec-${newOpId().slice(-12)}` }));
    writeFileSync(ignored, "ignore me");
    writeFileSync(good, makeDecisionMd({ id: goodId }));
    const origLstat = fs.lstatSync;
    const origReaddir = fs.readdirSync;
    const patchReaddir = t.mock.method(fs, "readdirSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
      const entries = origReaddir(p, opts);
      if (p === sourceDir && existsSync(ignored)) rmSync(ignored);
      return entries;
    });
    const patchLstat = t.mock.method(fs, "lstatSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
      if (p === bad) throw Object.assign(new Error("EIO: stat failed"), { code: "EIO" });
      return origLstat(p, opts);
    });
    syncBuiltinESMExports();
    try {
      const result = await reconcileDecisions(settings, {
        sourceDir,
        dryRun: true,
        deleteSource: false,
        fileFn: async (req) => fileDecisionCanonical(settings, req),
      });
      assert.equal(result.scanned, 2);
      assert.equal(result.planned?.length, 1);
      assert.equal(result.planned?.[0]?.id, goodId);
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.conflicts[0]?.sourcePath, bad);
      assert.match(String(result.conflicts[0]?.error), /EIO/);
    } finally {
      patchLstat.mock.restore();
      patchReaddir.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("falls back to a names-only listing when typed directory enumeration fails on a child stat", async (t) => {
    const root = fs.realpathSync(makeTmp());
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const sourceDir = join(root, "backlog");
    mkdirSync(sourceDir);
    const bad = join(sourceDir, "a.md");
    const good = join(sourceDir, "z.md");
    const goodId = `dec-${newOpId().slice(-12)}`;
    writeFileSync(bad, makeDecisionMd({ id: `dec-${newOpId().slice(-12)}` }));
    writeFileSync(good, makeDecisionMd({ id: goodId }));
    const origReaddir = fs.readdirSync;
    const patchReaddir = t.mock.method(fs, "readdirSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
      if (p === sourceDir && opts?.withFileTypes) {
        throw Object.assign(new Error(`EIO: lstat failed for ${bad}`), { code: "EIO", path: bad });
      }
      return origReaddir(p, opts);
    });
    syncBuiltinESMExports();
    try {
      const result = await reconcileDecisions(settings, {
        sourceDir,
        dryRun: true,
        deleteSource: false,
        fileFn: async (req) => fileDecisionCanonical(settings, req),
      });
      assert.equal(result.scanned, 2);
      assert.equal(result.planned?.length, 1);
      assert.equal(result.planned?.[0]?.id, goodId);
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.conflicts[0]?.sourcePath, bad);
      assert.match(String(result.conflicts[0]?.error), /EIO/);
    } finally {
      patchReaddir.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("retains both child and directory conflicts when the names-only fallback also fails", async (t) => {
    const root = fs.realpathSync(makeTmp());
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const sourceDir = join(root, "backlog");
    const branch = join(sourceDir, "branch");
    const movedBranch = join(root, "moved-branch");
    mkdirSync(branch, { recursive: true });
    const bad = join(branch, "a.md");
    const good = join(sourceDir, "z.md");
    const goodId = `dec-${newOpId().slice(-12)}`;
    writeFileSync(bad, makeDecisionMd({ id: `dec-${newOpId().slice(-12)}` }));
    writeFileSync(good, makeDecisionMd({ id: goodId }));
    const origReaddir = fs.readdirSync;
    const patchReaddir = t.mock.method(fs, "readdirSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
      if (p === branch && opts?.withFileTypes) {
        fs.renameSync(branch, movedBranch);
        throw Object.assign(new Error(`ENOENT: lstat failed for ${bad}`), { code: "ENOENT", path: bad });
      }
      return origReaddir(p, opts);
    });
    syncBuiltinESMExports();
    try {
      const result = await reconcileDecisions(settings, {
        sourceDir,
        dryRun: true,
        deleteSource: false,
        fileFn: async (req) => fileDecisionCanonical(settings, req),
      });
      assert.equal(result.scanned, 3);
      assert.equal(result.planned?.length, 1);
      assert.equal(result.planned?.[0]?.id, goodId);
      assert.deepEqual(
        result.conflicts.map((c) => c.sourcePath),
        [bad, branch],
      );
    } finally {
      patchReaddir.mock.restore();
      syncBuiltinESMExports();
    }
  });

  for (const stage of ["filing", "overlap", "readback"]) {
    it(`preserves canonical ENOENT errors during ${stage} instead of labeling them source drift`, async (t) => {
      const root = fs.realpathSync(makeTmp());
      const settings = loadSettings({
        cwd: join(root, "vault"),
        env: { HOME: root },
        stateDir: join(root, "state"),
      });
      const sourceDir = join(root, "backlog");
      mkdirSync(sourceDir);
      const source = join(sourceDir, "a.md");
      const id = `dec-${newOpId().slice(-12)}`;
      const markdown = makeDecisionMd({ id });
      writeFileSync(source, markdown);
      let destLocation = "";
      const origRealpath = fs.realpathSync;
      const patchRealpath =
        stage === "overlap"
          ? t.mock.method(fs, "realpathSync", (/** @type {any} */ p, /** @type {any} */ opts) => {
              if (destLocation && p === destLocation) {
                throw Object.assign(new Error(`ENOENT: canonical lookup failed for ${p}`), { code: "ENOENT" });
              }
              return origRealpath(p, opts);
            })
          : null;
      if (patchRealpath) syncBuiltinESMExports();
      let result;
      try {
        result = await reconcileDecisions(settings, {
          sourceDir,
          dryRun: false,
          deleteSource: true,
          fileFn: async (req) => {
            if (stage === "filing") {
              throw Object.assign(new Error("ENOENT: missing canonical destination"), { code: "ENOENT" });
            }
            const receipt = await fileDecisionCanonical(settings, req);
            destLocation = receipt.receipt.location;
            if (stage === "readback") rmSync(receipt.receipt.location);
            return receipt;
          },
        });
      } finally {
        if (patchRealpath) {
          patchRealpath.mock.restore();
          syncBuiltinESMExports();
        }
      }
      assert.equal(result.scanned, 1);
      assert.deepEqual(result.deleted, []);
      assert.equal(result.conflicts.length, 1);
      assert.doesNotMatch(String(result.conflicts[0]?.error), /source drifted/i);
      assert.match(String(result.conflicts[0]?.error), /ENOENT/);
      assert.equal(readFileSync(source, "utf8"), markdown);
    });
  }

  it("does not replace an unassigned index row that changed while filing was pending", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const id = `dec-${newOpId().slice(-12)}`;
    const fileName = `decision-${id}.md`;
    const req = { envelope: makeEnvelope("write", id, fileName, makeDecisionMd({ id })) };
    const opId = newOpId();
    const move = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith("/unassigned-index.jsonl")) throw new Error("interrupted index write");
      return move(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => fileDecisionCanonical(settings, req, { opId }), /interrupted index write/);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    const pending = readOpIntent(settings.stateDir, opId);
    const indexPath = String(pending?.indexPath);
    const intended = /** @type {Record<string, unknown>} */ (pending?.indexEntry);
    const conflicting = { ...intended, bucket: "other", manifest_sha256: "0".repeat(64) };
    writeJsonlAtomic(indexPath, [conflicting], { syncRoot: settings.unassignedRoot });
    await assert.rejects(() => fileDecisionCanonical(settings, req, { opId }), { code: "target_conflict" });
    assert.deepEqual(readJsonl(indexPath), [conflicting]);
    assert.equal(existsSync(join(settings.stateDir, "pins", "decisions", `${id}.json`)), false);
    writeJsonlAtomic(indexPath, [intended], { syncRoot: settings.unassignedRoot });
    const accepted = await fileDecisionCanonical(settings, req, { opId });
    assert.equal(accepted.receipt.sha256, intended.manifest_sha256);
  });

  it("files a fresh write outside a newly sealed project without reviving its pending assigned write", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const project = await projectNew(settings, { slug: "alpha" });
    const id = `dec-${newOpId().slice(-12)}`;
    const fileName = `decision-${id}.md`;
    const req = { envelope: makeEnvelope("write", id, fileName, makeDecisionMd({ id, project: project.slug })) };
    const opId = newOpId();
    const move = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${fileName}`)) throw new Error("interrupted decision publish");
      return move(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => fileDecisionCanonical(settings, req, { opId }), /interrupted decision publish/);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    const old = readOpIntent(settings.stateDir, opId);
    const seal = join(project.dir, SEALED_MANIFEST_FILE);
    writeFileSync(seal, "{}");
    await assert.rejects(() => fileDecisionCanonical(settings, req, { opId }), { exitCode: 3 });
    const replacement = newOpId();
    const retirePatch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`/${opId}.json`)) throw new Error("interrupted retirement");
      return move(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => fileDecisionCanonical(settings, req, { opId: replacement }), /interrupted retirement/);
      assert.equal(readOpIntent(settings.stateDir, replacement)?.status, "pending");
      assert.equal(readOpIntent(settings.stateDir, opId)?.status, "pending");
    } finally {
      retirePatch.mock.restore();
      syncBuiltinESMExports();
    }
    const result = await fileDecisionCanonical(settings, req, { opId: newOpId() });
    assert.equal(result.bucketType, "unassigned");
    assert.equal((await fileDecisionCanonical(settings, req, { opId: replacement })).reason, "sealed-project");
    assert.equal(existsSync(String(old?.targetPath)), false);
    rmSync(seal);
    await assert.rejects(() => fileDecisionCanonical(settings, req, { opId }), { exitCode: 4 });
    assert.equal(readOpIntent(settings.stateDir, opId)?.supersededBy, replacement);
    assert.deepEqual((await fileDecisionCanonical(settings, req, { opId: replacement })).receipt, result.receipt);
    assert.equal(existsSync(String(old?.targetPath)), false);
  });

  for (const mode of ["exact", "bulk", "preview", "unlink"]) {
    it(`settles decision replacement: ${mode}`, async (t) => {
      const root = makeTmp();
      const settings = loadSettings({
        cwd: join(root, "vault"),
        env: { HOME: root },
        stateDir: join(root, "state"),
      });
      const project = await projectNew(settings, { slug: "alpha" });
      const id = `dec-${newOpId().slice(-12)}`;
      const fileName = `decision-${id}.md`;
      const req = { envelope: makeEnvelope("write", id, fileName, makeDecisionMd({ id, project: project.slug })) };
      const old = newOpId();
      const replacement = newOpId();
      const seal = join(project.dir, SEALED_MANIFEST_FILE);
      const original = fs.renameSync;
      const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
        if (dst.endsWith(`/${fileName}`)) throw new Error("interrupted decision publish");
        return original(src, dst);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(() => fileDecisionCanonical(settings, req, { opId: old }), /interrupted decision publish/);
        writeFileSync(seal, "{}");
        await assert.rejects(
          () => fileDecisionCanonical(settings, req, { opId: replacement }),
          /interrupted decision publish/,
        );
      } finally {
        patch.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(readOpIntent(settings.stateDir, old)?.status, "pending");
      assert.equal(readOpIntent(settings.stateDir, replacement)?.status, "pending");
      if (mode === "preview") {
        rmSync(seal);
        const target = String(readOpIntent(settings.stateDir, replacement)?.targetPath);
        const sourceDir = join(root, "preview-source");
        mkdirSync(sourceDir);
        writeFileSync(join(sourceDir, fileName), req.envelope.markdown);
        const pin = join(settings.stateDir, "pins", "decisions", `${id}.json`);
        const opts = {
          sourceDir,
          deleteSource: false,
          fileFn: (/** @type {Parameters<typeof fileDecisionCanonical>[1]} */ item) =>
            fileDecisionCanonical(settings, item),
        };
        for (const remote of [false, true]) {
          const previewFn = remote
            ? (/** @type {Record<string, unknown>} */ item) => dispatchRpcOp(settings, "decision.preview", item)
            : undefined;
          const result = await reconcileDecisions(settings, { ...opts, dryRun: true, previewFn });
          assert.equal(result.planned?.[0]?.bucketType, "unassigned");
          assert.equal(result.planned?.[0]?.reason, "pinned");
        }
        assert.equal(readOpIntent(settings.stateDir, replacement)?.status, "pending");
        assert.equal(readOpIntent(settings.stateDir, old)?.status, "pending");
        assert.equal(existsSync(target), false);
        assert.equal(existsSync(pin), false);
        const apply = await reconcileDecisions(settings, { ...opts, dryRun: false });
        assert.deepEqual(apply.conflicts, []);
        assert.equal(apply.filed[0]?.bucketType, "unassigned");
        assert.equal(apply.filed[0]?.reason, "pinned");
      } else if (mode === "unlink") {
        const payload = opPayloadPath(settings.stateDir, old);
        const unlink = fs.unlinkSync;
        const failUnlink = t.mock.method(fs, "unlinkSync", (/** @type {string} */ path) => {
          if (path === payload) throw Object.assign(new Error("predecessor removal interrupted"), { code: "EIO" });
          unlink(path);
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            () => fileDecisionCanonical(settings, req, { opId: replacement }),
            /predecessor removal interrupted/,
          );
          assert.equal(readOpIntent(settings.stateDir, old)?.status, "superseded");
          assert.equal(readOpIntent(settings.stateDir, replacement)?.status, "pending");
          assert.equal(existsSync(payload), true);
        } finally {
          failUnlink.mock.restore();
          syncBuiltinESMExports();
        }
        const outcome = await recoverOps(settings);
        assert.deepEqual(outcome.failed, []);
        assert.deepEqual(
          outcome.recovered.map((r) => r.opId),
          [replacement],
        );
      } else if (mode === "bulk") {
        const outcome = await recoverOps(settings);
        assert.deepEqual(outcome.failed, []);
        assert.deepEqual(outcome.recovered.map((r) => r.opId).sort(), [old, replacement].sort());
      } else {
        rmSync(seal);
        await assert.rejects(() => fileDecisionCanonical(settings, req, { opId: old }), { exitCode: 4 });
      }
      assert.equal(readOpIntent(settings.stateDir, old)?.supersededBy, replacement);
      assert.equal(readOpIntent(settings.stateDir, replacement)?.status, "committed");
      assert.equal(existsSync(join(project.dir, "decisions", fileName)), false);
      assert.equal(existsSync(opPayloadPath(settings.stateDir, old)), false);
    });
  }

  it("recovers a decision at its planned destination after index publication fails", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const id = `dec-${newOpId().slice(-12)}`;
    const fileName = `decision-${id}.md`;
    const markdown = makeDecisionMd({ id, project: "later" });
    const envelope = makeEnvelope("write", id, fileName, markdown);
    const op = "decision.file";
    const opId = newOpId();
    const request = identifyCanonicalRequest(op, { envelope, opId });
    const rename = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith("/unassigned-index.jsonl")) throw new Error("interrupted decision index");
      return rename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() => dispatchRpcOp(settings, op, request), /interrupted decision index/);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    const pending = readOpIntent(settings.stateDir, opId);
    assert.equal(pending?.status, "pending");
    const destination = /** @type {string} */ (pending?.targetPath);
    const inode = statIdentity(destination);
    const newProject = await projectNew(settings, { slug: "later" });
    assert.equal((await recoverOps(settings, { opId })).recovered.length, 1);
    const reply = await dispatchRpcOp(settings, op, request);
    assert.equal(reply?.receipt.location, destination);
    assert.equal(reply.receipt.sha256, envelope.sha256);
    assert.deepEqual(statIdentity(destination), inode);
    assert.equal(existsSync(join(newProject.dir, "decisions", fileName)), false);
    const indexPath = /** @type {string} */ (pending?.indexPath);
    assert.equal(readJsonl(indexPath).length, 1);
    assert.equal(readJsonl(indexPath)[0]?.stored_path, destination);
    const pinPath = join(settings.stateDir, "pins", "decisions", `${id}.json`);
    const pin = readFileSync(pinPath);
    const index = readJsonl(indexPath);
    rmSync(pinPath);
    await assert.rejects(() => dispatchRpcOp(settings, op, request), { exitCode: 4 });
    assert.equal(existsSync(pinPath), false);
    writeFileSync(pinPath, JSON.stringify({ ...JSON.parse(pin.toString()), path: `${destination}.wrong` }));
    await assert.rejects(() => dispatchRpcOp(settings, op, request), { exitCode: 4 });
    writeFileSync(pinPath, pin);
    rmSync(indexPath);
    await assert.rejects(() => dispatchRpcOp(settings, op, request), { exitCode: 4 });
    assert.equal(existsSync(indexPath), false);
    writeJsonlAtomic(indexPath, [{ ...index[0], schema: "invalid" }], { syncRoot: settings.unassignedRoot });
    await assert.rejects(() => dispatchRpcOp(settings, op, request), { exitCode: 4 });
    writeJsonlAtomic(indexPath, index, { syncRoot: settings.unassignedRoot });
    assert.deepEqual((await dispatchRpcOp(settings, op, request)).receipt, reply.receipt);
    const different = identifyCanonicalRequest(op, { envelope, opId, attestedCwd: "/other" });
    await assert.rejects(() => dispatchRpcOp(settings, op, different), { exitCode: 4 });
    writeFileSync(destination, "Changed on disk");
    await assert.rejects(() => dispatchRpcOp(settings, op, request), { exitCode: 4 });
  });

  it("files decisions, verifies idempotent retry, enforces onlyAddsInterpretation, and blocks sealed interpret exit 3", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    const unassignedRoot = join(stateDir, "unassigned");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        unassignedRoot,
        vaults: {
          sys: {
            root: join(root, "v-sys"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const alpha = await projectNew(settings, { slug: "alpha", key: "ap" });
    const sealedProj = await projectNew(settings, { slug: "frozen", key: "fz" });
    const cRaw = readFileSync(sealedProj.charterPath, "utf8");
    writeFileSync(
      join(sealedProj.dir, SEALED_MANIFEST_FILE),
      JSON.stringify({
        file_count: 1,
        files: [{ relpath: "PROJECT.md", size: Buffer.byteLength(cRaw), sha256: sha256(cRaw) }],
      }),
    );

    assert.throws(() => previewDecisionRouteCanonical(settings, { id: "invalid/id", op: "write" }), {
      code: "decision_invalid_envelope",
    });
    const id = "dec-abcdefabcdef";
    const fileName = `2026-01-01-storage-${id}.md`;
    const md = makeDecisionMd({ id, project: "alpha", vault: "sys" });
    const env = makeEnvelope("write", id, fileName, md, { project: "alpha", vault: "sys" });

    const r1 = await fileDecisionCanonical(settings, { envelope: env });
    assert.equal(r1.bucketType, "assigned");
    assert.equal(r1.receipt.sha256, env.sha256);
    assert.equal(existsSync(r1.receipt.location), true);

    const alphaDecisions = join(root, "v-sys", "projects", "alpha", "decisions");
    const frozenDecisions = join(sealedProj.dir, "decisions");
    const otherId = `dec-${"c".repeat(12)}`;
    const otherName = `2026-01-01-storage-${otherId}.md`;
    const otherEnvelope = makeEnvelope("write", otherId, otherName, makeDecisionMd({ id: otherId, project: "alpha" }));
    rmSync(alphaDecisions, { recursive: true });
    symlinkSync(frozenDecisions, alphaDecisions, "dir");
    await assert.rejects(() => fileDecisionCanonical(settings, { envelope: otherEnvelope }), { code: "path_escape" });
    assert.equal(existsSync(join(frozenDecisions, otherName)), false);
    unlinkSync(alphaDecisions);
    mkdirSync(alphaDecisions);
    writeFileSync(r1.receipt.location, md);

    // Identical write retry succeeds idempotently.
    const r2 = await fileDecisionCanonical(settings, { envelope: env });
    assert.equal(r2.receipt.location, r1.receipt.location);

    // Conflicting write with different bytes fails closed.
    const badWriteMd = makeDecisionMd({ id, project: "alpha", vault: "sys", answer: "Tampered" });
    await assert.rejects(
      () =>
        fileDecisionCanonical(settings, {
          envelope: makeEnvelope("write", id, fileName, badWriteMd, { project: "alpha", vault: "sys" }),
        }),
      (err) => /** @type {any} */ (err).code === "decision_conflict",
    );

    // Valid interpret appends ONLY interpretation section.
    const interpMd = `${md.replace(/\n+$/, "")}\n\n${INTERPRETATION_HEADING}\n\nWritten by agent.\n\n> We will apply Option A.\n`;
    assert.equal(onlyAddsInterpretation(md, interpMd), true);
    const interpretation = {
      envelope: makeEnvelope("interpret", id, fileName, interpMd, { project: "alpha", vault: "sys" }),
    };
    const interpretationId = newOpId();
    const r3 = await fileDecisionCanonical(settings, interpretation, { opId: interpretationId });
    assert.equal(r3.receipt.location, r1.receipt.location);
    assert.equal(readFileSync(r1.receipt.location, "utf8"), interpMd);

    // Tampered interpret modifying answer MUST fail closed.
    const evilInterp = interpMd.replace("> Option A", "> Option B");
    assert.equal(onlyAddsInterpretation(md, evilInterp), false);
    await assert.rejects(
      () =>
        fileDecisionCanonical(settings, {
          envelope: makeEnvelope("interpret", id, fileName, evilInterp, { project: "alpha", vault: "sys" }),
        }),
      (err) => /** @type {any} */ (err).code === "decision_invalid_interpret",
    );

    writeFileSync(join(alpha.dir, SEALED_MANIFEST_FILE), "{}");
    await assert.rejects(() => fileDecisionCanonical(settings, interpretation, { opId: interpretationId }), {
      code: "project_sealed",
      exitCode: 3,
    });
    assert.equal(readFileSync(r3.receipt.location, "utf8"), interpMd);

    // Sealed project: write goes to unassigned/<vault>/decisions + unassigned-index.jsonl; interpret exits 3!
    const sId = "dec-fedcbafedcba";
    const sFile = `2026-01-01-frozen-${sId}.md`;
    const sMd = makeDecisionMd({ id: sId, project: "frozen", vault: "sys" });
    const sRes = await fileDecisionCanonical(settings, {
      envelope: makeEnvelope("write", sId, sFile, sMd, { project: "frozen", vault: "sys" }),
    });
    assert.equal(sRes.bucketType, "unassigned");
    assert.equal(sRes.unassignedBucket, "sys");
    assert.equal(
      existsSync(join(sealedProj.dir, "decisions", sFile)),
      false,
      "zero bytes written inside sealed project",
    );
    const uIdx = readJsonl(join(unassignedRoot, "sys", "unassigned-index.jsonl"));
    assert.equal(uIdx.length, 1);
    assert.equal(uIdx[0]?.id, sId);

    const sInterp = `${sMd.replace(/\n+$/, "")}\n\n${INTERPRETATION_HEADING}\n\n> Nope.\n`;
    await assert.rejects(
      () =>
        fileDecisionCanonical(settings, {
          envelope: makeEnvelope("interpret", sId, sFile, sInterp, { project: "frozen", vault: "sys" }),
        }),
      (err) => /** @type {any} */ (err).code === "project_sealed" && /** @type {any} */ (err).exitCode === 3,
    );
  });

  it("reconciles unfiled decisions safely across dry-run, copy-only apply, and delete-source while skipping unrelated Markdown", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        vaults: {
          sys: {
            root: join(root, "v-sys"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    await projectNew(settings, { slug: "alpha", key: "ap" });

    const srcDir = join(root, "backlog");
    mkdirSync(srcDir, { recursive: true });
    const d1Path = join(srcDir, "2026-01-01-pick-dec-aabbccddeeff.md");
    const unrelatedPath = join(srcDir, "notes.md");
    writeFileSync(d1Path, makeDecisionMd({ id: "dec-aabbccddeeff", project: "alpha", vault: "sys" }));
    writeFileSync(unrelatedPath, "# Just random notes\n");

    const dry = await reconcileDecisions(settings, {
      sourceDir: srcDir,
      dryRun: true,
      deleteSource: false,
      fileFn: (p) => fileDecisionCanonical(settings, p),
    });
    assert.equal(dry.scanned, 1, "skipped unrelated Markdown");
    assert.equal(existsSync(d1Path), true);

    const copyOnly = await reconcileDecisions(settings, {
      sourceDir: srcDir,
      dryRun: false,
      deleteSource: false,
      fileFn: (p) => fileDecisionCanonical(settings, p),
    });
    assert.equal(copyOnly.filed.length, 1);
    assert.equal(copyOnly.deleted.length, 0);
    assert.equal(existsSync(d1Path), true);

    const del = await reconcileDecisions(settings, {
      sourceDir: srcDir,
      dryRun: false,
      deleteSource: true,
      fileFn: (p) => fileDecisionCanonical(settings, p),
    });
    assert.equal(del.deleted.length, 1);
    assert.equal(existsSync(d1Path), false, "verified decision deleted");
    assert.equal(existsSync(unrelatedPath), true, "unrelated Markdown untouched");

    // SSH-style dry-run with origin settings having vaults: {} uses previewFn to resolve canonical project instead of unknown-vault!
    const sshCfgPath = join(root, "ssh-origin.json");
    writeFileSync(
      sshCfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "ssh" },
        defaultVault: "sys",
        recordsVault: "sys",
        vaults: {},
        remote: { host: "192.0.2.10", identityFile: join(root, "id_ed25519") },
      }),
    );
    const sshOriginSettings = loadSettings({ configPath: sshCfgPath, stateDir: join(root, "ssh-state") });
    const srcDir2 = join(root, "backlog2");
    mkdirSync(srcDir2, { recursive: true });
    writeFileSync(
      join(srcDir2, "2026-01-02-ssh-dec-abababababab.md"),
      makeDecisionMd({ id: "dec-abababababab", project: "alpha", vault: "sys" }),
    );
    const sshDry = await reconcileDecisions(sshOriginSettings, {
      sourceDir: srcDir2,
      dryRun: true,
      deleteSource: false,
      fileFn: (p) => fileDecisionCanonical(settings, p),
      previewFn: async (p) => previewDecisionRouteCanonical(settings, /** @type {any} */ (p)),
    });
    assert.equal(sshDry.planned?.length, 1);
    assert.equal(sshDry.planned?.[0]?.bucketType, "assigned");
    assert.equal(sshDry.planned?.[0]?.project, "alpha");
    assert.equal(sshDry.planned?.[0]?.vault, "sys");
  });

  it("refuses stale, missing, archived, or symlink-redirected decision pins", async () => {
    const root = makeTmp();
    const cfgPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        unassignedRoot: join(stateDir, "unassigned"),
        vaults: {
          sys: {
            root: join(root, "v-sys"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir });
    const proj = await projectNew(settings, { slug: "pinned-proj", key: "pp" });

    // File initial decision to create pin.
    const decId = "dec-cdcdcdcdcdcd";
    const md1 = makeDecisionMd({ id: decId, project: "pinned-proj", vault: "sys" });
    const r1 = await fileDecisionCanonical(settings, {
      envelope: makeEnvelope("write", decId, `2026-01-01-pin-${decId}.md`, md1, {
        project: "pinned-proj",
        vault: "sys",
      }),
    });
    assert.equal(r1.bucketType, "assigned");
    assert.equal(existsSync(r1.receipt.location), true);

    // 1. Replace pinned decision file with a symlink pointing outside the project -> interpret MUST NOT follow or overwrite outside target!
    const outsideFile = join(root, "outside-secret.md");
    writeFileSync(outsideFile, md1);
    unlinkSync(r1.receipt.location);
    symlinkSync(outsideFile, r1.receipt.location);
    const md1Interp = `${md1.trimEnd()}\n\n${INTERPRETATION_HEADING}\n\nShould not write outside.\n`;
    await assert.rejects(
      () =>
        fileDecisionCanonical(settings, {
          envelope: makeEnvelope("interpret", decId, `2026-01-01-pin-${decId}.md`, md1Interp, {
            project: "pinned-proj",
            vault: "sys",
          }),
        }),
      (err) => /** @type {any} */ (err).exitCode === 1 || /** @type {any} */ (err).exitCode === 2,
    );
    assert.equal(readFileSync(outsideFile, "utf8"), md1, "outside symlink target untouched");
    unlinkSync(r1.receipt.location);
    writeFileSync(r1.receipt.location, md1);

    // 2. Archive the pinned project -> the record is found in the archive and the old path is not recreated.
    await projectArchive(settings, "pinned-proj", { reason: "retired" });
    const archived = join(
      root,
      "v-sys",
      "archive",
      "projects",
      "pinned-proj",
      "decisions",
      `2026-01-01-pin-${decId}.md`,
    );
    const rAfterArchive = await fileDecisionCanonical(settings, {
      envelope: makeEnvelope("write", decId, `2026-01-01-pin-${decId}.md`, md1, {
        project: "pinned-proj",
        vault: "sys",
      }),
    });
    assert.equal(rAfterArchive.receipt.location, archived);
    assert.equal(rAfterArchive.bucketType, "assigned");
    assert.equal(existsSync(join(stateDir, "unassigned")), false, "no second copy in the inbox");

    // A new project with the old name does not take a second copy either.
    await projectNew(settings, { slug: "pinned-proj", key: "pq" });
    const again = await fileDecisionCanonical(settings, {
      envelope: makeEnvelope("write", decId, `2026-01-01-pin-${decId}.md`, md1, {
        project: "pinned-proj",
        vault: "sys",
      }),
    });
    assert.equal(again.receipt.location, archived);
    const preview = previewDecisionRouteCanonical(settings, { id: decId, op: "write", explicitProject: "pinned-proj" });
    assert.deepEqual([preview.bucketType, preview.project, preview.reason], ["assigned", "pinned-proj", "pinned"]);
    assert.equal(existsSync(join(proj.dir, "decisions", `2026-01-01-pin-${decId}.md`)), false);
    rmSync(proj.dir, { recursive: true });

    const changed = makeDecisionMd({ id: decId, project: "pinned-proj", vault: "sys", answer: "Option B" });
    await assert.rejects(
      () =>
        fileDecisionCanonical(settings, {
          envelope: makeEnvelope("write", decId, `2026-01-01-pin-${decId}.md`, changed, {
            project: "pinned-proj",
            vault: "sys",
          }),
        }),
      { code: "decision_conflict" },
    );
    await assert.rejects(
      () =>
        fileDecisionCanonical(settings, {
          envelope: makeEnvelope("interpret", decId, `2026-01-01-pin-${decId}.md`, md1Interp, {
            project: "pinned-proj",
            vault: "sys",
          }),
        }),
      { code: "decision_project_archived", exitCode: 1 },
    );
    assert.equal(readFileSync(archived, "utf8"), md1);
    assert.equal(existsSync(proj.dir), false, "archived project dir was NOT recreated");
  });

  it("reports a decision file that is not UTF-8 as a conflict and leaves it alone", async () => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const source = join(root, "backlog");
    mkdirSync(source);
    const path = join(source, "latin.md");
    const [head, tail] = makeDecisionMd({ id: "dec-abababababab", answer: "caf#" }).split("#\n\nNote");
    const bytes = Buffer.concat([Buffer.from(String(head)), Buffer.from([0xe9]), Buffer.from(`\n\nNote${tail}`)]);
    writeFileSync(path, bytes);

    for (const dryRun of [true, false]) {
      const result = await reconcileDecisions(settings, {
        sourceDir: source,
        dryRun,
        deleteSource: !dryRun,
        fileFn: (payload) => fileDecisionCanonical(settings, payload),
      });
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.conflicts[0]?.sourcePath, fs.realpathSync(path));
      assert.match(String(result.conflicts[0]?.error), /UTF-8/u);
      assert.deepEqual(result.filed, []);
      assert.deepEqual(readFileSync(path), bytes);
    }
  });

  it("removes a payload that a killed filing left without an operation", async (t) => {
    const root = makeTmp();
    const settings = loadSettings({
      cwd: join(root, "vault"),
      env: { HOME: root },
      stateDir: join(root, "state"),
    });
    const id = "dec-efefefefefef";
    const opId = newOpId();
    const rename = fs.renameSync;
    const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ src, /** @type {string} */ dst) => {
      if (dst.endsWith(`${opId}.json`)) throw new Error("killed");
      rename(src, dst);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(() =>
        fileDecisionCanonical(
          settings,
          { envelope: makeEnvelope("write", id, `decision-${id}.md`, makeDecisionMd({ id })) },
          { opId },
        ),
      );
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
    const payload = join(settings.stateDir, "ops", `${opId}.payload`);
    assert.equal(existsSync(payload), true);

    await recoverOps(settings);
    assert.equal(existsSync(payload), false);
  });
});
