import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { assertRealPathInside, isPathInside } from "../../lib/io.mjs";
import { resolveFilingTarget } from "../../lib/routing.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { assertVaultPathCompliant, isCompliantRunRelPath } from "../../lib/vault-guard.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTmp() {
  return tempDir("projects-routing-test-");
}

describe("vault-guard zone rules and rows 1 to 12 of the routing table", () => {
  it("keeps canonical vaults, unassigned buckets, and runtime state separate", () => {
    const root = makeTmp();
    const configPath = join(root, "settings.json");
    const stateDir = join(root, "state");
    const vault = join(root, "vault");
    const alias = join(root, "vault-alias");
    mkdirSync(vault);
    symlinkSync(vault, alias, "dir");
    const base = { schema: "projects.settings.v1", vaults: { main: { root: vault } } };
    for (const invalid of [
      { ...base, unassignedRoot: join(alias, "inbox") },
      { ...base, unassignedRoot: join(stateDir, "runs", "inbox") },
      { ...base, vaults: { unknown: { root: vault } } },
      { ...base, vaults: { main: { root: vault, projectsDir: "../outside" } } },
      { ...base, vaults: { main: { root: vault, archiveDir: "projects/old" } } },
      { ...base, vaults: { ...base.vaults, mirror: { root: alias } } },
    ]) {
      writeFileSync(configPath, JSON.stringify(invalid));
      assert.throws(() => loadSettings({ configPath, stateDir }), { code: "invalid_settings" });
    }
    writeFileSync(configPath, JSON.stringify(base));
    assert.throws(() => loadSettings({ configPath, stateDir: join(alias, "state") }), { code: "invalid_settings" });
    const privateChild = join(vault, "..private", "state");
    assert.throws(() => loadSettings({ configPath, stateDir: privateChild }), { code: "invalid_settings" });
    assert.equal(isPathInside(vault, privateChild), true);
    assert.equal(isPathInside(vault, root), false);
    assert.equal(isPathInside(vault, join(root, "..private")), false);
    assert.doesNotThrow(() => assertRealPathInside(vault, privateChild));
    assert.throws(() => assertRealPathInside(vault, join(root, "..private")), { code: "path_escape" });
    assert.equal(loadSettings({ configPath, stateDir }).unassignedRoot, join(stateDir, "unassigned"));
    assert.equal(existsSync(stateDir), false);

    const prospective = join(root, "café-vault");
    const aliasBeforeCreation = join(root, "CAFE\u0301-VAULT");
    writeFileSync(configPath, JSON.stringify({ ...base, vaults: { main: { root: prospective } } }));
    assert.throws(() => loadSettings({ configPath, stateDir: join(aliasBeforeCreation, "state") }), {
      code: "invalid_settings",
    });
    assert.equal(existsSync(prospective), false);
    assert.equal(existsSync(aliasBeforeCreation), false);
  });

  it("enforces system/personal/company zone roots and rejects invalid recordsDir or loose branch files", () => {
    const root = makeTmp();
    const badCfg = join(root, "bad-settings.json");
    writeFileSync(
      badCfg,
      JSON.stringify({
        schema: "projects.settings.v1",
        vaults: {
          sys: {
            root: join(root, "sys"),
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "knowledge",
          },
        },
      }),
    );
    assert.throws(
      () => loadSettings({ configPath: badCfg, stateDir: join(root, "state") }),
      (err) => /** @type {any} */ (err).code === "invalid_settings",
    );

    const sysVault = {
      root: join(root, "sys"),
      kind: /** @type {const} */ ("system"),
      projectsDir: "projects",
      archiveDir: "archive/projects",
      recordsDir: "records",
    };
    mkdirSync(join(sysVault.root, "projects", "demo"), { recursive: true });
    assert.doesNotThrow(() =>
      assertVaultPathCompliant(sysVault, join(sysVault.root, "projects", "demo", "decisions", "2026-01-01-pick.md"), {
        prospective: true,
      }),
    );
    assert.doesNotThrow(() =>
      assertVaultPathCompliant(sysVault, join(sysVault.root, "projects", "demo", "design", "2026-01-01-choice.md"), {
        prospective: true,
      }),
    );
    assert.doesNotThrow(() =>
      assertVaultPathCompliant(sysVault, join(sysVault.root, "projects", "demo", "maps", "2026-01-01-map.md"), {
        prospective: true,
      }),
    );
    assert.doesNotThrow(() =>
      assertVaultPathCompliant(sysVault, join(sysVault.root, "learning", "topic-one", "notebook.md"), {
        prospective: true,
      }),
    );
    assert.throws(
      () => assertVaultPathCompliant(sysVault, join(sysVault.root, "learning", "loose.md"), { prospective: true }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );
    assert.throws(
      () => assertVaultPathCompliant(sysVault, join(sysVault.root, "learning", "README.md"), { prospective: true }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );
    const personalVault = {
      root: join(root, "personal"),
      kind: /** @type {const} */ ("personal"),
      projectsDir: "projects",
      archiveDir: "archive/projects",
      recordsDir: "",
    };
    mkdirSync(join(personalVault.root, "areas", "school", "learning"), { recursive: true });
    assert.doesNotThrow(() =>
      assertVaultPathCompliant(personalVault, join(personalVault.root, "areas", "school", "learning", "notes.md"), {
        prospective: true,
      }),
    );
    assert.throws(
      () =>
        assertVaultPathCompliant(personalVault, join(personalVault.root, "learning", "README.md"), {
          prospective: true,
        }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );
    const genericVault = {
      root: join(root, "generic"),
      kind: /** @type {const} */ ("generic"),
      projectsDir: "projects",
      archiveDir: "archive/projects",
      recordsDir: "",
    };
    mkdirSync(join(genericVault.root, "learning"), { recursive: true });
    assert.doesNotThrow(() =>
      assertVaultPathCompliant(genericVault, join(genericVault.root, "learning", "notes.md"), {
        prospective: true,
      }),
    );
    assert.throws(
      () => assertVaultPathCompliant(sysVault, join(sysVault.root, "projects", "loose.md"), { prospective: true }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );
    assert.throws(
      () => assertVaultPathCompliant(sysVault, join(sysVault.root, "random-top", "file.md"), { prospective: true }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );
    assert.throws(
      () =>
        assertVaultPathCompliant(sysVault, join(sysVault.root, "projects", "demo", "expenses-2026", "a.md"), {
          prospective: true,
        }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );

    // Mixed-folder rule works in BOTH orders inside non-exempt knowledge/ folders:
    // Order 1: loose file exists in knowledge/ops/, creating first subfolder knowledge/ops/sub/child.md MUST fail!
    const topicLooseDir = join(sysVault.root, "knowledge", "ops");
    mkdirSync(topicLooseDir, { recursive: true });
    writeFileSync(join(topicLooseDir, "loose-note.md"), "# note\n");
    assert.throws(
      () => assertVaultPathCompliant(sysVault, join(topicLooseDir, "sub", "child.md"), { prospective: true }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );
    // Order 2: subfolder exists in knowledge/arch/, creating loose file knowledge/arch/loose.md MUST fail!
    const topicSubDir = join(sysVault.root, "knowledge", "arch");
    mkdirSync(join(topicSubDir, "part-one"), { recursive: true });
    assert.throws(
      () => assertVaultPathCompliant(sysVault, join(topicSubDir, "loose.md"), { prospective: true }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );

    // Type-aware run relative path compliance: cache.v1 is valid as a file, escaped as a directory!
    assert.equal(isCompliantRunRelPath("cache.v1", false), true);
    assert.equal(isCompliantRunRelPath("cache.v1", true), false);
    assert.equal(isCompliantRunRelPath("cache.v1/item.txt", false), false);
  });

  it("allows files beside folders inside a project, wherever the settings put the projects", () => {
    const root = makeTmp();
    for (const [projectsDir, archiveDir] of /** @type {[string, string][]} */ ([
      ["projects", "archive/projects"],
      ["notes", "old"],
      ["areas/work", "areas/done"],
    ])) {
      const vault = /** @type {any} */ ({ root: join(root, "v"), kind: "generic", projectsDir, archiveDir });
      for (const dir of [projectsDir, archiveDir]) {
        const work = join(vault.root, dir, "demo", "work");
        mkdirSync(join(work, "run-1"), { recursive: true });
        writeFileSync(join(work, "runs-index.jsonl"), "");
        assertVaultPathCompliant(vault, join(work, "run-2", "result.md"));
        assertVaultPathCompliant(vault, join(work, "notes.md"));
        assertVaultPathCompliant(vault, join(vault.root, dir, "demo", "artifacts", "report.md"));
        assert.throws(() => assertVaultPathCompliant(vault, join(vault.root, dir, "loose.md")), {
          code: "vault_guard_blocked",
        });
      }
      rmSync(vault.root, { recursive: true });
    }
  });

  it("matches every row (1-12) of the unified routing table for both decision and run kinds", () => {
    const root = makeTmp();
    const repoSys = join(root, "code", "sys-app");
    const repoPer = join(root, "code", "per-app");
    const repoSysSibling = join(root, "code", "sys-app-two");
    const repoSealed = join(root, "code", "sealed-app");
    mkdirSync(repoSys, { recursive: true });
    mkdirSync(repoPer, { recursive: true });
    mkdirSync(repoSysSibling, { recursive: true });
    mkdirSync(repoSealed, { recursive: true });

    const cfgPath = join(root, "settings.json");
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
          per: {
            root: join(root, "v-per"),
            kind: "personal",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
        folderMap: [
          { path: repoSys, project: "sys-app", vault: "sys" },
          { path: repoPer, project: "per-app", vault: "per" },
          { path: repoSealed, project: "sealed-proj", vault: "sys" },
        ],
      }),
    );
    const settings = loadSettings({ configPath: cfgPath, stateDir: join(root, "state") });
    const projects = [
      {
        slug: "sys-app",
        vault: "sys",
        sealed: false,
        aliases: ["sys-alias"],
        dir: join(root, "v-sys", "projects", "sys-app"),
      },
      { slug: "per-app", vault: "per", sealed: false, aliases: [], dir: join(root, "v-per", "projects", "per-app") },
      {
        slug: "sealed-proj",
        vault: "sys",
        sealed: true,
        aliases: [],
        dir: join(root, "v-sys", "projects", "sealed-proj"),
      },
      { slug: "shared", vault: "sys", sealed: false, aliases: [], dir: join(root, "v-sys", "projects", "shared") },
      { slug: "shared", vault: "per", sealed: false, aliases: [], dir: join(root, "v-per", "projects", "shared") },
    ];

    for (const kind of /** @type {const} */ (["decision", "run"])) {
      // Row 1: unknown explicitVault without a project -> unknown
      const r1 = resolveFilingTarget({
        kind,
        explicitVault: "bogus",
        explicitProject: null,
        attestedCwd: repoSys,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r1.unassignedBucket, "unknown");
      assert.equal(r1.reason, "unknown-vault");

      // Rows 6-8: beside a project, an unknown explicitVault counts as none.
      for (const [explicitProject, expected] of /** @type {const} */ ([
        ["sys-app", { bucketType: "assigned", vault: "sys", reason: "explicit-project" }],
        ["sealed-proj", { bucketType: "unassigned", vault: "sys", reason: "sealed-project" }],
        ["shared", { bucketType: "unassigned", vault: null, reason: "ambiguous-project" }],
        ["nowhere", { bucketType: "unassigned", vault: null, reason: "unknown-project" }],
      ])) {
        const { bucketType, vault, reason } = resolveFilingTarget({
          kind,
          explicitVault: "bogus",
          explicitProject,
          attestedCwd: repoSys,
          attestedSession: null,
          settings,
          projects,
        });
        assert.deepEqual({ bucketType, vault, reason }, expected);
      }

      // Row 2: explicitProject + explicitVault active unsealed -> assigned (supersedes conflicting attestedCwd!)
      const r2 = resolveFilingTarget({
        kind,
        explicitVault: "per",
        explicitProject: "per-app",
        attestedCwd: repoSys,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r2.bucketType, "assigned");
      assert.equal(r2.vault, "per");
      assert.equal(r2.project?.slug, "per-app");

      // Row 3: explicitProject + explicitVault sealed -> decision write/run unassigned/<V>, decision interpret reject-sealed
      const r3 = resolveFilingTarget({
        kind,
        op: "write",
        explicitVault: "sys",
        explicitProject: "sealed-proj",
        attestedCwd: null,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r3.bucketType, "unassigned");
      assert.equal(r3.unassignedBucket, "sys");
      assert.equal(r3.reason, "sealed-project");

      // Row 4: explicitProject in W != explicitVault V -> unknown (contradictory-domain)
      const r4 = resolveFilingTarget({
        kind,
        explicitVault: "per",
        explicitProject: "sys-app",
        attestedCwd: null,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r4.unassignedBucket, "unknown");
      assert.equal(r4.reason, "contradictory-domain");

      // Row 5: explicitProject exists nowhere + explicitVault V -> unassigned/<V>
      const r5 = resolveFilingTarget({
        kind,
        explicitVault: "per",
        explicitProject: "no-such",
        attestedCwd: null,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r5.unassignedBucket, "per");
      assert.equal(r5.reason, "unknown-project");

      // Row 6: explicitProject unique without explicitVault (supersedes attestedCwd!)
      const r6 = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: "per-app",
        attestedCwd: repoSys,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r6.bucketType, "assigned");
      assert.equal(r6.vault, "per");

      // Row 7: explicitProject unique sealed without explicitVault
      const r7 = resolveFilingTarget({
        kind,
        op: "write",
        explicitVault: null,
        explicitProject: "sealed-proj",
        attestedCwd: null,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r7.unassignedBucket, "sys");
      assert.equal(r7.reason, "sealed-project");

      // Row 8: ambiguous project without explicitVault -> unknown
      const r8 = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: "shared",
        attestedCwd: null,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r8.unassignedBucket, "unknown");
      assert.equal(r8.reason, "ambiguous-project");

      // Row 9: no explicitProject and no attested paths -> unknown (unattested-origin)
      const r9 = resolveFilingTarget({
        kind,
        explicitVault: "sys",
        explicitProject: null,
        attestedCwd: null,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r9.unassignedBucket, "unknown");
      assert.equal(r9.reason, "unattested-origin");

      // Row 10: explicitVault V set, attested origin in different vault -> unknown (contradictory-domain)
      const r10c = resolveFilingTarget({
        kind,
        explicitVault: "per",
        explicitProject: null,
        attestedCwd: repoSys,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r10c.unassignedBucket, "unknown");
      assert.equal(r10c.reason, "contradictory-domain");

      // Row 10 matching vault -> assigned
      const r10m = resolveFilingTarget({
        kind,
        explicitVault: "sys",
        explicitProject: null,
        attestedCwd: repoSys,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r10m.bucketType, "assigned");
      assert.equal(r10m.project?.slug, "sys-app");

      // Row 11: no explicitVault, attestedCwd and attestedSession in different vaults -> unknown
      const r11 = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: repoSys,
        attestedSession: repoPer,
        settings,
        projects,
      });
      assert.equal(r11.unassignedBucket, "unknown");
      assert.equal(r11.reason, "contradictory-domain");

      // Row 12: path-component boundary (/sys-app never matches /sys-app-two!) -> unknown
      const r12b = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: repoSysSibling,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(r12b.unassignedBucket, "unknown");
      assert.equal(r12b.reason, "unmapped-origin");

      // Row 12: attestedCwd wins over attestedSession in same vault
      const r12w = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: repoSys,
        attestedSession: repoSealed,
        settings,
        projects,
      });
      assert.equal(r12w.bucketType, "assigned");
      assert.equal(r12w.project?.slug, "sys-app");
    }

    // Row 3 & Row 7 decision interpret -> reject-sealed
    const r3i = resolveFilingTarget({
      kind: "decision",
      op: "interpret",
      explicitVault: "sys",
      explicitProject: "sealed-proj",
      attestedCwd: null,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(r3i.bucketType, "reject-sealed");
    const r7i = resolveFilingTarget({
      kind: "decision",
      op: "interpret",
      explicitVault: null,
      explicitProject: "sealed-proj",
      attestedCwd: null,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(r7i.bucketType, "reject-sealed");

    // Row 10 & Row 12 folder-map hitting sealed project: decision write -> unassigned, decision interpret -> reject-sealed!
    const r10w = resolveFilingTarget({
      kind: "decision",
      op: "write",
      explicitVault: "sys",
      explicitProject: null,
      attestedCwd: repoSealed,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(r10w.bucketType, "unassigned");
    const r10i = resolveFilingTarget({
      kind: "decision",
      op: "interpret",
      explicitVault: "sys",
      explicitProject: null,
      attestedCwd: repoSealed,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(r10i.bucketType, "reject-sealed");
    const r12wSealed = resolveFilingTarget({
      kind: "decision",
      op: "write",
      explicitVault: null,
      explicitProject: null,
      attestedCwd: repoSealed,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(r12wSealed.bucketType, "unassigned");
    const r12iSealed = resolveFilingTarget({
      kind: "decision",
      op: "interpret",
      explicitVault: null,
      explicitProject: null,
      attestedCwd: repoSealed,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(r12iSealed.bucketType, "reject-sealed");

    // In-vault canonical project paths (<vault.root>/<projectsDir>/<slug> and nested subfolders) resolve via vault-project-path.
    const sysProjDir = join(root, "v-sys", "projects", "sys-app");
    const sysProjNested = join(sysProjDir, "plans", "sub");
    const sysProjSibling = join(root, "v-sys", "projects", "sys-app-other");
    const sysKnowledge = join(root, "v-sys", "knowledge", "ops");
    const sysSealedDir = join(root, "v-sys", "projects", "sealed-proj");
    const perProjDir = join(root, "v-per", "projects", "per-app");

    for (const kind of /** @type {const} */ (["decision", "run"])) {
      // Row 12: project dir itself -> assigned via vault-project-path
      const vpDirect = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: sysProjDir,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(vpDirect.bucketType, "assigned");
      assert.equal(vpDirect.vault, "sys");
      assert.equal(vpDirect.project?.slug, "sys-app");
      assert.equal(vpDirect.reason, "vault-project-path");

      // Row 12: nested subfolder inside project dir -> assigned via vault-project-path
      const vpNested = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: sysProjNested,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(vpNested.bucketType, "assigned");
      assert.equal(vpNested.project?.slug, "sys-app");
      assert.equal(vpNested.reason, "vault-project-path");

      // Row 12: sibling directory with shared prefix is NOT matched (component boundary) -> unmapped-in-vault
      const vpSibling = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: sysProjSibling,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(vpSibling.bucketType, "unassigned");
      assert.equal(vpSibling.unassignedBucket, "sys");
      assert.equal(vpSibling.reason, "unmapped-in-vault");

      // Row 12: non-project vault folder (knowledge/ops) -> unmapped-in-vault
      const vpKnowledge = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: sysKnowledge,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(vpKnowledge.bucketType, "unassigned");
      assert.equal(vpKnowledge.unassignedBucket, "sys");
      assert.equal(vpKnowledge.reason, "unmapped-in-vault");

      // Row 12: attestedCwd vault-project-path wins over attestedSession folderMap in same vault
      const vpCwdWins = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: sysProjDir,
        attestedSession: repoSealed,
        settings,
        projects,
      });
      assert.equal(vpCwdWins.bucketType, "assigned");
      assert.equal(vpCwdWins.project?.slug, "sys-app");
      assert.equal(vpCwdWins.reason, "vault-project-path");

      // Row 12: attestedSession vault-project-path applies when attestedCwd is unmapped in same vault
      const vpSessionFallback = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: sysKnowledge,
        attestedSession: sysProjDir,
        settings,
        projects,
      });
      assert.equal(vpSessionFallback.bucketType, "assigned");
      assert.equal(vpSessionFallback.project?.slug, "sys-app");
      assert.equal(vpSessionFallback.reason, "vault-project-path");

      // Row 10: explicitVault matching vault-project-path -> assigned
      const vpRow10 = resolveFilingTarget({
        kind,
        explicitVault: "sys",
        explicitProject: null,
        attestedCwd: sysProjDir,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(vpRow10.bucketType, "assigned");
      assert.equal(vpRow10.project?.slug, "sys-app");
      assert.equal(vpRow10.reason, "vault-project-path");

      // Row 10: explicitVault differing from vault-project-path -> contradictory-domain
      const vpRow10Conflict = resolveFilingTarget({
        kind,
        explicitVault: "per",
        explicitProject: null,
        attestedCwd: sysProjDir,
        attestedSession: null,
        settings,
        projects,
      });
      assert.equal(vpRow10Conflict.bucketType, "unassigned");
      assert.equal(vpRow10Conflict.unassignedBucket, "unknown");
      assert.equal(vpRow10Conflict.reason, "contradictory-domain");

      // Row 11: attestedCwd in sys project dir vs attestedSession in per project dir -> contradictory-domain
      const vpRow11 = resolveFilingTarget({
        kind,
        explicitVault: null,
        explicitProject: null,
        attestedCwd: sysProjDir,
        attestedSession: perProjDir,
        settings,
        projects,
      });
      assert.equal(vpRow11.bucketType, "unassigned");
      assert.equal(vpRow11.unassignedBucket, "unknown");
      assert.equal(vpRow11.reason, "contradictory-domain");
    }

    // Sealed project matched via vault-project-path: write/run -> unassigned/<vault>, decision interpret -> reject-sealed
    const vpSealedWrite = resolveFilingTarget({
      kind: "decision",
      op: "write",
      explicitVault: null,
      explicitProject: null,
      attestedCwd: sysSealedDir,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(vpSealedWrite.bucketType, "unassigned");
    assert.equal(vpSealedWrite.unassignedBucket, "sys");
    assert.equal(vpSealedWrite.reason, "sealed-project");

    const vpSealedInterpret = resolveFilingTarget({
      kind: "decision",
      op: "interpret",
      explicitVault: null,
      explicitProject: null,
      attestedCwd: sysSealedDir,
      attestedSession: null,
      settings,
      projects,
    });
    assert.equal(vpSealedInterpret.bucketType, "reject-sealed");

    // Row 12: stale folderMap entry assigning a folder to vault "sys" must NOT silently fall back to vault "per" via vault-project-path.
    const staleMapSettings = {
      ...settings,
      folderMap: [...settings.folderMap, { path: perProjDir, project: "missing-sys-proj", vault: "sys" }],
    };
    const r12StaleCrossVault = resolveFilingTarget({
      kind: "run",
      explicitVault: null,
      explicitProject: null,
      attestedCwd: perProjDir,
      attestedSession: null,
      settings: staleMapSettings,
      projects,
    });
    assert.equal(r12StaleCrossVault.bucketType, "unassigned");
    assert.equal(r12StaleCrossVault.unassignedBucket, "sys");
    assert.equal(r12StaleCrossVault.reason, "unmapped-in-vault");
  });
});
