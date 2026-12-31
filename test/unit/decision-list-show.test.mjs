import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseValidatedInstant } from "../../lib/decision-day.mjs";
import { decisionList, decisionShow } from "../../lib/decision-query.mjs";
import { decisionSearch } from "../../lib/decision-search.mjs";
import { newOpId } from "../../lib/io.mjs";
import { ALLOWED_RPC_OPS, JOURNALED_SINGLE_MUTATIONS, RPC_SCHEMA, runRpcServer } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = join(REPO, "bin");
const makeId = () => `dec-${newOpId().slice(-12)}`;

function makeTmp() {
  return tempDir("projects-dec-cli-test-");
}

/** @param {string} root */
function makeMultiVaultFixture(root) {
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  const sysRoot = join(root, "vault-sys");
  const personalRoot = join(root, "vault-personal");
  const unassignedRoot = join(stateDir, "unassigned");

  mkdirSync(join(sysRoot, "projects", "alpha", "decisions"), { recursive: true });
  mkdirSync(join(sysRoot, "projects", "beta", "decisions"), { recursive: true });
  mkdirSync(join(sysRoot, "archive", "projects", "legacy", "decisions"), { recursive: true });
  mkdirSync(join(personalRoot, "projects", "home", "decisions"), { recursive: true });
  mkdirSync(join(unassignedRoot, "sys", "decisions"), { recursive: true });

  // Write canonical PROJECT.md charters with slug, key, project_id, and aliases
  writeFileSync(
    join(sysRoot, "projects", "alpha", "PROJECT.md"),
    [
      "---",
      'schema: "projects.charter.v1"',
      'project_id: "prj-11111111111111111111111111"',
      'slug: "alpha"',
      'key: "alp"',
      'status: "active"',
      'created: "2026-01-01"',
      "aliases:",
      '  - "alpha-alias"',
      "---",
      "# Alpha",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(sysRoot, "projects", "beta", "PROJECT.md"),
    [
      "---",
      'schema: "projects.charter.v1"',
      'project_id: "prj-22222222222222222222222222"',
      'slug: "beta"',
      'key: "bet"',
      'status: "active"',
      'created: "2026-01-01"',
      "---",
      "# Beta",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(sysRoot, "archive", "projects", "legacy", "PROJECT.md"),
    [
      "---",
      'schema: "projects.charter.v1"',
      'project_id: "prj-33333333333333333333333333"',
      'slug: "legacy"',
      'key: "leg"',
      'status: "archived"',
      'created: "2025-01-01"',
      "---",
      "# Legacy",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(personalRoot, "projects", "home", "PROJECT.md"),
    [
      "---",
      'schema: "projects.charter.v1"',
      'project_id: "prj-44444444444444444444444444"',
      'slug: "home"',
      'key: "hom"',
      'status: "active"',
      'created: "2026-01-01"',
      "---",
      "# Home",
      "",
    ].join("\n"),
  );

  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      unassignedRoot,
      vaults: {
        sys: {
          root: sysRoot,
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
        personal: {
          root: personalRoot,
          kind: "personal",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
    }),
  );

  return {
    cfgPath,
    stateDir,
    sysRoot,
    personalRoot,
    unassignedRoot,
    settings: loadSettings({ configPath: cfgPath, stateDir }),
    env: { ...process.env, PROJECTS_CONFIG: cfgPath, PROJECTS_STATE_DIR: stateDir },
  };
}

/**
 * @param {{
 *   id?: string | null,
 *   date?: string,
 *   answeredAt?: string,
 *   title: string,
 *   answer: string,
 *   work?: string[],
 *   amends?: string[],
 *   bodyExtra?: string,
 * }} opts
 */
function makeDecisionMd(opts) {
  const fm = ["---", 'schema: "pi-decisions.record.v1"'];
  if (opts.id) fm.push(`decision_id: ${JSON.stringify(opts.id)}`);
  if (opts.date) fm.push(`date: ${JSON.stringify(opts.date)}`);
  if (opts.answeredAt) fm.push(`answered_at: ${JSON.stringify(opts.answeredAt)}`);
  if (opts.work && opts.work.length > 0) {
    fm.push("work:");
    for (const w of opts.work) fm.push(`  - ${JSON.stringify(w)}`);
  }
  if (opts.amends && opts.amends.length > 0) {
    fm.push("amends:");
    for (const a of opts.amends) fm.push(`  - ${JSON.stringify(a)}`);
  }
  fm.push("---");
  return [
    ...fm,
    "",
    `# ${opts.title}`,
    "",
    "## Question",
    "",
    `What should we do for ${opts.title}?`,
    "",
    "## Owner's answer (verbatim, captured)",
    "",
    `> ${opts.answer}`,
    "",
    "Note: recorded directly.",
    "",
    "## Interpretation (agent-written, not the owner's words)",
    "",
    opts.bodyExtra ?? "Apply this rule across the module.",
    "",
  ].join("\n");
}

describe("project decision list and show", () => {
  it("lists active vs archived projects, resolves --project by slug/key/projectId/alias, filters date/work/limit, and excludes unassigned & other vaults", async () => {
    const root = makeTmp();
    const { sysRoot, personalRoot, unassignedRoot, settings, env } = makeMultiVaultFixture(root);

    const idA1 = makeId();
    const idB1 = makeId();
    const idArch = makeId();
    const idPersonal = makeId();
    const idUnassigned = makeId();

    writeFileSync(
      join(sysRoot, "projects", "alpha", "decisions", "2026-04-01-first.md"),
      makeDecisionMd({
        id: idA1,
        date: "2026-04-01",
        answeredAt: "2026-04-01T09:00:00Z",
        title: "Alpha baseline",
        answer: "Use SQLite locally.",
        work: ["alp-10"],
      }),
    );
    writeFileSync(
      join(sysRoot, "projects", "beta", "decisions", "2026-04-12-second.md"),
      makeDecisionMd({
        id: idB1,
        date: "2026-04-12",
        answeredAt: "2026-04-12T15:00:00Z",
        title: "Beta update",
        answer: "Amend the alpha baseline.",
        work: ["bet-22"],
        amends: [idA1],
      }),
    );
    writeFileSync(
      join(sysRoot, "archive", "projects", "legacy", "decisions", "2025-11-05-old.md"),
      makeDecisionMd({
        id: idArch,
        date: "2025-11-05",
        answeredAt: "2025-11-05T08:00:00Z",
        title: "Archived rule",
        answer: "Retired approach.",
      }),
    );
    writeFileSync(
      join(personalRoot, "projects", "home", "decisions", "2026-04-15-private.md"),
      makeDecisionMd({
        id: idPersonal,
        date: "2026-04-15",
        answeredAt: "2026-04-15T10:00:00Z",
        title: "Personal vault secret",
        answer: "Never leak into system vault.",
      }),
    );
    writeFileSync(
      join(unassignedRoot, "sys", "decisions", "2026-04-16-unassigned.md"),
      makeDecisionMd({
        id: idUnassigned,
        date: "2026-04-16",
        title: "Unassigned inbox record",
        answer: "Must not appear in decision list.",
      }),
    );

    // Default list: active sys vault only, newest-first, excludes archived, personal, and unassigned
    const res = await decisionList(settings, { vault: "sys" });
    assert.equal(res.state, "complete");
    assert.equal(res.vault, "sys");
    assert.equal(res.archivedIncluded, false);
    assert.deepEqual(
      res.items.map((i) => i.decisionId),
      [idB1, idA1],
    );
    assert.equal(res.items[1]?.amendedBy.length, 1);
    assert.equal(res.items[1]?.amendedBy[0]?.decisionId, idB1);

    // With --archived: includes canonical two-component archive/projects
    const withArch = await decisionList(settings, { vault: "sys", includeArchived: true });
    assert.deepEqual(
      withArch.items.map((i) => i.decisionId),
      [idB1, idA1, idArch],
    );
    assert.equal(withArch.items[2]?.archived, true);
    assert.equal(withArch.items[2]?.recordKey, "file:sys:archived:legacy/2025-11-05-old.md");

    // Resolve --project by alias and key across multiple --project flags via CLI
    const cliMulti = await runCommand(
      join(BIN, "project"),
      ["decision", "list", "--vault", "sys", "--project", "alpha-alias", "--project", "bet", "--json"],
      { env },
    );
    assert.equal(cliMulti.status, 0, cliMulti.stderr);
    const parsedMulti = JSON.parse(cliMulti.stdout);
    assert.deepEqual(parsedMulti.projects, ["alpha", "beta"]);
    assert.equal(parsedMulti.items.length, 2);

    // Resolve --project by project_id + filter --work and --since/--until
    const filtered = await decisionList(settings, {
      vault: "sys",
      projects: ["prj-11111111111111111111111111"],
      since: "2026-04-01",
      until: "2026-04-05",
      work: "ALP-10",
    });
    assert.deepEqual(
      filtered.items.map((i) => i.decisionId),
      [idA1],
    );

    // Cross-vault --project fails exit code 2
    const crossVault = await runCommand(
      join(BIN, "project"),
      ["decision", "list", "--vault", "sys", "--project", "home", "--json"],
      { env },
    );
    assert.equal(crossVault.status, 2);

    // Archived --project without --archived fails exit code 2
    const archNoFlag = await runCommand(
      join(BIN, "project"),
      ["decision", "list", "--vault", "sys", "--project", "legacy", "--json"],
      { env },
    );
    assert.equal(archNoFlag.status, 2);

    // Invalid date / reversed date range / out-of-range limit fail exit code 2
    for (const badArgs of [
      ["decision", "list", "--since", "2026-02-30"],
      ["decision", "list", "--since", "2026-05-01", "--until", "2026-04-01"],
      ["decision", "list", "--limit", "0"],
      ["decision", "list", "--limit", "999"],
    ]) {
      const r = await runCommand(join(BIN, "project"), badArgs, { env });
      assert.equal(r.status, 2, `expected exit 2 for ${badArgs.join(" ")}`);
    }

    // Zero writes occurred inside either vault root
    assert.equal(existsSync(join(sysRoot, "decision-index")), false);
    assert.equal(existsSync(join(personalRoot, "decision-index")), false);
  });

  it("handles show active/archived/ID-less, verified-only duplicate ambiguity, an unverified record against a verified one, partial list stderr warning, and race-safe --raw", async () => {
    const root = makeTmp();
    const { sysRoot, settings, env } = makeMultiVaultFixture(root);

    const dupId = makeId();
    const idBeta = makeId();
    const rawContent = makeDecisionMd({
      id: dupId,
      date: "2026-04-10",
      answeredAt: "2026-04-10T12:00:00Z",
      title: "Duplicate active copy",
      answer: "Active copy words.",
    });
    const activeDupPath = join(sysRoot, "projects", "alpha", "decisions", "2026-04-10-dup.md");
    const archivedDupPath = join(sysRoot, "archive", "projects", "legacy", "decisions", "2026-04-10-dup.md");
    const idlessPath = join(sysRoot, "projects", "alpha", "decisions", "2026-04-02-idless.md");
    const betaPath = join(sysRoot, "projects", "beta", "decisions", "2026-04-11-beta.md");

    writeFileSync(activeDupPath, rawContent);
    writeFileSync(
      archivedDupPath,
      makeDecisionMd({
        id: dupId,
        date: "2026-04-10",
        answeredAt: "2026-04-10T11:00:00Z",
        title: "Duplicate archived copy",
        answer: "Archived copy words.",
      }),
    );
    writeFileSync(
      idlessPath,
      makeDecisionMd({
        id: null,
        date: "2026-04-02",
        title: "No decision id record",
        answer: "Identified by file key only.",
      }),
    );
    writeFileSync(
      betaPath,
      makeDecisionMd({
        id: idBeta,
        date: "2026-04-11",
        answeredAt: "2026-04-11T10:00:00Z",
        title: "Beta isolated record",
        answer: "Beta answer.",
      }),
    );

    // Duplicate verified dec-... ID -> exit 2 (decision_ambiguous) listing both verified file:... keys
    const dupCli = await runCommand(join(BIN, "project"), ["decision", "show", dupId, "--vault", "sys"], { env });
    assert.equal(dupCli.status, 2);
    assert.match(dupCli.stderr, /file:sys:active:alpha\/2026-04-10-dup\.md/);
    assert.match(dupCli.stderr, /file:sys:archived:legacy\/2026-04-10-dup\.md/);

    // Passing exact file:... key resolves cleanly (including archived and ID-less)
    const showArch = await decisionShow(settings, "file:sys:archived:legacy/2026-04-10-dup.md", { vault: "sys" });
    assert.equal(showArch.state, "complete");
    assert.equal(showArch.archived, true);
    assert.equal(showArch.ownerWords, "Archived copy words.");

    const showIdless = await decisionShow(settings, "file:sys:active:alpha/2026-04-02-idless.md", { vault: "sys" });
    assert.equal(showIdless.decisionId, null);
    assert.equal(showIdless.ownerWords, "Identified by file key only.");

    // --raw prints exact verbatim bytes on stdout in text mode, and rawMarkdown in --json mode
    const rawTextCli = await runCommand(
      join(BIN, "project"),
      ["decision", "show", "file:sys:active:alpha/2026-04-10-dup.md", "--vault", "sys", "--raw"],
      { env },
    );
    assert.equal(rawTextCli.status, 0, rawTextCli.stderr);
    assert.equal(rawTextCli.stdout, rawContent);

    const rawJsonCli = await runCommand(
      join(BIN, "project"),
      ["decision", "show", "file:sys:active:alpha/2026-04-10-dup.md", "--vault", "sys", "--raw", "--json"],
      { env },
    );
    assert.equal(rawJsonCli.status, 0, rawJsonCli.stderr);
    assert.equal(JSON.parse(rawJsonCli.stdout).rawMarkdown, rawContent);

    // Non-UTF-8 bytes in a decision file must be emitted byte-for-byte intact in `show --raw` (no U+FFFD replacement)!
    const idBinary = makeId();
    const binaryPrefix = Buffer.from(
      `---\nschema: "pi-decisions.record.v1"\ndecision_id: "${idBinary}"\ndate: "2026-04-19"\n---\n\n# Raw bytes\n\n## Owner's answer (verbatim, captured)\n\n> Exact bytes `,
      "utf8",
    );
    const binaryPayload = Buffer.concat([binaryPrefix, Buffer.from([0xff, 0xfe, 0x0a])]);
    writeFileSync(join(sysRoot, "projects", "alpha", "decisions", "2026-04-19-rawbytes.md"), binaryPayload);
    const rawBytesRun = await runCommand(
      join(BIN, "project"),
      ["decision", "show", idBinary, "--vault", "sys", "--raw"],
      {
        env,
        encoding: "latin1",
      },
    );
    const rawBytesCli = { ...rawBytesRun, stdout: Buffer.from(rawBytesRun.stdout, "latin1") };
    assert.equal(rawBytesCli.status, 0);
    assert.deepEqual(rawBytesCli.stdout, binaryPayload);

    // Cross-vault file:... key rejected with exit 2
    const wrongVaultKey = await runCommand(
      join(BIN, "project"),
      ["decision", "show", "file:personal:active:home/2026-04-15-private.md", "--vault", "sys"],
      { env },
    );
    assert.equal(wrongVaultKey.status, 2);

    // Make legacy/decisions AND beta/decisions unreadable (EACCES) while cached!
    chmodSync(join(sysRoot, "archive", "projects", "legacy", "decisions"), 0o000);
    chmodSync(join(sysRoot, "projects", "beta", "decisions"), 0o000);

    // 1. Unverified duplicate suppression: dupId now has only ONE verified copy -> resolves cleanly (exit 0)
    //    without disclosing the unverified archived copy!
    const dupSuppressed = await decisionShow(settings, dupId, { vault: "sys" });
    assert.equal(dupSuppressed.state, "complete");
    assert.equal(dupSuppressed.recordKey, "file:sys:active:alpha/2026-04-10-dup.md");
    assert.ok(dupSuppressed.coverage.scanErrors.length >= 1);

    // 2. Unverified show lookup (both dec-id and file:... key) -> exit 1 scan_verification_failed!
    await assert.rejects(
      () => decisionShow(settings, idBeta, { vault: "sys" }),
      (/** @type {any} */ err) => err?.code === "scan_verification_failed" && err?.exitCode === 1,
    );
    await assert.rejects(
      () => decisionShow(settings, "file:sys:active:beta/2026-04-11-beta.md", { vault: "sys" }),
      (/** @type {any} */ err) => err?.code === "scan_verification_failed" && err?.exitCode === 1,
    );

    // 3. Partial list exits 0 with state: "partial", stderr warning, and excludes unverified beta!
    const partialListCli = await runCommand(join(BIN, "project"), ["decision", "list", "--vault", "sys", "--json"], {
      env,
    });
    assert.equal(partialListCli.status, 0);
    assert.match(partialListCli.stderr, /Warning: 1 decision path in vault sys could not be verified and was excluded/);
    const partialPayload = JSON.parse(partialListCli.stdout);
    assert.equal(partialPayload.state, "partial");
    assert.equal(
      partialPayload.items.some((/** @type {any} */ i) => i.decisionId === idBeta),
      false,
    );
    assert.ok(partialPayload.coverage.scanErrors.length >= 1);

    // Restore permissions and test --raw refuses symlink replacement race!
    chmodSync(join(sysRoot, "archive", "projects", "legacy", "decisions"), 0o700);
    chmodSync(join(sysRoot, "projects", "beta", "decisions"), 0o700);
    const outsideSecret = join(root, "outside-secret.md");
    writeFileSync(outsideSecret, "TOP SECRET OUTSIDE VAULT\n");
    unlinkSync(betaPath);
    symlinkSync(outsideSecret, betaPath);

    await assert.rejects(
      () => decisionShow(settings, "file:sys:active:beta/2026-04-11-beta.md", { vault: "sys", raw: true }),
      (/** @type {any} */ err) => err?.code === "scan_verification_failed" && err?.exitCode === 1,
    );
  });

  it("executes decision.list and decision.show (including --raw) over project-rpc NDJSON server", async () => {
    assert.equal(ALLOWED_RPC_OPS.has("decision.list"), true);
    assert.equal(ALLOWED_RPC_OPS.has("decision.show"), true);
    assert.equal(JOURNALED_SINGLE_MUTATIONS.has("decision.list"), false);
    assert.equal(JOURNALED_SINGLE_MUTATIONS.has("decision.show"), false);

    const root = makeTmp();
    const { sysRoot, settings } = makeMultiVaultFixture(root);
    const id1 = makeId();
    const md = makeDecisionMd({
      id: id1,
      date: "2026-04-18",
      answeredAt: "2026-04-18T14:00:00Z",
      title: "RPC test decision",
      answer: "Served cleanly over project-rpc.",
    });
    writeFileSync(join(sysRoot, "projects", "alpha", "decisions", "2026-04-18-rpc.md"), md);

    const input = new PassThrough();
    const output = new PassThrough();
    /** @type {string[]} */
    const lines = [];
    output.setEncoding("utf8");
    output.on("data", (chunk) => {
      for (const l of String(chunk).split("\n")) {
        if (l.trim()) lines.push(l);
      }
    });

    const serverDone = runRpcServer(settings, input, output);
    input.write(`${JSON.stringify({ schema: RPC_SCHEMA, op: "decision.list", params: { vault: "sys" } })}\n`);
    input.write(
      `${JSON.stringify({ schema: RPC_SCHEMA, op: "decision.show", params: { vault: "sys", id: id1, raw: true } })}\n`,
    );
    input.end();
    await serverDone;

    assert.equal(lines.length, 2);
    const listResp = JSON.parse(lines[0] ?? "{}");
    const showResp = JSON.parse(lines[1] ?? "{}");
    assert.equal(listResp.ok, true);
    assert.equal(listResp.result.items.length, 1);
    assert.equal(listResp.result.items[0].decisionId, id1);
    assert.equal(showResp.ok, true);
    assert.equal(showResp.result.decisionId, id1);
    assert.equal(showResp.result.rawMarkdown, md);

    // Malformed RPC parameter types must fail with exitCode 2 (never silently broaden or coerce "false" to true)!
    const badInput = new PassThrough();
    const badOutput = new PassThrough();
    /** @type {string[]} */
    const badLines = [];
    badOutput.setEncoding("utf8");
    badOutput.on("data", (chunk) => {
      for (const l of String(chunk).split("\n")) {
        if (l.trim()) badLines.push(l);
      }
    });
    const badDone = runRpcServer(settings, badInput, badOutput);
    const badFrames = [
      { schema: RPC_SCHEMA, op: "decision.list", params: [] },
      { schema: RPC_SCHEMA, op: "decision.list", params: "invalid" },
      { schema: RPC_SCHEMA, op: "decision.list", params: null },
      { schema: RPC_SCHEMA, op: "decision.list", params: { vault: 123 } },
      { schema: RPC_SCHEMA, op: "decision.list", params: { vault: "sys", limit: "" } },
      { schema: RPC_SCHEMA, op: "decision.list", params: { vault: "sys", includeArchived: "true" } },
      { schema: RPC_SCHEMA, op: "decision.list", params: { vault: "sys", since: 20260401 } },
      { schema: RPC_SCHEMA, op: "decision.list", params: { vault: "sys", projects: ["alpha", 42] } },
      { schema: RPC_SCHEMA, op: "decision.show", params: { vault: "sys", id: id1, raw: "false" } },
      { schema: RPC_SCHEMA, op: "decision.show", params: { vault: 99, id: id1 } },
    ];
    for (const f of badFrames) badInput.write(`${JSON.stringify(f)}\n`);
    badInput.end();
    await badDone;

    assert.equal(badLines.length, badFrames.length);
    for (const line of badLines) {
      const resp = JSON.parse(line);
      assert.equal(resp.ok, false);
      assert.equal(resp.exitCode, 2);
      assert.equal(resp.code, "invalid_argument");
    }
  });

  it("enforces verified-first exact-key show with sibling/zone scanErrors, --raw digest verification, confined zone-qualified --project lookup, and instant-based answeredAt ordering", async () => {
    const root = makeTmp();
    const { sysRoot, settings, env } = makeMultiVaultFixture(root);

    // Empty vault text output comes from messages.json
    const emptyCli = await runCommand(join(BIN, "project"), ["decision", "list", "--vault", "sys"], { env });
    assert.equal(emptyCli.status, 0, emptyCli.stderr);
    assert.equal(emptyCli.stdout.trim(), "No decisions found.");

    // Create an archived project reusing slug "alpha" WITHOUT the "alpha-alias" alias!
    mkdirSync(join(sysRoot, "archive", "projects", "alpha", "decisions"), { recursive: true });
    writeFileSync(
      join(sysRoot, "archive", "projects", "alpha", "PROJECT.md"),
      [
        "---",
        'schema: "projects.charter.v1"',
        'project_id: "prj-55555555555555555555555555"',
        'slug: "alpha"',
        'key: "alo"',
        'status: "archived"',
        'created: "2024-01-01"',
        "---",
        "# Archived Alpha",
        "",
      ].join("\n"),
    );

    // Also plant a FIFO PROJECT.md in another project dir to prove --project resolution NEVER hangs!
    mkdirSync(join(sysRoot, "projects", "fifo-proj", "decisions"), { recursive: true });
    execFileSync("mkfifo", [join(sysRoot, "projects", "fifo-proj", "PROJECT.md")]);

    const idEarlier = makeId();
    const idLaterOffset = makeId();
    const idInvalidTs = makeId();
    const idArchAlpha = makeId();

    // 14:00Z is EARLIER than 10:00-05:00 (= 15:00Z), even though "14:00" > "10:00" lexically!
    // Also test arbitrary-precision fractional seconds beyond 9 digits (.0000000002Z > .0000000001Z)!
    writeFileSync(
      join(sysRoot, "projects", "alpha", "decisions", "2026-04-10-earlier.md"),
      makeDecisionMd({
        id: idEarlier,
        date: "2026-04-10",
        answeredAt: "2026-04-10T14:00:00.0000000001Z",
        title: "Earlier UTC decision",
        answer: "First in real time.",
      }),
    );
    writeFileSync(
      join(sysRoot, "projects", "alpha", "decisions", "2026-04-10-later.md"),
      makeDecisionMd({
        id: idLaterOffset,
        date: "2026-04-10",
        answeredAt: "2026-04-10T09:00:00.0000000002-05:00",
        title: "Later offset decision",
        answer: "Second in real time.",
        bodyExtra: `Follows up on ${idEarlier}.`,
      }),
    );
    writeFileSync(
      join(sysRoot, "projects", "alpha", "decisions", "2026-04-10-badts.md"),
      makeDecisionMd({
        id: idInvalidTs,
        date: "2026-04-10",
        answeredAt: "2026-04-10T23:00:00",
        title: "Timezone-less timestamp decision",
        answer: "Must not claim same-day provably newer.",
        bodyExtra: `Mentions ${idEarlier}.`,
      }),
    );
    writeFileSync(
      join(sysRoot, "archive", "projects", "alpha", "decisions", "2024-05-01-old-alpha.md"),
      makeDecisionMd({
        id: idArchAlpha,
        date: "2024-05-01",
        answeredAt: "2024-05-01T10:00:00Z",
        title: "Archived alpha record",
        answer: "Must not match active alpha-alias.",
      }),
    );

    // Zone-qualified alias isolation: --project alpha-alias --archived must NOT include archived alpha!
    const aliasList = await decisionList(settings, {
      vault: "sys",
      projects: ["alpha-alias"],
      includeArchived: true,
    });
    assert.deepEqual(
      aliasList.items.map((i) => i.decisionId),
      [idLaterOffset, idEarlier, idInvalidTs],
    );
    // Validate citedByNewer uses instant comparison (10:00-05:00 = 15:00Z > 14:00Z) and excludes timezone-less timestamp!
    const earlierItem = aliasList.items.find((i) => i.decisionId === idEarlier);
    assert.deepEqual(
      earlierItem?.citedByNewer.map((c) => c.decisionId),
      [idLaterOffset],
    );

    // Sibling leaf failure in alpha MUST NOT block verified exact-key show of another file in alpha!
    const outsideSecret = join(root, "outside-sib.md");
    writeFileSync(outsideSecret, "nope\n");
    symlinkSync(outsideSecret, join(sysRoot, "projects", "alpha", "decisions", "2026-04-10-bad-sibling.md"));

    const verifiedSiblingShow = await decisionShow(settings, "file:sys:active:alpha/2026-04-10-earlier.md", {
      vault: "sys",
    });
    assert.equal(verifiedSiblingShow.state, "complete");
    assert.equal(verifiedSiblingShow.decisionId, idEarlier);
    assert.ok(verifiedSiblingShow.coverage.scanErrors.length >= 1);

    // --raw fails closed if the file mutates on disk between snapshot verification and raw read!
    await assert.rejects(
      () =>
        decisionShow(settings, "file:sys:active:alpha/2026-04-10-earlier.md", {
          vault: "sys",
          raw: true,
          testHooks: {
            onBeforeRawRead: () => {
              writeFileSync(
                join(sysRoot, "projects", "alpha", "decisions", "2026-04-10-earlier.md"),
                makeDecisionMd({
                  id: idEarlier,
                  date: "2026-04-10",
                  answeredAt: "2026-04-10T14:00:00Z",
                  title: "Swapped mid-read",
                  answer: "Different content after snapshot!",
                }),
              );
            },
          },
        }),
      (/** @type {any} */ err) => err?.code === "scan_verification_failed" && err?.exitCode === 1,
    );

    // Linear-time trailing-zero trimming on long fractional timestamps (no quadratic regex backtracking)
    const t0 = Date.now();
    const longInst = parseValidatedInstant(`2026-04-10T14:00:00.${"0".repeat(60000)}1Z`);
    assert.ok(longInst);
    assert.equal(longInst.frac.length, 60001);
    assert.ok(Date.now() - t0 < 500, "long fractional timestamp must parse in linear time");

    // Cold exact-key lookup behind a zone-wide error (chmod 0o000 projects/) must fail with scan_verification_failed (exit 1), NOT decision_not_found!
    chmodSync(join(sysRoot, "projects"), 0o000);
    await assert.rejects(
      () => decisionShow(settings, "file:sys:active:beta/2026-04-10-never-cached.md", { vault: "sys" }),
      (/** @type {any} */ err) => err?.code === "scan_verification_failed" && err?.exitCode === 1,
    );
  });

  it("aligns outgoing amends across show, list, and search for supersedes and superseded_by, and preserves multiple owner-words sections", async () => {
    const root = makeTmp();
    const { settings, sysRoot } = makeMultiVaultFixture(root);

    const idEarlier = makeId();
    const idArchivedTarget = makeId();
    const idLaterWithId = makeId();

    writeFileSync(
      join(sysRoot, "projects", "alpha", "decisions", "2026-04-01-earlier.md"),
      makeDecisionMd({
        id: idEarlier,
        date: "2026-04-01",
        answeredAt: "2026-04-01T10:00:00Z",
        title: "Initial package name",
        answer: "Call the package widget-bench.",
      }),
    );

    writeFileSync(
      join(sysRoot, "archive", "projects", "legacy", "decisions", "2025-10-01-archived.md"),
      makeDecisionMd({
        id: idArchivedTarget,
        date: "2025-10-01",
        answeredAt: "2025-10-01T10:00:00Z",
        title: "Archived baseline",
        answer: "Use the legacy scheduler.",
      }),
    );

    // ID-less record superseding both active idEarlier and archived idArchivedTarget,
    // with two separate owner-words sections.
    const supersedingKey = "file:sys:active:alpha/2026-04-05-consolidate.md";
    const supersedingMd = [
      "---",
      'title: "Consolidate routing and rename package"',
      'date: "2026-04-05"',
      `supersedes: [2026-03-01-old-split.md, ${idEarlier}, ${idArchivedTarget}]`,
      "---",
      "",
      "# Consolidate routing and rename package",
      "",
      "## Owner's words",
      "",
      "> Keep routing in one package.",
      "",
      "## Interpretation, written by the agent",
      "",
      "Moves routing into one package.",
      "",
      "## Package rename update",
      "",
      "### Owner's words",
      "",
      "> Actually change my answer, call it widget-model-bench.",
      "",
      "### Interpretation, written by the agent",
      "",
      "Renames the package to widget-model-bench.",
      "",
    ].join("\n");
    writeFileSync(join(sysRoot, "projects", "alpha", "decisions", "2026-04-05-consolidate.md"), supersedingMd);

    // ID-less older record declaring inverted `superseded_by: [idLaterWithId]`.
    const idlessOlderKey = "file:sys:active:beta/2026-04-02-old-idless.md";
    writeFileSync(
      join(sysRoot, "projects", "beta", "decisions", "2026-04-02-old-idless.md"),
      [
        "---",
        'title: "Legacy idless rule"',
        'date: "2026-04-02"',
        `superseded_by: [${idLaterWithId}]`,
        "---",
        "",
        "# Legacy idless rule",
        "",
        "## Owner's words",
        "",
        "> Keep manual triggers.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(sysRoot, "projects", "beta", "decisions", "2026-04-06-replacement.md"),
      makeDecisionMd({
        id: idLaterWithId,
        date: "2026-04-06",
        answeredAt: "2026-04-06T10:00:00Z",
        title: "Automated trigger replacement",
        answer: "Run triggers automatically.",
      }),
    );

    const shown = await decisionShow(settings, supersedingKey, { vault: "sys" });
    assert.equal(
      shown.ownerWords,
      "Keep routing in one package.\n\nActually change my answer, call it widget-model-bench.",
    );
    assert.deepEqual(shown.amends, [idEarlier, idArchivedTarget]);

    const searchActive = await decisionSearch(settings, "widget-model-bench", {
      vault: "sys",
      semantic: false,
    });
    const searchHitActive = searchActive.hits.find((h) => h.recordKey === supersedingKey);
    assert.ok(searchHitActive, "keyword search must find the second owner-words section");
    assert.ok(
      searchHitActive.matchedSections.includes("owner_words"),
      `expected owner_words in matchedSections, got ${JSON.stringify(searchHitActive.matchedSections)}`,
    );
    assert.deepEqual(searchHitActive.amends, [idEarlier]);

    const searchWithArchived = await decisionSearch(settings, "widget-model-bench", {
      vault: "sys",
      semantic: false,
      includeArchived: true,
    });
    const searchHitArchived = searchWithArchived.hits.find((h) => h.recordKey === supersedingKey);
    assert.deepEqual(searchHitArchived?.amends, shown.amends);

    const listActive = await decisionList(settings, { vault: "sys" });
    const listItemActive = listActive.items.find((i) => i.recordKey === supersedingKey);
    assert.deepEqual(listItemActive?.amends, [idEarlier]);

    const listArchived = await decisionList(settings, { vault: "sys", includeArchived: true });
    const listItemArchived = listArchived.items.find((i) => i.recordKey === supersedingKey);
    assert.deepEqual(listItemArchived?.amends, shown.amends);

    // Earlier decision's amendedBy keeps link-summary object shape pointing to supersedingKey.
    const shownEarlier = await decisionShow(settings, idEarlier, { vault: "sys" });
    assert.deepEqual(
      shownEarlier.amendedBy.map((a) => a.recordKey),
      [supersedingKey],
    );

    // Inverted superseded_by from ID-less older record appears identically in show, list, and search.
    const shownLater = await decisionShow(settings, idLaterWithId, { vault: "sys" });
    assert.deepEqual(shownLater.amends, [idlessOlderKey]);
    const listLater = listActive.items.find((i) => i.decisionId === idLaterWithId);
    assert.deepEqual(listLater?.amends, [idlessOlderKey]);
    const searchLater = await decisionSearch(settings, idLaterWithId, { vault: "sys", semantic: false });
    assert.deepEqual(searchLater.hits[0]?.amends, [idlessOlderKey]);

    // If a superseded target becomes unverified (symlink), show, list, and search all drop it from amends.
    const earlierPath = join(sysRoot, "projects", "alpha", "decisions", "2026-04-01-earlier.md");
    unlinkSync(earlierPath);
    symlinkSync(join(sysRoot, "projects", "beta", "decisions", "2026-04-06-replacement.md"), earlierPath);
    const shownAfterUnverified = await decisionShow(settings, supersedingKey, { vault: "sys" });
    assert.deepEqual(shownAfterUnverified.amends, [idArchivedTarget]);
    const listAfterUnverified = await decisionList(settings, { vault: "sys" });
    assert.deepEqual(listAfterUnverified.items.find((i) => i.recordKey === supersedingKey)?.amends, []);
    const searchAfterUnverified = await decisionSearch(settings, "widget-model-bench", {
      vault: "sys",
      semantic: false,
    });
    assert.deepEqual(searchAfterUnverified.hits.find((h) => h.recordKey === supersedingKey)?.amends, []);
  });

  it("runs real project list and decision commands under a macOS stand-in sandbox policy with an unlistable vault root", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("Darwin sandbox-exec policy check");
      return;
    }

    const root = realpathSync(makeTmp());
    const vaultRoot = join(root, "vault");
    const stateDir = join(root, "state");
    const controlStateDir = join(root, "control-state");
    const workDir = join(root, "work");
    const alphaDir = join(vaultRoot, "projects", "alpha");
    const alphaDec = join(alphaDir, "decisions");
    const unrelatedDir = join(vaultRoot, "unrelated");
    const unrelatedProjDir = join(unrelatedDir, "projects", "secret-proj");
    const unrelatedDec = join(unrelatedProjDir, "decisions");
    mkdirSync(alphaDec, { recursive: true });
    mkdirSync(unrelatedDec, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(controlStateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    writeFileSync(
      join(alphaDir, "PROJECT.md"),
      [
        "---",
        'schema: "projects.charter.v1"',
        'project_id: "prj-55555555555555555555555555"',
        'slug: "alpha"',
        'key: "alp"',
        'status: "active"',
        'created: "2026-04-10"',
        "---",
        "# Alpha",
        "",
      ].join("\n"),
    );

    const decisionId = makeId();
    writeFileSync(
      join(alphaDec, `2026-04-10-traversal-${decisionId}.md`),
      makeDecisionMd({
        id: decisionId,
        date: "2026-04-10",
        answeredAt: "2026-04-10T10:00:00Z",
        title: "Search-only vault root traversal",
        answer: "Traverse a metadata-only vault root without listing it.",
      }),
    );

    writeFileSync(
      join(unrelatedProjDir, "PROJECT.md"),
      [
        "---",
        'schema: "projects.charter.v1"',
        'project_id: "prj-66666666666666666666666666"',
        'slug: "secret-proj"',
        'key: "sec"',
        'status: "active"',
        'created: "2026-04-10"',
        "---",
        "# Secret Project",
        "",
      ].join("\n"),
    );

    const unrelatedDecisionId = makeId();
    writeFileSync(
      join(unrelatedDec, `2026-04-10-unrelated-${unrelatedDecisionId}.md`),
      makeDecisionMd({
        id: unrelatedDecisionId,
        date: "2026-04-10",
        answeredAt: "2026-04-10T11:00:00Z",
        title: "Unrelated vault decision",
        answer: "Must remain inaccessible outside the granted projects subtree.",
      }),
    );
    writeFileSync(join(unrelatedDir, "secret.txt"), "unrelated secret sibling\n");

    const cfgPath = join(root, "settings.json");
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          schema: "projects.settings.v1",
          transport: { mode: "local" },
          vaults: {
            main: {
              root: vaultRoot,
              projectsDir: "projects",
              archiveDir: "archive/projects",
            },
          },
        },
        null,
        2,
      ),
    );

    const unrelatedCfgPath = join(root, "settings-unrelated.json");
    writeFileSync(
      unrelatedCfgPath,
      JSON.stringify(
        {
          schema: "projects.settings.v1",
          transport: { mode: "local" },
          vaults: {
            unrelated: {
              root: unrelatedDir,
              projectsDir: "projects",
              archiveDir: "archive/projects",
            },
          },
        },
        null,
        2,
      ),
    );

    const sbEscape = (/** @type {string} */ p) => p.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    const profilePath = join(root, "standin-vault.sb");
    writeFileSync(
      profilePath,
      [
        "(version 1)",
        "(allow default)",
        `(deny file-read* (subpath "${sbEscape(vaultRoot)}"))`,
        `(allow file-read-metadata (literal "${sbEscape(vaultRoot)}"))`,
        `(allow file-read* (subpath "${sbEscape(join(vaultRoot, "projects"))}"))`,
        "",
      ].join("\n"),
    );

    // 1. Prove the real macOS sandbox policy denies listing the vault root, O_RDONLY on the root,
    //    listdir on an O_SEARCH descriptor, and reading an unrelated sibling under the root.
    const probeScript = [
      "import errno, json, os, sys",
      "v = sys.argv[1]",
      "out = {}",
      "for key, fn in [",
      "  ('listdir_root', lambda: os.listdir(v)),",
      "  ('rdonly_root', lambda: os.close(os.open(v, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW))),",
      "  ('unrelated_file', lambda: open(os.path.join(v, 'unrelated', 'secret.txt'), 'r').read()),",
      "]:",
      "  try:",
      "    fn()",
      "    out[key] = 'ALLOWED'",
      "  except OSError as exc:",
      "    out[key] = errno.errorcode.get(exc.errno, str(exc.errno))",
      "fd = os.open(v, os.O_SEARCH | os.O_DIRECTORY | os.O_NOFOLLOW)",
      "try:",
      "  try:",
      "    os.listdir(fd)",
      "    out['listdir_osearch_fd'] = 'ALLOWED'",
      "  except OSError as exc:",
      "    out['listdir_osearch_fd'] = errno.errorcode.get(exc.errno, str(exc.errno))",
      "  cfd = os.open('projects', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)",
      "  try:",
      "    out['child_entries'] = sorted(os.listdir(cfd))",
      "  finally:",
      "    os.close(cfd)",
      "finally:",
      "  os.close(fd)",
      "print(json.dumps(out))",
    ].join("\n");

    /**
     * Runs a child process asynchronously bound to the test's abort signal, capturing output,
     * propagating spawn/abort errors, and waiting for close so children are reaped on abort/failure.
     * @param {string} file
     * @param {string[]} args
     * @param {string} cwd
     * @returns {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
     */
    const runAsync = (file, args, cwd) =>
      new Promise((resolveRun, rejectRun) => {
        if (t.signal.aborted) {
          rejectRun(t.signal.reason ?? new Error("test aborted"));
          return;
        }
        const child = spawn(file, args, {
          cwd,
          signal: t.signal,
          stdio: ["ignore", "pipe", "pipe"],
        });
        /** @type {Buffer[]} */
        const stdoutChunks = [];
        /** @type {Buffer[]} */
        const stderrChunks = [];
        child.stdout.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));
        child.stderr.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));
        /** @type {Error | null} */
        let spawnErr = null;
        let settled = false;
        const settleErr = (/** @type {Error} */ err) => {
          if (settled) return;
          settled = true;
          rejectRun(err);
        };
        child.once("error", (err) => {
          spawnErr = err;
          if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
            settleErr(err);
          } else {
            try {
              child.kill("SIGKILL");
            } catch {
              // Child already exited before kill.
            }
          }
        });
        child.once("close", (status, sig) => {
          if (spawnErr) {
            settleErr(spawnErr);
            return;
          }
          if (settled) return;
          settled = true;
          resolveRun({
            status,
            signal: sig,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
          });
        });
      });

    const probe = await runAsync(
      "/usr/bin/sandbox-exec",
      ["-f", profilePath, "python3", "-c", probeScript, vaultRoot],
      workDir,
    );
    assert.equal(probe.status, 0, `sandbox probe failed: ${probe.stderr}`);
    const probeResult = JSON.parse(probe.stdout.trim());
    assert.equal(probeResult.listdir_root, "EPERM");
    assert.equal(probeResult.rdonly_root, "EPERM");
    assert.equal(probeResult.unrelated_file, "EPERM");
    assert.equal(probeResult.listdir_osearch_fd, "EBADF");
    assert.deepEqual(probeResult.child_entries, ["alpha"]);

    /** @param {string[]} args @param {string} [configFile] */
    const runProject = (args, configFile = cfgPath) =>
      runAsync(
        "/usr/bin/sandbox-exec",
        [
          "-f",
          profilePath,
          process.execPath,
          "--disable-warning=ExperimentalWarning",
          join(BIN, "project"),
          "--config",
          configFile,
          "--state-dir",
          stateDir,
          "--json",
          ...args,
        ],
        workDir,
      );

    /** @param {string[]} args @param {string} configFile @param {string} state */
    const runProjectDirect = (args, configFile, state) =>
      runAsync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          join(BIN, "project"),
          "--config",
          configFile,
          "--state-dir",
          state,
          "--json",
          ...args,
        ],
        workDir,
      );

    // 2. Real CLI: project list succeeds on the granted projects child.
    const listRes = await runProject(["list", "--vault", "main"]);
    assert.equal(listRes.status, 0, `project list failed: ${listRes.stderr}`);
    const listedProjects = JSON.parse(listRes.stdout);
    assert.deepEqual(
      listedProjects.map((/** @type {{ slug: string }} */ p) => p.slug),
      ["alpha"],
    );

    // 3. Real CLI: project decision search (unfiltered and --project scoped) succeeds without listing root.
    const searchRes = await runProject(["decision", "search", "--vault", "main", "--keyword", "traversal"]);
    assert.equal(searchRes.status, 0, `decision search failed: ${searchRes.stderr}`);
    const searchOut = JSON.parse(searchRes.stdout);
    assert.equal(searchOut.hits.length, 1);
    assert.equal(searchOut.hits[0]?.decisionId, decisionId);

    const scopedSearchRes = await runProject([
      "decision",
      "search",
      "--vault",
      "main",
      "--project",
      "alpha",
      "--keyword",
      "traversal",
    ]);
    assert.equal(scopedSearchRes.status, 0, `scoped decision search failed: ${scopedSearchRes.stderr}`);
    const scopedOut = JSON.parse(scopedSearchRes.stdout);
    assert.equal(scopedOut.hits.length, 1);
    assert.equal(scopedOut.hits[0]?.decisionId, decisionId);

    // 4. Real CLI: project decision list and show succeed.
    const decListRes = await runProject(["decision", "list", "--vault", "main"]);
    assert.equal(decListRes.status, 0, `decision list failed: ${decListRes.stderr}`);
    const decListOut = JSON.parse(decListRes.stdout);
    assert.equal(decListOut.items.length, 1);
    assert.equal(decListOut.items[0]?.decisionId, decisionId);

    const decShowRes = await runProject(["decision", "show", "--vault", "main", decisionId]);
    assert.equal(decShowRes.status, 0, `decision show failed: ${decShowRes.stderr}`);
    const decShowOut = JSON.parse(decShowRes.stdout);
    assert.equal(decShowOut.decisionId, decisionId);
    assert.equal(decShowOut.ownerWords, "Traverse a metadata-only vault root without listing it.");

    // The other zones exist but are not part of this selection. The same profile still applies.
    mkdirSync(join(vaultRoot, "archive", "projects", "alpha"), { recursive: true });
    mkdirSync(join(vaultRoot, "records"));
    const selectedCfg = join(root, "selected.json");
    writeFileSync(
      selectedCfg,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        vaults: { main: { root: vaultRoot, projectPaths: ["projects/alpha"] } },
        recordsVault: null,
      }),
    );
    const selectedList = await runProject(["list", "--archived"], selectedCfg);
    assert.equal(selectedList.status, 0, selectedList.stderr);
    assert.deepEqual(
      JSON.parse(selectedList.stdout).map((/** @type {{slug: string}} */ p) => p.slug),
      ["alpha"],
    );
    const selectedSearch = await runProject(
      ["decision", "search", "--archived", "--keyword", "traversal"],
      selectedCfg,
    );
    assert.equal(selectedSearch.status, 0, selectedSearch.stderr);
    assert.equal(JSON.parse(selectedSearch.stdout).hits[0]?.decisionId, decisionId);

    // 5. Real CLI: verify the unrelated vault tree works in isolation, then prove project list
    //    and project decision search fail closed with EPERM under the stand-in sandbox policy.
    const controlUnrelatedList = await runProjectDirect(
      ["list", "--vault", "unrelated"],
      unrelatedCfgPath,
      controlStateDir,
    );
    assert.equal(controlUnrelatedList.status, 0, `control project list failed: ${controlUnrelatedList.stderr}`);
    const controlUnrelatedProjects = JSON.parse(controlUnrelatedList.stdout);
    assert.deepEqual(
      controlUnrelatedProjects.map((/** @type {{ slug: string }} */ p) => p.slug),
      ["secret-proj"],
    );

    const controlUnrelatedSearch = await runProjectDirect(
      ["decision", "search", "--vault", "unrelated", "--keyword", "inaccessible"],
      unrelatedCfgPath,
      controlStateDir,
    );
    assert.equal(
      controlUnrelatedSearch.status,
      0,
      `control project decision search failed: ${controlUnrelatedSearch.stderr}`,
    );
    const controlUnrelatedSearchOut = JSON.parse(controlUnrelatedSearch.stdout);
    assert.equal(controlUnrelatedSearchOut.hits.length, 1);
    assert.equal(controlUnrelatedSearchOut.hits[0]?.decisionId, unrelatedDecisionId);

    const unrelatedListRes = await runProject(["list", "--vault", "unrelated"], unrelatedCfgPath);
    assert.equal(
      unrelatedListRes.status,
      1,
      `expected exit 1 for denied project list, got ${unrelatedListRes.status} (stderr: ${unrelatedListRes.stderr})`,
    );
    assert.equal(unrelatedListRes.stdout, "");
    assert.match(unrelatedListRes.stderr, /^EPERM: operation not permitted, lstat\b/);
    assert.ok(
      unrelatedListRes.stderr.includes(unrelatedDir),
      `expected denied unrelated vault path in stderr, got: ${unrelatedListRes.stderr}`,
    );

    const unrelatedSearchRes = await runProject(
      ["decision", "search", "--vault", "unrelated", "--keyword", "inaccessible"],
      unrelatedCfgPath,
    );
    assert.equal(
      unrelatedSearchRes.status,
      1,
      `expected exit 1 for denied project decision search, got ${unrelatedSearchRes.status} (stderr: ${unrelatedSearchRes.stderr})`,
    );
    assert.equal(unrelatedSearchRes.stdout, "");
    assert.match(unrelatedSearchRes.stderr, /^EPERM: operation not permitted, lstat\b/);
    assert.ok(
      unrelatedSearchRes.stderr.includes(unrelatedDir),
      `expected denied unrelated vault path in stderr, got: ${unrelatedSearchRes.stderr}`,
    );
  });
});
