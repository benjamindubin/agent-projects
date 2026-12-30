import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  decisionText,
  fileDecision,
  fileRun,
  makeMoveEnv,
  seal,
  snapshot,
  sshClientEnv,
} from "../helpers/move-fixtures.mjs";

const OP_ID = "3f1c2b6a-5d4e-4f3a-8b2c-1d0e9f8a7b6c";
const DEC_ID = "dec-abcdefabcdef";

/** Puts one item of every kind in `sample-project`, with links to and from it. @param {Awaited<ReturnType<typeof makeMoveEnv>>} env */
async function putEveryKind(env) {
  env.put("sample-project/specs/store.md", "# Store\n");
  await env.json([
    "ticket",
    "new",
    "sample-project",
    "--title",
    "Write it",
    "--body",
    "See [store](../../specs/store.md).",
  ]);
  assert.equal((await fileDecision(env, DEC_ID, decisionText(DEC_ID))).code, 0);
  const run = await fileRun(env, "run-1a");
  env.put("sample-project/plans/outline.md", "---\nproject: sample-project\n---\n\n[store](../specs/store.md)\n");
  env.put("sample-project/evidence/check/note.md", "[store](../../specs/store.md)\n");
  env.put(
    "sample-project/handoffs/index.md",
    [
      "[t](../tickets/build/smp-1-write-it.md)",
      `[d](../decisions/2026-02-01-pick-a-format-${DEC_ID}.md)`,
      `[r](../work/${run.name}/result.md)`,
      "[p](../plans/outline.md)",
      "[e](../evidence/check/note.md)",
      "",
    ].join("\n"),
  );
  return {
    ticket: { item: "smp-1", rel: "tickets/build/smp-1-write-it.md" },
    decision: { item: DEC_ID, rel: `decisions/2026-02-01-pick-a-format-${DEC_ID}.md` },
    run: { item: "run-1a", rel: `work/${run.name}` },
    document: { item: env.at("sample-project/plans/outline.md"), rel: "plans/outline.md" },
    evidence: { item: env.at("sample-project/evidence/check"), rel: "evidence/check" },
  };
}

describe("project move refusals", () => {
  it("refuses a sealed project with 3 and an archived one with 1, at either end", async () => {
    const env = await makeMoveEnv();
    await env.json(["ticket", "new", "sample-project", "--title", "Write it"]);
    const plan = env.put("sample-project/plans/outline.md", "# Outline\n");
    await env.json(["new", "sealed-project", "--key", "sea"]);
    await env.json(["ticket", "new", "sealed-project", "--title", "Old work"]);
    env.put("sealed-project/plans/old.md", "# Old\n");
    seal(env, "sealed-project");
    await env.json(["new", "gone-project", "--key", "gon"]);
    await env.json(["ticket", "new", "gone-project", "--title", "Old work"]);
    env.put("gone-project/plans/old.md", "# Old\n");
    await env.json(["archive", "gone-project"]);
    const before = snapshot(env.vault);

    for (const [args, code] of /** @type {Array<[string[], number]>} */ ([
      [["smp-1", "--to", "sealed-project"], 3],
      [[plan, "--to", "sealed-project"], 3],
      [["sea-1", "--to", "other-project"], 3],
      [[env.at("sealed-project/plans/old.md"), "--to", "other-project"], 3],
      [["smp-1", "--to", "gone-project"], 1],
      [["gon-1", "--to", "other-project"], 1],
      [[join(env.vault, "archive/projects/gone-project/plans/old.md"), "--to", "other-project"], 1],
      [["smp-1", "--from", "gone-project", "--to", "other-project"], 1],
    ])) {
      const res = await env.run(["move", ...args]);
      assert.equal(res.code, code, `${args.join(" ")}: ${res.stderr}`);
      assert.match(res.stderr, code === 3 ? /sealed-project is sealed/ : /Project not found: gone-project/);
    }
    assert.deepEqual(snapshot(env.vault), before);
  });

  it("refuses what is not one movable item, a second vault, and a name the new project already has, with 2", async () => {
    const env = await makeMoveEnv();
    const plan = env.put("sample-project/plans/outline.md", "# Outline\n");
    env.put("other-project/plans/outline.md", "# Another outline\n");
    env.put("sample-project/evidence/check/deep.md", "x\n");
    env.put("sample-project/AGENTS.md", "x\n");
    env.put("sample-project/artifacts/site/index.html", "x\n");
    await env.json(["ticket", "new", "sample-project", "--title", "Write it"]);
    await env.json(["new", "second-project", "--vault", "second"]);
    const outside = join(env.root, "outside.md");
    writeFileSync(outside, "x\n");
    symlinkSync(outside, env.at("sample-project/plans/link.md"));
    const before = snapshot(join(env.vault, "projects", "other-project"));

    for (const [item, pattern] of /** @type {Array<[string, RegExp]>} */ ([
      [env.at("sample-project/PROJECT.md"), /not a document/],
      [env.at("sample-project/AGENTS.md"), /not a document/],
      [env.at("sample-project/plans"), /not a document/],
      [env.at("sample-project/evidence"), /not a document/],
      [env.at("sample-project/evidence/check/deep.md"), /not a document/],
      [env.at("sample-project/artifacts/site"), /not a document/],
      [env.at("sample-project/plans/link.md"), /not a document/],
      [env.at("sample-project/tickets/build/smp-1-write-it.md"), /pass its ID/],
      [env.at("sample-project"), /not a document/],
      [outside, /not inside a project/],
      [plan, /already has this item/],
    ])) {
      const res = await env.run(["move", item, "--to", "other-project"]);
      assert.equal(res.code, 2, `${item}: ${res.stderr}`);
      assert.match(res.stderr, pattern);
    }
    assert.equal((await env.run(["move", plan, "--to", "sample-project"])).code, 2);
    assert.equal((await env.run(["move", plan, "--to", "second-project"])).code, 2);
    assert.equal((await env.run(["move", plan, "--from", "other-project", "--to", "sample-project"])).code, 2);
    assert.equal((await env.run(["move", "smp-9", "--to", "other-project"])).code, 1);
    assert.equal((await env.run(["move", env.at("sample-project/plans/none.md"), "--to", "other-project"])).code, 1);
    assert.equal(env.read("sample-project/plans/outline.md"), "# Outline\n");
    assert.deepEqual(snapshot(join(env.vault, "projects", "other-project")), before);
  });

  it("asks for --from when two projects hold the ID", async () => {
    const env = await makeMoveEnv();
    await env.json(["new", "third-project", "--key", "thi"]);
    await fileDecision(env, DEC_ID, decisionText(DEC_ID));
    const rel = `decisions/2026-02-01-pick-a-format-${DEC_ID}.md`;
    env.put(`third-project/${rel}`, decisionText(DEC_ID));
    const res = await env.run(["move", DEC_ID, "--to", "other-project"]);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /Pass --from/);
    const moved = await env.json(["move", DEC_ID, "--from", "third-project", "--to", "other-project"]);
    assert.equal(moved.from, "third-project");
    // The pin names the other copy, so it stays.
    assert.equal(moved.pinUpdated, false);
    const pin = JSON.parse(readFileSync(join(env.stateDir, "pins", "decisions", `${DEC_ID}.json`), "utf8"));
    assert.equal(pin.path, env.at(`sample-project/${rel}`));
  });

  it("takes the path of a run when two producers used one ID in the project", async () => {
    const env = await makeMoveEnv();
    const backlog = join(env.root, "backlog");
    const names = ["first-runner", "second-runner"].map((producer, index) => {
      const name = `2026-03-0${index + 1}t00-00-00z-run-1a`;
      mkdirSync(join(backlog, name), { recursive: true });
      writeFileSync(
        join(backlog, name, "run.json"),
        JSON.stringify({ schema: "delegated-run.v1", id: "run-1a", producer, state: "succeeded" }),
      );
      writeFileSync(join(backlog, name, "result.md"), `# By ${producer}\n`);
      return name;
    });
    await env.json([
      "reconcile-runs",
      "--source-dir",
      backlog,
      "--apply",
      "--project",
      "sample-project",
      "--vault",
      "main",
    ]);
    const [first = "", second = ""] = names.map((name) => env.at(`sample-project/work/${name}`));

    const res = await env.run(["move", "run-1a", "--to", "other-project"]);
    assert.equal(res.code, 2);
    assert.ok(res.stderr.includes(first) && res.stderr.includes(second), res.stderr);
    assert.match(res.stderr, /pass the path of one/);

    const moved = await env.json(["move", second, "--to", "other-project"]);
    assert.equal(moved.kind, "run");
    assert.equal(moved.id, "run-1a");
    assert.equal(existsSync(env.at(`other-project/work/${names[1]}/result.md`)), true);
    assert.equal(existsSync(first), true);
    /** @param {string} project */
    const producers = (project) =>
      env
        .read(`${project}/work/runs-index.jsonl`)
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).producer);
    assert.deepEqual(producers("sample-project"), ["first-runner"]);
    assert.deepEqual(producers("other-project"), ["second-runner"]);

    // The ID is enough again, so a path is refused as before.
    assert.match((await env.run(["move", first, "--to", "other-project"])).stderr, /pass its ID/);
    assert.equal(
      (await env.json(["move", "run-1a", "--from", "sample-project", "--to", "other-project"])).fromPath,
      first,
    );
  });

  it("refuses an item a pending operation holds with 4, and only that item", async () => {
    const env = await makeMoveEnv();
    const items = await putEveryKind(env);
    await env.json(["ticket", "new", "sample-project", "--title", "Second"]);
    const base = { schema: "projects.op.v1", payloadDigest: "0".repeat(64), status: "pending", vault: "main" };
    const createdAt = "2026-03-02T00:00:00Z";
    const file = join(env.stateDir, "ops", `${OP_ID}.json`);
    const at = (/** @type {string} */ rel) => env.at(`sample-project/${rel}`);
    /** @type {Array<[string, Record<string, unknown>]>} */
    const holds = [
      [items.ticket.item, { op: "ticket.claim", projectSlug: "sample-project", targetPath: at(items.ticket.rel) }],
      [items.ticket.item, { op: "project.move", itemKind: "ticket", itemId: "smp-1" }],
      [items.decision.item, { op: "decision.file", decisionId: DEC_ID }],
      [items.run.item, { op: "run.file", id: "run-1a", producer: "sample-runner" }],
      [items.run.item, { op: "run.rebuild_index", targetPath: at("work/runs-index.jsonl") }],
      [items.document.item, { op: "project.archive", slug: "other-project" }],
      [items.evidence.item, { op: "project.move", destPath: env.at("other-project/evidence/check") }],
    ];
    for (const [item, fields] of holds) {
      writeFileSync(file, JSON.stringify({ ...base, opId: OP_ID, createdAt, ...fields }));
      for (const extra of [[], ["--dry-run"]]) {
        const res = await env.run(["move", item, "--to", "other-project", ...extra]);
        assert.equal(res.code, 4, `${JSON.stringify(fields)}: ${res.stdout}${res.stderr}`);
        assert.match(res.stderr, new RegExp(`Pending ${fields.op} ${OP_ID}`));
      }
    }
    // A pending write to another ticket does not hold this one.
    const other = {
      op: "ticket.claim",
      projectSlug: "sample-project",
      targetPath: at("tickets/build/smp-2-second.md"),
    };
    writeFileSync(file, JSON.stringify({ ...base, opId: OP_ID, createdAt, ...other }));
    await env.json(["move", "smp-1", "--to", "other-project"]);
  });

  it("never overwrites another file where the trace goes", async () => {
    const env = await makeMoveEnv();
    const plan = env.put("sample-project/plans/outline.md", "# Outline\n");
    env.put("sample-project/plans/outline.md.moved", "mine\n");
    assert.equal((await env.run(["move", plan, "--to", "other-project"])).code, 4);
    assert.equal(env.read("sample-project/plans/outline.md.moved"), "mine\n");
    assert.equal(existsSync(plan), true);
  });
});

describe("project move operations", () => {
  it("prints the whole plan on a dry run and writes nothing, in the vault or the state folder", async () => {
    const env = await makeMoveEnv();
    const items = await putEveryKind(env);
    const before = snapshot(env.root);
    /** @type {Record<string, any>} */
    const plans = {};
    for (const [kind, { item }] of Object.entries(items)) {
      const args = ["move", item, "--to", "other-project", "--dry-run", "--op-id", OP_ID];
      const text = await env.run(args);
      assert.equal(text.code, 0, text.stderr);
      assert.match(text.stdout, new RegExp(`^Would move ${kind} `));
      plans[kind] = await env.json(args);
      for (const link of plans[kind].updatedLinks) assert.ok(text.stdout.includes(`${link.path}:${link.line}`));
      for (const link of plans[kind].brokenLinks) assert.ok(text.stdout.includes(`${link.path}:${link.line}`));
      assert.ok(text.stdout.includes(plans[kind].tracePath));
    }
    assert.deepEqual(snapshot(env.root), before);
    assert.equal(plans.evidence.brokenLinks.length, 1);
    assert.equal(plans.document.projectFieldUpdated, true);

    // The real move does exactly what the plan said.
    const { dryRun, ...planned } = plans.document;
    const { dryRun: done, ...moved } = await env.json([
      "move",
      items.document.item,
      "--to",
      "other-project",
      "--op-id",
      OP_ID,
    ]);
    assert.deepEqual([dryRun, done], [true, false]);
    assert.deepEqual(moved, planned);
  });

  it("returns the first result for a repeated --op-id and refuses the ID for another request", async () => {
    const env = await makeMoveEnv();
    await env.json(["ticket", "new", "sample-project", "--title", "Write it"]);
    const first = await env.json(["move", "smp-1", "--to", "other-project", "--op-id", OP_ID]);
    const before = snapshot(env.vault);
    assert.deepEqual(await env.json(["move", "smp-1", "--to", "other-project", "--op-id", OP_ID]), first);
    assert.deepEqual(snapshot(env.vault), before);
    assert.equal((await env.run(["move", "smp-1", "--to", "sample-project", "--op-id", OP_ID])).code, 4);
    seal(env, "other-project");
    assert.equal((await env.run(["move", "smp-1", "--to", "other-project", "--op-id", OP_ID])).code, 3);
  });

  it("lets one of two moves of the same item win, and both moves of different items", async () => {
    const env = await makeMoveEnv();
    await env.json(["new", "third-project", "--key", "thi"]);
    await env.json(["ticket", "new", "sample-project", "--title", "Write it"]);
    const a = env.put("sample-project/plans/a.md", "[b](b.md)\n");
    const b = env.put("sample-project/plans/b.md", "[a](a.md)\n");
    const [one, two, three, four] = await Promise.all([
      env.run(["move", "smp-1", "--from", "sample-project", "--to", "other-project"]),
      env.run(["move", "smp-1", "--from", "sample-project", "--to", "third-project"]),
      env.run(["move", a, "--to", "other-project"]),
      env.run(["move", b, "--to", "third-project"]),
    ]);
    assert.deepEqual([one?.code, two?.code].sort(), [0, 1], `${one?.stderr}${two?.stderr}`);
    assert.deepEqual([three?.code, four?.code], [0, 0], `${three?.stderr}${four?.stderr}`);
    assert.equal((await env.json(["ticket", "list"])).length, 1);
    assert.equal(env.read("other-project/plans/a.md"), "[b](../../third-project/plans/b.md)\n");
    assert.equal(env.read("third-project/plans/b.md"), "[a](../../other-project/plans/a.md)\n");
    assert.deepEqual((await env.json(["check"])).errors, []);
  });

  it("runs on the canonical host over ssh, with the same result for the same --op-id", async () => {
    const env = await makeMoveEnv();
    const items = await putEveryKind(env);
    const client = { env: sshClientEnv(env) };
    const before = snapshot(env.vault);
    const planned = await env.json(["move", "smp-1", "--to", "other-project", "--dry-run"], client);
    assert.equal(planned.dryRun, true);
    assert.deepEqual(snapshot(env.vault), before);

    const args = ["move", "smp-1", "--to", "other-project", "--op-id", OP_ID];
    const moved = await env.json(args, client);
    assert.equal(existsSync(env.at("other-project/tickets/build/smp-1-write-it.md")), true);
    assert.deepEqual(await env.json(args, client), moved);
    assert.deepEqual(await env.json(args), moved);
    await env.json(["move", "plans/outline.md", "--from", "sample-project", "--to", "other-project"], client);
    await env.json(["move", items.evidence.item, "--to", "other-project"], client);
    const relative = await env.run(["move", "./plans/outline.md", "--to", "other-project"], client);
    assert.equal(relative.code, 2);
    assert.match(relative.stderr, /--from/);
    seal(env, "other-project");
    assert.equal((await env.run(["move", DEC_ID, "--to", "other-project"], client)).code, 3);
  });
});

/** Kills the process just before or just after its nth rename or unlink, the points where a move becomes durable. */
const CRASH_HOOK = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
let left = Number(process.env.CRASH_AT);
for (const name of ["renameSync", "unlinkSync"]) {
  const real = fs[name];
  fs[name] = (...args) => {
    const result = real(...args);
    left -= 1;
    if (left === 0) process.kill(process.pid, "SIGKILL");
    return result;
  };
}
syncBuiltinESMExports();
`;

describe("project move crash recovery", () => {
  for (const kind of /** @type {const} */ (["ticket", "decision", "run", "document", "evidence"])) {
    it(`finishes a ${kind} move after a crash at every durable step`, async () => {
      const env = await makeMoveEnv();
      const items = await putEveryKind(env);
      const { item, rel } = items[kind];
      const hook = join(env.root, "crash.mjs");
      writeFileSync(hook, CRASH_HOOK);
      const args = ["move", item, "--to", "other-project", "--op-id", OP_ID];
      const saved = join(env.root, "saved");
      mkdirSync(saved);
      for (const dir of ["vault", "state"]) cpSync(join(env.root, dir), join(saved, dir), { recursive: true });
      const restore = () => {
        for (const dir of ["vault", "state"]) {
          rmSync(join(env.root, dir), { recursive: true, force: true });
          cpSync(join(saved, dir), join(env.root, dir), { recursive: true });
        }
      };
      const settled = () => {
        const files = snapshot(env.vault);
        const trace = `projects/sample-project/${rel}.moved`;
        assert.ok(files[trace], "the trace is written");
        // Only the time in the trace differs between attempts.
        files[trace] = JSON.stringify({
          ...JSON.parse(Buffer.from(files[trace], "base64").toString("utf8")),
          moved_at: "",
        });
        const pin = join(env.stateDir, "pins", "decisions", `${DEC_ID}.json`);
        const { updatedAt: _time, ...pinned } = JSON.parse(readFileSync(pin, "utf8"));
        return { files, pinned };
      };

      restore();
      const result = await env.json(args);
      const expected = settled();
      let crashes = 0;
      for (let at = 1; ; at += 1) {
        restore();
        const res = await env.run([...args, "--json"], {
          env: { NODE_OPTIONS: `--import ${hook}`, CRASH_AT: String(at) },
        });
        if (res.code === 0) break;
        assert.equal(res.code, null, `step ${at}: ${res.stderr}`);
        crashes += 1;
        assert.deepEqual((await env.json(["recover-ops"])).failed, [], `step ${at}`);
        // A crash before the intent leaves nothing to recover. The same request then does the whole move.
        assert.deepEqual(await env.json(args), result, `step ${at}`);
        assert.deepEqual(settled(), expected, `step ${at}`);
        const leftover = readdirSync(join(env.stateDir, "ops")).filter((name) => name.endsWith(".payload"));
        assert.deepEqual(leftover, [], `step ${at}`);
      }
      assert.ok(crashes >= 6, `only ${crashes} crash points`);
      assert.deepEqual((await env.json(["check"])).errors, []);
    });
  }

  it("finishes an interrupted move before a ticket is claimed or a decision is filed again", async () => {
    const env = await makeMoveEnv();
    await putEveryKind(env);
    const hook = join(env.root, "crash.mjs");
    writeFileSync(hook, CRASH_HOOK);
    for (const [
      item,
      again,
    ] of /** @type {Array<[string, () => Promise<{ code: number | null, stderr: string }>]>} */ ([
      ["smp-1", () => env.run(["ticket", "claim", "smp-1", "--owner", "sample-agent"])],
      [DEC_ID, () => fileDecision(env, DEC_ID, decisionText(DEC_ID))],
    ])) {
      // By step 3 the item sits in the new project, and its pin, trace and links are still to do.
      const crash = { env: { NODE_OPTIONS: `--import ${hook}`, CRASH_AT: "3" } };
      assert.equal((await env.run(["move", item, "--to", "other-project"], crash)).code, null);
      const res = await again();
      assert.equal(res.code, 0, res.stderr);
    }
    const tickets = await env.json(["ticket", "list"]);
    assert.deepEqual([tickets.length, tickets[0].project, tickets[0].status], [1, "other-project", "in-progress"]);
    assert.equal((await env.json(["decision", "show", DEC_ID])).project, "other-project");
    const check = await env.json(["check"]);
    assert.deepEqual([check.errors, check.warnings], [[], []]);
  });

  it("refuses to finish over an item that changed, and leaves both projects as they are", async () => {
    const env = await makeMoveEnv();
    const plan = env.put("sample-project/plans/outline.md", "---\nproject: sample-project\n---\n");
    const hook = join(env.root, "crash.mjs");
    writeFileSync(hook, CRASH_HOOK);
    const args = ["move", plan, "--to", "other-project", "--op-id", OP_ID];
    await env.json(["recover-ops"]); // Writes the list of finished operations, which is a step of its own.
    // Step 2 saves the intent. The item has not moved yet.
    assert.equal((await env.run(args, { env: { NODE_OPTIONS: `--import ${hook}`, CRASH_AT: "2" } })).code, null);
    writeFileSync(plan, "edited\n");
    const recovered = await env.run(["recover-ops", "--json"]);
    assert.equal(recovered.code, 1);
    assert.equal((await env.run(args)).code, 4);
    assert.equal(readFileSync(plan, "utf8"), "edited\n");
    assert.equal(existsSync(env.at("other-project/plans/outline.md")), false);
  });
});
