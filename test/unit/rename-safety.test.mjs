// What a rename does to files that other people own, close, or edit while it runs.
import assert from "node:assert/strict";
import fs, { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { holdsLock } from "../../lib/lock.mjs";
import { projectMove } from "../../lib/move.mjs";
import { listOps } from "../../lib/ops.mjs";
import { projectRename } from "../../lib/rename.mjs";
import { projectArchive, projectNew, ticketClose, ticketNew } from "../../lib/tickets.mjs";
import { makeTmp, setupEnv } from "./_runs-fixtures.mjs";

const LINK = "[a](../../alpha/plans/plan.md)\n";

/** The projects `alpha` and `beta`, where a plan of `beta` links to `alpha`. */
async function setup() {
  const { settings, stateDir } = setupEnv(makeTmp());
  const alpha = await projectNew(settings, { slug: "alpha", key: "al" });
  const beta = await projectNew(settings, { slug: "beta", key: "be" });
  const projects = dirname(alpha.dir);
  const put = (/** @type {string} */ file, /** @type {string} */ text, mode = 0o644) => {
    const path = join(projects, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, mode);
    return path;
  };
  put("alpha/plans/plan.md", "# Plan\n");
  return { settings, stateDir, alpha, beta, projects, put, link: put("beta/plans/link.md", LINK) };
}

/** Runs `command` with one function of `fs` replaced. @param {"readFileSync" | "renameSync"} name @param {(original: any) => any} replace @param {() => Promise<unknown>} command */
async function withFs(name, replace, command) {
  const original = fs[name];
  /** @type {any} */ (fs)[name] = replace(original);
  syncBuiltinESMExports();
  try {
    await command();
  } finally {
    /** @type {any} */ (fs)[name] = original;
    syncBuiltinESMExports();
  }
}

/** Runs `then` once, right after a file or folder was put at `place`. @param {string} place @param {() => void} then @param {() => Promise<unknown>} command */
async function rightAfter(place, then, command) {
  let done = false;
  const replace = (/** @type {any} */ original) => (/** @type {any} */ from, /** @type {any} */ to) => {
    original(from, to);
    if (to === place && !done) {
      done = true;
      then();
    }
  };
  await withFs("renameSync", replace, command);
  assert.equal(done, true, `nothing was put at ${place}`);
}

const mode = (/** @type {string} */ path) => (lstatSync(path).mode & 0o777).toString(8);

describe("the mode of a private file", () => {
  it("stays through a rename, in the project and in files that only name it", async () => {
    const { settings, alpha, beta, projects, put } = await setup();
    const note = put("beta/plans/private.md", LINK, 0o600);
    const charter = readFileSync(beta.charterPath, "utf8").replace(
      "related_projects: []",
      "related_projects:\n  - alpha",
    );
    writeFileSync(beta.charterPath, charter);
    const row = { producer: "sample-worker", id: "run-1", stored_dir: join(alpha.dir, "work", "run-1") };
    put("alpha/work/runs-index.jsonl", `${JSON.stringify(row)}\n`, 0o600);
    chmodSync(alpha.charterPath, 0o600);
    chmodSync(beta.charterPath, 0o600);

    await projectRename(settings, "alpha", "gamma");
    assert.match(readFileSync(note, "utf8"), /gamma/);
    assert.match(readFileSync(beta.charterPath, "utf8"), /- gamma/);
    assert.match(readFileSync(join(projects, "gamma/work/runs-index.jsonl"), "utf8"), /gamma/);
    assert.deepEqual(
      [note, beta.charterPath, join(projects, "gamma/PROJECT.md"), join(projects, "gamma/work/runs-index.jsonl")].map(
        mode,
      ),
      ["600", "600", "600", "600"],
    );
  });

  it("stays when a ticket is closed, in place or into tickets/done/", async () => {
    const { settings } = await setup();
    for (const moveToDone of [true, false]) {
      const ticket = await ticketNew(settings, "alpha", { title: "A private ticket" });
      chmodSync(ticket.path, 0o600);
      const closed = await ticketClose(settings, ticket.id, { moveToDone });
      assert.equal(closed.path === ticket.path, !moveToDone);
      assert.equal(mode(closed.path), "600");
    }
  });

  it("stays when the project is archived", async () => {
    const { settings, alpha } = await setup();
    chmodSync(alpha.charterPath, 0o600);
    const { archivePath } = await projectArchive(settings, "alpha");
    assert.equal(mode(join(archivePath, "PROJECT.md")), "600");
  });
});

it("a move fails before the item moves when a linking file cannot be replaced", async () => {
  const { settings, stateDir, alpha, beta, put } = await setup();
  const closed = dirname(put("beta/specs/fixed/link.md", "[a](../../../alpha/plans/plan.md)\n"));
  chmodSync(closed, 0o555);
  try {
    const move = () => projectMove(settings, { item: "plans/plan.md", from: "alpha", to: "beta" });
    await assert.rejects(move, /EACCES.*fixed/);
    assert.equal(existsSync(join(alpha.dir, "plans", "plan.md")), true, "the item stays");
    assert.equal(existsSync(join(beta.dir, "plans", "plan.md")), false);
    assert.deepEqual(listOps(stateDir, { status: "pending" }), []);
  } finally {
    chmodSync(closed, 0o755);
  }
});

describe("a rename that cannot update every link", () => {
  /** @param {Awaited<ReturnType<typeof setup>>} env @param {RegExp} reason */
  async function refusesBeforeTheMove(env, reason) {
    await assert.rejects(() => projectRename(env.settings, "alpha", "gamma"), reason);
    assert.equal(existsSync(env.alpha.dir), true, "the folder stays");
    assert.equal(readFileSync(env.link, "utf8"), LINK);
    assert.deepEqual(listOps(env.stateDir, { status: "pending" }), []);
  }

  it("fails before the folder moves when a note cannot be read", async () => {
    const env = await setup();
    const closed = env.put("beta/plans/closed.md", "Private.\n", 0o000);
    await refusesBeforeTheMove(env, /EACCES.*closed\.md/);
    chmodSync(closed, 0o644);
    await projectRename(env.settings, "alpha", "gamma");
    assert.match(readFileSync(env.link, "utf8"), /gamma/);
  });

  it("fails before the folder moves when a linking file cannot be replaced", async () => {
    const env = await setup();
    const folder = dirname(env.put("beta/specs/fixed/link.md", "[a](../../../alpha/plans/plan.md)\n"));
    chmodSync(folder, 0o555);
    try {
      await refusesBeforeTheMove(env, /EACCES.*fixed/);
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  it("does not mind a closed folder whose files need no change", async () => {
    const { settings, projects, put, link } = await setup();
    const folder = dirname(put("alpha/specs/fixed/next.md", "[p](../../plans/plan.md)\n"));
    chmodSync(folder, 0o555);
    chmodSync(link, 0o444);
    try {
      await projectRename(settings, "alpha", "gamma");
    } finally {
      const now = join(projects, "gamma/specs/fixed");
      chmodSync(existsSync(now) ? now : folder, 0o755);
    }
    assert.match(readFileSync(link, "utf8"), /gamma/);
  });
});

it("a rename reads the files of the vault once, before it takes the lock for all writes", async () => {
  const { settings, put, link } = await setup();
  const other = put("beta/plans/other.md", "Nothing here.\n");
  /** @type {boolean[]} */
  const locked = [];
  const note = (/** @type {any} */ original) => (/** @type {any} */ path, /** @type {any} */ options) => {
    if (path === other) locked.push(holdsLock(settings.stateDir, "vault-write"));
    return original(path, options);
  };
  await withFs("readFileSync", note, () => projectRename(settings, "alpha", "gamma"));
  assert.deepEqual(locked, [false]);
  assert.match(readFileSync(link, "utf8"), /gamma/);
});

describe("an edit that another program makes meanwhile", () => {
  it("stays in a file whose links a rename updates", async () => {
    const { settings, link, put } = await setup();
    const later = put("beta/plans/z-later.md", LINK);
    const edit = () => appendFileSync(later, `A new line. ${LINK}`);
    await rightAfter(link, edit, () => projectRename(settings, "alpha", "gamma"));
    const updated = LINK.replace("alpha", "gamma");
    assert.equal(readFileSync(later, "utf8"), `${updated}A new line. ${updated}`);
  });

  it("stays in a file whose links a move updates", async () => {
    const { settings, link, put, alpha } = await setup();
    const later = put("beta/plans/z-later.md", LINK);
    const edit = () => appendFileSync(later, "A new line.\n");
    await rightAfter(link, edit, () => projectMove(settings, { item: join(alpha.dir, "plans/plan.md"), to: "beta" }));
    assert.equal(readFileSync(later, "utf8"), "[a](plan.md)\nA new line.\n");
  });

  it("stays in a charter whose related projects a rename updates", async () => {
    const { settings, beta } = await setup();
    const delta = await projectNew(settings, { slug: "delta", key: "de" });
    for (const { charterPath } of [beta, delta]) {
      const text = readFileSync(charterPath, "utf8");
      writeFileSync(charterPath, text.replace("related_projects: []", "related_projects:\n  - alpha"));
    }
    const edit = () => appendFileSync(delta.charterPath, "\nA new line.\n");
    await rightAfter(beta.charterPath, edit, () => projectRename(settings, "alpha", "gamma"));
    assert.match(readFileSync(delta.charterPath, "utf8"), /related_projects:\n\s+- gamma\n[\s\S]*\nA new line\.\n$/);
  });

  it("does not bring back a linking file that is gone", async () => {
    const { settings, link, put } = await setup();
    const later = put("beta/plans/z-later.md", LINK);
    await rightAfter(
      link,
      () => fs.rmSync(later),
      () => projectRename(settings, "alpha", "gamma"),
    );
    assert.equal(existsSync(later), false);
  });
});
