// What archiving a project does with filings into it: finished ones stay findable, interrupted ones are finished first.
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { ANSWER_HEADING, DECISION_FILING_SCHEMA, fileDecisionCanonical } from "../../lib/decisions.mjs";
import { newOpId, sha256 } from "../../lib/io.mjs";
import { projectMove } from "../../lib/move.mjs";
import { readOpIntent } from "../../lib/ops.mjs";
import { projectRename } from "../../lib/rename.mjs";
import { fileReviewCanonical } from "../../lib/reviews.mjs";
import { buildRunManifest } from "../../lib/run-verify.mjs";
import { commitRunLocalCanonical, rebuildProjectRunIndex } from "../../lib/runs.mjs";
import { charterSet, projectArchive, projectNew, ticketClaim, ticketClose, ticketNew } from "../../lib/tickets.mjs";
import { unassignedAssign } from "../../lib/unassigned.mjs";
import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

const DECISION_ID = "dec-cdcdcdcdcdcd";
const REVIEW_ID = `rev-${"1a2b3c4d".repeat(4)}`;
const RUN_ID = "run-interrupted";

/** @param {string | null} project */
function decision(project) {
  const markdown = [
    "---",
    'schema: "pi-decisions.record.v1"',
    `decision_id: "${DECISION_ID}"`,
    'date: "2026-06-01"',
    `project: ${JSON.stringify(project)}`,
    "vault: null",
    "---",
    "",
    "# Pick an option",
    "",
    "## Question",
    "",
    "> Choose one.",
    "",
    ANSWER_HEADING,
    "",
    "> Option A",
    "",
  ].join("\n");
  return {
    envelope: {
      schema: DECISION_FILING_SCHEMA,
      op: /** @type {const} */ ("write"),
      id: DECISION_ID,
      fileName: `2026-06-01-pick-an-option-${DECISION_ID}.md`,
      markdown,
      bytes: Buffer.byteLength(markdown),
      sha256: sha256(markdown),
      front: { project, vault: null, work: null },
    },
  };
}

/** A review of a repository that no project names, so that it waits in the inbox. */
function review() {
  const markdown = "# Review\n\nNo findings.\n";
  return {
    envelope: {
      schema: "projects.review-filing.v1",
      id: REVIEW_ID,
      producer: "sample-reviewer",
      repository: "example-org/sample-app",
      fileName: "2026-01-02-pr-12-abc1234-1a2b3c4d.md",
      markdown,
      bytes: Buffer.byteLength(markdown),
      sha256: sha256(Buffer.from(markdown)),
      pullRequest: 12,
      base: "a".repeat(40),
      head: "b".repeat(40),
    },
  };
}

/** @param {string} root @param {string | null} project */
function run(root, project) {
  const sources = join(root, "sources");
  mkdirSync(sources, { recursive: true });
  const sourcePath = createSampleRun(sources, { id: RUN_ID, producer: "sample-worker", cwd: root, extraFiles: false });
  const { manifest, manifestBytes, manifestSha256 } = buildRunManifest(sourcePath, {
    producer: "sample-worker",
    id: RUN_ID,
    originalBasename: basename(sourcePath),
    normalizedDirName: basename(sourcePath).toLowerCase(),
  });
  return {
    opId: newOpId(),
    producer: "sample-worker",
    id: RUN_ID,
    explicitVault: project ? "sys" : null,
    explicitProject: project,
    attestedCwd: root,
    attestedSession: null,
    state: "succeeded",
    startedAt: "2026-11-26T04:05:25Z",
    endedAt: "2026-11-26T04:06:00Z",
    sourcePath,
    manifest,
    manifestBytes,
    manifestSha256,
  };
}

/**
 * Stops a command just before it puts a file or folder in its place under `folder`, or with `itself` also at it.
 * @param {import("node:test").TestContext} t @param {string} folder @param {() => Promise<unknown>} command @param {boolean} [itself]
 */
async function interrupted(t, folder, command, itself = false) {
  const rename = fs.renameSync;
  const patch = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
    if (to.startsWith(`${folder}/`) || (itself && to === folder)) throw new Error("stopped here");
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(command, /stopped here/);
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
}

/** @typedef {ReturnType<typeof setupEnv>["settings"]} Settings */
/** @type {Record<string, { folder: string, prepare: (settings: Settings, root: string) => Promise<(opId: string) => Promise<any>>, place: (result: any) => string, retries?: false }>} */
const FILINGS = {
  "a decision": {
    folder: "decisions",
    prepare: async (settings) => (opId) => fileDecisionCanonical(settings, decision("alpha"), { opId }),
    place: (result) => result.receipt.location,
  },
  "a run": {
    folder: "work",
    prepare: async (settings, root) => {
      const request = run(root, "alpha");
      return (opId) => commitRunLocalCanonical(settings, { ...request, opId });
    },
    place: (result) => result.destDir,
    retries: false, // A filed run is not read back from an archive.
  },
  "an assigned decision": {
    folder: "decisions",
    prepare: async (settings) => {
      await fileDecisionCanonical(settings, decision(null));
      return (opId) => unassignedAssign(settings, { id: DECISION_ID, project: "alpha" }, { opId });
    },
    place: (result) => result.destPath,
  },
  "an assigned review": {
    folder: "evidence/reviews",
    prepare: async (settings) => {
      await fileReviewCanonical(settings, review());
      return (opId) => unassignedAssign(settings, { id: REVIEW_ID, project: "alpha" }, { opId });
    },
    place: (result) => result.destPath,
  },
  "an assigned run": {
    folder: "work",
    prepare: async (settings, root) => {
      await commitRunLocalCanonical(settings, run(root, null));
      return (opId) => unassignedAssign(settings, { id: RUN_ID, project: "alpha" }, { opId });
    },
    place: (result) => result.destPath,
  },
};

describe("archiving a project with filings into it", () => {
  for (const [name, { folder, prepare, place, retries }] of Object.entries(FILINGS)) {
    it(`finishes ${name} that was interrupted before the project moves`, async (t) => {
      const root = makeTmp();
      const { settings, stateDir } = setupEnv(root);
      const project = await projectNew(settings, { slug: "alpha", key: "al" });
      const file = await prepare(settings, root);
      const opId = newOpId();
      await interrupted(t, join(project.dir, folder), () => file(opId));
      assert.equal(readOpIntent(stateDir, opId)?.status, "pending");

      const { archivePath } = await projectArchive(settings, "alpha");
      const intent = readOpIntent(stateDir, opId);
      assert.equal(intent?.status, "committed");
      const planned = place(intent?.result);
      assert.equal(existsSync(planned.replace(project.dir, archivePath)), true, "it went into the archive");

      if (retries !== false) await file(opId);
      assert.equal(existsSync(project.dir), false, "the old folder stays away");
    });
  }

  /** @type {Record<string, { folder: string, prepare: (settings: Settings, root: string) => Promise<(opId: string) => Promise<unknown>>, file: string, holds: RegExp }>} */
  const EDITS = {
    "a new ticket": {
      folder: "tickets",
      prepare: async (settings) => (opId) => ticketNew(settings, "alpha", { title: "First", opId }),
      file: "tickets/build/smp-1-first.md",
      holds: /^status: open$/m,
    },
    "a claimed ticket": {
      folder: "tickets",
      prepare: async (settings) => {
        await ticketNew(settings, "alpha", { title: "First" });
        return (opId) => ticketClaim(settings, "smp-1", { owner: "worker", opId });
      },
      file: "tickets/build/smp-1-first.md",
      holds: /^status: in-progress$/m,
    },
    "a closed ticket": {
      folder: "tickets",
      prepare: async (settings) => {
        await ticketNew(settings, "alpha", { title: "First" });
        return (opId) => ticketClose(settings, "smp-1", { opId });
      },
      file: "tickets/done/smp-1-first.md",
      holds: /^status: done$/m,
    },
    "a charter edit": {
      folder: "",
      prepare: async (settings) => (opId) => charterSet(settings, "alpha", { owner: "worker" }, { opId }),
      file: "PROJECT.md",
      holds: /^owner: worker\n[\s\S]*^status: archived$|^status: archived\n[\s\S]*^owner: worker$/m,
    },
    "a rebuilt run index": {
      folder: "work",
      prepare: async (settings, root) => {
        await commitRunLocalCanonical(settings, run(root, "alpha"));
        writeFileSync(join(root, "v-sys/projects/alpha/work/runs-index.jsonl"), "");
        return (opId) => rebuildProjectRunIndex(settings, "alpha", { opId });
      },
      file: "work/runs-index.jsonl",
      holds: /"run-interrupted"/,
    },
  };

  for (const [name, { folder, prepare, file, holds }] of Object.entries(EDITS)) {
    it(`finishes ${name} that was interrupted before the project moves`, async (t) => {
      const root = makeTmp();
      const { settings, stateDir } = setupEnv(root);
      const project = await projectNew(settings, { slug: "alpha", key: "smp" });
      const edit = await prepare(settings, root);
      const opId = newOpId();
      await interrupted(t, join(project.dir, folder), () => edit(opId));
      assert.equal(readOpIntent(stateDir, opId)?.status, "pending");

      const { archivePath } = await projectArchive(settings, "alpha");
      assert.equal(readOpIntent(stateDir, opId)?.status, "committed");
      assert.match(readFileSync(join(archivePath, file), "utf8"), holds);
    });
  }

  for (const [when, stopAt, name] of /** @type {const} */ ([
    ["before the folder moved", "beta", "alpha"],
    ["after the folder moved", "beta/PROJECT.md", "beta"],
    ["at its links", "other/plans", "alpha"],
  ])) {
    it(`finishes a rename that was interrupted ${when}, then archives the project under its new name`, async (t) => {
      const { settings, stateDir } = setupEnv(makeTmp());
      const project = await projectNew(settings, { slug: "alpha", key: "al" });
      const other = await projectNew(settings, { slug: "other", key: "ot" });
      const link = join(other.dir, "plans", "link.md");
      writeFileSync(link, "[a](../../alpha/PROJECT.md)\n");
      const opId = newOpId();
      const place = join(dirname(project.dir), stopAt);
      await interrupted(t, place, () => projectRename(settings, "alpha", "beta", { opId }), true);
      assert.equal(readOpIntent(stateDir, opId)?.status, "pending");

      const archived = await projectArchive(settings, name);
      assert.equal(readOpIntent(stateDir, opId)?.status, "committed");
      assert.equal(basename(archived.archivePath), "beta");
      assert.equal(archived.slug, "beta");
      assert.match(readFileSync(join(archived.archivePath, "PROJECT.md"), "utf8"), /^slug: beta$/m);
      assert.equal(readFileSync(link, "utf8"), "[a](../../beta/PROJECT.md)\n");
      assert.equal(existsSync(project.dir), false);
    });
  }

  for (const [name, stays] of /** @type {const} */ ([
    ["alpha", "beta"],
    ["beta", "alpha"],
  ])) {
    it(`finishes an interrupted move ${name === "alpha" ? "out of" : "into"} the project, then archives it`, async (t) => {
      const { settings, stateDir } = setupEnv(makeTmp());
      const alpha = await projectNew(settings, { slug: "alpha", key: "al" });
      const beta = await projectNew(settings, { slug: "beta", key: "be" });
      const kept = name === "alpha" ? beta : alpha;
      writeFileSync(join(alpha.dir, "plans", "plan.md"), "# Plan\n");
      const link = join(kept.dir, "specs", "link.md");
      mkdirSync(dirname(link), { recursive: true });
      writeFileSync(link, "[a](../../alpha/plans/plan.md)\n");
      const opId = newOpId();
      await interrupted(t, dirname(link), () =>
        projectMove(settings, { item: "plans/plan.md", from: "alpha", to: "beta" }, { opId }),
      );
      assert.equal(readOpIntent(stateDir, opId)?.status, "pending");

      const { archivePath } = await projectArchive(settings, name);
      assert.equal(readOpIntent(stateDir, opId)?.status, "committed");
      const now = name === "beta" ? archivePath : beta.dir;
      assert.equal(readFileSync(join(now, "plans", "plan.md"), "utf8"), "# Plan\n");
      assert.match(readFileSync(link, "utf8"), /beta\/plans\/plan\.md|\.\.\/plans\/plan\.md/, stays);
    });
  }

  it("points a decision's pin at the archive, also after a new project with the same name is renamed", async () => {
    const root = makeTmp();
    const { settings, stateDir } = setupEnv(root);
    await projectNew(settings, { slug: "alpha", key: "al" });
    const opId = newOpId();
    await fileDecisionCanonical(settings, decision("alpha"), { opId });
    const pinPath = () =>
      JSON.parse(readFileSync(join(stateDir, "pins", "decisions", `${DECISION_ID}.json`), "utf8")).path;

    const { archivePath } = await projectArchive(settings, "alpha");
    const archived = join(archivePath, "decisions", decision("alpha").envelope.fileName);
    assert.equal(pinPath(), archived);
    assert.equal((await fileDecisionCanonical(settings, decision("alpha"), { opId })).receipt.location, archived);

    await projectNew(settings, { slug: "alpha", key: "be" });
    assert.equal((await fileDecisionCanonical(settings, decision("alpha"), { opId })).receipt.location, archived);
    await projectRename(settings, "alpha", "beta");
    assert.equal(pinPath(), archived);
  });

  it("answers a repeated decision filing with the place that project move gave it", async () => {
    const { settings } = setupEnv(makeTmp());
    await projectNew(settings, { slug: "alpha", key: "al" });
    await projectNew(settings, { slug: "beta", key: "be" });
    const opId = newOpId();
    await fileDecisionCanonical(settings, decision("alpha"), { opId });
    const { path } = await projectMove(settings, { item: DECISION_ID, to: "beta" });
    assert.equal((await fileDecisionCanonical(settings, decision("alpha"), { opId })).receipt.location, path);
  });
});
