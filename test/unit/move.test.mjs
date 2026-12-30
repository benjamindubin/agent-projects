import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { decisionText, fileDecision, fileRun, makeMoveEnv, seal, snapshot } from "../helpers/move-fixtures.mjs";

describe("project move", () => {
  it("moves a ticket with its ID and folder, and sets its project field", async () => {
    const env = await makeMoveEnv();
    await env.json(["ticket", "new", "sample-project", "--title", "Write the import script", "--kind", "research"]);
    const name = "smp-1-write-the-import-script.md";
    const before = env.read(`sample-project/tickets/research/${name}`);

    const res = await env.run(["move", "smp-1", "--to", "other-project", "--json"]);
    assert.equal(res.code, 0, res.stderr);
    const moved = JSON.parse(res.stdout);
    assert.equal(moved.kind, "ticket");
    assert.equal(moved.id, "smp-1");
    assert.equal(moved.path, env.at(`other-project/tickets/research/${name}`));
    assert.equal(existsSync(env.at(`sample-project/tickets/research/${name}`)), false);
    assert.equal(
      env.read(`other-project/tickets/research/${name}`),
      before.replace("project: sample-project", "project: other-project"),
    );

    const listed = await env.json(["ticket", "list"]);
    assert.deepEqual(
      listed.map((/** @type {any} */ t) => [t.id, t.project]),
      [["smp-1", "other-project"]],
    );
    assert.deepEqual(await env.json(["ticket", "list", "sample-project"]), []);
    assert.deepEqual((await env.json(["check"])).errors, []);
  });

  it("moves a document by path, keeps its nested place and its bytes, and sets only its project field", async () => {
    const env = await makeMoveEnv();
    const text = "---\nproject: sample-project # home\nstatus: draft\n---\n\n# Plan\r\n\nBody.\n";
    const path = env.put("sample-project/plans/phase-one/outline.md", text);
    const image = Buffer.from([0xff, 0x00, 0xfe, 0x80]);
    env.put("sample-project/artifacts/chart.png", image);

    const moved = await env.json(["move", path, "--to", "other-project"]);
    assert.equal(moved.kind, "document");
    assert.equal(
      env.read("other-project/plans/phase-one/outline.md"),
      text.replace("project: sample-project", "project: other-project"),
    );
    // A path can also be relative to the --from project, or to the current folder.
    await env.json(["move", "artifacts/chart.png", "--from", "sample-project", "--to", "other-project"]);
    assert.deepEqual(readFileSync(env.at("other-project/artifacts/chart.png")), image);
    await env.json(["move", "./chart.png", "--to", "sample-project"], { cwd: env.at("other-project/artifacts") });
    assert.deepEqual(readFileSync(env.at("sample-project/artifacts/chart.png")), image);
  });

  it("moves an evidence file and an evidence folder without changing a byte", async () => {
    const env = await makeMoveEnv();
    const note = "---\nproject: sample-project\n---\n\nSee [the plan](../../plans/outline.md).\n";
    env.put("sample-project/plans/outline.md", "# Outline\n");
    env.put("sample-project/evidence/Import Check/note.md", note);
    env.put("sample-project/evidence/Import Check/raw/log.txt", "ok\n");
    env.put("sample-project/evidence/timings.csv", "a,b\n");
    const before = snapshot(env.at("sample-project/evidence/Import Check"));

    const folder = await env.json(["move", env.at("sample-project/evidence/Import Check"), "--to", "other-project"]);
    assert.equal(folder.kind, "evidence");
    assert.deepEqual(snapshot(env.at("other-project/evidence/Import Check")), before);
    assert.equal(existsSync(env.at("sample-project/evidence/Import Check")), false);
    await env.json(["move", env.at("sample-project/evidence/timings.csv"), "--to", "other-project"]);
    assert.equal(env.read("other-project/evidence/timings.csv"), "a,b\n");
    const summary = note.replaceAll("../../plans", "../plans");
    await env.json(["move", env.put("sample-project/evidence/summary.md", summary), "--to", "other-project"]);
    assert.equal(env.read("other-project/evidence/summary.md"), summary);
  });

  it("rewrites links to the moved item and the item's own links, and reports the ones it leaves broken", async () => {
    const env = await makeMoveEnv();
    env.put("sample-project/specs/store.md", "# Store\n");
    env.put("sample-project/plans/next.md", "# Next\n");
    const item = env.put(
      "sample-project/plans/outline.md",
      [
        "# Outline",
        "[store](../specs/store.md#layout) [next](<next.md>) [self](outline.md#top)",
        "[there](../../other-project/PROJECT.md) [site](https://example.test/a.md)",
        "`[code](../specs/store.md)`",
        "```",
        "[fenced](../specs/store.md)",
        "```",
        "[ref]: ./next.md",
        "",
      ].join("\n"),
    );
    env.put("sample-project/handoffs/today.md", "Start.\n\nRead [the plan](../plans/outline.md?raw=1#top).\n");
    env.put("other-project/design/choice.md", "[plan]: <../../sample-project/plans/outline.md>\n");
    env.put("sample-project/evidence/proof.md", "Proof\n[plan](../plans/outline.md) `[x](../plans/outline.md)`\n");
    env.put("sample-project/decisions/old.md", "[plan](../plans/outline.md)\n");
    mkdirSync(join(env.vault, "records", "errors"), { recursive: true });
    writeFileSync(
      join(env.vault, "records", "errors", "slow.md"),
      "[p](../../projects/sample-project/plans/outline.md)\n",
    );
    await env.json(["new", "sealed-project"]);
    env.put("sealed-project/plans/history.md", "[plan](../../sample-project/plans/outline.md)\n");
    seal(env, "sealed-project");

    const moved = await env.json(["move", item, "--to", "other-project"]);
    assert.equal(
      env.read("other-project/plans/outline.md"),
      [
        "# Outline",
        "[store](../../sample-project/specs/store.md#layout) [next](<../../sample-project/plans/next.md>) [self](outline.md#top)",
        "[there](../../other-project/PROJECT.md) [site](https://example.test/a.md)",
        "`[code](../specs/store.md)`",
        "```",
        "[fenced](../specs/store.md)",
        "```",
        "[ref]: ../../sample-project/plans/next.md",
        "",
      ].join("\n"),
    );
    assert.equal(
      env.read("sample-project/handoffs/today.md"),
      "Start.\n\nRead [the plan](../../other-project/plans/outline.md?raw=1#top).\n",
    );
    assert.equal(env.read("other-project/design/choice.md"), "[plan]: <../plans/outline.md>\n");
    assert.deepEqual(
      moved.updatedLinks.map((/** @type {any} */ l) => [l.path, l.line, l.to]).sort(),
      [
        [env.at("other-project/design/choice.md"), 1, "../plans/outline.md"],
        [env.at("other-project/plans/outline.md"), 2, "../../sample-project/plans/next.md"],
        [env.at("other-project/plans/outline.md"), 2, "../../sample-project/specs/store.md#layout"],
        [env.at("other-project/plans/outline.md"), 8, "../../sample-project/plans/next.md"],
        [env.at("sample-project/handoffs/today.md"), 3, "../../other-project/plans/outline.md?raw=1#top"],
      ].sort(),
    );
    assert.deepEqual(
      moved.brokenLinks.map((/** @type {any} */ l) => [l.path, l.line, l.target]).sort(),
      [
        [join(env.vault, "records", "errors", "slow.md"), 1, "../../projects/sample-project/plans/outline.md"],
        [env.at("sample-project/decisions/old.md"), 1, "../plans/outline.md"],
        [env.at("sample-project/evidence/proof.md"), 2, "../plans/outline.md"],
        [env.at("sealed-project/plans/history.md"), 1, "../../sample-project/plans/outline.md"],
      ].sort(),
    );
    assert.equal(env.read("sample-project/evidence/proof.md").includes("(../plans/outline.md)"), true);
    assert.deepEqual((await env.json(["check"])).errors, []);
  });

  it("moves an item even when a file it only reads for the report is closed", async () => {
    const env = await makeMoveEnv();
    const plan = env.put("sample-project/plans/outline.md", "# Outline\n");
    chmodSync(env.put("sample-project/evidence/closed.md", "[plan](../plans/outline.md)\n"), 0o000);
    const moved = await env.json(["move", plan, "--to", "other-project"]);
    assert.deepEqual(moved.brokenLinks, []);
  });

  it("moves an evidence folder that holds a closed file and a closed folder, and leaves them out of the report", async () => {
    const env = await makeMoveEnv();
    env.put("sample-project/plans/outline.md", "# Outline\n");
    env.put("sample-project/evidence/check/note.md", "[plan](../../plans/outline.md)\n");
    chmodSync(env.put("sample-project/evidence/check/closed.md", "[plan](../../plans/outline.md)\n"), 0o000);
    env.put("sample-project/evidence/check/shut/inner.md", "[plan](../../../plans/outline.md)\n");
    chmodSync(env.at("sample-project/evidence/check/shut"), 0o000);
    // This one can be listed but not entered.
    env.put("sample-project/evidence/check/listed/inner.md", "[plan](../../../plans/outline.md)\n");
    chmodSync(env.at("sample-project/evidence/check/listed"), 0o444);
    const run = await env.run(["move", env.at("sample-project/evidence/check"), "--to", "other-project", "--json"]);
    const now = run.code === 0 ? "other-project" : "sample-project";
    for (const folder of ["shut", "listed"]) chmodSync(env.at(`${now}/evidence/check/${folder}`), 0o755);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(
      JSON.parse(run.stdout).brokenLinks.map((/** @type {any} */ link) => link.path),
      [env.at("other-project/evidence/check/note.md")],
    );
  });

  it("reports the own links of an evidence entry that the move breaks, by file and line", async () => {
    const env = await makeMoveEnv();
    env.put("sample-project/plans/outline.md", "# Outline\n");
    env.put("sample-project/evidence/check/other.md", "x\n");
    env.put(
      "sample-project/evidence/check/note.md",
      "One\n[plan](../../plans/outline.md) [sibling](other.md) [gone](../../plans/never.md)\n",
    );
    const moved = await env.json(["move", env.at("sample-project/evidence/check"), "--to", "other-project"]);
    assert.deepEqual(moved.updatedLinks, []);
    assert.deepEqual(moved.brokenLinks, [
      { path: env.at("other-project/evidence/check/note.md"), line: 2, target: "../../plans/outline.md" },
    ]);
  });

  it("moves a filed decision byte for byte and points its pin at the new place", async () => {
    const env = await makeMoveEnv();
    const id = "dec-abcdefabcdef";
    const text = decisionText(id, "Which format, per [the plan](../plans/outline.md)?");
    env.put("sample-project/plans/outline.md", "# Outline\n");
    assert.equal((await fileDecision(env, id, text)).code, 0);
    const name = `2026-02-01-pick-a-format-${id}.md`;
    env.put("sample-project/specs/store.md", `[why](../decisions/${name})\n`);

    const moved = await env.json(["move", id, "--to", "other-project"]);
    assert.equal(moved.kind, "decision");
    assert.equal(moved.pinUpdated, true);
    assert.equal(env.read(`other-project/decisions/${name}`), text);
    assert.equal(existsSync(env.at(`sample-project/decisions/${name}`)), false);
    assert.equal(env.read("sample-project/specs/store.md"), `[why](../../other-project/decisions/${name})\n`);
    assert.deepEqual(moved.brokenLinks, [
      { path: env.at(`other-project/decisions/${name}`), line: 13, target: "../plans/outline.md" },
    ]);
    const shown = await env.json(["decision", "show", id]);
    assert.equal(shown.project, "other-project");
    assert.deepEqual(
      (await env.json(["decision", "list"])).items.map((/** @type {any} */ item) => item.project),
      ["other-project"],
    );

    // A later interpretation still names the old project. The pin brings it to the record.
    const next = `${text.trimEnd()}\n\n## Interpretation (agent-written, not the owner's words)\n\nUse plain files.\n`;
    const filed = await fileDecision(env, id, next, "interpret");
    assert.equal(filed.code, 0, filed.stderr);
    assert.equal(env.read(`other-project/decisions/${name}`), next);
    assert.deepEqual((await env.json(["check"])).warnings, []);
  });

  it("moves a filed run with its manifest and index row, and later verification follows it", async () => {
    const env = await makeMoveEnv();
    const { name, folder, backlog } = await fileRun(env, "run-1a");
    await fileRun(env, "run-2b");
    const before = snapshot(env.at(`sample-project/work/${name}`));
    const rows = (/** @type {string} */ slug) =>
      env
        .read(`${slug}/work/runs-index.jsonl`)
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const row = rows("sample-project").find((r) => r.id === "run-1a");

    const moved = await env.json(["move", "run-1a", "--to", "other-project"]);
    assert.equal(moved.kind, "run");
    assert.equal(moved.runIndexUpdated, true);
    assert.deepEqual(snapshot(env.at(`other-project/work/${name}`)), before);
    assert.deepEqual(rows("other-project"), [{ ...row, stored_dir: env.at(`other-project/work/${name}`) }]);
    assert.deepEqual(
      rows("sample-project").map((r) => r.id),
      ["run-2b"],
    );
    const check = await env.json(["check"]);
    assert.deepEqual([check.errors, check.warnings, check.notes], [[], [], []]);
    assert.equal((await env.json(["rebuild-run-index", "sample-project"])).count, 1);

    // The origin still holds the source. Its verified cleanup must find the run at its new place.
    const cleaned = await env.run([
      ...["reconcile-runs", "--source-dir", backlog, "--apply", "--delete-source"],
      ...["--project", "sample-project", "--vault", "main"],
    ]);
    assert.equal(cleaned.code, 0, cleaned.stderr + cleaned.stdout);
    assert.equal(existsSync(folder), false);
    assert.equal(existsSync(env.at(`sample-project/work/${name}`)), false);
  });

  it("names the run folders that a rebuilt index leaves out", async () => {
    const env = await makeMoveEnv();
    const { name } = await fileRun(env, "run-1a");
    writeFileSync(env.at(`sample-project/work/${name}/result.md`), "changed after filing\n");
    const { code, stdout } = await env.run(["rebuild-run-index", "sample-project"]);
    assert.equal(code, 0);
    assert.match(stdout, /\(0 runs\)/);
    assert.match(stdout, new RegExp(`^Skipped ${name}: .*result\\.md`, "m"));
  });

  it("follows a run through several moves and a project rename made within the same second", async () => {
    const env = await makeMoveEnv();
    await env.json(["new", "third-project", "--key", "thi"]);
    const { name, folder, backlog } = await fileRun(env, "run-1a");
    await env.json(["move", "run-1a", "--to", "other-project"]);
    await env.json(["move", "run-1a", "--to", "third-project"]);
    await env.json(["rename", "third-project", "last-project"]);
    // The clock has one-second steps, so give every step the same time and let only the ledger order them.
    const opsDir = join(env.stateDir, "ops");
    for (const file of readdirSync(opsDir)) {
      const record = JSON.parse(readFileSync(join(opsDir, file), "utf8"));
      const time = "2026-03-02T00:00:00Z";
      writeFileSync(join(opsDir, file), JSON.stringify({ ...record, createdAt: time, committedAt: time }));
    }
    // Ledger files list by ID. Reverse order is the worst case: the last step first.
    const steps = readdirSync(opsDir)
      .map((file) => JSON.parse(readFileSync(join(opsDir, file), "utf8")))
      .filter((op) => op.op === "project.move" || op.op === "project.rename");
    const rank = (/** @type {any} */ op) => (op.op === "project.rename" ? 0 : op.result.to === "third-project" ? 1 : 2);
    steps.sort((a, b) => rank(a) - rank(b));
    steps.forEach((op, i) => {
      rmSync(join(opsDir, `${op.opId}.json`));
      const opId = `0000000${i}-0000-4000-8000-000000000000`;
      writeFileSync(join(opsDir, `${opId}.json`), JSON.stringify({ ...op, opId }));
    });

    const cleaned = await env.run([
      ...["reconcile-runs", "--source-dir", backlog, "--apply", "--delete-source"],
      ...["--project", "sample-project", "--vault", "main"],
    ]);
    assert.equal(cleaned.code, 0, cleaned.stderr + cleaned.stdout);
    assert.equal(existsSync(folder), false);
    assert.equal(existsSync(env.at(`last-project/work/${name}`)), true);
  });

  it("leaves a trace that project path and decision show follow, even after renames and later moves", async () => {
    const env = await makeMoveEnv();
    await env.json(["new", "third-project", "--key", "thi"]);
    const id = "dec-abcdefabcdef";
    const name = `2026-02-01-pick-a-format-${id}.md`;
    await fileDecision(env, id, decisionText(id));
    env.put("sample-project/plans/outline.md", "# Outline\n");
    await env.json(["ticket", "new", "sample-project", "--title", "Write it"]);
    await env.json(["move", "smp-1", "--to", "other-project"]);
    await env.json(["move", id, "--to", "other-project"]);
    await env.json(["move", env.at("sample-project/plans/outline.md"), "--to", "other-project"]);

    // A person reads the trace beside where the file was.
    const trace = JSON.parse(env.read("sample-project/tickets/build/smp-1-write-it.md.moved"));
    assert.deepEqual(
      [trace.schema, trace.kind, trace.id, trace.to_project, trace.to_path],
      ["projects.moved.v1", "ticket", "smp-1", "other-project", "tickets/build/smp-1-write-it.md"],
    );

    await env.json(["move", id, "--to", "third-project"]);
    await env.json(["ticket", "close", "smp-1"]);
    await env.json(["rename", "other-project", "new-project"]);

    const old = ["path", "sample-project", "--name"];
    const plan = await env.json([...old, "outline.md", "--class", "plan"]);
    assert.equal(plan.path, env.at("new-project/plans/outline.md"));
    assert.equal(plan.slug, "new-project");
    assert.equal(plan.movedFrom, env.at("sample-project/plans/outline.md"));
    const human = await env.run([...old, "outline.md", "--class", "plan"]);
    assert.equal(human.stdout, `${plan.path}\n`);
    assert.match(human.stderr, /moved/);
    // The ticket has since moved to done/, so only its ID still finds it.
    const ticket = await env.json([...old, "smp-1-write-it.md", "--class", "ticket"]);
    assert.equal(ticket.path, env.at("new-project/tickets/done/smp-1-write-it.md"));
    assert.equal(
      (await env.json([...old, "fresh.md", "--class", "plan"])).path,
      env.at("sample-project/plans/fresh.md"),
    );

    const shown = await env.json(["decision", "show", `file:main:active:sample-project/${name}`]);
    assert.equal(shown.recordKey, `file:main:active:third-project/${name}`);
    assert.equal(shown.movedFrom, `file:main:active:sample-project/${name}`);
    assert.equal((await env.run(["decision", "show", `file:main:active:sample-project/missing.md`])).code, 1);

    // Nothing counts a trace as an item.
    assert.equal((await env.json(["ticket", "list"])).length, 1);
    assert.equal((await env.json(["decision", "list"])).total, 1);
    assert.equal((await env.json(["decision", "search", "format", "--keyword"])).hits.length, 1);
    assert.equal((await env.json(["open", "sample-project"])).decisionCount, 0);
    const check = await env.json(["check"]);
    assert.deepEqual([check.errors, check.warnings, check.notes], [[], [], []]);
  });

  it("drops an item's own outdated trace when it comes back", async () => {
    const env = await makeMoveEnv();
    const path = env.put("sample-project/maps/route.md", "# Route\n");
    await env.json(["move", path, "--to", "other-project"]);
    const back = await env.json(["move", env.at("other-project/maps/route.md"), "--to", "sample-project"]);
    assert.equal(back.removedTracePath, `${path}.moved`);
    assert.equal(existsSync(`${path}.moved`), false);
    assert.equal((await env.json(["path", "other-project", "--class", "map", "--name", "route.md"])).path, path);
    assert.equal((await env.json(["path", "sample-project", "--class", "map", "--name", "route.md"])).path, path);
  });
});
