import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { INTERPRETATION_HEADING } from "../../lib/decisions.mjs";
import { sha256 } from "../../lib/io.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin");
const ID = "dec-abcdefabcdef";

/** One vault named main that holds the project garden. */
async function setup() {
  const root = realpathSync(tempDir("projects-inbox-notice-"));
  const configPath = join(root, "settings.json");
  mkdirSync(join(root, "work"));
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "main",
      recordsVault: "main",
      vaults: {
        main: {
          root: join(root, "vault"),
          kind: "personal",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
      folderMap: [],
    }),
  );
  /** @param {string} bin @param {string[]} args @param {string} [input] */
  const run = (bin, args, input) =>
    runCommand(process.execPath, [join(BIN, bin), ...args], {
      cwd: join(root, "work"),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: root,
        PROJECTS_CONFIG: configPath,
        PROJECTS_STATE_DIR: join(root, "state"),
      },
      ...(input === undefined ? {} : { input }),
    });
  const created = await run("project", ["new", "garden", "--key", "ga"]);
  assert.equal(created.status, 0, created.stderr);
  return { root, run, garden: join(root, "vault", "projects", "garden", "decisions") };
}

/** @param {{ project?: string, vault?: string }} named */
function record({ project, vault }) {
  const front = [project && `project: ${project}`, vault && `vault: ${vault}`].filter(Boolean).join("\n");
  return `---\nschema: pi-decisions.record.v1\ndecision_id: ${ID}\n${front}\n---\n\n# Hedge\n\n## Question\n\nWhich hedge?\n\n## Owner's answer (verbatim, captured)\n\n> Beech.\n\nNote: Taken as stated.\n`;
}

/** @param {string} markdown @param {"write" | "interpret"} [op] */
function request(markdown, op = "write") {
  return JSON.stringify({
    schema: "pi-decisions.filing.v1",
    op,
    id: ID,
    fileName: `${ID}.md`,
    markdown,
    bytes: Buffer.byteLength(markdown),
    sha256: sha256(markdown),
  });
}

/** @param {Awaited<ReturnType<typeof setup>>} env @param {string} input */
async function file(env, input) {
  const filed = await env.run("project-file-decision", [], input);
  assert.equal(filed.status, 0, filed.stderr);
  return JSON.parse(filed.stdout);
}

describe("a decision whose form names a wrong place", () => {
  it("goes to the named project when only the vault's name is wrong, and stays the same record afterwards", async () => {
    const env = await setup();
    const markdown = record({ project: "garden", vault: "no-such-vault" });
    const receipt = await file(env, request(markdown));
    assert.equal(receipt.location, join(env.garden, `${ID}.md`));
    assert.equal("notice" in receipt, false);
    assert.deepEqual(await file(env, request(markdown)), receipt);
  });

  it("tells the caller that it waits in the inbox, with the command that files it", async () => {
    const env = await setup();
    const markdown = record({ project: "gardn" });
    const receipt = await file(env, request(markdown));
    assert.match(receipt.location, /\/unassigned\/unknown\/decisions\//);
    assert.match(receipt.notice, /unknown-project/);
    const command = receipt.notice.match(/project (unassigned assign \S+ --project) SLUG/);
    assert.ok(command, receipt.notice);
    const assigned = await env.run("project", [...command[1].split(" "), "garden"]);
    assert.equal(assigned.status, 0, assigned.stderr);
    assert.equal(readFileSync(join(env.garden, `${ID}.md`), "utf8"), markdown);
  });

  it("is found again for an interpretation after it was filed from the inbox", async () => {
    const env = await setup();
    const markdown = record({ vault: "no-such-vault" });
    const receipt = await file(env, request(markdown));
    assert.match(receipt.notice, /unknown-vault/);
    const assigned = await env.run("project", ["unassigned", "assign", ID, "--project", "garden"]);
    assert.equal(assigned.status, 0, assigned.stderr);
    const amended = `${markdown.trimEnd()}\n\n${INTERPRETATION_HEADING}\n\nPlant beech.\n`;
    const interpreted = await file(env, request(amended, "interpret"));
    assert.equal(interpreted.location, join(env.garden, `${ID}.md`));
    assert.equal(readFileSync(interpreted.location, "utf8"), amended);
  });
});
