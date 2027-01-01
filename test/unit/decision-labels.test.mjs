// What the look marks by itself: a change in part on which two makers agree. Everything else waits for the person, and the
// person's answer always wins.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { NEW, NEW_WORDS, OLD, OLD_WORDS, part, replaced, setup, snapshot } from "../helpers/decision-review.mjs";

/** @typedef {ReturnType<typeof setup>} Env */

/** The usual pair after a look with the settings as shipped. @param {import("node:test").TestContext} t @param {object[]} [one] @param {object[]} [two] @param {Record<string, unknown>} [review] */
async function looked(t, one = [part], two = one, review = {}) {
  const env = setup(t, { review: { labelParts: undefined, ...review } });
  env.pair();
  env.answers("one", one);
  env.answers("two", two);
  return { env, run: await env.json("run") };
}

/** @param {Env} env @returns {any[]} */
const lines = (env) => {
  const path = join(env.root, "main", "decision-changes.jsonl");
  const text = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  return text ? text.split("\n").map((line) => JSON.parse(line)) : [];
};
/** The older decision as a search shows it. @param {Env} env */
async function older(env) {
  const { stdout } = await env.project("decision", "search", "port", "--keyword", "--json");
  return JSON.parse(stdout).hits.find((/** @type {any} */ { title }) => title === OLD);
}

describe("a label by the look", () => {
  it("marks a change in part on which two makers agree, and shows the decision in full", async (t) => {
    const { env, run } = await looked(t);
    assert.equal(run.labelled, 1);
    const [line, ...more] = lines(env);
    assert.equal(more.length, 0);
    assert.deepEqual([line.action, line.verdict, line.falls, line.by], ["confirm", "part", "the port", "job"]);
    assert.deepEqual(await env.proposals(), []);

    const { changes, replacedBy } = await older(env);
    assert.deepEqual([changes[0].falls, changes[0].confirmed, replacedBy], ["the port", false, []]);
    const { stdout } = await env.project("decision", "search", "port", "--keyword");
    assert.match(stdout, /Changed in part by .*No longer valid: the port.*not confirmed/i);
  });

  it("leaves to the person what two makers call replaced, and what only one of them finds", async (t) => {
    for (const [one, two] of [
      [[replaced], [replaced]],
      [[part], []],
    ]) {
      const { env, run } = await looked(t, one, two, { propose: "all" });
      assert.equal(run.labelled, 0);
      assert.deepEqual(lines(env), []);
      assert.equal((await env.proposals()).length, 1);
    }
  });

  it("leaves a pair to the person when one maker says part and the other replaced", async (t) => {
    for (const [one, two] of [
      [[part], [replaced]],
      [[replaced], [part]],
    ]) {
      const { env, run } = await looked(t, one, two);
      assert.equal(run.labelled, 0);
      assert.deepEqual(lines(env), []);
      const [{ verdict, agreement }] = await env.proposals();
      assert.deepEqual([verdict, agreement], ["part", "agreed"]);
    }
  });

  it("leaves a pair to the person when two makers say part and a third one replaced", async (t) => {
    const judges = /** @type {[string, string][]} */ (["one", "two", "three"].map((name) => [name, `maker-${name}`]));
    const env = setup(t, { review: { labelParts: undefined }, judges });
    env.pair();
    for (const name of ["one", "two"]) env.answers(name, [part]);
    env.answers("three", [replaced]);
    assert.equal((await env.json("run")).labelled, 0);
    assert.deepEqual(lines(env), []);
    assert.equal((await env.proposals()).length, 1);
  });

  it("labels only the newer decisions that the run is about, also those of earlier runs", async (t) => {
    const { env } = await looked(t, [part], [part], { labelParts: false });
    env.configure({ labelParts: undefined });
    for (const outside of [
      ["--project", "web"],
      ["--since", "2026-01-13"],
    ]) {
      assert.equal((await env.json("run", ...outside)).labelled, 0);
    }
    assert.deepEqual(lines(env), []);
    assert.equal((await env.json("run", "--project", "ops")).labelled, 1);
  });

  it("writes nothing again for two decisions of one day, and leaves it to the person when each changed the other", async (t) => {
    for (const both of [false, true]) {
      const env = setup(t, { review: { labelParts: undefined } });
      env.decision("web/port", { title: OLD, date: "2026-01-12", words: OLD_WORDS });
      env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: NEW_WORDS });
      const back = {
        ...part,
        title: NEW,
        old_quote: "No port any more",
        new_quote: "Use port 8080",
        falls: "the socket",
      };
      env.answers("one", both ? [back] : [], [part]);
      // The second program is asked only about what the first one found.
      env.answers("two", ...(both ? [[back]] : []), [part]);
      await env.json("run");
      assert.equal(env.asked("one").length, 2);
      const before = lines(env);
      assert.equal(before.length, both ? 0 : 1);
      assert.equal((await env.proposals()).length, both ? 2 : 0);
      assert.equal((await env.json("run")).labelled, 0);
      assert.deepEqual(lines(env), before);
    }
  });

  it("leaves everything to the person when the settings say so", async (t) => {
    const { env } = await looked(t, [part], [part], { labelParts: false });
    assert.deepEqual(lines(env), []);
    assert.equal((await env.proposals()).length, 1);
  });

  it("becomes the person's when they confirm it", async (t) => {
    const { env } = await looked(t);
    const [{ id }] = lines(env);
    assert.equal((await env.json("confirm", id)).results[0].status, "confirmed");
    assert.equal((await older(env)).changes[0].confirmed, true);
    assert.equal((await env.json("confirm", id)).results[0].status, "unchanged");
    await env.json("run");
    assert.deepEqual(
      lines(env).map(({ by }) => by),
      ["job", "person"],
    );
  });

  for (const answer of ["decline", "undo"]) {
    it(`does not come back after ${answer}, until the words of one side change`, async (t) => {
      const { env } = await looked(t);
      const [{ id }] = lines(env);
      await env.json(answer, id);
      await env.json("run");
      assert.deepEqual((await older(env)).changes, []);
      assert.equal(lines(env).length, 2);
      assert.equal((await env.proposals()).length, answer === "undo" ? 1 : 0);

      env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: `${NEW_WORDS}, from Monday` });
      assert.equal((await env.json("run")).labelled, 1);
      assert.equal((await older(env)).changes[0].confirmed, false);
    });
  }

  it("is set by the next run when one stopped before it, and only once", async (t) => {
    const { env } = await looked(t, [part], [part], { labelParts: false });
    env.configure({ labelParts: undefined });
    assert.equal((await env.json("run")).labelled, 1);
    assert.equal((await env.json("run")).labelled, 0);
    assert.equal(lines(env).length, 1);
    assert.equal(env.asked("one").length, 1);
  });

  it("is set for what was finished when a model program fails later", async (t) => {
    const env = setup(t, { review: { labelParts: undefined } });
    env.pair();
    env.decision("ops/later", { title: "Something else", date: "2026-01-13", words: "Keep the logs" });
    env.answers("one", [part], { exit: 1 });
    env.answers("two", [part]);
    const { status } = await env.project("decision", "review", "run");
    assert.equal(status, 1);
    assert.equal(lines(env).length, 1);
  });

  it("sets none in a dry run", async (t) => {
    const { env } = await looked(t, [part], [part], { labelParts: false });
    env.configure({ labelParts: undefined });
    const before = snapshot(join(env.root, "main"));
    await env.json("run", "--dry-run");
    assert.deepEqual(snapshot(join(env.root, "main")), before);
  });

  it("stands in the list of what was decided, as not confirmed", async (t) => {
    const { env } = await looked(t);
    const { decided } = await env.json("list", "--done");
    assert.deepEqual([decided[0].action, decided[0].by], ["confirm", "job"]);
    const { stdout } = await env.project("decision", "review", "list", "--done");
    assert.match(stdout, /not confirmed/);
  });
});

describe("a reason with an answer", () => {
  for (const answer of ["confirm", "decline"]) {
    it(`is kept with ${answer}, and listed`, async (t) => {
      const { env } = await looked(t);
      const [{ id }] = lines(env);
      await env.json(answer, id, "--reason", "Only the port moved");
      const line = lines(env).at(-1);
      assert.deepEqual([line.by, line.reason], ["person", "Only the port moved"]);
      assert.equal((await env.json("list", "--done")).decided[0].reason, "Only the port moved");
      const { stdout } = await env.project("decision", "review", "list", "--done");
      assert.match(stdout, /Only the port moved/);
    });
  }

  it("is kept in the file with undo, and the list of what was decided no longer has the finding", async (t) => {
    const { env } = await looked(t);
    const [{ id }] = lines(env);
    await env.json("undo", id, "--reason", "Only the port moved");
    const line = lines(env).at(-1);
    assert.deepEqual([line.by, line.reason], ["person", "Only the port moved"]);
    assert.deepEqual((await env.json("list", "--done")).decided, []);
  });

  it("can be added later, and an answer without one keeps it", async (t) => {
    const { env } = await looked(t);
    const [{ id }] = lines(env);
    await env.json("confirm", id);
    assert.equal((await env.json("confirm", id, "--reason", "It is true")).results[0].status, "confirmed");
    for (const without of [[], ["--reason", " "]]) {
      assert.equal((await env.json("confirm", id, ...without)).results[0].status, "unchanged");
    }
    assert.equal(lines(env).at(-1).reason, "It is true");
  });

  it("counts as none when it is blank", async (t) => {
    const { env } = await looked(t);
    const [{ id }] = lines(env);
    assert.equal((await env.json("decline", id, "--reason", "  ")).results[0].status, "declined");
    assert.equal("reason" in lines(env).at(-1), false);
  });
});
