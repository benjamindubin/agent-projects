// What the person said about a proposal: confirmed, declined or taken back. The mark stands in one file at the top of the
// vault, and the searches read it.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { textHash } from "../../lib/decision-changes.mjs";
import { newOpId } from "../../lib/io.mjs";
import { readOpIntent, writeOpIntent } from "../../lib/ops.mjs";
import { dispatchRpcOp, identifyCanonicalRequest } from "../../lib/rpc.mjs";
import {
  NEW,
  NEW_WORDS,
  OLD,
  OLD_WORDS,
  part,
  recordId,
  replaced,
  setup,
  snapshot,
} from "../helpers/decision-review.mjs";

/** @typedef {ReturnType<typeof setup>} Env */

/** The usual pair after a look, with the ID of its proposal. @param {import("node:test").TestContext} t @param {object} [answer] @param {Parameters<typeof setup>[1]} [opts] */
async function looked(t, answer = replaced, opts = {}) {
  const env = setup(t, { judges: [["one", "maker-a"]], ...opts });
  env.pair();
  env.answers("one", [answer]);
  await env.json("run");
  const [{ id }] = await env.proposals();
  return { env, id: String(id) };
}

/** @param {Env} env */
const marksPath = (env) => join(env.root, "main", "decision-changes.jsonl");
/** @param {Env} env @returns {any[]} */
const lines = (env) =>
  existsSync(marksPath(env))
    ? readFileSync(marksPath(env), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];

/** @param {Env} env @param {...string} args @returns {Promise<any>} */
async function decision(env, ...args) {
  const { status, stdout, stderr } = await env.project("decision", ...args, "--json");
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
}
/** Finds both decisions of the pair by their words. @param {Env} env @param {...string} args */
const search = (env, ...args) => decision(env, "search", "port", "--keyword", ...args);
/** @param {any[]} list */
const titles = (list) => list.map(({ title }) => title);

/** The usual pair with IDs, in projects that can be moved. @param {Env} env */
function movablePair(env) {
  env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
  env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: NEW_WORDS });
  for (const slug of ["web", "ops"]) {
    writeFileSync(join(env.root, `main/projects/${slug}/PROJECT.md`), `---\nstatus: active\n---\n\n# ${slug}\n`);
  }
}

/** As if the command had stopped before it wrote its line. @param {Env} env @param {string} opId */
function interrupt(env, opId) {
  rmSync(marksPath(env), { force: true });
  const { committedAt: _, ...intent } = /** @type {any} */ (readOpIntent(env.stateDir, opId));
  writeOpIntent(env.stateDir, { ...intent, status: "pending" });
}

/** @type {[string, string, (env: Env) => Promise<{ status: number | null, stderr: string }>][]} */
const moves = [
  ["project rename", "projects/site/decisions/port.md", (env) => env.project("rename", "web", "site")],
  ["project move", "projects/ops/decisions/port.md", (env) => env.project("move", recordId(1), "--to", "ops")],
];

/** Runs a review command that may fail. @param {Env} env @param {...string} args */
async function review(env, ...args) {
  const { status, stdout, stderr } = await env.project("decision", "review", ...args, "--json");
  return { status, stderr, data: stdout ? JSON.parse(stdout) : null };
}

describe("project decision review confirm", () => {
  it("marks the older decision, and changes no decision", async (t) => {
    const { env, id } = await looked(t);
    const before = snapshot(join(env.root, "main"));
    const { results } = await env.json("confirm", id);
    assert.deepEqual([results[0].id, results[0].ok, results[0].status], [id, true, "confirmed"]);

    const [line, ...more] = lines(env);
    assert.equal(more.length, 0);
    assert.deepEqual([line.id, line.action, line.verdict], [id, "confirm", "replaced"]);
    assert.equal(line.older.path, "projects/web/decisions/port.md");
    assert.equal(line.proposal.answers[0].oldQuote, "Use port 8080");
    const after = snapshot(join(env.root, "main"));
    delete after[marksPath(env)];
    assert.deepEqual(after, before);
    assert.deepEqual(await env.proposals(), []);
  });

  it("corrects a proposal to the part that falls", async (t) => {
    const { env, id } = await looked(t);
    const wrong = await review(env, "confirm", id, "--falls", "the port");
    assert.equal(wrong.status, 2);
    assert.match(wrong.stderr, /--as part/);
    await env.json("confirm", id, "--as", "part", "--falls", "the port");
    const [line] = lines(env);
    assert.deepEqual([line.verdict, line.falls, line.proposal.verdict], ["part", "the port", "replaced"]);
  });

  it("needs the words that fall when the proposal has none", async (t) => {
    const env = setup(t, { judges: [] });
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
    env.decision("ops/socket", {
      title: NEW,
      date: "2026-01-12",
      words: NEW_WORDS,
      front: `amends: ["${recordId(1)}"]\n`,
    });
    await env.json("run");
    const [{ id }] = await env.proposals();
    const { status, data } = await review(env, "confirm", id);
    assert.equal(status, 1);
    assert.match(data.results[0].message, /--falls/);
    assert.deepEqual(lines(env), []);
    await env.json("confirm", id, "--as", "part", "--falls", "the port");
    assert.equal(lines(env).length, 1);
  });

  it("refuses a proposal whose decisions have changed, and writes nothing", async (t) => {
    const { env, id } = await looked(t);
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: "Use port 9090" });
    const { status, data } = await review(env, "confirm", id);
    assert.equal(status, 1);
    assert.equal(data.results[0].ok, false);
    assert.ok(data.results[0].message.includes(id));
    assert.deepEqual(lines(env), []);
  });

  it("does the others when one ID is out of date, and names the one that failed", async (t) => {
    const { env, id } = await looked(t);
    const { status, data, stderr } = await review(env, "confirm", "chg-000000000000", id);
    assert.equal(status, 1);
    assert.deepEqual(
      data.results.map((/** @type {any} */ { ok }) => ok),
      [false, true],
    );
    assert.equal(lines(env).length, 1);
    assert.equal(stderr, "");
    const { stdout } = await env.project("decision", "review", "confirm", "chg-000000000000");
    assert.match(stdout, /chg-000000000000/);
  });

  it("writes one line when it is confirmed twice, also after the state folder is lost", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    assert.equal((await env.json("confirm", id)).results[0].status, "unchanged");
    rmSync(join(env.stateDir, "decision-index", "looks"), { recursive: true });
    assert.equal((await env.json("confirm", id)).results[0].status, "unchanged");
    assert.equal(lines(env).length, 1);
  });

  it("gives the first result again for the same operation ID", async (t) => {
    const { env, id } = await looked(t);
    const opId = newOpId();
    const first = await env.json("confirm", id, "--op-id", opId);
    assert.deepEqual(await env.json("confirm", id, "--op-id", opId), first);
    assert.equal(lines(env).length, 1);
    const other = await review(env, "decline", id, "--op-id", opId);
    assert.equal(other.status, 4);
  });

  it("finishes an interrupted confirmation once, and before a later one", async (t) => {
    const { env, id } = await looked(t);
    const opId = newOpId();
    await env.json("confirm", id, "--op-id", opId);
    // As a stop between the plan and the line, and as one between the line and the end.
    for (const written of [false, true]) {
      if (!written) rmSync(marksPath(env));
      const { committedAt: _, ...intent } = /** @type {any} */ (readOpIntent(env.stateDir, opId));
      writeOpIntent(env.stateDir, { ...intent, status: "pending" });
      const { status } = await env.project("recover-ops");
      assert.equal(status, 0);
      assert.equal(lines(env).length, 1);
    }
    interrupt(env, opId);
    await env.json("undo", id);
    assert.deepEqual(
      lines(env).map(({ action }) => action),
      ["confirm", "undo"],
    );
  });

  it("finishes an interrupted confirmation in a vault that was moved as a whole", async (t) => {
    const { env, id } = await looked(t);
    const opId = newOpId();
    await env.json("confirm", id, "--op-id", opId);
    interrupt(env, opId);
    renameSync(join(env.root, "main"), join(env.root, "moved"));
    env.configure({}, { vaults: { main: { root: join(env.root, "moved") } } });
    const { status, stdout } = await env.project("recover-ops");
    assert.equal(status, 0);
    assert.doesNotMatch(stdout, /Nothing was marked/);
    assert.equal(existsSync(join(env.root, "moved/decision-changes.jsonl")), true);
  });

  it("keeps an interrupted confirmation while the vault cannot be reached", async (t) => {
    const { env, id } = await looked(t);
    const opId = newOpId();
    await env.json("confirm", id, "--op-id", opId);
    interrupt(env, opId);
    const [here, away] = [join(env.root, "main"), join(env.root, "away")];
    renameSync(here, away);
    assert.equal((await env.project("recover-ops")).status, 1);
    assert.equal(existsSync(here), false);
    renameSync(away, here);
    assert.equal((await env.project("recover-ops")).status, 0);
    assert.equal(lines(env).length, 1);
  });

  it("marks nothing when the name of the vault stands for one without these decisions, and says so", async (t) => {
    const { env, id } = await looked(t);
    const opId = newOpId();
    await env.json("confirm", id, "--op-id", opId);
    interrupt(env, opId);
    // The other vault has decisions at the same places, with other words.
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: "Use port 9090", vault: "second" });
    env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: NEW_WORDS, vault: "second" });
    env.configure({}, { vaults: { main: { root: join(env.root, "second") } } });
    const { status, stdout } = await env.project("recover-ops");
    assert.equal(status, 0);
    assert.match(stdout, /Nothing was marked/);
    assert.ok(stdout.includes(id));
    assert.equal(existsSync(join(env.root, "second/decision-changes.jsonl")), false);
    const again = await review(env, "confirm", id, "--op-id", opId);
    assert.deepEqual([again.status, again.data.results[0].ok], [1, false]);
    // In its own vault the finding is still open.
    env.configure({});
    assert.equal((await env.proposals())[0].id, id);
    assert.deepEqual(lines(env), []);
  });

  it("does not finish an interrupted second confirmation once the words have changed, and says so", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    await env.json("undo", id);
    const before = readFileSync(marksPath(env), "utf8");
    const opId = newOpId();
    await env.json("confirm", id, "--op-id", opId);
    interrupt(env, opId);
    writeFileSync(marksPath(env), before);
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: "Use port 9090" });
    const { status, stdout } = await env.project("recover-ops");
    assert.equal(status, 0);
    assert.match(stdout, /Nothing was marked/);
    assert.equal(readFileSync(marksPath(env), "utf8"), before);
  });

  it("finishes an interrupted undo also after the words have changed", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    const marked = readFileSync(marksPath(env), "utf8");
    const opId = newOpId();
    await env.json("undo", id, "--op-id", opId);
    interrupt(env, opId);
    writeFileSync(marksPath(env), marked);
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: "Use port 9090" });
    assert.equal((await env.project("recover-ops")).status, 0);
    assert.deepEqual(
      lines(env).map(({ action }) => action),
      ["confirm", "undo"],
    );
  });

  it("works from another computer", async (t) => {
    const { env, id } = await looked(t);
    const request = identifyCanonicalRequest("decision.review_confirm", { ids: [id] });
    const data = await dispatchRpcOp(env.settings, "decision.review_confirm", request);
    assert.equal(data.results[0].ok, true);
    const done = await dispatchRpcOp(env.settings, "decision.review_list", { done: true });
    assert.equal(done.decided[0].id, id);
  });

  it("gives two IDs to proposals that differ only in what falls", async (t) => {
    const first = await looked(t, part);
    const second = await looked(t, { ...part, falls: "the log" });
    assert.notEqual(first.id, second.id);
  });

  it("keeps a line that it cannot read, and says so in a search", async (t) => {
    const { env, id } = await looked(t);
    writeFileSync(marksPath(env), "not a mark\n");
    await env.json("confirm", id);
    assert.match(readFileSync(marksPath(env), "utf8"), /^not a mark\n\{/);
    const found = await search(env);
    assert.equal(found.state, "partial");
    assert.match(found.coverage.scanErrors[0].path, /decision-changes\.jsonl/);
    assert.deepEqual(titles(found.hits), [NEW]);
  });
});

describe("project decision review decline and undo", () => {
  it("does not bring a declined pair back until one of the two changes", async (t) => {
    const { env, id } = await looked(t);
    await env.json("decline", id);
    assert.deepEqual(await env.proposals(), []);
    assert.equal((await search(env)).hits.length, 2);
    await env.json("run");
    assert.deepEqual(await env.proposals(), []);
    env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: `${NEW_WORDS}, from today` });
    await env.json("run");
    assert.equal((await env.proposals()).length, 1);
  });

  it("takes a mark back, and the proposal is open again", async (t) => {
    const { env, id } = await looked(t);
    const before = await search(env);
    await env.json("confirm", id);
    await env.json("undo", id);
    const after = await search(env);
    assert.deepEqual({ ...after, elapsedMs: 0 }, { ...before, elapsedMs: 0 });
    assert.deepEqual(
      (await env.proposals()).map((one) => one.id),
      [id],
    );
    assert.equal((await env.json("undo", id)).results[0].status, "unchanged");
  });

  for (const [name, place, move] of moves)
    it(`opens the finding again after ${name}, and lists it once`, async (t) => {
      const env = setup(t, { judges: [["one", "maker-a"]] });
      movablePair(env);
      env.answers("one", [replaced]);
      await env.json("run");
      const [{ id }] = await env.proposals();
      await env.json("confirm", id);
      const { status, stderr } = await move(env);
      assert.equal(status, 0, stderr);
      await env.json("undo", id);
      const [open, ...more] = await env.proposals();
      assert.deepEqual([open?.id, open?.older.title, open?.verdict, more], [id, OLD, "replaced", []]);
      assert.equal((await env.json("confirm", id)).results[0].status, "confirmed");
      await env.json("undo", id);
      // The next look finds the pair at its new place, and only that finding is listed.
      env.hold({ files: [place, "projects/ops/decisions/socket.md"].map((path) => ({ vault: "main", path })) });
      assert.equal((await env.json("run")).proposed, 1);
      assert.equal((await env.proposals()).length, 1);
    });

  it("opens the finding again without the state folder", async (t) => {
    const { env, id } = await looked(t);
    await env.json("decline", id);
    rmSync(env.stateDir, { recursive: true });
    await env.json("undo", id);
    const open = await env.proposals();
    assert.deepEqual(
      open.map((one) => [one.id, one.older.title, one.answers[0].oldQuote]),
      [[id, OLD, "Use port 8080"]],
    );
  });

  /** @type {[string, { newer?: string, older?: string }, { newer?: string, older?: string }, string[]][]} */
  const corrections = [
    ["the newer decision", { newer: "supersedes" }, { newer: "amends" }, ["part"]],
    ["the older decision", { older: "superseded_by" }, {}, []],
  ];
  for (const [side, before, after, verdicts] of corrections)
    it(`does not bring a finding back once a link in ${side} was corrected`, async (t) => {
      const env = setup(t, { judges: [] });
      const write = (/** @type {{ newer?: string, older?: string }} */ { newer, older }) => {
        const link = (/** @type {string | undefined} */ field, /** @type {number} */ to) =>
          field ? `${field}: ["${recordId(to)}"]\n` : "";
        const [first, second] = [link(older, 2), link(newer, 1)];
        env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1), front: first });
        env.decision("ops/socket", {
          title: NEW,
          date: "2026-01-12",
          words: NEW_WORDS,
          id: recordId(2),
          front: second,
        });
      };
      write(before);
      await env.json("run");
      const [{ id }] = await env.proposals();
      await env.json("confirm", id);
      await env.json("undo", id);
      write(after);
      assert.deepEqual(await env.proposals(), []);
      assert.equal((await review(env, "confirm", id)).status, 1);
      await env.json("run");
      const now = await env.proposals();
      assert.deepEqual(
        now.map(({ verdict }) => verdict),
        verdicts,
      );
      assert.ok(!now.some((one) => one.id === id));
      assert.equal((await review(env, "confirm", id)).status, 1);
      assert.equal((await search(env)).replaced.length, 0);
    });

  it("needs only the file to take a mark back", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    rmSync(join(env.stateDir, "decision-index", "looks"), { recursive: true });
    env.configure(null);
    await env.json("undo", id);
    assert.equal((await search(env)).hits.length, 2);
    assert.equal((await review(env, "undo", "chg-000000000000")).status, 1);
  });

  it("lists what was decided, with the same IDs", async (t) => {
    const { env, id } = await looked(t);
    assert.deepEqual((await env.json("list", "--done")).decided, []);
    await env.json("confirm", id, "--as", "part", "--falls", "the port");
    const [one, ...more] = (await env.json("list", "--done")).decided;
    assert.equal(more.length, 0);
    assert.deepEqual(
      [one.id, one.action, one.verdict, one.falls, one.older.title, one.newer.title],
      [id, "confirm", "part", "the port", OLD, NEW],
    );
    const { stdout } = await env.project("decision", "review", "list", "--done");
    assert.ok(stdout.includes(id));
    await env.json("undo", id);
    assert.deepEqual((await env.json("list", "--done")).decided, []);
  });

  it("lets the last word about a pair count, whichever of the two is called newer", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    const [line] = lines(env);
    appendFileSync(
      marksPath(env),
      `${JSON.stringify({ ...line, id: "chg-111111111111", newer: line.older, older: line.newer })}\n`,
    );
    const found = await search(env);
    assert.deepEqual([titles(found.hits), titles(found.replaced)], [[OLD], [NEW]]);
  });
});

it("hashes the words as the page for package authors says", () => {
  const page = readFileSync(new URL("../../docs/for-package-authors.md", import.meta.url), "utf8");
  const [title, question_text, owner_words] = JSON.parse(/^\["Which port\?".*$/m.exec(page)?.[0] ?? "[]");
  const row = /** @type {any} */ ({ title, question_text, owner_words, owner_note: null });
  assert.ok(page.includes(`\`${textHash(row)}\``));
});

describe("a search with marks", () => {
  it("shows a replaced decision as one line with its successor", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    const found = await search(env);
    assert.deepEqual(titles(found.hits), [NEW]);
    assert.deepEqual(titles(found.replaced), [OLD]);
    assert.deepEqual(titles(found.replaced[0].replacedBy), [NEW]);
    assert.equal(JSON.stringify(found.replaced).includes(OLD_WORDS), false);

    const { stdout } = await env.project("decision", "search", "port", "--keyword");
    const line = stdout.split("\n").filter((text) => text.includes(OLD));
    assert.equal(line.length, 1);
    assert.ok(line[0]?.includes(NEW));
    assert.equal(stdout.includes(OLD_WORDS), false);
  });

  it("brings the successor along when only the replaced one matches", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    for (const form of ["line", "hide"]) {
      env.configure({}, { replacedDecisions: form });
      const found = await decision(env, "search", "8080", "--keyword");
      assert.deepEqual([found.hits, titles(found.replaced), titles(found.relatedNewer)], [[], [OLD], [NEW]], form);
    }
  });

  it("shows a replaced one and its successor when the classifier fails and nothing else has the words", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(500).end();
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", () => done(null)));
    t.after(() => server.close());
    const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
    const classifier = { url: `http://127.0.0.1:${port}`, model: "stand-in" };
    for (const form of ["line", "hide"]) {
      env.configure({}, { passageSearch: undefined, classifier, replacedDecisions: form });
      // Over all vaults, the empty one has answered, so the search counts as done in part.
      for (const [status, ...where] of /** @type {[number, ...string[]][]} */ ([[1, "--vault", "main"], [0]])) {
        const args = ["decision", "search", "8080", "--semantic", ...where];
        const { stdout, ...run } = await env.project(...args, "--json");
        assert.equal(run.status, status);
        const found = JSON.parse(stdout);
        assert.deepEqual([titles(found.replaced), titles(found.relatedNewer)], [[OLD], [NEW]], `${form} ${where}`);
        const shown = await env.project(...args);
        assert.equal(shown.status, status);
        assert.ok(shown.stdout.includes(OLD) && shown.stdout.includes(NEW_WORDS), `${form} ${where}`);
      }
    }
  });

  it("hides replaced ones or shows them in full, as the settings say", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    env.configure({}, { replacedDecisions: "hide" });
    const hidden = await search(env);
    assert.deepEqual([titles(hidden.hits), hidden.replaced, hidden.replacedLeftOut], [[NEW], [], 1]);
    const { stdout } = await env.project("decision", "search", "port", "--keyword");
    assert.match(stdout, /replacedDecisions/);
    env.configure({}, { replacedDecisions: "full" });
    const full = await search(env);
    assert.deepEqual([titles(full.hits).sort(), full.replaced], [[NEW, OLD].sort(), []]);
    assert.throws(() => env.configure({}, { replacedDecisions: "never" }), /replacedDecisions must be/);
  });

  it("keeps a decision that changed in part in full, and says what falls", async (t) => {
    const { env, id } = await looked(t, part);
    await env.json("confirm", id);
    const found = await decision(env, "search", "8080", "--keyword");
    const [hit] = found.hits;
    assert.deepEqual([hit.title, hit.changes[0].verdict, hit.changes[0].falls], [OLD, "part", "the port"]);
    assert.deepEqual(titles(found.relatedNewer), [NEW]);
    const { stdout } = await env.project("decision", "search", "8080", "--keyword");
    assert.match(stdout, /the port/);
    assert.ok(stdout.includes(OLD_WORDS));
  });

  it("finds a replaced decision by its ID, in the list and with show, and labels it", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    env.decision("web/port", { title: OLD, date: "2026-01-02", words: OLD_WORDS, id: recordId(1) });
    env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: NEW_WORDS, id: recordId(2) });
    env.answers("one", [replaced]);
    await env.json("run");
    const [{ id }] = await env.proposals();
    await env.json("confirm", id);
    env.configure({}, { replacedDecisions: "hide" });

    const [hit] = (await decision(env, "search", recordId(1))).hits;
    assert.deepEqual([hit.title, hit.replacedBy[0].title], [OLD, NEW]);
    const listed = (await decision(env, "list")).items.find((/** @type {any} */ { title }) => title === OLD);
    assert.equal(listed.replacedBy[0].decisionId, recordId(2));
    assert.equal((await decision(env, "show", recordId(1))).replacedBy[0].decisionId, recordId(2));
    for (const args of [["show", recordId(1)], ["list"]]) {
      const { stdout } = await env.project("decision", ...args);
      const line = stdout.split("\n").find((text) => text.includes("Replaced by"));
      assert.ok(line?.includes(recordId(2)), args[0]);
    }
  });

  it("names both when the successor was replaced too, and only the last one comes along", async (t) => {
    const env = setup(t, { judges: [["one", "maker-a"]] });
    const LAST = "The server is gone";
    env.pair();
    env.decision("ops/gone", { title: LAST, date: "2026-01-20", words: "We switched the server off" });
    env.answers(
      "one",
      [replaced],
      [
        {
          title: NEW,
          verdict: "replaced",
          old_quote: "only the socket",
          new_quote: "switched the server off",
          why: "",
        },
      ],
    );
    await env.json("run");
    const ids = (await env.proposals()).map(({ id }) => id);
    assert.equal(ids.length, 2);
    await env.json("confirm", ...ids);
    const found = await decision(env, "search", "8080", "--keyword");
    assert.deepEqual(titles(found.replaced[0].replacedBy), [NEW, LAST]);
    assert.deepEqual(titles(found.relatedNewer), [LAST]);
  });

  it("shortens nothing once the words of either side have changed, and says so", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    env.decision("ops/socket", { title: NEW, date: "2026-01-12", words: "No port any more, but two sockets" });
    const found = await search(env);
    assert.equal(found.hits.length, 2);
    const old = found.hits.find((/** @type {any} */ { title }) => title === OLD);
    assert.deepEqual([old.changes[0].state, old.replacedBy], ["words-changed", []]);
    const { stdout } = await env.project("decision", "search", "port", "--keyword");
    assert.match(stdout, /before the words/);
  });

  it("says nothing about a successor that is archived or gone", async (t) => {
    const { env, id } = await looked(t);
    await env.json("confirm", id);
    writeFileSync(join(env.root, "main/projects/ops/PROJECT.md"), "---\nstatus: active\n---\n\n# ops\n");
    assert.equal((await env.project("archive", "ops")).status, 0);
    const found = await search(env);
    assert.deepEqual(titles(found.hits), [OLD]);
    const change = { id, verdict: "replaced", falls: "", state: "not-available", confirmed: true, by: null };
    assert.deepEqual(found.hits[0].changes, [change]);
    const { stdout } = await env.project("decision", "search", "port", "--keyword");
    assert.match(stdout, /not available here/);
    assert.equal(stdout.includes(NEW), false);
    // Whoever asks for the archive as well sees it.
    assert.deepEqual(titles((await search(env, "--archived")).replaced), [OLD]);
  });

  it("answers over all vaults as it does for one", async (t) => {
    const { env, id } = await looked(t);
    env.decision("home/door", {
      title: "Which port has the door?",
      date: "2026-01-05",
      words: "None",
      vault: "second",
    });
    await env.json("confirm", id);
    const found = await search(env);
    assert.deepEqual(titles(found.hits).sort(), [NEW, "Which port has the door?"].sort());
    assert.deepEqual([titles(found.replaced), found.relatedNewer], [[OLD], []]);
  });
});

describe("a mark after its decisions moved", () => {
  for (const [name, , move] of moves)
    it(`still fits after ${name}`, async (t) => {
      const env = setup(t, { judges: [["one", "maker-a"]] });
      movablePair(env);
      env.answers("one", [replaced]);
      await env.json("run");
      const [{ id }] = await env.proposals();
      const opId = newOpId();
      await env.json("confirm", id, "--op-id", opId);
      // A confirmation that was interrupted before the move has to end up at the new place too.
      interrupt(env, opId);
      const { status, stderr } = await move(env);
      assert.equal(status, 0, stderr);
      const found = await search(env);
      assert.deepEqual([titles(found.hits), titles(found.replaced)], [[NEW], [OLD]]);
      assert.equal(existsSync(join(env.root, "main", lines(env)[0].older.path)), true);
    });

  it("still fits after the older one's project is archived", async (t) => {
    const { env, id } = await looked(t);
    const opId = newOpId();
    await env.json("confirm", id, "--op-id", opId);
    interrupt(env, opId);
    writeFileSync(join(env.root, "main/projects/web/PROJECT.md"), "---\nstatus: active\n---\n\n# web\n");
    assert.equal((await env.project("archive", "web")).status, 0);
    assert.deepEqual(titles((await search(env, "--archived")).replaced), [OLD]);
  });
});
