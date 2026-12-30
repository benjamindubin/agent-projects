import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { mainProject } from "../../lib/cli.mjs";
import { decisionList } from "../../lib/decision-query.mjs";
import { fileDecisionCanonical } from "../../lib/decisions.mjs";
import { newOpId, sha256, statIdentity } from "../../lib/io.mjs";
import { ProjectsError } from "../../lib/messages.mjs";
import { listOps, OP_INTENT_SCHEMA, readOpIntent, recoverOps, writeOpIntent, writeOpPayload } from "../../lib/ops.mjs";
import { projectRename } from "../../lib/rename.mjs";
import { ALLOWED_RPC_OPS, dispatchRpcOp, identifyCanonicalRequest } from "../../lib/rpc.mjs";
import { commitRunLocalCanonical, fileRunOrigin, verifyRunCanonical } from "../../lib/runs.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import {
  projectArchive,
  projectCheck,
  projectNew,
  projectShow,
  ticketClaim,
  ticketClose,
  ticketList,
  ticketNew,
} from "../../lib/tickets.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTempEnv() {
  const root = tempDir("projects-rename-test-");
  const vaultRoot = join(root, "vault-main");
  const stateDir = join(root, "state");
  const unassignedRoot = join(root, "unassigned");
  const configPath = join(root, "settings.json");
  mkdirSync(join(vaultRoot, "projects"), { recursive: true });
  mkdirSync(join(vaultRoot, "archive", "projects"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(unassignedRoot, { recursive: true });

  writeFileSync(
    configPath,
    JSON.stringify(
      {
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "main",
        recordsVault: "main",
        unassignedRoot,
        vaults: {
          main: {
            kind: "system",
            root: vaultRoot,
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  const settings = loadSettings({ configPath, stateDir });
  return { root, vaultRoot, stateDir, configPath, settings };
}

/**
 * @param {string} vaultRoot
 * @param {string} slug
 * @param {Record<string, string>} [extraFiles]
 */
function makeSealedProject(vaultRoot, slug, extraFiles = {}) {
  const dir = join(vaultRoot, "projects", slug);
  mkdirSync(dir, { recursive: true });
  const charter = `---\nschema: projects.charter.v1\nproject_id: prj-sealed000000000000000000\nslug: ${slug}\nkey: sld\nstatus: active\ncreated: 2026-01-01\n---\n\n# ${slug}\n\nSealed historical project.\n`;
  writeFileSync(join(dir, "PROJECT.md"), charter, "utf8");
  const files = { "PROJECT.md": charter, ...extraFiles };
  const manifestEntries = [];
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body, "utf8");
    const buf = Buffer.from(body, "utf8");
    manifestEntries.push({ relpath: rel, size: buf.length, sha256: sha256(buf) });
  }
  writeFileSync(
    join(dir, ".sealed-historical-manifest.json"),
    JSON.stringify({ file_count: manifestEntries.length, files: manifestEntries }, null, 2),
    "utf8",
  );
  return dir;
}

describe("project rename", () => {
  it("moves a project atomically, records alias, rewrites active relative links, preserves immutable zones and ticket history, and passes project check", async () => {
    const { vaultRoot, stateDir, settings } = makeTempEnv();

    const alpha = await projectNew(settings, {
      slug: "alpha-old",
      key: "alp",
      purpose: "Original benchmark suite.",
    });
    const beta = await projectNew(settings, {
      slug: "beta-peer",
      key: "bet",
      purpose: "Peer project linking to alpha-old.",
    });

    // Preserve a YAML comment in alpha-old/PROJECT.md
    const alphaCharterBefore = readFileSync(alpha.charterPath, "utf8").replace(
      "status: active",
      "status: active # keep-comment",
    );
    writeFileSync(alpha.charterPath, alphaCharterBefore, "utf8");

    // Create historical tickets in alpha-old and a blocked ticket in beta-peer referencing alp-1
    const t1 = await ticketNew(settings, "alpha-old", { title: "Historical build ticket" });
    const t2 = await ticketNew(settings, "alpha-old", { title: "Second historical ticket" });
    assert.equal(t1.id, "alp-1");
    assert.equal(t2.id, "alp-2");
    const betTicket = await ticketNew(settings, "beta-peer", {
      title: "Depends on alpha-old ticket",
      blockedBy: ["alp-1"],
    });
    assert.equal(betTicket.id, "bet-1");

    // File a real decision into alpha-old so a decision pin exists in stateDir
    const decId = "dec-abcdefabcdef";
    const decMarkdown = [
      "---",
      'schema: "pi-decisions.record.v1"',
      `decision_id: "${decId}"`,
      'date: "2026-02-01"',
      'project: "alpha-old"',
      'vault: "main"',
      "---",
      "",
      "# Pick storage format",
      "",
      "## Question",
      "",
      "> Which format should alpha-old use?",
      "",
      "## Owner's answer (verbatim, captured)",
      "",
      "> Plain Markdown files",
      "",
      "Note: none",
      "",
    ].join("\n");
    const decBuf = Buffer.from(decMarkdown, "utf8");
    await fileDecisionCanonical(settings, {
      envelope: {
        schema: "pi-decisions.filing.v1",
        op: "write",
        id: decId,
        fileName: `2026-02-01-pick-format-${decId}.md`,
        markdown: decMarkdown,
        bytes: decBuf.length,
        sha256: sha256(decBuf),
        front: { project: "alpha-old", vault: "main", work: null },
      },
      attestedCwd: null,
      attestedCwdGitRoot: null,
      originFolderMap: [],
    });

    // Seed a work/runs-index.jsonl row inside alpha-old
    const oldRunDir = join(alpha.dir, "work", "20260201t0000z-run-1");
    mkdirSync(oldRunDir, { recursive: true });
    writeFileSync(
      join(alpha.dir, "work", "runs-index.jsonl"),
      `${JSON.stringify({ schema: "projects.run-index.v1", producer: "test", id: "run-1", stored_dir: oldRunDir, manifest_sha256: "a".repeat(64) })}\n`,
      "utf8",
    );

    // Add related_projects and cross-project links in active unsealed files
    const betaCharter = readFileSync(beta.charterPath, "utf8")
      .replace("related_projects: []", "related_projects:\n  - alpha-old")
      .concat("\nSee [alpha charter](../alpha-old/PROJECT.md#top) and [dir](../alpha-old/).\n");
    writeFileSync(beta.charterPath, betaCharter, "utf8");

    const roadmapPath = join(beta.dir, "plans", "roadmap.md");
    const roadmapBefore = [
      "# Roadmap",
      "",
      "Read [alpha spec](../../alpha-old/specs/design.md#s1) and [ref][alpha-ref].",
      "Also keep external [repo](https://github.com/example/alpha-old/pull/7) untouched.",
      "Inline code `[not a link](../../alpha-old/PROJECT.md)` stays unchanged.",
      "Prose mention of alpha-old stays unchanged.",
      "",
      "```markdown",
      "[fenced](../../alpha-old/PROJECT.md)",
      "```",
      "",
      "[alpha-ref]: ../../alpha-old/handoffs/note.md",
      "",
    ].join("\n");
    writeFileSync(roadmapPath, roadmapBefore, "utf8");

    const rootReadme = join(vaultRoot, "README.md");
    writeFileSync(
      rootReadme,
      "# Vault\n\n- [Alpha](projects/alpha-old/PROJECT.md)\n- [Alpha dir](./projects/alpha-old/)\n",
      "utf8",
    );

    const selfPlan = join(alpha.dir, "plans", "overview.md");
    writeFileSync(selfPlan, "# Overview\n\nSelf link: [charter](../../alpha-old/PROJECT.md)\n", "utf8");

    // Immutable/protected zones that MUST NOT be modified even though they link to alpha-old
    const betaDecision = join(beta.dir, "decisions", "2026-02-01-immutable-dec-fedcbafedcba.md");
    const betaDecisionBefore = "# Immutable decision\n\nSee [old](../../alpha-old/PROJECT.md).\n";
    writeFileSync(betaDecision, betaDecisionBefore, "utf8");

    const betaEvidence = join(beta.dir, "evidence", "snapshot.md");
    const betaEvidenceBefore = "# Evidence\n\nCaptured link: [old](../../alpha-old/PROJECT.md).\n";
    writeFileSync(betaEvidence, betaEvidenceBefore, "utf8");

    const sealedDir = makeSealedProject(vaultRoot, "gamma-sealed", {
      "plans/note.md": "Sealed link: [old](../../alpha-old/PROJECT.md).\n",
    });
    const sealedNoteBefore = readFileSync(join(sealedDir, "plans", "note.md"), "utf8");

    const archProj = await projectNew(settings, { slug: "legacy-arch", key: "leg" });
    writeFileSync(join(archProj.dir, "plans", "arch.md"), "Archived: [old](../../alpha-old/PROJECT.md).\n", "utf8");
    const archived = await projectArchive(settings, "legacy-arch");
    const archNotePath = join(archived.archivePath, "plans", "arch.md");
    const archNoteBefore = readFileSync(archNotePath, "utf8");

    // Execute project rename with new key
    const renamed = await projectRename(settings, "alpha-old", "alpha-new", { key: "anw" });

    assert.equal(renamed.oldSlug, "alpha-old");
    assert.equal(renamed.newSlug, "alpha-new");
    assert.equal(renamed.vault, "main");
    assert.equal(renamed.key, "anw");
    assert.ok(renamed.aliases.includes("alpha-old"));
    assert.equal(existsSync(alpha.dir), false, "old project folder must be moved");
    assert.equal(existsSync(renamed.dir), true, "new project folder must exist");

    // Charter preserves project_id, comments, and records alias
    const charterAfter = readFileSync(join(renamed.dir, "PROJECT.md"), "utf8");
    assert.match(charterAfter, /^slug: alpha-new$/m);
    assert.match(charterAfter, /^key: anw$/m);
    assert.match(charterAfter, /# keep-comment/);
    const shownByNew = projectShow(settings, "alpha-new");
    const shownByOld = projectShow(settings, "alpha-old");
    const shownById = projectShow(settings, alpha.projectId ?? "");
    assert.equal(shownByNew.slug, "alpha-new");
    assert.equal(shownByOld.slug, "alpha-new");
    assert.equal(shownById.slug, "alpha-new");
    assert.equal(shownByNew.projectId, alpha.projectId);

    // Active relative Markdown links and related_projects were updated
    const betaCharterAfter = readFileSync(beta.charterPath, "utf8");
    assert.match(betaCharterAfter, /related_projects:\n\s+- alpha-new/);
    assert.ok(betaCharterAfter.includes("[alpha charter](../alpha-new/PROJECT.md#top)"));
    assert.ok(betaCharterAfter.includes("[dir](../alpha-new/)"));

    const roadmapAfter = readFileSync(roadmapPath, "utf8");
    assert.ok(roadmapAfter.includes("[alpha spec](../../alpha-new/specs/design.md#s1)"));
    assert.ok(roadmapAfter.includes("[alpha-ref]: ../../alpha-new/handoffs/note.md"));
    assert.ok(roadmapAfter.includes("https://github.com/example/alpha-old/pull/7"));
    assert.ok(roadmapAfter.includes("`[not a link](../../alpha-old/PROJECT.md)`"));
    assert.ok(roadmapAfter.includes("Prose mention of alpha-old stays unchanged."));
    assert.ok(roadmapAfter.includes("[fenced](../../alpha-old/PROJECT.md)"));

    const rootReadmeAfter = readFileSync(rootReadme, "utf8");
    assert.ok(rootReadmeAfter.includes("[Alpha](projects/alpha-new/PROJECT.md)"));
    assert.ok(rootReadmeAfter.includes("[Alpha dir](./projects/alpha-new/)"));

    const selfPlanAfter = readFileSync(join(renamed.dir, "plans", "overview.md"), "utf8");
    assert.ok(selfPlanAfter.includes("[charter](../PROJECT.md)"));
    assert.equal(selfPlanAfter.includes("alpha-old"), false);

    // Protected/immutable zones remain byte-for-byte unchanged
    assert.equal(readFileSync(betaDecision, "utf8"), betaDecisionBefore);
    assert.equal(readFileSync(betaEvidence, "utf8"), betaEvidenceBefore);
    assert.equal(readFileSync(join(sealedDir, "plans", "note.md"), "utf8"), sealedNoteBefore);
    assert.equal(readFileSync(archNotePath, "utf8"), archNoteBefore);

    // Decision pin and work/runs-index.jsonl updated to new project path
    const pin = JSON.parse(readFileSync(join(stateDir, "pins", "decisions", `${decId}.json`), "utf8"));
    assert.equal(pin.projectSlug, "alpha-new");
    assert.ok(pin.path.startsWith(join(renamed.dir, "decisions")));

    const runIdxLines = readFileSync(join(renamed.dir, "work", "runs-index.jsonl"), "utf8")
      .trim()
      .split("\n");
    const runRow = JSON.parse(runIdxLines[0] ?? "{}");
    assert.equal(runRow.stored_dir, join(renamed.dir, "work", "20260201t0000z-run-1"));

    // Decisions resolve via both new slug and recorded old alias
    const decByNew = await decisionList(settings, { vault: "main", projects: ["alpha-new"] });
    const decByOld = await decisionList(settings, { vault: "main", projects: ["alpha-old"] });
    assert.equal(decByNew.items.length, 1);
    assert.equal(decByOld.items.length, 1);
    assert.equal(decByNew.items[0]?.decisionId, decId);

    // Historical ticket IDs keep working while new tickets get the new key
    const listedByNew = ticketList(settings, "alpha-new");
    const listedByOld = ticketList(settings, "alpha-old");
    assert.deepEqual(
      listedByNew.map((t) => t.id),
      ["alp-1", "alp-2"],
    );
    assert.deepEqual(
      listedByOld.map((t) => t.id),
      ["alp-1", "alp-2"],
    );

    // Cross-project blocker on alp-1 still blocks bet-1 until alp-1 closes
    await assert.rejects(() => ticketClaim(settings, "bet-1", { owner: "worker" }), {
      code: "ticket_blocked",
    });
    await ticketClaim(settings, "alp-1", { owner: "worker" });
    await ticketClose(settings, "alp-1", { resolution: "Done" });
    const claimedBet = await ticketClaim(settings, "bet-1", { owner: "worker" });
    assert.equal(claimedBet.status, "in-progress");

    const freshTicket = await ticketNew(settings, "alpha-new", { title: "First ticket under new key" });
    assert.equal(freshTicket.id, "anw-1");

    // project check passes cleanly (including sealed project verification!)
    const check = projectCheck(settings);
    assert.equal(check.ok, true, `Expected project check to pass, errors: ${check.errors.join("; ")}`);
    assert.deepEqual(check.errors, []);
    assert.deepEqual(check.warnings, []);
  });

  it("enforces --op-id idempotency, exit 4 conflict, and crash recovery via recover-ops", async () => {
    const { settings } = makeTempEnv();
    await projectNew(settings, { slug: "proj-a", key: "pra" });
    const opId = newOpId();

    const first = await projectRename(settings, "proj-a", "proj-b", { key: "prb", opId });
    const replay = await projectRename(settings, "proj-a", "proj-b", { key: "prb", opId });
    assert.deepEqual(replay, first);

    await assert.rejects(
      () => projectRename(settings, "proj-a", "proj-c", { key: "prc", opId }),
      (err) => err instanceof ProjectsError && err.code === "op_id_conflict" && err.exitCode === 4,
    );

    // Simulate a crash mid-rename (after folder move, before charter update) and recover via recoverOps
    const projC = await projectNew(settings, { slug: "crash-old", key: "cro" });
    const destDir = join(projC.dir, "..", "crash-new");
    const recoverOpId = newOpId();
    const rawCharter = readFileSync(projC.charterPath, "utf8");
    const patchedCharter = rawCharter
      .replace("slug: crash-old", "slug: crash-new")
      .replace("related_projects: []", "related_projects: []\naliases:\n  - crash-old");
    const { contentSha256 } = writeOpPayload(settings.stateDir, recoverOpId, patchedCharter);
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: recoverOpId,
      op: "project.rename",
      payloadDigest: "0".repeat(64),
      status: "pending",
      phase: "moving",
      oldSlug: "crash-old",
      newSlug: "crash-new",
      vault: "main",
      srcPath: projC.dir,
      destPath: destDir,
      projectDirIdentity: statIdentity(projC.dir),
      sourceSha256: sha256(Buffer.from(rawCharter, "utf8")),
      contentSha256,
      newKey: null,
      createdAt: new Date().toISOString(),
    });

    const rec = await recoverOps(settings);
    assert.equal(rec.failed.length, 0);
    assert.equal(rec.recovered.length, 1);
    assert.equal(rec.recovered[0]?.op, "project.rename");
    assert.equal(readOpIntent(settings.stateDir, recoverOpId)?.status, "committed");
    assert.equal(projectShow(settings, "crash-old").slug, "crash-new");
    assert.equal(projectCheck(settings).ok, true);
  });

  it("refuses sealed, archived, colliding, invalid, and pending-op projects", async () => {
    const { vaultRoot, settings } = makeTempEnv();
    makeSealedProject(vaultRoot, "sealed-one");
    await projectNew(settings, { slug: "active-one", key: "act" });
    await projectNew(settings, { slug: "active-two", key: "two" });
    await projectNew(settings, { slug: "arch-one", key: "arc" });
    await projectArchive(settings, "arch-one");

    await assert.rejects(
      () => projectRename(settings, "sealed-one", "sealed-two"),
      (err) => err instanceof ProjectsError && err.code === "project_sealed" && err.exitCode === 3,
    );
    await assert.rejects(
      () => projectRename(settings, "arch-one", "arch-two"),
      (err) => err instanceof ProjectsError && err.exitCode === 1,
    );
    await assert.rejects(
      () => projectRename(settings, "active-one", "Bad_Slug"),
      (err) => err instanceof ProjectsError && err.code === "invalid_argument" && err.exitCode === 2,
    );
    await assert.rejects(
      () => projectRename(settings, "active-one", "active-one"),
      (err) => err instanceof ProjectsError && err.code === "invalid_argument" && err.exitCode === 2,
    );
    await assert.rejects(
      () => projectRename(settings, "active-one", "active-two"),
      (err) => err instanceof ProjectsError && err.code === "project_exists" && err.exitCode === 2,
    );
    await assert.rejects(
      () => projectRename(settings, "active-one", "active-three", { key: "two" }),
      (err) => err instanceof ProjectsError && err.code === "key_in_use" && err.exitCode === 2,
    );
    await assert.rejects(
      () => projectRename(settings, "active-one", "active-three", { key: "sld" }),
      (err) => err instanceof ProjectsError && err.code === "key_in_use" && err.exitCode === 2,
    );

    // Pending op targeting active-one blocks rename with exit 4
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: newOpId(),
      op: "ticket.new",
      payloadDigest: "1".repeat(64),
      status: "pending",
      vault: "main",
      projectSlug: "active-one",
      createdAt: new Date().toISOString(),
    });
    await assert.rejects(
      () => projectRename(settings, "active-one", "active-three"),
      (err) => err instanceof ProjectsError && err.exitCode === 4,
    );
  });

  it("exposes project.rename through CLI and RPC dispatch", async () => {
    const { configPath, stateDir, settings } = makeTempEnv();
    await projectNew(settings, { slug: "cli-old", key: "clo" });
    assert.equal(ALLOWED_RPC_OPS.has("project.rename"), true);

    const exitCode = await mainProject([
      "rename",
      "cli-old",
      "cli-new",
      "--key",
      "cln",
      "--config",
      configPath,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(exitCode, 0);
    assert.equal(projectShow(settings, "cli-old").slug, "cli-new");

    const rpcParams = identifyCanonicalRequest("project.rename", {
      slug: "cli-new",
      newSlug: "cli-final",
      vault: "main",
      key: "clf",
    });
    const rpcRes = await dispatchRpcOp(settings, "project.rename", rpcParams);
    assert.equal(rpcRes.newSlug, "cli-final");
    assert.equal(projectShow(settings, "cli-old").slug, "cli-final");
  });

  it("keeps filed runs verifiable after rename, preserves escaped brackets and custom recordsDir, recovers linking phase, and guards pending keys", async () => {
    const root = tempDir("projects-rename-r1-");
    const vaultRoot = join(root, "vault-sys");
    const stateDir = join(root, "state");
    const configPath = join(root, "settings.json");
    mkdirSync(join(vaultRoot, "projects"), { recursive: true });
    mkdirSync(join(vaultRoot, "archive", "projects"), { recursive: true });
    mkdirSync(join(vaultRoot, "custom-records", "errors"), { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          schema: "projects.settings.v1",
          transport: { mode: "local" },
          defaultVault: "sys",
          recordsVault: "sys",
          unassignedRoot: join(root, "unassigned"),
          vaults: {
            sys: {
              root: vaultRoot,
              kind: "generic",
              projectsDir: "projects",
              archiveDir: "archive/projects",
              recordsDir: "custom-records",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    const settings = loadSettings({ configPath, stateDir });
    const proj = await projectNew(settings, { slug: "run-old", key: "rno" });

    // 1. File a real delegated run into run-old
    const srcRun = join(root, "run-src-20260301t0000z-run-r1");
    mkdirSync(srcRun, { recursive: true });
    writeFileSync(
      join(srcRun, "run.json"),
      JSON.stringify({ schema: "delegated-run.v1", id: "run-r1", producer: "test-prod", state: "done" }),
      "utf8",
    );
    writeFileSync(join(srcRun, "notes.md"), "Run output.\n", "utf8");
    const filed = await fileRunOrigin(settings, {
      runFolder: srcRun,
      mode: "reconcile-copy",
      explicitProject: "run-old",
      explicitVault: "sys",
      commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    });
    assert.equal(filed.bucketType, "assigned");

    // 2. Add escaped-bracket prose using ../run-old/PROJECT.md (which genuinely targets the moved project),
    // custom-records file, and a real self-link inside run-old/PROJECT.md
    const selfCharterBefore = readFileSync(proj.charterPath, "utf8");
    writeFileSync(
      proj.charterPath,
      `${selfCharterBefore}\nSelf ref: [charter](../run-old/PROJECT.md)\nEscaped: \\[literal](../run-old/PROJECT.md) and \\[both\\](../run-old/PROJECT.md) and bare](../run-old/PROJECT.md)\n`,
      "utf8",
    );
    const customRecordPath = join(vaultRoot, "custom-records", "errors", "err-note.md");
    const customRecordBefore = "Error pointing to [old](../../projects/run-old/PROJECT.md).\n";
    writeFileSync(customRecordPath, customRecordBefore, "utf8");

    // Rename run-old -> run-new
    const renamed = await projectRename(settings, "run-old", "run-new", { key: "rnn" });
    assert.equal(renamed.newSlug, "run-new");

    // Verify custom recordsDir and escaped brackets were untouched, while real self-link was rewritten
    assert.equal(readFileSync(customRecordPath, "utf8"), customRecordBefore);
    const charterAfter = readFileSync(join(renamed.dir, "PROJECT.md"), "utf8");
    assert.ok(charterAfter.includes("Self ref: [charter](PROJECT.md)"));
    assert.ok(charterAfter.includes("\\[literal](../run-old/PROJECT.md)"));
    assert.ok(charterAfter.includes("\\[both\\](../run-old/PROJECT.md)"));
    assert.ok(charterAfter.includes("bare](../run-old/PROJECT.md)"));

    // Verify committed run.file intent stays verifiable with BOTH pre-rename and post-rename paths!
    const runOp = listOps(settings.stateDir).find((o) => o.op === "run.file" && o.id === "run-r1");
    assert.ok(runOp);
    const verifyOldPaths = /** @type {any} */ (
      await verifyRunCanonical(settings, {
        opId: String(runOp.opId),
        bucketType: "assigned",
        destDir: String(runOp.destDir),
        runsIndexPath: String(runOp.runsIndexPath),
        unassignedIndexPath: null,
        producer: "test-prod",
        id: "run-r1",
        manifestSha256: String(runOp.manifestSha256),
      })
    );
    assert.equal(verifyOldPaths.ok, true);
    assert.equal(verifyOldPaths.projectSlug, "run-new");
    assert.ok(String(verifyOldPaths.destDir).startsWith(join(renamed.dir, "work")));

    const verifyNewPaths = await verifyRunCanonical(settings, {
      opId: String(runOp.opId),
      bucketType: "assigned",
      destDir: String(verifyOldPaths.destDir),
      runsIndexPath: String(verifyOldPaths.runsIndexPath),
      unassignedIndexPath: null,
      producer: "test-prod",
      id: "run-r1",
      manifestSha256: String(runOp.manifestSha256),
    });
    assert.equal(verifyNewPaths.ok, true);

    // 2b. Cyclic rename (A -> B, file run in B, B -> C -> A) must NOT replay the predating A -> B rename
    const cycSrc = join(root, "run-src-20260302t0000z-run-r2");
    mkdirSync(cycSrc, { recursive: true });
    writeFileSync(
      join(cycSrc, "run.json"),
      JSON.stringify({ schema: "delegated-run.v1", id: "run-r2", producer: "test-prod", state: "done" }),
      "utf8",
    );
    writeFileSync(join(cycSrc, "out.md"), "Cycle run.\n", "utf8");
    // run-old -> run-new already happened; file run-r2 in run-new, then rename run-new -> run-mid -> run-old
    await fileRunOrigin(settings, {
      runFolder: cycSrc,
      mode: "reconcile-copy",
      explicitProject: "run-new",
      explicitVault: "sys",
      commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
      verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
    });
    const run2Op = listOps(settings.stateDir).find((o) => o.op === "run.file" && o.id === "run-r2");
    assert.ok(run2Op);
    await projectRename(settings, "run-new", "run-mid");
    await projectRename(settings, "run-mid", "run-old");
    const verifyCycle = /** @type {any} */ (
      await verifyRunCanonical(settings, {
        opId: String(run2Op.opId),
        bucketType: "assigned",
        destDir: String(run2Op.destDir),
        runsIndexPath: String(run2Op.runsIndexPath),
        unassignedIndexPath: null,
        producer: "test-prod",
        id: "run-r2",
        manifestSha256: String(run2Op.manifestSha256),
      })
    );
    assert.equal(verifyCycle.ok, true);
    assert.equal(verifyCycle.projectSlug, "run-old");

    // 3. Recovery from an interrupted linking phase verifies charter identity, allows unrelated peer renames,
    // and finishes peer link updates without rejecting legitimate edits to the pending charter
    const linkProj = await projectNew(settings, { slug: "link-old", key: "lko" });
    const linkPeer = await projectNew(settings, { slug: "link-peer", key: "lkp" });
    const peerPlan = join(linkPeer.dir, "plans", "ref.md");
    writeFileSync(peerPlan, "See [link-old](../../link-old/PROJECT.md).\n", "utf8");
    const linkDest = join(vaultRoot, "projects", "link-new");
    const linkRaw = readFileSync(linkProj.charterPath, "utf8");
    const linkPatched = `${linkRaw
      .replace("slug: link-old", "slug: link-new")
      .replace(
        "related_projects: []",
        "related_projects:\n  - link-peer\naliases:\n  - link-old",
      )}\nSee [peer](../link-peer/PROJECT.md).\n`;
    renameSync(linkProj.dir, linkDest);
    writeFileSync(join(linkDest, "PROJECT.md"), linkPatched, "utf8");
    const linkOpId = newOpId();
    const linkIntent = {
      schema: OP_INTENT_SCHEMA,
      opId: linkOpId,
      op: "project.rename",
      payloadDigest: "3".repeat(64),
      status: "pending",
      phase: "linking",
      oldSlug: "link-old",
      newSlug: "link-new",
      vault: "sys",
      srcPath: linkProj.dir,
      destPath: linkDest,
      projectDirIdentity: statIdentity(linkDest),
      sourceSha256: sha256(Buffer.from(linkRaw, "utf8")),
      contentSha256: sha256(Buffer.from(linkPatched, "utf8")),
      selfLinksUpdated: 0,
      expectedAliases: ["link-old"],
      projectId: linkProj.projectId ?? null,
      newKey: null,
      createdAt: new Date().toISOString(),
    };
    writeOpIntent(settings.stateDir, linkIntent);

    // Tampered charter (restored to pre-rename contents) in linking phase must be rejected
    writeFileSync(join(linkDest, "PROJECT.md"), linkRaw, "utf8");
    const recTampered = await recoverOps(settings);
    assert.equal(recTampered.failed.length, 1);
    assert.ok(readFileSync(peerPlan, "utf8").includes("../../link-old/PROJECT.md"));

    // Restore valid post-updating charter plus a broken self-link (../link-old/PROJECT.md) to verify
    // linking recovery repairs broken self-links instead of committing them untouched.
    writeFileSync(join(linkDest, "PROJECT.md"), `${linkPatched}Broken self: [self](../link-old/PROJECT.md).\n`, "utf8");

    // Also stage:
    // (a) a poisoned pending charter.set pointing through a symlinked parent to an out-of-vault file containing "link-peer"
    //     (must NEVER be read outside vault confinement or cause the rename to fail),
    // (b) an unrelated pending charter.set whose prose mentions "link-peer-ish" without referencing link-peer in a link or related_projects
    //     (must NOT block renaming link-peer),
    // (c) a peer project interrupted in "moving" whose charter lists link-peer in related_projects (must refuse with project_pending_op),
    // (d) a peer project with a pending charter.set whose charter links to link-peer (must refuse with project_pending_op).
    const outsideDir = join(root, "outside-secret-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.md"), "Secret mentioning link-peer outside the vault.\n", "utf8");
    const escapeLinkDir = join(vaultRoot, "escape-link");
    symlinkSync(outsideDir, escapeLinkDir);
    const poisonedOpId = newOpId();
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: poisonedOpId,
      op: "charter.set",
      payloadDigest: "7".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: "ghost",
      projectDir: escapeLinkDir,
      targetPath: join(escapeLinkDir, "secret.md"),
      beforeSha256: "0".repeat(64),
      contentSha256: "1".repeat(64),
      result: { vault: "sys", slug: "ghost" },
      createdAt: new Date().toISOString(),
    });

    const unrelatedPeer = await projectNew(settings, { slug: "unrelated-peer", key: "unp" });
    const unrelatedBefore = `${readFileSync(unrelatedPeer.charterPath, "utf8")}\nProse mentions link-peer-ish text only.\n`;
    writeFileSync(unrelatedPeer.charterPath, unrelatedBefore, "utf8");
    const unrelatedAfter = unrelatedBefore.replace("status: active", "status: paused");
    const unrelatedOpId = newOpId();
    const unrelatedPayload = writeOpPayload(settings.stateDir, unrelatedOpId, unrelatedAfter);
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: unrelatedOpId,
      op: "charter.set",
      payloadDigest: "6".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: unrelatedPeer.slug,
      projectDir: unrelatedPeer.dir,
      projectDirIdentity: statIdentity(unrelatedPeer.dir),
      targetPath: unrelatedPeer.charterPath,
      beforeSha256: sha256(Buffer.from(unrelatedBefore, "utf8")),
      contentSha256: unrelatedPayload.contentSha256,
      result: { vault: "sys", slug: unrelatedPeer.slug },
      createdAt: new Date().toISOString(),
    });

    const movingPeer = await projectNew(settings, { slug: "mov-old", key: "mvo" });
    const movingRaw = readFileSync(movingPeer.charterPath, "utf8").replace(
      "related_projects: []",
      "related_projects:\n  - link-peer",
    );
    writeFileSync(movingPeer.charterPath, movingRaw, "utf8");
    const movingPatched = movingRaw
      .replace("slug: mov-old", "slug: mov-new")
      .replace("related_projects:\n  - link-peer", "related_projects:\n  - link-peer\naliases:\n  - mov-old");
    const movingOpId = newOpId();
    const movingPayload = writeOpPayload(settings.stateDir, movingOpId, movingPatched);
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: movingOpId,
      op: "project.rename",
      payloadDigest: "4".repeat(64),
      status: "pending",
      phase: "moving",
      oldSlug: "mov-old",
      newSlug: "mov-new",
      vault: "sys",
      srcPath: movingPeer.dir,
      destPath: join(vaultRoot, "projects", "mov-new"),
      projectDirIdentity: statIdentity(movingPeer.dir),
      sourceSha256: sha256(Buffer.from(movingRaw, "utf8")),
      contentSha256: movingPayload.contentSha256,
      selfLinksUpdated: 0,
      expectedAliases: ["mov-old"],
      projectId: movingPeer.projectId ?? null,
      newKey: null,
      createdAt: new Date().toISOString(),
    });

    const csPeer = await projectNew(settings, { slug: "cs-peer", key: "csp" });
    const csBefore = `${readFileSync(csPeer.charterPath, "utf8")}\nSee [peer](../link-peer/PROJECT.md).\n`;
    writeFileSync(csPeer.charterPath, csBefore, "utf8");
    const csAfter = csBefore.replace("status: active", "status: paused");
    const csOpId = newOpId();
    const csPayload = writeOpPayload(settings.stateDir, csOpId, csAfter);
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: csOpId,
      op: "charter.set",
      payloadDigest: "5".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: csPeer.slug,
      projectDir: csPeer.dir,
      projectDirIdentity: statIdentity(csPeer.dir),
      targetPath: csPeer.charterPath,
      beforeSha256: sha256(Buffer.from(csBefore, "utf8")),
      contentSha256: csPayload.contentSha256,
      result: { vault: "sys", slug: csPeer.slug },
      createdAt: new Date().toISOString(),
    });

    const payloadPeer = await projectNew(settings, { slug: "payload-peer", key: "plp" });
    const payloadBefore = readFileSync(payloadPeer.charterPath, "utf8");
    // Stage TWO pending charter.set ops on payload-peer/PROJECT.md: the first does NOT mention link-peer,
    // and only the second adds an unpublished link to link-peer (proving multi-op same-file payload scanning).
    const payloadDecoyOpId = newOpId();
    const payloadDecoyWrite = writeOpPayload(
      settings.stateDir,
      payloadDecoyOpId,
      payloadBefore.replace("status: active", "status: paused"),
    );
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: payloadDecoyOpId,
      op: "charter.set",
      payloadDigest: "a".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: payloadPeer.slug,
      projectDir: payloadPeer.dir,
      projectDirIdentity: statIdentity(payloadPeer.dir),
      targetPath: payloadPeer.charterPath,
      beforeSha256: sha256(Buffer.from(payloadBefore, "utf8")),
      contentSha256: payloadDecoyWrite.contentSha256,
      result: { vault: "sys", slug: payloadPeer.slug },
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    const payloadAfter = `${payloadBefore}\nUnpublished link: [peer](../link-peer/PROJECT.md).\n`;
    const payloadLinkOpId = newOpId();
    const payloadLinkWrite = writeOpPayload(settings.stateDir, payloadLinkOpId, payloadAfter);
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: payloadLinkOpId,
      op: "charter.set",
      payloadDigest: "8".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: payloadPeer.slug,
      projectDir: payloadPeer.dir,
      projectDirIdentity: statIdentity(payloadPeer.dir),
      targetPath: payloadPeer.charterPath,
      beforeSha256: sha256(Buffer.from(payloadBefore, "utf8")),
      contentSha256: payloadLinkWrite.contentSha256,
      result: { vault: "sys", slug: payloadPeer.slug },
      createdAt: "2026-01-01T00:00:02.000Z",
    });

    // Also stage a pending project.archive that has ALREADY moved its folder into archive/ while its
    // unpublished archive charter still lists link-peer in related_projects (must NOT block renaming link-peer).
    const archivedPeer = await projectNew(settings, { slug: "arch-moved", key: "arm" });
    const archivedRaw = readFileSync(archivedPeer.charterPath, "utf8").replace(
      "related_projects: []",
      "related_projects:\n  - link-peer",
    );
    writeFileSync(archivedPeer.charterPath, archivedRaw, "utf8");
    const archiveDest = join(vaultRoot, "archive", "projects", "arch-moved");
    mkdirSync(join(vaultRoot, "archive", "projects"), { recursive: true });
    renameSync(archivedPeer.dir, archiveDest);
    const archivedOpId = newOpId();
    const archivedPayload = writeOpPayload(
      settings.stateDir,
      archivedOpId,
      archivedRaw.replace("status: active", "status: archived"),
    );
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: archivedOpId,
      op: "project.archive",
      payloadDigest: "b".repeat(64),
      status: "pending",
      phase: "updating_charter",
      vault: "sys",
      slug: "arch-moved",
      srcPath: archivedPeer.dir,
      archivePath: archiveDest,
      projectDirIdentity: statIdentity(archiveDest),
      sourceSha256: sha256(Buffer.from(archivedRaw, "utf8")),
      contentSha256: archivedPayload.contentSha256,
      result: { vault: "sys", slug: "arch-moved", archivePath: archiveDest },
      createdAt: new Date().toISOString(),
    });

    // Check each blocker separately and match its exact file path and operation ID together:
    // 1) moving-phase related_projects blocker (mov-old/PROJECT.md)
    await assert.rejects(
      () => projectRename(settings, linkPeer.slug, "link-peer-moved"),
      (err) =>
        err instanceof ProjectsError &&
        err.code === "project_pending_op" &&
        err.exitCode === 4 &&
        err.message.includes("project.rename") &&
        err.message.includes(movingOpId) &&
        err.message.includes(movingPeer.charterPath),
    );
    assert.equal(existsSync(linkPeer.dir), true, "link-peer must remain unmoved on moving-rename refusal");
    assert.equal(readOpIntent(settings.stateDir, movingOpId)?.status, "pending");
    await recoverOps(settings, { opId: movingOpId });
    assert.equal(readOpIntent(settings.stateDir, movingOpId)?.status, "committed");

    // 2) live Markdown link blocker on pending charter.set (cs-peer/PROJECT.md)
    await assert.rejects(
      () => projectRename(settings, linkPeer.slug, "link-peer-moved"),
      (err) =>
        err instanceof ProjectsError &&
        err.code === "project_pending_op" &&
        err.exitCode === 4 &&
        err.message.includes("charter.set") &&
        err.message.includes(csOpId) &&
        err.message.includes(csPeer.charterPath),
    );
    assert.equal(existsSync(linkPeer.dir), true, "link-peer must remain unmoved on live-link charter.set refusal");
    assert.equal(readOpIntent(settings.stateDir, csOpId)?.status, "pending");
    await recoverOps(settings, { opId: csOpId });
    assert.equal(readOpIntent(settings.stateDir, csOpId)?.status, "committed");

    // 3) unpublished payload-only Markdown link blocker on SECOND pending charter.set (payload-peer/PROJECT.md)
    await assert.rejects(
      () => projectRename(settings, linkPeer.slug, "link-peer-moved"),
      (err) =>
        err instanceof ProjectsError &&
        err.code === "project_pending_op" &&
        err.exitCode === 4 &&
        err.message.includes("charter.set") &&
        err.message.includes(payloadLinkOpId) &&
        err.message.includes(payloadPeer.charterPath),
    );
    assert.equal(existsSync(linkPeer.dir), true, "link-peer must remain unmoved on payload-only charter.set refusal");
    assert.equal(readOpIntent(settings.stateDir, payloadLinkOpId)?.status, "pending");
    // Drop the conflicting decoy op and recover payloadLinkOpId cleanly
    rmSync(join(settings.stateDir, "ops", `${payloadDecoyOpId}.json`), { force: true });
    rmSync(join(settings.stateDir, "ops", `${payloadDecoyOpId}.payload`), { force: true });
    await recoverOps(settings, { opId: payloadLinkOpId });
    assert.equal(readOpIntent(settings.stateDir, payloadLinkOpId)?.status, "committed");
    assert.equal(readOpIntent(settings.stateDir, linkOpId)?.status, "pending");
    assert.equal(readOpIntent(settings.stateDir, unrelatedOpId)?.status, "pending");

    // Now rename link-peer -> link-peer-moved: must SUCCEED despite unrelatedOpId, poisonedOpId,
    // already-moved archivedOpId, and linking-phase linkOpId!
    const movedPeer = await projectRename(settings, linkPeer.slug, "link-peer-moved");
    assert.equal(movedPeer.newSlug, "link-peer-moved");
    const movedPeerPlan = join(movedPeer.dir, "plans", "ref.md");
    const linkCharterAfterPeer = readFileSync(join(linkDest, "PROJECT.md"), "utf8");
    assert.ok(linkCharterAfterPeer.includes("../link-peer-moved/PROJECT.md"));
    assert.deepEqual(projectShow(settings, "link-new").relatedProjects, ["link-peer-moved"]);
    assert.deepEqual(projectShow(settings, "mov-new").relatedProjects, ["link-peer-moved"]);
    const csFinal = readFileSync(csPeer.charterPath, "utf8");
    assert.ok(csFinal.includes("status: paused"));
    assert.ok(csFinal.includes("../link-peer-moved/PROJECT.md"));
    assert.ok(readFileSync(payloadPeer.charterPath, "utf8").includes("../link-peer-moved/PROJECT.md"));
    // Unrelated pending op and moved archive op were neither committed nor touched
    assert.equal(readOpIntent(settings.stateDir, unrelatedOpId)?.status, "pending");
    assert.equal(readOpIntent(settings.stateDir, archivedOpId)?.status, "pending");

    // Verify replaying an interrupted moving rename ALSO runs preflight before moving the directory
    const repProj = await projectNew(settings, { slug: "rep-old", key: "rpo" });
    const repRaw = readFileSync(repProj.charterPath, "utf8");
    const repPatched = repRaw
      .replace("slug: rep-old", "slug: rep-new")
      .replace("related_projects: []", "related_projects: []\naliases:\n  - rep-old");
    const repOpId = newOpId();
    const repPayload = writeOpPayload(settings.stateDir, repOpId, repPatched);
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: repOpId,
      op: "project.rename",
      payloadDigest: "c".repeat(64),
      status: "pending",
      phase: "moving",
      oldSlug: "rep-old",
      newSlug: "rep-new",
      vault: "sys",
      srcPath: repProj.dir,
      destPath: join(vaultRoot, "projects", "rep-new"),
      projectDirIdentity: statIdentity(repProj.dir),
      sourceSha256: sha256(Buffer.from(repRaw, "utf8")),
      contentSha256: repPayload.contentSha256,
      selfLinksUpdated: 0,
      expectedAliases: ["rep-old"],
      projectId: repProj.projectId ?? null,
      newKey: null,
      createdAt: new Date().toISOString(),
    });
    const repBlockerPeer = await projectNew(settings, { slug: "rep-blk", key: "rpb" });
    const repBlkBefore = readFileSync(repBlockerPeer.charterPath, "utf8");
    const repBlkOpId = newOpId();
    const repBlkPayload = writeOpPayload(
      settings.stateDir,
      repBlkOpId,
      `${repBlkBefore}\nLink: [rep](../rep-old/PROJECT.md).\n`,
    );
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: repBlkOpId,
      op: "charter.set",
      payloadDigest: "d".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: repBlockerPeer.slug,
      projectDir: repBlockerPeer.dir,
      projectDirIdentity: statIdentity(repBlockerPeer.dir),
      targetPath: repBlockerPeer.charterPath,
      beforeSha256: sha256(Buffer.from(repBlkBefore, "utf8")),
      contentSha256: repBlkPayload.contentSha256,
      result: { vault: "sys", slug: repBlockerPeer.slug },
      createdAt: new Date().toISOString(),
    });
    const recRepBlocked = await recoverOps(settings, { opId: repOpId });
    assert.equal(recRepBlocked.failed.length, 1);
    assert.ok(recRepBlocked.failed[0]?.error.includes(repBlkOpId));
    assert.equal(existsSync(repProj.dir), true, "moving replay must leave source folder in place on peer conflict");
    assert.equal(existsSync(join(vaultRoot, "projects", "rep-new")), false);
    await recoverOps(settings, { opId: repBlkOpId });
    const recRepDone = await recoverOps(settings, { opId: repOpId });
    assert.equal(recRepDone.failed.length, 0, JSON.stringify(recRepDone.failed));
    assert.equal(existsSync(join(vaultRoot, "projects", "rep-new")), true);

    // Remove poisoned synthetic intent and recover remaining real pending ops cleanly
    rmSync(join(settings.stateDir, "ops", `${poisonedOpId}.json`), { force: true });
    unlinkSync(escapeLinkDir);
    const recLinked = await recoverOps(settings);
    assert.equal(recLinked.failed.length, 0);
    assert.equal(recLinked.recovered.length, 3);
    assert.equal(readOpIntent(settings.stateDir, linkOpId)?.status, "committed");
    assert.equal(readOpIntent(settings.stateDir, unrelatedOpId)?.status, "committed");
    assert.equal(readOpIntent(settings.stateDir, archivedOpId)?.status, "committed");
    assert.ok(readFileSync(movedPeerPlan, "utf8").includes("../../link-new/PROJECT.md"));
    const linkCharterFinal = readFileSync(join(linkDest, "PROJECT.md"), "utf8");
    assert.ok(linkCharterFinal.includes("../link-peer-moved/PROJECT.md"));
    assert.ok(linkCharterFinal.includes("Broken self: [self](PROJECT.md)."));
    assert.ok(!linkCharterFinal.includes("../link-old/PROJECT.md"));
    assert.deepEqual(projectShow(settings, "link-new").relatedProjects, ["link-peer-moved"]);
    assert.deepEqual(projectShow(settings, "mov-new").relatedProjects, ["link-peer-moved"]);

    // 4. Pending rename reserves its newKey, and key-conflict recovery aborts BEFORE moving the directory
    const keyProj1 = await projectNew(settings, { slug: "key-one", key: "kya" });
    const keyProj2 = await projectNew(settings, { slug: "key-two", key: "kyb" });
    const pendingKeyOp = newOpId();
    const rawKeyCharter = readFileSync(keyProj1.charterPath, "utf8");
    const patchedKeyCharter = rawKeyCharter
      .replace("slug: key-one", "slug: key-one-new")
      .replace("key: kya", "key: kyz")
      .replace("related_projects: []", "related_projects: []\naliases:\n  - key-one");
    const { contentSha256 } = writeOpPayload(settings.stateDir, pendingKeyOp, patchedKeyCharter);
    writeOpIntent(settings.stateDir, {
      schema: OP_INTENT_SCHEMA,
      opId: pendingKeyOp,
      op: "project.rename",
      payloadDigest: "2".repeat(64),
      status: "pending",
      phase: "moving",
      oldSlug: "key-one",
      newSlug: "key-one-new",
      vault: "sys",
      srcPath: keyProj1.dir,
      destPath: join(vaultRoot, "projects", "key-one-new"),
      projectDirIdentity: statIdentity(keyProj1.dir),
      sourceSha256: sha256(Buffer.from(rawKeyCharter, "utf8")),
      contentSha256,
      newKey: "kyz",
      createdAt: new Date().toISOString(),
    });

    // Another rename cannot steal key "kyz" while pendingKeyOp is pending
    await assert.rejects(
      () => projectRename(settings, keyProj2.slug, "key-two-new", { key: "kyz" }),
      (err) => err instanceof ProjectsError && err.code === "key_in_use" && err.exitCode === 2,
    );

    // If another project already owns "kyz", recovery fails BEFORE moving keyProj1 off its original path
    await projectNew(settings, { slug: "key-stealer", key: "kyz" });
    const recConflict = await recoverOps(settings);
    assert.equal(recConflict.failed.length, 1);
    assert.match(recConflict.failed[0]?.error ?? "", /kyz/i);
    assert.equal(existsSync(keyProj1.dir), true, "source directory must stay in place on pre-move key conflict");
    assert.equal(existsSync(join(vaultRoot, "projects", "key-one-new")), false);
    assert.equal(projectCheck(settings).ok, true);
  });
});
