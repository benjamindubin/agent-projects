// The day of a decision. A program that files answers may write the day in world time (UTC), which is the next day while
// it is still evening for the person.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseDecisionRecord } from "../../lib/decision-parser.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const PROJECT = fileURLToPath(new URL("../../bin/project", import.meta.url));
const NEW_YORK = "America/New_York";
const TOKYO = "Asia/Tokyo";

/** @param {string} title @param {string[]} front */
const record = (title, front) =>
  `---\n${front.join("\n")}\n---\n\n# ${title}\n\n## Owner's answer\n\n> Yes, for ${title}.\n`;

/** The day of a record as a computer in this time zone reads it. @param {string} zone @param {string[]} front */
function dayIn(zone, front) {
  const { TZ } = process.env;
  process.env.TZ = zone;
  try {
    const meta = { vault: "main", projectSlug: "web", archived: false, filename: "a-decision.md" };
    return parseDecisionRecord(record("a decision", front), meta).date;
  } finally {
    if (TZ === undefined) delete process.env.TZ;
    else process.env.TZ = TZ;
  }
}

describe("the day of a decision", () => {
  const evening = 'answered_at: "2026-12-31T01:25:46.592Z"';
  for (const [what, zone, front, day] of /** @type {[string, string, string[], string][]} */ ([
    ["is the person's when the date is the one of world time", NEW_YORK, ['date: "2026-12-31"', evening], "2026-12-30"],
    ["stays when the date is the person's already", NEW_YORK, ['date: "2026-12-30"', evening], "2026-12-30"],
    [
      "stays when somebody wrote another day on purpose",
      NEW_YORK,
      ['date: "2026-11-01"', 'settled_at: "2026-11-02T16:40:07Z"'],
      "2026-11-01",
    ],
    ["stays without a time", NEW_YORK, ['date: "2026-12-31"'], "2026-12-31"],
    ["stays when the time is empty", NEW_YORK, ['date: "2026-12-31"', "settled_at: null"], "2026-12-31"],
    [
      "comes from settled_at when answered_at cannot be read",
      NEW_YORK,
      ['date: "2026-12-31"', 'answered_at: "2026-12-31T01:25Z (20:25 EST)"', 'settled_at: "2026-12-31T01:25:00Z"'],
      "2026-12-30",
    ],
    ["comes from the time when no date is written", NEW_YORK, [evening], "2026-12-30"],
    [
      "can be the next day in the east",
      TOKYO,
      ['date: "2026-12-30"', 'answered_at: "2026-12-30T20:00:00Z"'],
      "2026-12-31",
    ],
  ]))
    it(what, () => assert.equal(dayIn(zone, front), day));
});

describe("decisions of an evening", () => {
  /** @param {import("node:test").TestContext} t */
  function setup(t) {
    const root = tempDir("projects-dec-day-", t);
    const decisions = join(root, "vault", "projects", "web", "decisions");
    mkdirSync(decisions, { recursive: true });
    writeFileSync(join(root, "vault", "projects", "web", "PROJECT.md"), "# web\n");
    const config = join(root, "settings.json");
    writeFileSync(
      config,
      JSON.stringify({ schema: "projects.settings.v1", vaults: { main: { root: join(root, "vault") } } }),
    );
    // Refused at 20:25 and approved at 22:14 in New York. The form wrote the date in world time.
    const refused = ['date: "2026-12-31"', 'answered_at: "2026-12-31T01:25:46Z"'];
    writeFileSync(join(decisions, "2026-12-31-refused.md"), record("The release waits", refused));
    writeFileSync(join(decisions, "2026-12-31-next.md"), record("The next release", ['date: "2026-12-31"']));
    /** @param {string} zone @param {string[]} args */
    return async (zone, ...args) => {
      const { status, stdout, stderr } = await runCommand(
        PROJECT,
        ["--config", config, "--state-dir", join(root, "state"), "decision", ...args, "--json"],
        { env: { ...process.env, TZ: zone } },
      );
      assert.equal(status, 0, stderr);
      const { items, hits } = JSON.parse(stdout);
      return (items ?? hits).map((/** @type {{ date: string, title: string }} */ one) => [one.date, one.title]);
    };
  }

  it("are listed and found under the person's day, the newest first", async (t) => {
    const project = setup(t);
    const [evening, next] = [
      ["2026-12-30", "The release waits"],
      ["2026-12-31", "The next release"],
    ];
    assert.deepEqual(await project(NEW_YORK, "list"), [next, evening]);
    assert.deepEqual(await project(NEW_YORK, "list", "--since", "2026-12-30", "--until", "2026-12-30"), [evening]);
    assert.deepEqual(await project(NEW_YORK, "list", "--since", "2026-12-31"), [next]);
    assert.deepEqual(await project(NEW_YORK, "search", "release", "--until", "2026-12-30"), [evening]);
    assert.deepEqual(await project(NEW_YORK, "search", "release", "--sort", "recent"), [next, evening]);
  });

  it("move with the time zone of the computer, also when the index was built in another", async (t) => {
    const project = setup(t);
    assert.deepEqual(await project(NEW_YORK, "list", "--since", "2026-12-31"), [["2026-12-31", "The next release"]]);
    assert.equal((await project("UTC", "list", "--since", "2026-12-31")).length, 2);
    assert.equal((await project(NEW_YORK, "list", "--since", "2026-12-31")).length, 1);
  });
});
