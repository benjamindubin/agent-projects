import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { decisionCacheDir, decisionCacheIdentity, openVerifiedDecisionSnapshot } from "../../lib/decision-index.mjs";
import { decisionList, decisionShow } from "../../lib/decision-query.mjs";
import { acquireSharedGenerationLease, scanVaultProjectCharters } from "../../lib/decision-reader.mjs";
import { newOpId } from "../../lib/io.mjs";
import { msg } from "../../lib/messages.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { tempDir } from "../helpers/temp.mjs";

const makeId = () => `dec-${newOpId().slice(-12)}`;

function makeTmp() {
  return tempDir("projects-dec-idx-test-");
}

/** @param {string} root @param {Record<string, unknown>} [extra] */
function makeLocalSettings(root, extra = {}) {
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  const vaultRoot = join(root, "vault");
  mkdirSync(join(vaultRoot, "projects", "alpha", "decisions"), { recursive: true });
  mkdirSync(join(vaultRoot, "projects", "beta", "decisions"), { recursive: true });
  mkdirSync(join(vaultRoot, "archive", "projects", "oldproj", "decisions"), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      vaults: {
        sys: {
          root: vaultRoot,
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
      ...extra,
    }),
  );
  return {
    vaultRoot,
    stateDir,
    cfgPath,
    settings: loadSettings({ configPath: cfgPath, stateDir }),
  };
}

/** @param {string} id @param {string} title @param {string} answer @param {string} [heading] */
function sampleMd(id, title, answer, heading = "Owner's answer (verbatim, captured)") {
  return [
    "---",
    'schema: "pi-decisions.record.v1"',
    `decision_id: ${JSON.stringify(id)}`,
    'date: "2026-04-10"',
    'answered_at: "2026-04-10T10:00:00Z"',
    "---",
    "",
    `# ${title}`,
    "",
    `## ${heading}`,
    "",
    `> ${answer}`,
    "",
    "Note: none",
    "",
  ].join("\n");
}

describe("versioned SQLite decision cache", () => {
  it("rebuilds into a fresh generation when decisionParser aliases change and clears stale ownerWords", async () => {
    const root = makeTmp();
    const { vaultRoot, stateDir, cfgPath, settings } = makeLocalSettings(root, {
      decisionParser: { ownerAnswerHeadings: ["Custom author words"] },
    });
    const id1 = makeId();
    writeFileSync(
      join(vaultRoot, "projects", "alpha", "decisions", "2026-04-10-custom.md"),
      sampleMd(id1, "Custom heading record", "Exact custom answer", "Custom author words"),
    );

    const snap1 = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      const row1 = snap1.db.prepare("SELECT owner_words, parse_warning FROM decisions WHERE decision_id = ?").get(id1);
      assert.equal(row1?.owner_words, "Exact custom answer");
      assert.equal(row1?.parse_warning, null);
    } finally {
      await snap1.release();
    }

    // Remove the alias from settings.json -> parser_config_hash changes -> cache must rebuild & clear ownerWords!
    const rawCfg = JSON.parse(
      `{"schema":"projects.settings.v1","transport":{"mode":"local"},"defaultVault":"sys","recordsVault":"sys","vaults":{"sys":{"root":${JSON.stringify(vaultRoot)},"kind":"system","projectsDir":"projects","archiveDir":"archive/projects","recordsDir":"records"}}}`,
    );
    writeFileSync(cfgPath, JSON.stringify(rawCfg));
    const settings2 = loadSettings({ configPath: cfgPath, stateDir });

    const snap2 = await openVerifiedDecisionSnapshot(settings2, { vault: "sys", includeArchived: false });
    try {
      assert.notEqual(snap2.generationId, snap1.generationId);
      const row2 = snap2.db.prepare("SELECT owner_words, parse_warning FROM decisions WHERE decision_id = ?").get(id1);
      assert.equal(row2?.owner_words, null);
      assert.ok(typeof row2?.parse_warning === "string" && row2.parse_warning.length > 0);
    } finally {
      await snap2.release();
    }
  });

  it("handles same-size edits, confirmed-absent deletes, EACCES retention/exclusion, partial zone walks, and listed-leaf ENOENT", async () => {
    const root = makeTmp();
    const { vaultRoot, settings } = makeLocalSettings(root);
    const idA = makeId();
    const idB = makeId();
    const fileA = join(vaultRoot, "projects", "alpha", "decisions", "2026-04-10-alpha.md");
    const fileB = join(vaultRoot, "projects", "beta", "decisions", "2026-04-10-beta.md");
    writeFileSync(fileA, sampleMd(idA, "Alpha title", "Answer ONE"));
    writeFileSync(fileB, sampleMd(idB, "Beta title", "Answer BETA"));

    // Cold build
    const s1 = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    await s1.release();

    // Same-size edit on fileA ("Answer ONE" -> "Answer TWO", identical byte length!)
    writeFileSync(fileA, sampleMd(idA, "Alpha title", "Answer TWO"));
    const s2 = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      const rowA = s2.db.prepare("SELECT owner_words FROM decisions WHERE decision_id = ?").get(idA);
      assert.equal(rowA?.owner_words, "Answer TWO");
    } finally {
      await s2.release();
    }

    // Make beta/decisions unreadable (EACCES) -> cached row retained in SQLite, yet EXCLUDED from verifiedKeys!
    chmodSync(join(vaultRoot, "projects", "beta", "decisions"), 0o000);
    const s3 = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      const keyB = "file:sys:active:beta/2026-04-10-beta.md";
      assert.equal(s3.verifiedKeys.has(keyB), false);
      assert.ok(s3.scanErrors.length >= 1);
      // Cached row retained inside SQLite for recovery!
      const retained = s3.db.prepare("SELECT record_key FROM decisions WHERE record_key = ?").get(keyB);
      assert.equal(retained?.record_key, keyB);
    } finally {
      await s3.release();
    }

    // Restore permissions on beta/decisions -> verifiedKeys includes keyB again cleanly!
    chmodSync(join(vaultRoot, "projects", "beta", "decisions"), 0o700);
    const s4 = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      assert.equal(s4.verifiedKeys.has("file:sys:active:beta/2026-04-10-beta.md"), true);
      assert.equal(s4.scanErrors.length, 0);
    } finally {
      await s4.release();
    }

    // Partial zone readdir failure: delete fileB on disk, but simulate mid-walk zone failure ->
    // MUST NOT delete keyB from SQLite because parent zone did not enumerate cleanly!
    unlinkSync(fileB);
    const sPartialZone = await openVerifiedDecisionSnapshot(settings, {
      vault: "sys",
      includeArchived: false,
      testHooks: { failZoneAfterYield: "active" },
    });
    try {
      assert.equal(sPartialZone.verifiedKeys.size, 0);
      assert.ok(sPartialZone.scanErrors.length >= 1);
      const stillInDb = sPartialZone.db
        .prepare("SELECT record_key FROM decisions WHERE record_key = ?")
        .get("file:sys:active:beta/2026-04-10-beta.md");
      assert.equal(stillInDb?.record_key, "file:sys:active:beta/2026-04-10-beta.md");
    } finally {
      await sPartialZone.release();
    }

    // Clean scan after deletion -> keyB IS confirmed absent and deleted from SQLite!
    const sDeleted = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      const gone = sDeleted.db
        .prepare("SELECT record_key FROM decisions WHERE record_key = ?")
        .get("file:sys:active:beta/2026-04-10-beta.md");
      assert.equal(gone, undefined);
    } finally {
      await sDeleted.release();
    }

    // Replacing a former project directory with a regular file must evict its cached decisions cleanly (not leave them unverified).
    const gammaDir = join(vaultRoot, "projects", "gamma");
    mkdirSync(join(gammaDir, "decisions"), { recursive: true });
    writeFileSync(join(gammaDir, "decisions", "2026-04-12-gamma.md"), sampleMd(makeId(), "Gamma", "Will be replaced."));
    const sWithGamma = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      assert.equal(sWithGamma.verifiedKeys.has("file:sys:active:gamma/2026-04-12-gamma.md"), true);
    } finally {
      await sWithGamma.release();
    }
    rmSync(gammaDir, { recursive: true, force: true });
    writeFileSync(gammaDir, "regular file replacing former project directory\n");
    const sGammaFile = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      assert.equal(sGammaFile.scanErrors.length, 0);
      assert.equal(sGammaFile.unverifiedKeys.has("file:sys:active:gamma/2026-04-12-gamma.md"), false);
      const goneGamma = sGammaFile.db
        .prepare("SELECT record_key FROM decisions WHERE record_key = ?")
        .get("file:sys:active:gamma/2026-04-12-gamma.md");
      assert.equal(goneGamma, undefined);
    } finally {
      await sGammaFile.release();
    }

    // Listed-leaf ENOENT race between readdir and openat -> classified unverified (not deleted, excluded, scanError recorded)!
    const keyA = "file:sys:active:alpha/2026-04-10-alpha.md";
    const sRace = await openVerifiedDecisionSnapshot(settings, {
      vault: "sys",
      includeArchived: false,
      testHooks: { unlinkBeforeOpenKey: keyA },
    });
    try {
      assert.equal(sRace.verifiedKeys.has(keyA), false);
      assert.ok(sRace.scanErrors.some((e) => e.recordKey === keyA));
      const retained = sRace.db.prepare("SELECT record_key FROM decisions WHERE record_key = ?").get(keyA);
      assert.equal(retained?.record_key, keyA);
    } finally {
      await sRace.release();
    }
  });

  it("rebuilds corrupt cache cleanly while deferring reclamation of active reader generations and pins post-refresh WAL snapshots", async () => {
    const root = makeTmp();
    const { vaultRoot, settings } = makeLocalSettings(root);
    const id1 = makeId();
    const file1 = join(vaultRoot, "projects", "alpha", "decisions", "2026-04-10-one.md");
    writeFileSync(file1, sampleMd(id1, "First", "Original answer"));

    const s1 = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    const gen1 = s1.generationId;
    const cacheDir = decisionCacheDir(settings, "sys");
    const gen1Lock = join(cacheDir, `${gen1}.lock`);
    const gen1Db = join(cacheDir, `${gen1}.sqlite`);

    // Hold an active shared lease on gen1 while corrupting current.json to force a rebuild into gen2
    const extraLease = await acquireSharedGenerationLease(gen1Lock);
    assert.equal(extraLease.ok, true);
    await s1.release();

    try {
      writeFileSync(join(cacheDir, "current.json"), "{not-valid-json", { mode: 0o600 });
      const s2 = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
      try {
        assert.notEqual(s2.generationId, gen1);
        // gen1 MUST NOT be unlinked while extraLease still holds LOCK_SH!
        assert.equal(existsSync(gen1Db), true);
        const row = s2.db.prepare("SELECT owner_words FROM decisions WHERE decision_id = ?").get(id1);
        assert.equal(row?.owner_words, "Original answer");
      } finally {
        await s2.release();
      }
    } finally {
      if (extraLease.ok) await extraLease.release();
    }

    // After releasing extraLease, a subsequent WARM read (no new rebuild!) MUST reclaim gen1.sqlite cleanly!
    const warmAfterRelease = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    await warmAfterRelease.release();
    assert.equal(existsSync(gen1Db), false);

    // Verify WAL snapshot pinning: while a reader holds its open snapshot transaction, an external SQLite commit
    // to the same DB must NOT become visible inside that pinned read transaction!
    const pinned = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    try {
      const before = pinned.db.prepare("SELECT owner_words FROM decisions WHERE decision_id = ?").get(id1);
      assert.equal(before?.owner_words, "Original answer");

      // Simulate concurrent incremental writer committing directly to the active generation WAL
      const activeDbPath = join(cacheDir, `${pinned.generationId}.sqlite`);
      const writer = new DatabaseSync(activeDbPath);
      try {
        writer.prepare("UPDATE decisions SET owner_words = ? WHERE decision_id = ?").run("Mutated concurrently", id1);
      } finally {
        writer.close();
      }

      // Pinned WAL snapshot MUST still see "Original answer"!
      const after = pinned.db.prepare("SELECT owner_words FROM decisions WHERE decision_id = ?").get(id1);
      assert.equal(after?.owner_words, "Original answer");
    } finally {
      await pinned.release();
    }

    // Verify zero cache files were written anywhere inside vaultRoot
    assert.equal(existsSync(join(vaultRoot, "decision-index")), false);
  });

  it("isolates two standalone working directories sharing vault name default and one stateDir", async () => {
    const root = makeTmp();
    const stateDir = join(root, "shared-state");
    const cwd1 = join(root, "dir1");
    const cwd2 = join(root, "dir2");
    mkdirSync(join(cwd1, "projects", "alpha", "decisions"), { recursive: true });
    mkdirSync(join(cwd2, "projects", "alpha", "decisions"), { recursive: true });
    const id1 = makeId();
    const id2 = makeId();
    writeFileSync(join(cwd1, "projects", "alpha", "decisions", "2026-04-10-a.md"), sampleMd(id1, "Dir1", "From dir1"));
    writeFileSync(join(cwd2, "projects", "alpha", "decisions", "2026-04-10-a.md"), sampleMd(id2, "Dir2", "From dir2"));

    const s1Cfg = loadSettings({ env: { HOME: root }, stateDir, cwd: cwd1 });
    const s2Cfg = loadSettings({ env: { HOME: root }, stateDir, cwd: cwd2 });
    assert.notEqual(decisionCacheDir(s1Cfg, "default"), decisionCacheDir(s2Cfg, "default"));

    const snap1 = await openVerifiedDecisionSnapshot(s1Cfg, { vault: "default", includeArchived: false });
    const snap2 = await openVerifiedDecisionSnapshot(s2Cfg, { vault: "default", includeArchived: false });
    try {
      const r1 = snap1.db.prepare("SELECT owner_words FROM decisions").all();
      const r2 = snap2.db.prepare("SELECT owner_words FROM decisions").all();
      assert.deepEqual(
        r1.map((r) => r.owner_words),
        ["From dir1"],
      );
      assert.deepEqual(
        r2.map((r) => r.owner_words),
        ["From dir2"],
      );
    } finally {
      await snap1.release();
      await snap2.release();
    }
  });

  it("enforces owner-only 0700/0600 permissions and refuses group/world-accessible cache directories", async () => {
    const root = makeTmp();
    const { settings } = makeLocalSettings(root);

    const snap = await openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false });
    const cacheDir = decisionCacheDir(settings, "sys");
    try {
      const dirMode = statSync(cacheDir).mode & 0o777;
      const ptrMode = statSync(join(cacheDir, "current.json")).mode & 0o777;
      const dbMode = statSync(join(cacheDir, `${snap.generationId}.sqlite`)).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(ptrMode, 0o600);
      assert.equal(dbMode, 0o600);
    } finally {
      await snap.release();
    }

    // Widen permissions on cacheDir -> must refuse to open or write!
    chmodSync(cacheDir, 0o755);
    await assert.rejects(
      () => openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false }),
      (/** @type {any} */ err) => err?.code === "unsafe_cache_permissions" && err?.exitCode === 2,
    );

    // Restore cacheDir and make stateDir group-writable (0775) -> must also refuse!
    chmodSync(cacheDir, 0o700);
    chmodSync(settings.stateDir, 0o775);
    await assert.rejects(
      () => openVerifiedDecisionSnapshot(settings, { vault: "sys", includeArchived: false }),
      (/** @type {any} */ err) => err?.code === "unsafe_cache_permissions" && err?.exitCode === 2,
    );

    // Group-writable ancestor directory above stateDir (non-sticky 0775) -> must refuse!
    chmodSync(settings.stateDir, 0o700);
    const unsafeParent = join(root, "unsafe-parent");
    const nestedState = join(unsafeParent, "state");
    mkdirSync(nestedState, { recursive: true, mode: 0o700 });
    chmodSync(unsafeParent, 0o775);
    try {
      const nestedSettings = loadSettings({ configPath: join(root, "settings.json"), stateDir: nestedState });
      await assert.rejects(
        () => openVerifiedDecisionSnapshot(nestedSettings, { vault: "sys", includeArchived: false }),
        (/** @type {any} */ err) => err?.code === "unsafe_cache_permissions" && err?.exitCode === 2,
      );
    } finally {
      chmodSync(unsafeParent, 0o700);
    }

    // Implicit CWD vault whose stateDir sits inside vault.root -> must refuse without writing inside the vault!
    const implicitRoot = join(root, "implicit-vault");
    mkdirSync(join(implicitRoot, "projects", "alpha", "decisions"), { recursive: true });
    const insideState = join(implicitRoot, ".state-inside-vault");
    const implicitSettings = loadSettings({
      cwd: implicitRoot,
      env: { HOME: root },
      stateDir: insideState,
    });
    await assert.rejects(
      () => openVerifiedDecisionSnapshot(implicitSettings, { vault: "default", includeArchived: false }),
      (/** @type {any} */ err) => err?.code === "unsafe_cache_permissions" && err?.exitCode === 2,
    );
    assert.equal(existsSync(insideState), false);
  });

  it("caps built-in defaultLimit and listDefaultLimit cleanly when only maxLimit is set lower in settings.json", () => {
    const root = makeTmp();
    // 15 sits below the built-in search default (20), so this proves maxLimit caps it.
    const { settings: s15 } = makeLocalSettings(root, { maxLimit: 15 });
    assert.equal(s15.maxLimit, 15);
    assert.equal(s15.defaultLimit, 15);
    assert.equal(s15.listDefaultLimit, 15);

    const root2 = makeTmp();
    const { settings: s5 } = makeLocalSettings(root2, { maxLimit: 5 });
    assert.equal(s5.maxLimit, 5);
    assert.equal(s5.defaultLimit, 5);
    assert.equal(s5.listDefaultLimit, 5);
  });

  it("carries acquired root identity from warm scan into locked rebuild when an initially absent vault root appears", async () => {
    const root = makeTmp();
    const { settings, vaultRoot } = makeLocalSettings(root);
    // Remove vault root so initial lstat observes absence and caches an empty generation with empty root_dev/root_ino.
    rmSync(vaultRoot, { recursive: true, force: true });
    const absentIdentity = decisionCacheIdentity(settings, "sys");
    assert.equal(absentIdentity.rootDev, null);
    assert.equal(absentIdentity.rootIno, null);

    const emptySnap = await openVerifiedDecisionSnapshot(settings, {
      vault: "sys",
      includeArchived: false,
      rootIdentity: { ...absentIdentity },
    });
    await emptySnap.release();

    // Now create the vault root with a decision file, simulating root creation between initial lstat and warm scan.
    mkdirSync(join(vaultRoot, "projects", "alpha", "decisions"), { recursive: true });
    const id = makeId();
    writeFileSync(
      join(vaultRoot, "projects", "alpha", "decisions", "2026-04-15-appeared.md"),
      sampleMd(id, "Appeared root", "Pinned after warm scan."),
    );
    const actualStat = lstatSync(vaultRoot, { bigint: true });

    const snap = await openVerifiedDecisionSnapshot(settings, {
      vault: "sys",
      includeArchived: false,
      rootIdentity: { ...absentIdentity },
    });
    try {
      assert.equal(snap.rootDev, String(actualStat.dev));
      assert.equal(snap.rootIno, String(actualStat.ino));
      const rows = snap.db.prepare("SELECT decision_id, owner_words FROM decisions").all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.decision_id, id);
      assert.equal(rows[0]?.owner_words, "Pinned after warm scan.");
    } finally {
      await snap.release();
    }

    // Moving the vault root after helper open during warm read must fail closed (never return a partial snapshot).
    const movedRoot = join(root, "moved-vault-during-warm");
    try {
      await assert.rejects(
        async () => {
          const s = await openVerifiedDecisionSnapshot(settings, {
            vault: "sys",
            includeArchived: false,
            testHooks: {
              renameZoneAfterListdir: {
                archived: false,
                from: vaultRoot,
                to: movedRoot,
              },
            },
          });
          await s.release();
          return s;
        },
        (/** @type {any} */ err) => err?.code === "decision_reader_failed" && err?.exitCode === 1,
      );
    } finally {
      if (existsSync(movedRoot)) {
        renameSync(movedRoot, vaultRoot);
      }
    }
  });
});

/**
 * Loads settings with one vault at `vaultRoot`, exactly as written there.
 * @param {string} root
 * @param {string} vaultRoot
 */
function settingsForRoot(root, vaultRoot) {
  const configPath = join(root, "one-vault.json");
  writeFileSync(configPath, JSON.stringify({ defaultVault: "main", vaults: { main: { root: vaultRoot } } }));
  return loadSettings({ configPath, stateDir: join(root, "state") });
}

describe("the configured vault root", () => {
  const id = "dec-cdcdcdcdcdcd";

  /** @param {string} vaultRoot */
  function writeVault(vaultRoot) {
    const alpha = join(vaultRoot, "projects", "alpha");
    mkdirSync(join(alpha, "decisions"), { recursive: true });
    writeFileSync(join(alpha, "PROJECT.md"), "---\nslug: alpha\nkey: alp\n---\n# Alpha\n");
    writeFileSync(join(alpha, "decisions", "2026-04-10-sample.md"), sampleMd(id, "Sample", "Keep it."));
  }

  it("works in another letter case or Unicode form, also in a parent folder", async (t) => {
    const root = makeTmp();
    const real = join(root, "caf\u00e9", "vault");
    writeVault(real);
    const spellings = [
      join(root, "caf\u00e9", "VAULT"),
      join(root, "CAF\u00c9", "vault"),
      join(root, "cafe\u0301", "vault"),
    ].filter((spelling) => existsSync(spelling));
    if (spellings.length === 0) {
      t.skip("this file system tells these names apart");
      return;
    }
    for (const spelling of spellings) {
      const settings = settingsForRoot(root, spelling);
      const list = await decisionList(settings, { projects: ["alp"] });
      assert.deepEqual(
        list.items.map((item) => item.decisionId),
        [id],
        spelling,
      );
      const shown = await decisionShow(settings, id, { raw: true });
      assert.equal(shown.ownerWords, "Keep it.");
      const charters = scanVaultProjectCharters({
        vaultRoot: spelling,
        projectsDir: "projects",
        archiveDir: "archive/projects",
      });
      assert.equal(charters.projects.length, 1, spelling);
    }
    const dirs = new Set(spellings.map((spelling) => decisionCacheDir(settingsForRoot(root, spelling), "main")));
    assert.deepEqual([...dirs], [decisionCacheDir(settingsForRoot(root, real), "main")]);
  });

  it("refuses a link and says to put the real path into the settings", async () => {
    const root = makeTmp();
    writeVault(join(root, "vault"));
    const link = join(root, "linked");
    symlinkSync(join(root, "vault"), link);
    await assert.rejects(
      () => decisionList(settingsForRoot(root, link)),
      (/** @type {any} */ err) =>
        err?.code === "decision_reader_failed" &&
        err.message.includes(link) &&
        err.message.includes("Put the real path of the folder into the settings"),
    );
  });
});

describe("search rows in the decision index", () => {
  it("adds new records without deleting search rows, and finds the row of a changed record by rowid", async () => {
    const { settings, vaultRoot } = makeLocalSettings(makeTmp());
    const file = (/** @type {number} */ n) => join(vaultRoot, "projects", "alpha", "decisions", `2026-04-1${n}-r.md`);
    for (const n of [1, 2, 3]) writeFileSync(file(n), sampleMd(makeId(), `First${n}`, `Original${n}`));

    /** @type {string[]} */
    let deletes = [];
    const { prepare } = DatabaseSync.prototype;
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (/DELETE FROM decisions_(id_)?fts/.test(sql)) deletes.push(sql);
      return prepare.call(this, sql, ...rest);
    };
    /** @returns {Promise<Record<string, string[]>>} */
    const refresh = async () => {
      deletes = [];
      const snap = await openVerifiedDecisionSnapshot(settings, { vault: "sys" });
      try {
        return Object.fromEntries(
          ["decisions_fts", "decisions_id_fts"].map((table) => [
            table,
            snap.db
              .prepare(`SELECT f.title FROM decisions d JOIN ${table} f ON f.rowid = d.rowid ORDER BY d.record_key`)
              .all()
              .map((row) => String(row.title)),
          ]),
        );
      } finally {
        await snap.release();
      }
    };
    /** @param {string} table */
    const rowCount = async (table) => {
      const snap = await openVerifiedDecisionSnapshot(settings, { vault: "sys" });
      try {
        return snap.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
      } finally {
        await snap.release();
      }
    };
    try {
      assert.deepEqual((await refresh()).decisions_fts, ["First1", "First2", "First3"]);
      assert.deepEqual(deletes, [], "a build deletes nothing");

      writeFileSync(file(1), sampleMd(makeId(), "Changed1", "Edited1"));
      assert.deepEqual((await refresh()).decisions_fts, ["Changed1", "First2", "First3"]);
      assert.equal(deletes.length, 2);
      for (const sql of deletes) assert.match(sql, /WHERE rowid = \?/);
      assert.equal(await rowCount("decisions_fts"), 3);
      assert.equal(await rowCount("decisions_id_fts"), 3);

      unlinkSync(file(2));
      assert.deepEqual((await refresh()).decisions_fts, ["Changed1", "First3"]);
      for (const sql of deletes) assert.match(sql, /WHERE rowid = \?/);
      assert.equal(await rowCount("decisions_fts"), 2);
      assert.equal(await rowCount("decisions_id_fts"), 2);
    } finally {
      DatabaseSync.prototype.prepare = prepare;
    }
  });
});

describe("records left out of the results", () => {
  it("names the path and the reason for a record with a second hard link", async () => {
    const root = makeTmp();
    const { settings, vaultRoot } = makeLocalSettings(root);
    const path = join(vaultRoot, "projects", "alpha", "decisions", "2026-04-10-twice.md");
    writeFileSync(path, sampleMd("dec-cdcdcdcdcdcd", "Twice", "Keep one name."));
    linkSync(path, join(root, "second-name.md"));

    const list = await decisionList(settings);
    assert.equal(list.state, "partial");
    const [left] = list.coverage.scanErrors;
    assert.ok(left);
    assert.ok(left.path.endsWith("/2026-04-10-twice.md"));
    assert.equal(left.code, "hard_linked_file");
    assert.equal(left.message, "the file has 2 hard links, and a record may have only one");
    assert.equal(
      msg("warnings", "decision_partial_scan_path", { path: left.path, reason: left.message }),
      `  ${left.path}: the file has 2 hard links, and a record may have only one`,
    );

    for (const idOrKey of ["dec-cdcdcdcdcdcd", "file:sys:active:alpha/2026-04-10-twice.md"]) {
      await assert.rejects(
        () => decisionShow(settings, idOrKey),
        (/** @type {any} */ err) =>
          err?.code === "scan_verification_failed" && err.message.includes(`${left.path}: the file has 2 hard links`),
        idOrKey,
      );
    }
  });
});

describe("a parent of the state folder that others can write to", () => {
  it("names the folder and the command that fixes it", async () => {
    const root = makeTmp();
    makeLocalSettings(root);
    for (const [name, mode, command] of /** @type {const} */ ([
      ["shared", 0o775, "chmod g-w"],
      ["shared-all", 0o777, "chmod go-w"],
      ["shared space", 0o775, "chmod g-w"],
    ])) {
      const parent = join(root, name);
      mkdirSync(join(parent, "state"), { recursive: true });
      chmodSync(parent, mode);
      const settings = loadSettings({ configPath: join(root, "settings.json"), stateDir: join(parent, "state") });
      const shown = name.includes(" ") ? `'${parent}'` : parent;
      await assert.rejects(
        () => openVerifiedDecisionSnapshot(settings, { vault: "sys" }),
        (/** @type {any} */ err) =>
          err?.code === "unsafe_cache_permissions" &&
          err.exitCode === 2 &&
          err.message.includes(`${command} ${shown} `),
        name,
      );
    }
  });
});
