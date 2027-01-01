// The weekly report: what the look labelled and what waits for the person, in one open list that moves on each week.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { NEW, NEW_WORDS, OLD, OLD_WORDS, part, recordId, replaced, setup } from "../helpers/decision-review.mjs";

/** @typedef {ReturnType<typeof setup>} Env */
const LOGS = "How long do we keep logs?";
const logs = { ...part, title: LOGS, old_quote: "Keep logs for a year", new_quote: "Delete logs", falls: "the year" };

/**
 * A replaced decision that waits for the person, and one changed in part that the look labels. A third one is compared
 * with both and left out.
 * @param {import("node:test").TestContext} t @param {Record<string, unknown>} [review]
 */
async function week(t, review = {}) {
  const env = setup(t, { review: { labelParts: undefined, ...review } });
  env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
  env.decision("web/logs", { title: LOGS, date: "2026-01-03", words: "Keep logs for a year, and zip them" });
  env.decision("web/name", { title: "What is it called?", date: "2026-01-04", words: "Call it Gate" });
  env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: `${NEW_WORDS}. Delete logs after a week` });
  for (const name of ["one", "two"]) env.answers(name, [replaced, logs], []);
  const run = await env.json("run", "--report");
  return { env, id: run.report, report: await env.json("report") };
}

/** Another decision that replaces a further one, so that the next run has something new. @param {Env} env */
async function nextWeek(env) {
  env.decision("web/color", { title: "Which color?", date: "2026-01-05", words: "Paint it red" });
  env.decision("ops/blue", { title: "A new color", date: "2026-01-20", words: "Everything is blue" });
  const color = { ...replaced, title: "Which color?", old_quote: "Paint it red", new_quote: "Everything is blue" };
  for (const name of ["one", "two"]) env.answers(name, [color]);
  return (await env.json("run", "--report")).report;
}

/** @param {any[]} items */
const brief = (items) => items.map(({ older, status }) => [older.title, status]);
/** @param {Env} env @param {...string} args */
async function refused(env, ...args) {
  const { status, stdout, stderr } = await env.project("decision", "review", ...args, "--json");
  return { status, stderr, data: stdout ? JSON.parse(stdout) : null };
}

describe("project decision review report", () => {
  it("shows what the look labelled, what waits for the person, and a sample of what was left out", async (t) => {
    const { env, id, report } = await week(t);
    assert.deepEqual(brief(report.changed), [[LOGS, "labelled"]]);
    assert.deepEqual(brief(report.toDecide), [[OLD, "open"]]);
    assert.deepEqual(brief(report.leftOut), [["What is it called?", "open"]]);
    const { task, summary } = report;
    assert.deepEqual([task.id, task.state, task.unanswered, task.source], [id, "open", 1, "agent-projects"]);
    assert.deepEqual([summary.changed, summary.toDecide, summary.notLookedAt], [1, 1, 0]);
    // A label of the look is no answer of the person.
    assert.deepEqual(summary.kinds, []);

    const [item] = report.toDecide;
    assert.deepEqual(item.actions, ["confirm", "change", "decline"]);
    assert.deepEqual([item.newer.title, item.older.words], [NEW, OLD_WORDS]);
    assert.deepEqual(
      item.editable.map((/** @type {any} */ { field, value }) => [field, value]),
      [
        ["as", "replaced"],
        ["falls", ""],
      ],
    );
    assert.equal(item.quotes[0].oldQuote, "Use port 8080");
    assert.equal(report.changed[0].undoable, true);

    const { stdout } = await env.project("decision", "review", "report");
    for (const words of [id, OLD, LOGS, "What is it called?", "Waiting for your answer: 1"]) {
      assert.ok(stdout.includes(words), words);
    }
  });

  it("is done once the person has answered what waited for them, and keeps their answers", async (t) => {
    const { env, report } = await week(t);
    await env.json("confirm", report.toDecide[0].id, "--reason", "The port is closed");
    await env.json("confirm", report.changed[0].id, "--as", "part", "--falls", "only the year");
    await env.json("decline", report.leftOut[0].id);
    const now = await env.json("report");
    assert.deepEqual([now.task.state, now.task.unanswered], ["done", 0]);
    const [whole] = now.toDecide;
    assert.deepEqual([whole.status, whole.doneBy, whole.reason], ["confirmed", "person", "The port is closed"]);
    assert.deepEqual([now.changed[0].status, now.changed[0].falls], ["changed", "only the year"]);
    assert.equal(now.leftOut[0].status, "declined");
    // A correction is no right finding, and a pair that was rightly left out is one.
    assert.deepEqual(
      now.summary.kinds.map((/** @type {any} */ one) => [one.verdict, one.agreement, one.judged, one.right]).sort(),
      [
        ["holds", "none", 1, 1],
        ["part", "agreed", 1, 0],
        ["replaced", "agreed", 1, 1],
      ],
    );
  });

  it("moves what is open into the next report, and keeps the last one as it was", async (t) => {
    const { env, id, report } = await week(t);
    const next = await nextWeek(env);
    assert.notEqual(next, id);
    const now = await env.json("report");
    assert.deepEqual(brief(now.toDecide).sort(), [
      ["Which color?", "open"],
      [OLD, "open"],
    ]);
    assert.deepEqual(now.changed, []);
    const past = await env.json("report", id);
    assert.deepEqual(brief(past.toDecide), [[OLD, "moved"]]);
    assert.deepEqual([past.task.next, past.task.unanswered, past.task.state], [next, 0, "done"]);
    assert.deepEqual(past.toDecide[0].actions, []);

    // An answer in the new report changes nothing in the old one.
    await env.json("confirm", report.toDecide[0].id);
    assert.deepEqual(brief((await env.json("report", id)).toDecide), [[OLD, "moved"]]);
    const { reports } = await env.json("report", "list");
    assert.deepEqual(
      reports.map((/** @type {any} */ one) => [one.id, one.unanswered]),
      [
        [next, 1],
        [id, 0],
      ],
    );
  });

  it("keeps the order of two reports of one second", async (t) => {
    const { env, id } = await week(t);
    const next = await nextWeek(env);
    const file = (/** @type {string} */ report) => join(env.stateDir, "decision-reports", `${report}.json`);
    const { at } = JSON.parse(readFileSync(file(next), "utf8"));
    writeFileSync(file(id), JSON.stringify({ ...JSON.parse(readFileSync(file(id), "utf8")), at }));
    assert.equal((await env.json("report")).task.id, next);
    const { reports } = await env.json("report", "list");
    assert.deepEqual(
      reports.map((/** @type {any} */ one) => one.id),
      [next, id],
    );
  });

  it("brings what was taken back in a past report into the next one", async (t) => {
    const { env, id } = await week(t);
    await nextWeek(env);
    const [label] = (await env.json("report", id)).changed;
    assert.deepEqual([label.status, label.actions], ["labelled", ["undo"]]);
    await env.json("undo", label.id);
    assert.deepEqual(brief((await env.json("report", id)).changed), [[LOGS, "labelled"]]);
    const third = (await env.json("run", "--report")).report;
    assert.notEqual(third, null);
    const titles = (await env.json("report")).toDecide.map((/** @type {any} */ { older }) => older.title);
    assert.equal(titles.includes(LOGS), true);
  });

  it("is named after the day of this computer, not after the one of world time", async (t) => {
    // These two zones are 26 hours apart, so in at least one of them it is not the day of world time.
    for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12"]) {
      const env = setup(t, { zone });
      env.pair();
      for (const name of ["one", "two"]) env.answers(name, [replaced]);
      const { report } = await env.json("run", "--report");
      assert.equal(report, `rpt-${new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date())}`);
    }
  });

  it("makes none when nothing is new, and the last one stays open", async (t) => {
    const { env, id } = await week(t);
    const { report } = await env.json("run", "--report");
    assert.equal(report, null);
    assert.equal((await env.json("report")).task.id, id);
    const { stdout } = await env.project("decision", "review", "run", "--report");
    assert.match(stdout, /no new report/);
  });

  it("makes one when a program fails, and says how much is left", async (t) => {
    const env = setup(t, { review: { labelParts: undefined } });
    env.pair();
    env.answers("one", { exit: 1 });
    env.answers("two", []);
    assert.equal((await refused(env, "run", "--report")).status, 1);
    const report = await env.json("report");
    assert.deepEqual([report.summary.notLookedAt, report.task.state], [1, "done"]);
  });

  it("asks the person about every pair on which the makers differ", async (t) => {
    for (const [two, verdict, agreement] of [
      [[], "part", "one"],
      [[replaced], "part", "agreed"],
    ]) {
      const env = setup(t, { review: { labelParts: undefined } });
      env.pair();
      env.answers("one", [part]);
      env.answers("two", two);
      await env.json("run", "--report");
      const { changed, toDecide, task } = await env.json("report");
      assert.deepEqual([changed.length, task.unanswered], [0, 1]);
      const [item] = toDecide;
      assert.deepEqual([item.verdict, item.agreement, item.status], [verdict, agreement, "open"]);
      const { stdout } = await env.project("decision", "review", "report");
      assert.match(
        stdout,
        agreement === "one"
          ? /only one maker says so/
          : /but the makers differ[\s\S]*What falls: the port[\s\S]*two: replaced/,
      );
    }
  });

  it("is made once a week when the run names a day", async (t) => {
    const { env, id } = await week(t);
    env.decision("ops/blue", { title: "A new color", date: "2026-01-20", words: "Everything is blue" });
    for (const name of ["one", "two"]) env.answers(name, [{ ...replaced, new_quote: "Everything is blue" }]);
    // The day has not come again since the report of just now.
    assert.equal("report" in (await env.json("run", "--report-day", "sunday")), false);
    assert.equal((await env.json("report")).task.id, id);

    const file = join(env.stateDir, "decision-reports", `${id}.json`);
    const weekAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: weekAgo }));
    const { report } = await env.json("run", "--report-day", "sunday");
    assert.equal(typeof report, "string");
    assert.equal((await env.json("report")).task.id, report);
    assert.equal((await refused(env, "run", "--report-day", "Sun")).status, 2);
  });

  it("stays weekly when nothing was new on its day, and something is later", async (t) => {
    const env = setup(t);
    env.pair();
    for (const name of ["one", "two"]) env.answers(name, [replaced]);
    const { report: first } = await env.json("run", "--report");
    const folder = join(env.stateDir, "decision-reports");
    const weekAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    const file = join(folder, `${first}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: weekAgo }));
    assert.equal((await env.json("run", "--report-day", "sunday")).report, null);

    env.decision("ops/blue", { title: "A new color", date: "2026-01-20", words: "Everything is blue" });
    for (const name of ["one", "two"]) env.answers(name, [{ ...replaced, new_quote: "Everything is blue" }]);
    assert.equal("report" in (await env.json("run", "--report-day", "sunday")), false);

    // The day comes again a week after the run that had nothing new.
    const nothingNew = join(folder, "nothing-new.json");
    writeFileSync(nothingNew, JSON.stringify({ ...JSON.parse(readFileSync(nothingNew, "utf8")), at: weekAgo }));
    assert.equal(typeof (await env.json("run", "--report-day", "sunday")).report, "string");
  });

  it("comes for a vault that the settings name since a run that had nothing new", async (t) => {
    const env = setup(t);
    env.pair();
    for (const name of ["one", "two"]) env.answers(name, []);
    assert.equal((await env.json("run", "--report-day", "sunday")).report, null);
    assert.equal("report" in (await env.json("run", "--report-day", "sunday")), false);
    env.configure({ vaults: ["main", "second"] });
    assert.equal((await env.json("run", "--report-day", "sunday")).report, null);
    assert.equal("report" in (await env.json("run", "--report-day", "sunday")), false);
  });

  it("never takes the place of another report of the same day", async (t) => {
    const { env, id, report } = await week(t);
    const second = await nextWeek(env);
    rmSync(join(env.stateDir, "decision-reports", `${id}.json`));
    await env.json("undo", report.changed[0].id);
    const { report: third } = await env.json("run", "--report");
    assert.equal(typeof third, "string");
    assert.notEqual(third, second);
    assert.equal((await env.json("report", second)).task.next, third);
  });

  it("refuses an ID that is out of date, and names the present one", async (t) => {
    const { env, report } = await week(t);
    const old = report.toDecide[0].id;
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(2) });
    for (const name of ["one", "two"]) env.answers(name, [replaced, logs]);
    await env.json("run");
    const { status, data } = await refused(env, "confirm", old);
    assert.equal(status, 1);
    assert.equal(data.results[0].ok, false);
    const [item] = (await env.json("report")).toDecide;
    assert.deepEqual([item.status, item.actions], ["outdated", []]);
    const [{ id: present }] = await env.proposals();
    assert.equal(item.now, present);
  });

  it("lets the person name a change that was left out", async (t) => {
    const { env, report } = await week(t);
    const [{ id }] = report.leftOut;
    const plain = await refused(env, "confirm", id);
    assert.equal(plain.status, 1);
    assert.match(plain.data.results[0].message, /--as/);
    await env.json("confirm", id, "--as", "part", "--falls", "the name");
    assert.equal((await env.json("report")).leftOut[0].status, "changed");
    await env.json("undo", id);
    assert.equal(
      (await env.proposals()).some((one) => one.id === id),
      false,
    );
  });

  it("keeps an item after its decision moved", async (t) => {
    const { env } = await week(t);
    for (const slug of ["web", "ops"]) {
      writeFileSync(join(env.root, `main/projects/${slug}/PROJECT.md`), `---\nstatus: active\n---\n\n# ${slug}\n`);
    }
    assert.equal((await env.project("rename", "web", "site")).status, 0);
    assert.deepEqual(brief((await env.json("report")).changed), [[LOGS, "labelled"]]);
  });

  it("takes as many of the left-out pairs as the settings say", async (t) => {
    const { report } = await week(t, { sample: 0 });
    assert.deepEqual(report.leftOut, []);
  });

  it("says when there is no report, or none with this ID", async (t) => {
    const env = setup(t);
    for (const args of [[], ["rpt-2026-01-01"]]) {
      const { status, stderr } = await refused(env, "report", ...args);
      assert.equal(status, 1);
      assert.match(stderr, /There is no report/);
    }
    assert.deepEqual((await env.json("report", "list")).reports, []);
  });

  it("speaks of the vault that the run names, and keeps what waits in the others", async (t) => {
    const { env, id } = await week(t);
    env.decision("shop/till", { title: "Which till?", date: "2026-01-05", words: "Use the red till", vault: "second" });
    env.decision("shop/new", { title: "A new till", date: "2026-01-20", words: "The blue till only", vault: "second" });
    const till = { ...replaced, title: "Which till?", old_quote: "Use the red till", new_quote: "The blue till" };
    for (const name of ["one", "two"]) env.answers(name, [till]);
    // What a run of the other vault labels meanwhile is not lost for the next report about all of them.
    const { report: next } = await env.json("run", "--vault", "second", "--report");
    assert.notEqual(next, null);
    const now = await env.json("report");
    assert.deepEqual(brief(now.toDecide).sort(), [
      [OLD, "open"],
      ["Which till?", "open"],
    ]);
    assert.deepEqual(now.vaults.sort(), ["main", "second"]);
    assert.deepEqual(brief((await env.json("report", id)).toDecide), [[OLD, "moved"]]);

    // The vault is not one of the settings, so the person has to name it.
    const item = now.toDecide.find((/** @type {any} */ one) => one.vault === "second");
    const { stdout } = await env.project("decision", "review", "report");
    assert.match(stdout, /--vault second/);
    await env.json("confirm", item.id, "--vault", "second");
    assert.equal((await env.json("report")).task.unanswered, 1);
  });

  it("does not skip a label of a vault that the last report was not about", async (t) => {
    const env = setup(t, { review: { labelParts: undefined } });
    env.pair();
    for (const name of ["one", "two"]) env.answers(name, [part]);
    await env.json("run");
    await env.json("run", "--vault", "second", "--report");
    assert.deepEqual((await env.json("report", "list")).reports, []);
    await env.json("run", "--report-day", "sunday");
    assert.deepEqual(brief((await env.json("report")).changed), [[OLD, "labelled"]]);
  });

  it("keeps what waits in a vault that the settings no longer name", async (t) => {
    const env = setup(t, { review: { vaults: ["main", "second"] } });
    env.pair();
    env.decision("shop/till", { title: "Which till?", date: "2026-01-05", words: "Use the red till", vault: "second" });
    for (const name of ["one", "two"]) env.answers(name, [replaced]);
    const { report: first } = await env.json("run", "--report");
    env.configure({ vaults: ["second"] });
    env.decision("shop/new", { title: "A new till", date: "2026-01-20", words: "The blue till only", vault: "second" });
    const till = { ...replaced, title: "Which till?", old_quote: "Use the red till", new_quote: "The blue till" };
    for (const name of ["one", "two"]) env.answers(name, [till]);
    await env.json("run", "--report");
    const now = await env.json("report");
    assert.deepEqual(brief(now.toDecide).sort(), [
      [OLD, "open"],
      ["Which till?", "open"],
    ]);
    assert.deepEqual(brief((await env.json("report", first)).toDecide), [[OLD, "moved"]]);
  });

  it("offers for a left-out pair only what is possible", async (t) => {
    const { report } = await week(t);
    const [item] = report.leftOut;
    assert.deepEqual(item.actions, ["change", "decline"]);
    assert.deepEqual(
      item.editable.map((/** @type {any} */ { field, value }) => [field, value]),
      [
        ["as", "part"],
        ["falls", ""],
      ],
    );
  });

  it("closes a left-out pair once no look holds it any more", async (t) => {
    const { env, report } = await week(t);
    const [item] = report.leftOut;
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: `${NEW_WORDS}. Delete logs after a week`,
      front: `amends: ["${recordId(9)}"]\n`,
    });
    const [now] = (await env.json("report")).leftOut;
    assert.deepEqual([now.status, now.actions], ["outdated", []]);
    assert.equal((await refused(env, "decline", item.id)).status, 1);

    for (const name of ["one", "two"]) env.answers(name, [replaced, logs]);
    await env.json("run");
    const [again] = (await env.json("report")).leftOut;
    assert.equal(again.status, "outdated");
    assert.match(again.now, /^chg-/);
    await env.json("decline", again.now);
    assert.equal((await env.json("report")).leftOut[0].status, "declined");
  });

  it("keeps in a past report how often the findings were right then", async (t) => {
    const { env, id, report } = await week(t);
    await env.json("decline", report.leftOut[0].id);
    await nextWeek(env);
    const before = (await env.json("report", id)).summary.kinds;
    assert.equal(before.length, 1);
    for (const { id: one } of (await env.json("report")).toDecide) await env.json("confirm", one);
    assert.deepEqual((await env.json("report", id)).summary.kinds, before);
    assert.equal((await env.json("report")).summary.kinds.length, 2);
  });

  it("counts a pair on which the makers differ apart from those on which they agree", async (t) => {
    const env = setup(t);
    env.pair();
    env.answers("one", [part]);
    env.answers("two", [replaced]);
    await env.json("run", "--report");
    await env.json("confirm", (await env.json("report")).toDecide[0].id);
    const [kind] = (await env.json("report")).summary.kinds;
    assert.deepEqual([kind.verdict, kind.agreement, kind.judged, kind.right], ["part", "differ", 1, 1]);
    const { stdout } = await env.project("decision", "review", "report");
    assert.match(stdout, /Judged so far, changed in part but the makers differ/);
  });

  it("makes none with --dry-run, and keeps the report day, although there is something new", async (t) => {
    const env = setup(t);
    env.pair();
    for (const name of ["one", "two"]) env.answers(name, [replaced]);
    for (const way of [["--report"], ["--report-day", "sunday"]]) {
      const run = await env.json("run", "--dry-run", ...way);
      assert.equal(run.left, 1);
      assert.equal("report" in run, false);
      assert.equal(existsSync(join(env.stateDir, "decision-reports")), false);
    }
    assert.equal(typeof (await env.json("run", "--report-day", "sunday")).report, "string");
  });

  it("writes nothing into a vault, and loses no answer with the state folder", async (t) => {
    const { env, report } = await week(t);
    await env.json("confirm", report.toDecide[0].id);
    const file = join(env.root, "main", "decision-changes.jsonl");
    const before = readFileSync(file, "utf8");
    assert.equal(existsSync(join(env.root, "main", "decision-reports")), false);
    assert.equal(readdirSync(join(env.stateDir, "decision-reports")).length, 1);
    rmSync(join(env.stateDir, "decision-reports"), { recursive: true });
    await env.json("report", "list");
    assert.equal(readFileSync(file, "utf8"), before);
  });
});
