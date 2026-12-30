// A disk gets another device number when the computer restarts. Saved work must not take that for another folder.
import assert from "node:assert/strict";
import fs, { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it } from "node:test";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { newOpId } from "../../lib/io.mjs";
import { recoverOps } from "../../lib/ops.mjs";
import { projectRename } from "../../lib/rename.mjs";
import { commitRunLocalCanonical, fileRunOrigin, verifyRunCanonical } from "../../lib/runs.mjs";
import { projectNew, ticketNew } from "../../lib/tickets.mjs";
import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

async function setup() {
  const root = makeTmp();
  const env = { root, ...setupEnv(root) };
  const alpha = await projectNew(env.settings, { slug: "alpha", key: "al" });
  return { ...env, alpha };
}

/** Gives every saved operation the device number of an earlier start. @param {string} stateDir */
function restart(stateDir) {
  let changed = 0;
  for (const name of readdirSync(join(stateDir, "ops")).filter((entry) => entry.endsWith(".json"))) {
    const file = join(stateDir, "ops", name);
    const op = JSON.parse(readFileSync(file, "utf8"), (key, value) => {
      if (key !== "dev") return value;
      changed += 1;
      return value + 1;
    });
    writeFileSync(file, `${JSON.stringify(op, null, 2)}\n`);
  }
  assert.ok(changed > 0, "the saved operations hold a device number");
}

it("a write that a restart interrupted is finished", async (t) => {
  const { settings, stateDir, alpha } = await setup();
  const rename = fs.renameSync;
  const stop = t.mock.method(fs, "renameSync", (/** @type {string} */ from, /** @type {string} */ to) => {
    if (from === alpha.dir) throw new Error("the power went out");
    rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => projectRename(settings, "alpha", "gamma"), /the power went out/);
  } finally {
    stop.mock.restore();
    syncBuiltinESMExports();
  }
  restart(stateDir);
  const { recovered, failed } = await recoverOps(settings);
  assert.deepEqual(failed, []);
  assert.equal(recovered.length, 1);
  assert.equal(existsSync(alpha.dir), false);
});

it("a repeated request still reports that its project was sealed since", async () => {
  const { settings, stateDir, alpha } = await setup();
  const request = { title: "First", opId: newOpId() };
  await ticketNew(settings, "alpha", request);
  writeFileSync(join(alpha.dir, SEALED_MANIFEST_FILE), JSON.stringify({ file_count: 0, files: [] }));
  restart(stateDir);
  await assert.rejects(() => ticketNew(settings, "alpha", request), { code: "project_sealed", exitCode: 3 });
});

it("a filed run is still found after its project was renamed", async () => {
  const { root, settings, stateDir } = await setup();
  await fileRunOrigin(settings, {
    runFolder: createSampleRun(join(root, "src"), { id: "one", producer: "sample-agent", cwd: root }),
    mode: "callback",
    env: { PI_DELEGATED_RUN_PROJECT: "alpha", PI_DELEGATED_RUN_VAULT: "sys" },
    commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
    verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
  });
  const ops = () =>
    readdirSync(join(stateDir, "ops"))
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(stateDir, "ops", name), "utf8")));
  // The run was filed before the restart, and the project was renamed after it.
  restart(stateDir);
  await projectRename(settings, "alpha", "gamma");
  const verified = /** @type {any} */ (
    await verifyRunCanonical(
      settings,
      ops().find((op) => op.op === "run.file"),
    )
  );
  assert.equal(verified.ok, true, verified.error);
  assert.equal(verified.projectSlug, "gamma");
});
