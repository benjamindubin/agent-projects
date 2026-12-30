import assert from "node:assert/strict";
import { it } from "node:test";
import { listOps } from "../../lib/ops.mjs";
import { projectRename } from "../../lib/rename.mjs";
import { commitRunLocalCanonical, fileRunOrigin, verifyRunCanonical } from "../../lib/runs.mjs";
import { projectNew } from "../../lib/tickets.mjs";
import { createSampleRun, makeTmp, setupEnv } from "./_runs-fixtures.mjs";

it("knows the order of a rename, a filing and two more renames within one second", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 1, 2) });
  const root = makeTmp();
  const { settings } = setupEnv(root);
  await projectNew(settings, { slug: "alpha", key: "smp", repo: "example-org/sample-app" });
  await projectRename(settings, "alpha", "beta");
  t.mock.timers.tick(200);
  await fileRunOrigin(settings, {
    runFolder: createSampleRun(root, { id: "the-run", producer: "sample-agent", cwd: root }),
    mode: "reconcile-copy",
    explicitProject: "beta",
    explicitVault: "sys",
    commitFn: (/** @type {any} */ req) => commitRunLocalCanonical(settings, req),
    verifyFn: (/** @type {any} */ req) => verifyRunCanonical(settings, req),
  });
  t.mock.timers.tick(200);
  await projectRename(settings, "beta", "gamma");
  t.mock.timers.tick(200);
  // The name is the first one again. The rename before the filing leads away from it and must not be followed.
  await projectRename(settings, "gamma", "alpha");
  const filed = listOps(settings.stateDir).find((op) => op.op === "run.file");
  const found = /** @type {any} */ (await verifyRunCanonical(settings, /** @type {any} */ (filed)));
  assert.equal(found.ok, true, String(found.error));
  assert.equal(found.projectSlug, "alpha");
});
