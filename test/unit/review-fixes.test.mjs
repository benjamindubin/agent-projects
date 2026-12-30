// Behaviors a code review found wrong: broken charters, name matching, interrupted edits, carry dedup across folders,
// reads that run beside a writer, and values the charter and ticket readers dropped.
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SEALED_MANIFEST_FILE, verifySealedManifest } from "../../lib/charter.mjs";
import { decisionList } from "../../lib/decision-query.mjs";
import { sha256 } from "../../lib/io.mjs";
import { listOps, recoverOps } from "../../lib/ops.mjs";
import { recordCreate, recordResolve } from "../../lib/records.mjs";
import { resolveFilingTarget } from "../../lib/routing.mjs";
import { recordSessionProject } from "../../lib/session-project.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import {
  charterSet,
  projectArchive,
  projectCheck,
  projectList,
  projectNew,
  projectShow,
  ticketClaim,
  ticketClose,
  ticketList,
  ticketNew,
} from "../../lib/tickets.mjs";
import { tempDir } from "../helpers/temp.mjs";

/** @typedef {import("node:test").TestContext} TestContext */

function makeTmp() {
  return realpathSync(tempDir("projects-fixes-test-"));
}

function setup() {
  const root = makeTmp();
  const configPath = join(root, "settings.json");
  const vault = (/** @type {string} */ name, /** @type {string} */ kind) => ({
    root: join(root, name),
    kind,
    projectsDir: "projects",
    archiveDir: "archive/projects",
    recordsDir: "records",
  });
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      vaults: { sys: vault("v-sys", "system"), per: vault("v-per", "personal") },
    }),
  );
  const settings = loadSettings({ configPath, stateDir: join(root, "state") });
  return { root, settings };
}

/** @param {string} root @param {string} slug @param {string} frontmatter */
function writeCharter(root, slug, frontmatter) {
  const dir = join(root, "v-sys", "projects", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "PROJECT.md"), `---\n${frontmatter}\n---\n# ${slug}\n`);
  return dir;
}

/**
 * Runs `fn` with one `node:fs` function replaced.
 * @param {TestContext} t
 * @param {"renameSync" | "readFileSync" | "readdirSync"} name
 * @param {(original: any) => (...args: any[]) => any} wrap
 * @param {() => any} fn
 */
async function withFs(t, name, wrap, fn) {
  const original = /** @type {any} */ (fs)[name];
  const mocked = t.mock.method(fs, name, /** @type {any} */ (wrap(original)));
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
}

/** Stops a write at the moment it would replace `target`. @param {TestContext} t */
async function interrupted(t, /** @type {string} */ target, /** @type {() => Promise<unknown>} */ run) {
  await withFs(
    t,
    "renameSync",
    (original) => (from, to) => {
      if (to === target) throw new Error("interrupted");
      return original(from, to);
    },
    () => assert.rejects(run, /interrupted/),
  );
}

/** Ends a write right after it saved its operation. @param {TestContext} t @param {string} stateDir @param {() => Promise<unknown>} run */
const endedAfterIntent = (t, stateDir, run) =>
  withFs(
    t,
    "renameSync",
    (original) => (from, to) => {
      original(from, to);
      if (String(to).startsWith(join(stateDir, "ops")) && String(to).endsWith(".json")) throw new Error("ended");
    },
    () => assert.rejects(run, /ended/),
  );

/** @param {{ stateDir: string }} settings */
const pending = (settings) => listOps(settings.stateDir, { status: "pending" });

describe("a charter that cannot be read", () => {
  const ALIAS = "schema: projects.charter.v1\nstatus: active\npurpose: **Important** move";

  it("stops only commands on that project, names its file, and project check reports it", async () => {
    const { root, settings } = setup();
    await projectNew(settings, { slug: "good", key: "gd" });
    const dir = writeCharter(root, "broken", ALIAS);
    const file = join(dir, "PROJECT.md");

    assert.doesNotThrow(() => projectList(settings));
    assert.equal(projectShow(settings, "good").slug, "good");
    assert.equal((await ticketNew(settings, "good", { title: "Still works" })).id, "gd-1");
    for (const run of [() => projectShow(settings, "broken"), () => ticketList(settings, "broken")]) {
      assert.throws(run, (/** @type {any} */ err) => err.code === "charter_unreadable" && err.message.includes(file));
    }
    await assert.rejects(() => charterSet(settings, "broken", { owner: "x" }), { code: "charter_unreadable" });
    const check = projectCheck(settings);
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.includes(file)));
  });

  it("reports other YAML errors in project check instead of passing", () => {
    const { root, settings } = setup();
    const dir = writeCharter(root, "colon", "status: active\npurpose: Move data: fast\nowner: sample-owner");
    const check = projectCheck(settings);
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.includes(join(dir, "PROJECT.md"))));
    assert.equal(projectShow(settings, "colon").status, "active");
  });

  it("does not follow a PROJECT.md that is a symbolic link", () => {
    const { root, settings } = setup();
    const outside = join(root, "outside.md");
    writeFileSync(outside, "---\nstatus: active\n---\n# Outside\n");
    const dir = join(root, "v-sys", "projects", "linked");
    mkdirSync(dir, { recursive: true });
    symlinkSync(outside, join(dir, "PROJECT.md"));
    assert.deepEqual(projectList(settings), []);
  });
});

describe("a name shared with a renamed or archived project", () => {
  /** @param {import("../../lib/settings.mjs").ResolvedSettings} settings @param {any[]} projects */
  const route = (settings, projects) =>
    resolveFilingTarget({
      kind: "decision",
      explicitVault: null,
      explicitProject: "sample",
      attestedCwd: null,
      attestedSession: null,
      settings,
      projects,
    });

  it("prefers an exact slug to an alias", () => {
    const { root, settings } = setup();
    writeCharter(root, "newer", "status: active\naliases:\n  - sample");
    writeCharter(root, "sample", "status: active");
    assert.equal(projectShow(settings, "sample").slug, "sample");
    assert.equal(route(settings, projectList(settings)).project?.slug, "sample");
  });

  it("lists the decisions of the exact slug, with its archived copy on request", async () => {
    const { root, settings } = setup();
    await projectNew(settings, { slug: "sample" });
    await projectArchive(settings, "sample");
    writeCharter(root, "newer", "status: active\naliases:\n  - sample");
    writeCharter(root, "sample", "status: active");
    for (const [slug, zone] of [
      ["newer", "projects"],
      ["sample", "projects"],
      ["sample", "archive/projects"],
    ]) {
      const dir = join(root, "v-sys", String(zone), String(slug), "decisions");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "2026-01-02-pick.md"), `---\ndate: 2026-01-02\n---\n# Pick\n`);
    }
    const found = async (/** @type {boolean} */ archived) =>
      (await decisionList(settings, { projects: ["sample"], includeArchived: archived })).items
        .map((d) => `${d.project} ${d.archived}`)
        .sort();
    assert.deepEqual(await found(false), ["sample false"]);
    assert.deepEqual(await found(true), ["sample false", "sample true"]);
  });

  it("prefers an active project to an archived one", async () => {
    const { settings } = setup();
    await projectNew(settings, { slug: "sample" });
    await projectArchive(settings, "sample");
    await projectNew(settings, { slug: "sample" });
    assert.equal(projectShow(settings, "sample").archived, false);
    const projects = [
      { slug: "sample", vault: "sys", sealed: false, aliases: [], dir: "/a", archived: true },
      { slug: "sample", vault: "per", sealed: false, aliases: [], dir: "/b", archived: false },
    ];
    assert.equal(route(settings, projects).vault, "per");
  });

  it("keeps two active matches of the same rank ambiguous", () => {
    const { root, settings } = setup();
    writeCharter(root, "one", "status: active\naliases:\n  - shared");
    writeCharter(root, "two", "status: active\naliases:\n  - shared");
    assert.throws(() => projectShow(settings, "shared"), /ambiguous/);
  });
});

describe("an interrupted edit followed by a new command", () => {
  async function ticket() {
    const env = setup();
    const project = await projectNew(env.settings, { slug: "demo", key: "dm" });
    const made = await ticketNew(env.settings, "demo", { title: "Work" });
    return { ...env, project, path: made.path };
  }

  it("finishes an interrupted claim before a close", async (t) => {
    const { settings, path } = await ticket();
    await interrupted(t, path, () => ticketClaim(settings, "dm-1", { owner: "first" }));
    const closed = await ticketClose(settings, "dm-1");
    assert.equal(pending(settings).length, 0);
    assert.match(readFileSync(closed.path, "utf8"), /claimed_at/);
  });

  it("finishes an interrupted close before a claim", async (t) => {
    const { settings, path } = await ticket();
    const done = path.replace("/build/", "/done/");
    await interrupted(t, done, () => ticketClose(settings, "dm-1"));
    await assert.rejects(() => ticketClaim(settings, "dm-1"), { code: "ticket_closed" });
    assert.equal(pending(settings).length, 0);
  });

  it("finishes an interrupted charter set before the next one", async (t) => {
    const { settings, project } = await ticket();
    await interrupted(t, project.charterPath, () => charterSet(settings, "demo", { owner: "first" }));
    await charterSet(settings, "demo", { purpose: "Second" });
    assert.equal(pending(settings).length, 0);
    assert.equal(projectShow(settings, "demo").owner, "first");
  });

  it("finishes an interrupted record resolve before the next one", async (t) => {
    const { settings } = setup();
    const made = await recordCreate(settings, "error", { title: "Fault", id: "fault" });
    await interrupted(t, made.path, () => recordResolve(settings, "fault", { evidence: "log" }));
    await recordResolve(settings, "fault", { resolution: "Done" });
    assert.equal(pending(settings).length, 0);
    assert.match(readFileSync(made.path, "utf8"), /evidence: log/);
  });

  /**
   * Hides a pending intent while `later` runs, which is how a file came to be replaced under it.
   * @param {{ stateDir: string }} settings
   * @param {() => Promise<unknown>} later
   */
  async function behindItsBack(settings, later) {
    const [intent] = pending(settings);
    assert.ok(intent);
    const path = join(settings.stateDir, "ops", `${intent.opId}.json`);
    renameSync(path, `${path}.hidden`);
    await later();
    renameSync(`${path}.hidden`, path);
    return String(intent.opId);
  }

  const status = (/** @type {{ stateDir: string }} */ settings, /** @type {string} */ opId) =>
    JSON.parse(readFileSync(join(settings.stateDir, "ops", `${opId}.json`), "utf8")).status;

  it("lets recover-ops settle an unwritten claim that a later close replaced", async (t) => {
    const { settings, path } = await ticket();
    await interrupted(t, path, () => ticketClaim(settings, "dm-1", { owner: "first" }));
    const opId = await behindItsBack(settings, () => ticketClose(settings, "dm-1"));
    assert.deepEqual((await recoverOps(settings)).failed, []);
    assert.equal(pending(settings).length, 0);
    assert.equal(status(settings, opId), "superseded");
  });

  it("marks a written but uncommitted charter set as committed when a later one built on it", async () => {
    const { settings } = await ticket();
    await charterSet(settings, "demo", { owner: "first" });
    const [intent] = listOps(settings.stateDir).filter((op) => op.op === "charter.set");
    assert.ok(intent);
    const path = join(settings.stateDir, "ops", `${intent.opId}.json`);
    writeFileSync(path, JSON.stringify({ ...intent, status: "pending", committedAt: undefined }));
    // The list of finished operations still names it, so drop the list before reading it as pending.
    rmSync(join(settings.stateDir, "finished-ops.jsonl"), { force: true });
    const opId = await behindItsBack(settings, () => charterSet(settings, "demo", { owner: "second" }));
    assert.deepEqual((await recoverOps(settings)).failed, []);
    assert.equal(status(settings, opId), "committed");
    assert.equal(projectShow(settings, "demo").owner, "second");
  });

  it("keeps a pending edit that no later operation explains", async (t) => {
    const { settings, path } = await ticket();
    await interrupted(t, path, () => ticketClaim(settings, "dm-1"));
    writeFileSync(path, `${readFileSync(path, "utf8")}\nHand edit.\n`);
    assert.equal((await recoverOps(settings)).failed.length, 1);
    assert.equal(pending(settings).length, 1);
    // A new command still works beside the stuck write.
    assert.equal((await ticketClose(settings, "dm-1")).status, "done");
  });
});

describe("carry dedup keys without a settings file", () => {
  it("logs the same key once in each folder", async () => {
    const root = makeTmp();
    const stateDir = join(root, "state");
    const folder = (/** @type {string} */ path) => {
      mkdirSync(path, { recursive: true });
      return loadSettings({ cwd: path, env: { HOME: root }, stateDir });
    };
    const inner = folder(join(root, "one", "inner"));
    const outer = folder(join(root, "one"));
    const first = await recordCreate(inner, "carry", { title: "Gap", dedupKey: "same-key" });
    const ledger = join(stateDir, "dedup", "carries", `${sha256("same-key")}.json`);
    assert.equal(existsSync(ledger), true);
    const second = await recordCreate(outer, "carry", { title: "Gap", dedupKey: "same-key" });
    assert.notEqual(second.path, first.path);
    assert.equal(existsSync(second.path), true);
    assert.equal((await recordCreate(inner, "carry", { title: "Gap", dedupKey: "same-key" })).path, first.path);
    assert.equal((await recordCreate(outer, "carry", { title: "Gap", dedupKey: "same-key" })).path, second.path);
    assert.equal((await recordResolve(outer, second.id)).path, second.path);
  });

  it("leaves another folder's interrupted carry to that folder", async (t) => {
    const root = makeTmp();
    const stateDir = join(root, "state");
    const folder = (/** @type {string} */ name) => {
      mkdirSync(join(root, name));
      return loadSettings({ cwd: join(root, name), env: { HOME: root }, stateDir });
    };
    const [one, two] = [folder("one"), folder("two")];
    const first = await recordCreate(one, "carry", { title: "First", dedupKey: "same-key" });
    await endedAfterIntent(t, stateDir, () => recordCreate(two, "carry", { title: "Second", dedupKey: "same-key" }));
    assert.equal((await recoverOps(one)).recovered.length, 0);
    assert.equal(listOps(stateDir, { status: "pending" }).length, 1);
    assert.equal((await recoverOps(two)).recovered.length, 1);
    const second = await recordCreate(two, "carry", { title: "Second", dedupKey: "same-key" });
    assert.notEqual(second.path, first.path);
    assert.equal(existsSync(second.path), true);
  });

  it("refuses the ID of an error whose write was interrupted", async (t) => {
    const { settings } = setup();
    await endedAfterIntent(t, settings.stateDir, () =>
      recordCreate(settings, "error", { title: "Fault", id: "one-id" }),
    );
    await assert.rejects(() => recordCreate(settings, "carry", { title: "Gap", id: "one-id", dedupKey: "some-key" }), {
      code: "target_conflict",
    });
  });
});

describe("project open under a folder that cannot be listed", () => {
  it("still records the session project", () => {
    const root = makeTmp();
    const locked = join(root, "locked");
    mkdirSync(join(locked, "state"), { recursive: true });
    chmodSync(locked, 0o311);
    try {
      assert.doesNotThrow(() => recordSessionProject(join(locked, "state"), "session-1", { project: "p", vault: "v" }));
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe("reads beside a writer", () => {
  /** A ticket in build/, and the path a close would publish it to. */
  async function closing() {
    const env = setup();
    await projectNew(env.settings, { slug: "demo", key: "dm" });
    const made = await ticketNew(env.settings, "demo", { title: "Work" });
    const done = made.path.replace("/build/", "/done/");
    return { ...env, path: made.path, done };
  }

  it("skips a ticket file that moved after it was listed", async (t) => {
    const { settings, path, done } = await closing();
    const tickets = await withFs(
      t,
      "readFileSync",
      (original) =>
        (file, ...rest) => {
          if (file === path && existsSync(path)) renameSync(path, done);
          return original(file, ...rest);
        },
      () => ticketList(settings, "demo"),
    );
    assert.deepEqual(
      tickets.map((/** @type {{ path: string }} */ x) => x.path),
      [done],
    );
  });

  it("lists a ticket once and reports no duplicate while it closes", async (t) => {
    for (const read of ["list", "check"]) {
      const { settings, path, done } = await closing();
      let publish = true;
      const result = await withFs(
        t,
        "readFileSync",
        (original) =>
          (file, ...rest) => {
            const bytes = original(file, ...rest);
            if (file === path && publish) {
              publish = false;
              unlinkSync(path);
            }
            return bytes;
          },
        () =>
          withFs(
            t,
            "readdirSync",
            (original) =>
              (dir, ...rest) => {
                const entries = original(dir, ...rest);
                // The done/ copy appears after build/ was listed and before done/ is.
                if (dir === join(path, "..") && existsSync(path)) writeFileSync(done, readFileSync(path));
                return entries;
              },
            () => (read === "list" ? ticketList(settings, "demo") : projectCheck(settings)),
          ),
      );
      if (Array.isArray(result)) assert.equal(result.length, 1);
      else assert.deepEqual(result.errors, []);
    }
  });

  it("reads again when a project folder moves during a read", async (t) => {
    for (const trigger of ["before the charter is read", "after the charter is read"]) {
      const { settings } = await closing();
      const from = projectShow(settings, "demo").dir;
      const to = join(from, "..", "moved");
      const charter = join(from, "PROJECT.md");
      const tickets = await withFs(
        t,
        "readFileSync",
        (original) =>
          (file, ...rest) => {
            if (file !== charter || !existsSync(from)) return original(file, ...rest);
            if (trigger === "before the charter is read") {
              renameSync(from, to);
              return original(file, ...rest);
            }
            const bytes = original(file, ...rest);
            renameSync(from, to);
            return bytes;
          },
        () => ticketList(settings, null),
      );
      assert.equal(tickets.length, 1, trigger);
    }
  });
});

describe("values the readers dropped", () => {
  it("keeps plain-text lists and unknown pointer keys when charter set adds a value", async () => {
    const { root, settings } = setup();
    const dir = writeCharter(
      root,
      "demo",
      "status: active\naliases: oldname\nrelated_projects: other\nknowledge_pointers:\n  - path: a.md\n    why: first\n    note: keep",
    );
    await charterSet(settings, "demo", {
      addAliases: ["newname"],
      addRelated: ["third"],
      addKnowledgePointers: [{ path: "b.md", why: "second" }],
    });
    const after = projectShow(settings, "demo");
    assert.deepEqual(after.aliases, ["oldname", "newname"]);
    assert.deepEqual(after.relatedProjects, ["other", "third"]);
    assert.match(readFileSync(join(dir, "PROJECT.md"), "utf8"), /note: keep/);
  });

  it("blocks a claim when blocked_by is one plain value", async () => {
    const { settings } = setup();
    await projectNew(settings, { slug: "demo", key: "dm" });
    await ticketNew(settings, "demo", { title: "Blocker" });
    const blocked = await ticketNew(settings, "demo", { title: "Blocked" });
    writeFileSync(blocked.path, "---\nid: dm-2\nstatus: open\nblocked_by: dm-1\n---\n# Blocked\n");
    await assert.rejects(() => ticketClaim(settings, "dm-2"), { code: "ticket_blocked" });
  });

  it("ignores .DS_Store when it checks a seal", () => {
    const dir = makeTmp();
    mkdirSync(join(dir, "plans"));
    writeFileSync(join(dir, "PROJECT.md"), "x");
    writeFileSync(
      join(dir, SEALED_MANIFEST_FILE),
      JSON.stringify({ file_count: 1, files: [{ relpath: "PROJECT.md", size: 1, sha256: sha256("x") }] }),
    );
    writeFileSync(join(dir, ".DS_Store"), "finder");
    writeFileSync(join(dir, "plans", ".DS_Store"), "finder");
    assert.deepEqual(verifySealedManifest(dir).errors, []);
  });
});

describe("refusals that name the real cause", () => {
  it("names the record file it cannot edit", async () => {
    const { settings } = setup();
    const made = await recordCreate(settings, "error", { title: "Fault", id: "fault" });
    writeFileSync(made.path, "---\n{id: fault, status: open}\n---\n# Fault\n");
    await assert.rejects(
      () => recordResolve(settings, "fault"),
      (/** @type {any} */ err) => err.message.includes(made.path),
    );
  });

  it("says a project is archived when its slug is active again", async () => {
    const { settings } = setup();
    await projectNew(settings, { slug: "demo", key: "dm" });
    await ticketNew(settings, "demo", { title: "Old" });
    await projectArchive(settings, "demo");
    await projectNew(settings, { slug: "demo", key: "de" });
    await assert.rejects(() => ticketClaim(settings, "dm-1"), { code: "project_archived" });
    await assert.rejects(() => ticketClose(settings, "dm-1"), { code: "project_archived" });
  });

  it("says an archived project is sealed, also when its slug is active again", async () => {
    const { settings } = setup();
    await projectNew(settings, { slug: "demo", key: "dm" });
    await ticketNew(settings, "demo", { title: "Old" });
    const { archivePath } = await projectArchive(settings, "demo");
    writeFileSync(join(archivePath, SEALED_MANIFEST_FILE), JSON.stringify({ file_count: 0, files: [] }));
    await assert.rejects(() => ticketClose(settings, "dm-1"), { code: "project_sealed", exitCode: 3 });
    await projectNew(settings, { slug: "demo", key: "de" });
    await assert.rejects(() => ticketClose(settings, "dm-1"), { code: "project_sealed", exitCode: 3 });
  });
});

describe("ticket new", () => {
  it("reads each ticket once", async (t) => {
    const { settings } = setup();
    await projectNew(settings, { slug: "demo", key: "dm" });
    const first = await ticketNew(settings, "demo", { title: "First" });
    let reads = 0;
    await withFs(
      t,
      "readFileSync",
      (original) =>
        (file, ...rest) => {
          if (file === first.path) reads += 1;
          return original(file, ...rest);
        },
      () => ticketNew(settings, "demo", { title: "Second" }),
    );
    assert.equal(reads, 1);
    assert.equal(readdirSync(join(first.path, "..")).length, 2);
  });
});
