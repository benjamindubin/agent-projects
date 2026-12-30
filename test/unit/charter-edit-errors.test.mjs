import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { projectRename } from "../../lib/rename.mjs";
import { projectArchive, projectNew } from "../../lib/tickets.mjs";
import { makeTmp, setupEnv } from "./_runs-fixtures.mjs";

/** Two projects. The charter of the first uses YAML braces, which the tool reads but does not edit. */
async function setup() {
  const { settings } = setupEnv(makeTmp());
  const alpha = await projectNew(settings, { slug: "alpha", key: "al" });
  await projectNew(settings, { slug: "beta", key: "be" });
  const charter = join(alpha.dir, "PROJECT.md");
  writeFileSync(
    charter,
    "---\n{schema: projects.charter.v1, slug: alpha, key: al, status: active, related_projects: [beta]}\n---\n",
  );
  return { settings, charter };
}

/** @param {string} path */
const names = (path) => (/** @type {any} */ error) => error.exitCode === 2 && error.message.includes(path);

it("names the charter that a rename or an archive cannot edit", async () => {
  const { settings, charter } = await setup();
  await assert.rejects(projectRename(settings, "alpha", "gamma"), names(charter));
  await assert.rejects(projectArchive(settings, "alpha"), names(charter));
});

it("names the other project's charter that a rename cannot update", async () => {
  const { settings, charter } = await setup();
  await assert.rejects(projectRename(settings, "beta", "delta"), names(charter));
});
