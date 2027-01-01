import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { clipOwnerAnswerSnippet, decisionParserConfigHash, parseDecisionRecord } from "../../lib/decision-parser.mjs";
import { normalizeDecisionParserConfig } from "../../lib/decision-parser-config.mjs";
import {
  acquireSharedGenerationLease,
  readVerifiedDecisionBatch,
  readVerifiedDecisionFile,
  scanVaultDecisions,
  scanVaultProjectCharters,
  streamVerifiedDecisionBatch,
} from "../../lib/decision-reader.mjs";
import { newOpId } from "../../lib/io.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { tempDir } from "../helpers/temp.mjs";

// The day of a decision is the one on this computer, so these tests name one time zone for every computer.
process.env.TZ = "UTC";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const makeId = () => `dec-${newOpId().slice(-12)}`;

function makeTmp() {
  return tempDir("projects-dec-rp-test-");
}

describe("multi-format decision parser", () => {
  it("parses all four historical formats with uniform verbatim boundaries and directory-derived canonical project", () => {
    const parserConfig = normalizeDecisionParserConfig({
      ownerAnswerHeadings: ["Reviewer's words"],
    });

    const id1 = makeId();
    const id2 = makeId();
    const id3 = makeId();
    const id4 = makeId();
    const id5 = makeId();
    const idCited = makeId();

    // Format 1: pi-decisions.record.v1 WITH no Note: followed immediately by blockquoted ## Interpretation
    const fmt1NoNote = [
      "---",
      'schema: "pi-decisions.record.v1"',
      `decision_id: ${JSON.stringify(id1)}`,
      'date: "2026-04-10"',
      'project: "stale-old-slug"',
      'work: "tk-12"',
      'affects: ["cli", "index"]',
      'answered_at: "2026-04-10T15:30:00Z"',
      "---",
      "",
      "# Pick storage engine",
      "",
      "## Question",
      "",
      "> Which storage engine should the tool use?",
      "",
      "## Owner's answer (verbatim, captured)",
      "",
      "> Use built-in SQLite.",
      "> Keep files plain Markdown.",
      "",
      "## Interpretation (agent-written, not the owner's words)",
      "",
      "Written by helper at 2026-04-10T15:31:00Z.",
      "",
      "> Quoted agent summary that must never leak into ownerWords.",
      "",
    ].join("\n");

    const r1 = parseDecisionRecord(
      fmt1NoNote,
      { vault: "main", projectSlug: "actual-folder-slug", archived: false, filename: "2026-04-10-pick-engine.md" },
      parserConfig,
    );
    assert.equal(r1.decisionId, id1);
    assert.equal(r1.projectSlug, "actual-folder-slug");
    assert.equal(r1.date, "2026-04-10");
    assert.equal(r1.answeredAt, "2026-04-10T15:30:00Z");
    assert.equal(r1.title, "Pick storage engine");
    assert.deepEqual(r1.workIds, ["tk-12"]);
    assert.deepEqual(r1.affects, ["cli", "index"]);
    assert.equal(r1.ownerWords, "Use built-in SQLite.\nKeep files plain Markdown.");
    assert.equal(r1.ownerNote, null);
    assert.equal(r1.interpretations.length, 1);
    assert.ok(r1.interpretationText.includes("Quoted agent summary that must never leak into ownerWords."));
    assert.ok(!r1.ownerWords.includes("Quoted agent summary"));
    assert.equal(r1.parseWarning, null);

    // Format 1b: pi-decisions.record.v1 WITH Note: kept strictly in ownerNote, excluded from ownerWords
    const fmt1WithNote = [
      "---",
      'schema: "pi-decisions.record.v1"',
      `decision_id: ${JSON.stringify(id2)}`,
      'date: "2026-04-11"',
      "---",
      "",
      "# Confirm note split",
      "",
      "## Owner's answer (verbatim, captured)",
      "",
      "> Ship option A.",
      "",
      "Note: apply after tests pass",
      "",
      "## Interpretation (agent-written, not the owner's words)",
      "",
      "Option A selected.",
      "",
    ].join("\n");

    const r1b = parseDecisionRecord(
      fmt1WithNote,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-11-note.md" },
      parserConfig,
    );
    assert.equal(r1b.ownerWords, "Ship option A.");
    assert.equal(r1b.ownerNote, "apply after tests pass");
    assert.ok(!r1b.ownerWords.includes("apply after tests pass"));

    // Format 2: configured structured schema (acme.document) with custom heading alias and inline Settled stop
    const fmt2 = [
      "---",
      'schema: "acme.document"',
      'doc_type: "decision"',
      `decision_id: ${JSON.stringify(id3)}`,
      'date: "2026-03-01"',
      'work_id: "wk-9"',
      `amends: [${JSON.stringify(id1)}]`,
      `superseded_by: ${JSON.stringify(id4)}`,
      "---",
      "",
      "# Legacy structured decision",
      "",
      "## Context",
      "",
      `Old context referencing ${idCited} in prose.`,
      "",
      "## Reviewer's words",
      "",
      "> Keep caches outside vaults.",
      "- **Settled:** Cache files stay in private state.",
      "",
      "> Stray quote after inline settled must not join ownerWords.",
      "",
    ].join("\n");

    const r2 = parseDecisionRecord(
      fmt2,
      { vault: "main", projectSlug: "beta", archived: false, filename: "2026-03-01-legacy.md" },
      parserConfig,
    );
    assert.equal(r2.decisionId, id3);
    assert.deepEqual(r2.workIds, ["wk-9"]);
    assert.deepEqual(r2.amends, [id1]);
    assert.deepEqual(r2.supersededBy, [id4]);
    assert.equal(r2.ownerWords, "Keep caches outside vaults.");
    assert.ok(r2.interpretationText.includes("Cache files stay in private state."));
    assert.deepEqual(r2.bodyCitations, [idCited]);
    assert.equal(r2.parseWarning, null);

    // Format 3: frontmatter without schema, ID extracted from filename
    const fmt3 = [
      "---",
      'title: "Frontmatter without schema"',
      'date: "2026-02-15"',
      'project: "wrong-name"',
      "---",
      "",
      "# Frontmatter without schema",
      "",
      "## Owner's words",
      "",
      "> Keep one vault per query.",
      "",
      "## What this settles",
      "",
      "No cross-vault queries.",
      "",
    ].join("\n");

    const r3 = parseDecisionRecord(
      fmt3,
      { vault: "main", projectSlug: "gamma", archived: false, filename: `2026-02-15-vault-${id5}.md` },
      parserConfig,
    );
    assert.equal(r3.decisionId, id5);
    assert.equal(r3.projectSlug, "gamma");
    assert.equal(r3.ownerWords, "Keep one vault per query.");
    assert.ok(r3.interpretationText.includes("No cross-vault queries."));

    // Format 4: plain Markdown without frontmatter and without any dec-... ID
    const fmt4 = [
      "# Plain markdown decision",
      "",
      "- **Date:** 2026-01-20",
      "- **Project:** old-plain",
      "- **Status:** settled",
      "",
      "## Context",
      "",
      "Need strict boundaries.",
      "",
      "## Owner's decision",
      "",
      "> Reject symlinks everywhere.",
      "",
      "## Action",
      "",
      "Use descriptor-relative opens.",
      "",
    ].join("\n");

    const r4 = parseDecisionRecord(
      fmt4,
      { vault: "main", projectSlug: "delta", archived: true, filename: "2026-01-20-plain.md" },
      parserConfig,
    );
    assert.equal(r4.decisionId, null);
    assert.equal(r4.date, "2026-01-20");

    // Longer hex tokens in filenames must NOT be truncated to a 12-hex decision ID!
    const exactId = makeId();
    const rLongHex = parseDecisionRecord(
      fmt4,
      { vault: "main", projectSlug: "delta", archived: false, filename: `2026-01-20-${exactId}cdef-long.md` },
      parserConfig,
    );
    assert.equal(rLongHex.decisionId, null);
    const rExactFilenameId = parseDecisionRecord(
      fmt4,
      { vault: "main", projectSlug: "delta", archived: false, filename: `2026-01-20-${exactId}-topic.md` },
      parserConfig,
    );
    assert.equal(rExactFilenameId.decisionId, exactId);
    assert.equal(r4.projectSlug, "delta");
    assert.equal(r4.archived, true);
    assert.equal(r4.ownerWords, "Reject symlinks everywhere.");
    assert.ok(r4.interpretationText.includes("Use descriptor-relative opens."));
    assert.equal(r4.parseWarning, null);
  });

  it("routes malformed YAML or heading-less Markdown to unstructuredBody with ownerWords null", () => {
    const parserConfig = normalizeDecisionParserConfig();
    const fmOnlyId = makeId();
    const brokenYaml = `---\nfoo: [unclosed\nrelated: ${fmOnlyId}\n---\n\n# Broken frontmatter\n\n> Quoted line without heading.\n`;
    const rBroken = parseDecisionRecord(
      brokenYaml,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-01-broken.md" },
      parserConfig,
    );
    assert.equal(rBroken.ownerWords, null);
    assert.ok(rBroken.parseWarning);
    assert.ok(rBroken.unstructuredBody.includes("Quoted line without heading."));
    assert.deepEqual(rBroken.bodyCitations, []);

    const unclosedYaml = `---\nrelated: ${fmOnlyId}\n# No closing fence\n`;
    const rUnclosed = parseDecisionRecord(
      unclosedYaml,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-01-unclosed.md" },
      parserConfig,
    );
    assert.equal(rUnclosed.ownerWords, null);
    assert.ok(rUnclosed.parseWarning);
    assert.deepEqual(rUnclosed.bodyCitations, []);

    const noHeading = "# Notes only\n\nJust prose without any recognized verbatim heading.\n";
    const rNoHeading = parseDecisionRecord(
      noHeading,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-02-plain-notes.md" },
      parserConfig,
    );
    assert.equal(rNoHeading.ownerWords, null);
    assert.ok(rNoHeading.parseWarning);
    assert.ok(rNoHeading.unstructuredBody.includes("Just prose without any recognized verbatim heading."));
  });

  it("changes parser_config_hash deterministically when aliases are added or removed", () => {
    const base = normalizeDecisionParserConfig();
    const withAlias = normalizeDecisionParserConfig({ ownerAnswerHeadings: ["Reviewer's words"] });
    assert.notEqual(decisionParserConfigHash(base), decisionParserConfigHash(withAlias));
    assert.equal(
      decisionParserConfigHash(normalizeDecisionParserConfig({ ownerAnswerHeadings: ["Reviewer's words"] })),
      decisionParserConfigHash(withAlias),
    );
  });

  it("ignores headings and quotes inside fenced code blocks, preserves verbatim blockquote whitespace, and retains two-space Note continuations", () => {
    const parserConfig = normalizeDecisionParserConfig();
    const md = [
      "---",
      'schema: "pi-decisions.record.v1"',
      'date: "2026-04-12"',
      "---",
      "",
      "# Example formatting decision",
      "",
      "## Question",
      "",
      "Look at this fenced example:",
      "",
      "```markdown",
      "## Owner's answer (verbatim, captured)",
      "",
      "> Fake answer inside code fence",
      "```",
      "",
      "## Owner's answer (verbatim, captured)",
      "",
      ">   keep leading and trailing spaces  ",
      "> second verbatim line",
      "",
      "Note: first note line",
      "  ## follow-up heading inside note",
      "  third continued line",
      "",
      "## Interpretation (agent-written, not the owner's words)",
      "",
      "Agent summary.",
      "",
    ].join("\n");

    const parsed = parseDecisionRecord(
      md,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-12-fenced.md" },
      parserConfig,
    );
    assert.equal(parsed.ownerWords, "  keep leading and trailing spaces  \nsecond verbatim line");
    assert.equal(parsed.ownerNote, "first note line\n## follow-up heading inside note\nthird continued line");
    assert.ok(parsed.questionText.includes("Fake answer inside code fence"));
    assert.equal(parsed.parseWarning, null);

    // A prose Note: inside ## Question followed by a two-space-indented owner-answer heading must NOT swallow the heading!
    const noteInQuestion = [
      "# Question note edge case",
      "",
      "## Question",
      "",
      "Note: background remark inside question",
      "  ## Owner's answer",
      "",
      "> Real owner answer.",
      "",
    ].join("\n");
    const parsedQ = parseDecisionRecord(
      noteInQuestion,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-12-qnote.md" },
      parserConfig,
    );
    assert.equal(parsedQ.ownerWords, "Real owner answer.");
    assert.equal(parsedQ.parseWarning, null);
  });

  it("puts the words of this decision before the whole message that they stand in", () => {
    const record = (/** @type {string[]} */ headings) =>
      [
        "# Which name does the cache get?",
        "",
        ...headings.flatMap((heading) => [
          `## ${heading}`,
          "",
          heading.startsWith("This") ? "> Hash the root." : "> Thanks for the report. Also, hash the root.",
          "",
        ]),
      ].join("\n");
    const meta = { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-12-both.md" };
    const config = normalizeDecisionParserConfig({ ownerAnswerHeadings: ["Reviewer's words"] });
    const message = "Thanks for the report. Also, hash the root.";
    for (const [headings, words] of /** @type {[string[], string][]} */ ([
      [["Reviewer's words (verbatim)", "This decision's words (verbatim)"], `Hash the root.\n\n${message}`],
      [["This decision's words (verbatim)", "Reviewer's words (verbatim)"], `Hash the root.\n\n${message}`],
      [["Owner's words", "Reviewer's words"], `${message}\n\n${message}`],
      [["Reviewer's words (verbatim)"], message],
    ])) {
      const parsed = parseDecisionRecord(record(headings), meta, config);
      assert.equal(parsed.ownerWords, words, headings.join(" + "));
      assert.equal(parsed.parseWarning, null);
      assert.equal(parsed.unstructuredBody, "");
    }
  });

  it("takes a curly and a straight apostrophe in a heading as the same", () => {
    const meta = { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-12-curly.md" };
    for (const [set, written] of [
      ["Reviewer's words", "Reviewer\u2019s words (verbatim)"],
      ["Reviewer\u2019s words", "Reviewer's words"],
      ["Reviewer's words", "Owner\u2019s answer"],
    ]) {
      const config = normalizeDecisionParserConfig({ ownerAnswerHeadings: [/** @type {string} */ (set)] });
      const parsed = parseDecisionRecord(`# A name\n\n## ${written}\n\n> Hash the root.\n`, meta, config);
      assert.equal(parsed.ownerWords, "Hash the root.", `${written} with ${set}`);
    }
  });

  it("recognizes neutral built-in owner and interpretation heading variants and keeps unrecognized sections in unstructuredBody", () => {
    const parserConfig = normalizeDecisionParserConfig();
    const ownerVariants = [
      "Owner's words, verbatim",
      "Owner's words (verbatim)",
      "This decision's words (verbatim)",
      "The owner's words",
    ];
    for (const [idx, heading] of ownerVariants.entries()) {
      const md = [
        "# Neutral owner variant",
        "",
        `## ${heading}`,
        "",
        `> Verbatim ruling ${idx}.`,
        "",
        "## Interpretation, written by the agent",
        "",
        "Agent interpretation text.",
        "",
        "## What it changes",
        "",
        "Updates the cache module.",
        "",
      ].join("\n");
      const parsed = parseDecisionRecord(
        md,
        { vault: "main", projectSlug: "alpha", archived: false, filename: `2026-04-12-variant-${idx}.md` },
        parserConfig,
      );
      assert.equal(parsed.ownerWords, `Verbatim ruling ${idx}.`, `failed owner heading: ${heading}`);
      assert.equal(parsed.parseWarning, null, `unexpected parseWarning for: ${heading}`);
      assert.ok(parsed.interpretationText.includes("Agent interpretation text."));
      assert.ok(parsed.interpretationText.includes("Updates the cache module."));
      assert.equal(parsed.unstructuredBody, "");
    }

    // Unrecognized sibling sections must be copied into unstructuredBody even when ownerWords IS found!
    const mdWithExtra = [
      "# Decision with extra sections",
      "",
      "## Question",
      "",
      "How should caches be named?",
      "",
      "## Owner's answer",
      "",
      "> Hash the canonical root.",
      "",
      "## Provenance",
      "",
      "Captured during architecture review for widget-router.",
      "",
      "## Scope",
      "",
      "Applies to all standalone deployments.",
      "",
    ].join("\n");
    const parsedExtra = parseDecisionRecord(
      mdWithExtra,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-04-12-extra.md" },
      parserConfig,
    );
    assert.equal(parsedExtra.ownerWords, "Hash the canonical root.");
    assert.equal(parsedExtra.parseWarning, null);
    assert.ok(parsedExtra.unstructuredBody.includes("Provenance"));
    assert.ok(parsedExtra.unstructuredBody.includes("widget-router"));
    assert.ok(parsedExtra.unstructuredBody.includes("Applies to all standalone deployments."));
    assert.ok(!parsedExtra.ownerWords.includes("widget-router"));
  });

  it("collects every recognized owner-words section in order while keeping notes and non-owner quotes isolated", () => {
    const parserConfig = normalizeDecisionParserConfig();
    const md = [
      "---",
      'title: "Package rename and follow-up"',
      'date: "2026-05-01"',
      "---",
      "",
      "# Package rename and follow-up",
      "",
      "## Owner's words",
      "",
      "Initial decision in chat:",
      "",
      "> Keep routing in one package.",
      "",
      "Note: first capture note",
      "",
      "> Stray quote after note must not join ownerWords.",
      "",
      "## Interpretation, written by the agent",
      "",
      "> Agent quote must never join ownerWords.",
      "",
      "## Empty follow-up",
      "",
      "### Owner's words",
      "",
      "## Package rename update",
      "",
      "### Owner's words",
      "",
      "Immediate correction:",
      "",
      "> Actually change the name to widget-metrics.",
      "",
      "Note: follow-up capture note",
      "",
      "### Interpretation, written by the agent",
      "",
      "Updates the package name to widget-metrics.",
      "",
    ].join("\n");

    const parsed = parseDecisionRecord(
      md,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-05-01-rename.md" },
      parserConfig,
    );
    assert.equal(parsed.parseWarning, null);
    assert.equal(parsed.ownerWords, "Keep routing in one package.\n\nActually change the name to widget-metrics.");
    assert.equal(parsed.ownerNote, "first capture note\n\nfollow-up capture note");
    assert.ok(!parsed.ownerWords.includes("Stray quote"));
    assert.ok(!parsed.ownerWords.includes("Agent quote"));
    assert.ok(!parsed.unstructuredBody.includes("Actually change the name to widget-metrics."));
    assert.ok(!parsed.unstructuredBody.includes("Owner's words"));
  });

  it("rejects owner headings with explicit non-verbatim parenthetical qualifiers while still collecting genuine follow-up owner sections", () => {
    const parserConfig = normalizeDecisionParserConfig();
    const md = [
      "---",
      'title: "Non-verbatim qualifier isolation"',
      'date: "2026-05-02"',
      "---",
      "",
      "# Non-verbatim qualifier isolation",
      "",
      "## Owner's words",
      "",
      "> Keep the cache local.",
      "",
      "## Owner's words (paraphrased)",
      "",
      "> Agent paraphrase that must stay out of ownerWords.",
      "",
      "Note: paraphrase note must not join ownerNote.",
      "",
      "## Owner's answer (summary)",
      "",
      "> Short summary that must stay out of ownerWords.",
      "",
      "## Owner's words (non-verbatim)",
      "",
      "> Non-verbatim quote that must stay out of ownerWords.",
      "",
      "## Owner's words (agent-written)",
      "",
      "> Agent-written text that must stay out of ownerWords.",
      "",
      "## Owner's words (agent-authored)",
      "",
      "> Agent-authored text that must stay out of ownerWords.",
      "",
      "## Owner's words (written by the agent)",
      "",
      "> Text written by the agent that must stay out of ownerWords.",
      "",
      "## Owner's words (authored by the agent)",
      "",
      "> Text authored by the agent that must stay out of ownerWords.",
      "",
      "## Owner's words (follow-up)",
      "",
      "> Also clear stale index files on version bump.",
      "",
    ].join("\n");

    const parsed = parseDecisionRecord(
      md,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-05-02-qualifiers.md" },
      parserConfig,
    );
    assert.equal(parsed.parseWarning, null);
    assert.equal(parsed.ownerWords, "Keep the cache local.\n\nAlso clear stale index files on version bump.");
    assert.equal(parsed.ownerNote, null);
    assert.ok(!parsed.ownerWords.includes("Agent paraphrase"));
    assert.ok(!parsed.ownerWords.includes("Short summary"));
    assert.ok(!parsed.ownerWords.includes("Non-verbatim quote"));
    assert.ok(!parsed.ownerWords.includes("Agent-written text"));
    assert.ok(!parsed.ownerWords.includes("Agent-authored text"));
    assert.ok(!parsed.ownerWords.includes("Text written by the agent"));
    assert.ok(!parsed.ownerWords.includes("Text authored by the agent"));
    assert.ok(parsed.unstructuredBody.includes("Owner's words (paraphrased)"));
    assert.ok(parsed.unstructuredBody.includes("Agent paraphrase that must stay out of ownerWords."));
    assert.ok(parsed.unstructuredBody.includes("Owner's answer (summary)"));
    assert.ok(parsed.unstructuredBody.includes("Owner's words (non-verbatim)"));
    assert.ok(parsed.unstructuredBody.includes("Owner's words (agent-written)"));
    assert.ok(parsed.unstructuredBody.includes("Owner's words (agent-authored)"));
    assert.ok(parsed.unstructuredBody.includes("Owner's words (written by the agent)"));
    assert.ok(parsed.unstructuredBody.includes("Owner's words (authored by the agent)"));

    const capturedByAgent = [
      "# Captured verbatim decision",
      "",
      "## Owner's answer (verbatim, captured by the agent)",
      "",
      "> Keep capture attribution headings valid.",
      "",
    ].join("\n");
    const parsedCaptured = parseDecisionRecord(
      capturedByAgent,
      { vault: "main", projectSlug: "alpha", archived: false, filename: "2026-05-02-captured.md" },
      parserConfig,
    );
    assert.equal(parsedCaptured.parseWarning, null);
    assert.equal(parsedCaptured.ownerWords, "Keep capture attribution headings valid.");
    assert.equal(parsedCaptured.unstructuredBody, "");
  });
});

describe("verified descriptor-relative reader", () => {
  it("traverses multi-component archive/projects and refuses symlinks, FIFOs without hanging, hard links, traversal, and ancestor swaps", () => {
    const root = makeTmp();
    const vaultRoot = join(root, "vault");
    const outsideDir = join(root, "outside");
    const activeDec = join(vaultRoot, "projects", "alpha", "decisions");
    const archivedDec = join(vaultRoot, "archive", "projects", "legacy", "decisions");
    mkdirSync(activeDec, { recursive: true });
    mkdirSync(archivedDec, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validPath = join(activeDec, "2026-04-10-valid.md");
    const archivedPath = join(archivedDec, "2026-01-05-archived.md");
    const outsideSecret = join(outsideDir, "secret.md");
    writeFileSync(validPath, "# Valid\n\n## Owner's answer\n\n> Keep it safe.\n");
    writeFileSync(archivedPath, "# Archived\n\n## Owner's answer\n\n> Old rule.\n");
    writeFileSync(outsideSecret, "# Secret\n\n> Outside vault.\n");

    // 1. Static symlink inside decisions/
    symlinkSync(outsideSecret, join(activeDec, "2026-04-10-symlink.md"));

    // 2. Hard-linked leaf (st_nlink > 1)
    const hardTarget = join(outsideDir, "hard-target.md");
    writeFileSync(hardTarget, "# Hard\n\n> Hard link.\n");
    linkSync(hardTarget, join(activeDec, "2026-04-10-hardlink.md"));

    // 3. FIFO leaf (mkfifo) — must NOT hang!
    execFileSync("mkfifo", [join(activeDec, "2026-04-10-fifo.md")]);

    const scan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: true,
    });

    assert.equal(scan.ok, true);
    const verifiedKeys = scan.verified.map((v) => v.recordKey).sort();
    assert.deepEqual(verifiedKeys, [
      "file:main:active:alpha/2026-04-10-valid.md",
      "file:main:archived:legacy/2026-01-05-archived.md",
    ]);

    // All three attack leaves must appear in scanErrors (unverified), never in verified!
    const errKeys = scan.scanErrors.map((e) => e.recordKey ?? e.path).join(" ");
    assert.ok(errKeys.includes("2026-04-10-symlink.md"), `expected symlink error in ${errKeys}`);
    assert.ok(errKeys.includes("2026-04-10-hardlink.md"), `expected hardlink error in ${errKeys}`);
    assert.ok(errKeys.includes("2026-04-10-fifo.md"), `expected fifo error in ${errKeys}`);

    // 4. Reject .. traversal component on direct read
    const trav = readVerifiedDecisionFile({
      vaultRoot,
      zoneDir: "projects",
      projectSlug: "..",
      filename: "outside/secret.md",
    });
    assert.equal(trav.ok, false);

    // 5. Valid read returns exact UTF-8 bytes and sha256
    const good = readVerifiedDecisionFile({
      vaultRoot,
      zoneDir: "archive/projects",
      projectSlug: "legacy",
      filename: "2026-01-05-archived.md",
    });
    assert.equal(good.ok, true);
    assert.equal(good.content, "# Archived\n\n## Owner's answer\n\n> Old rule.\n");

    // 6. Ancestor directory rename moving alpha outside vault before read completes
    // Test deterministic confinement check via helper hook (rename right after opening leaf fd, before F_GETPATH check)
    const movedOutside = join(outsideDir, "moved-alpha");
    const swapRes = readVerifiedDecisionFile({
      vaultRoot,
      zoneDir: "projects",
      projectSlug: "alpha",
      filename: "2026-04-10-valid.md",
      testHookRenameAncestor: {
        from: join(vaultRoot, "projects", "alpha"),
        to: movedOutside,
      },
    });
    assert.equal(swapRes.ok, false);
    assert.equal(swapRes.code, "confinement_failed");
    // Restore directory so cleanup is tidy
    renameSync(movedOutside, join(vaultRoot, "projects", "alpha"));

    // 7. Full-precision string stat fields (dev, ino, mtimeNs, ctimeNs)
    const leafStat = scan.verified[0];
    assert.ok(leafStat);
    assert.equal(typeof leafStat.dev, "string");
    assert.equal(typeof leafStat.ino, "string");
    assert.match(leafStat.mtimeNs, /^\d+$/);
    assert.match(leafStat.ctimeNs, /^\d+$/);

    // 8. Symlinked project dir and symlinked decisions dir are reported as ELOOP unverified subtrees (never silently skipped)
    const linkedProj = join(vaultRoot, "projects", "symlink-proj");
    symlinkSync(outsideDir, linkedProj);
    const linkedDecProj = join(vaultRoot, "projects", "linked-dec-proj");
    mkdirSync(linkedDecProj, { recursive: true });
    symlinkSync(outsideDir, join(linkedDecProj, "decisions"));

    const symDirScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
    });
    assert.equal(symDirScan.ok, true);
    assert.ok(symDirScan.unverifiedSubtrees.some((s) => s.projectSlug === "symlink-proj" && s.code === "ELOOP"));
    assert.ok(symDirScan.unverifiedSubtrees.some((s) => s.projectSlug === "linked-dec-proj" && s.code === "ELOOP"));

    // 9. Zone moved after listdir -> refuses absence evidence (not added to enumeratedZones, records confinement_failed)
    const movedZone = join(outsideDir, "moved-projects-zone");
    const zoneMoveScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
      testHooks: {
        renameZoneAfterListdir: {
          archived: false,
          from: join(vaultRoot, "projects"),
          to: movedZone,
        },
      },
    });
    renameSync(movedZone, join(vaultRoot, "projects"));
    assert.equal(zoneMoveScan.ok, true);
    assert.equal(zoneMoveScan.enumeratedZones.includes(false), false);
    assert.ok(zoneMoveScan.scanErrors.some((e) => e.code === "confinement_failed" && e.projectSlug === null));

    // 10. Symlinked vault root substitution and mismatched pinned root identity are rejected!
    const symVaultRoot = join(root, "vault-symlink");
    symlinkSync(vaultRoot, symVaultRoot);
    const symRootScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot: symVaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
    });
    assert.equal(symRootScan.ok, false);
    assert.equal(symRootScan.code, "ELOOP");

    const badPinRead = readVerifiedDecisionFile({
      vaultRoot: scan.vaultRootReal ?? vaultRoot,
      expectedRootDev: scan.rootDev,
      expectedRootIno: "999999999999999999",
      zoneDir: "projects",
      projectSlug: "alpha",
      filename: "2026-04-10-valid.md",
    });
    assert.equal(badPinRead.ok, false);

    // 11. Vault root moved after open is a fatal confinement error in both decision scan and charter scan
    const movedVaultRoot = join(outsideDir, "moved-vault-root");
    const rootMoveScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
      testHooks: {
        renameZoneAfterListdir: {
          archived: false,
          from: vaultRoot,
          to: movedVaultRoot,
        },
      },
    });
    if (existsSync(movedVaultRoot)) {
      renameSync(movedVaultRoot, vaultRoot);
    }
    assert.equal(rootMoveScan.ok, false);
    assert.equal(rootMoveScan.code, "confinement_failed");

    const rootMoveCharterScan = scanVaultProjectCharters({
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
      testHooks: {
        renameRootAfterOpen: {
          from: vaultRoot,
          to: movedVaultRoot,
        },
      },
    });
    if (existsSync(movedVaultRoot)) {
      renameSync(movedVaultRoot, vaultRoot);
    }
    assert.equal(rootMoveCharterScan.ok, false);
    assert.equal(rootMoveCharterScan.code, "confinement_failed");

    // 12. Transient root drift (root moves away for one check, then restores before final check) must STILL be fatal confinement_failed
    const transientScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
      testHooks: {
        transientMoveRootBeforeProjectVerify: {
          projectSlug: "alpha",
          from: vaultRoot,
          to: movedVaultRoot,
        },
      },
    });
    if (existsSync(movedVaultRoot)) {
      renameSync(movedVaultRoot, vaultRoot);
    }
    assert.equal(transientScan.ok, false);
    assert.equal(transientScan.code, "confinement_failed");

    // 13. Open-time root drift immediately after os.open() must report confinement_failed (not ELOOP or ESTALE)
    const openDriftScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
      testHooks: {
        renameRootDuringOpen: {
          from: vaultRoot,
          to: movedVaultRoot,
        },
      },
    });
    if (existsSync(movedVaultRoot)) {
      renameSync(movedVaultRoot, vaultRoot);
    }
    assert.equal(openDriftScan.ok, false);
    assert.equal(openDriftScan.code, "confinement_failed");

    // 14. Root moves AFTER initial root check passes, DURING child descriptor path check, then restores before final check -> must still be fatal confinement_failed
    const midChildDriftScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: "archive/projects",
      includeArchived: false,
      testHooks: {
        transientMoveRootDuringChildVerify: {
          from: vaultRoot,
          to: movedVaultRoot,
        },
      },
    });
    if (existsSync(movedVaultRoot)) {
      renameSync(movedVaultRoot, vaultRoot);
    }
    assert.equal(midChildDriftScan.ok, false);
    assert.equal(midChildDriftScan.code, "confinement_failed");

    // 15. Dot-prefixed configured zone directory (e.g. .archive/projects) scans cleanly
    const dotArchDir = join(vaultRoot, ".archive", "projects", "zeta", "decisions");
    mkdirSync(dotArchDir, { recursive: true });
    writeFileSync(join(dotArchDir, "2026-04-11-dotzone.md"), "# Dot zone\n\n## Owner's answer\n\n> Works.\n");
    const dotZoneScan = scanVaultDecisions({
      vaultName: "main",
      vaultRoot,
      projectsDir: "projects",
      archiveDir: ".archive/projects",
      includeArchived: true,
    });
    assert.equal(dotZoneScan.ok, true);
    assert.ok(dotZoneScan.verified.some((v) => v.archived && v.projectSlug === "zeta"));
  });

  it("reads a decision file larger than 32 MiB and a batch larger than 64 MiB without size caps", async () => {
    const root = makeTmp();
    const vaultRoot = join(root, "vault");
    const alphaDec = join(vaultRoot, "projects", "alpha", "decisions");
    mkdirSync(alphaDec, { recursive: true });

    const largeChunk = `${"x".repeat(1024)}\n`.repeat(33 * 1024); // ~33.03 MiB
    const largeMd1 = `# Large 1\n\n## Owner's answer\n\n> Keep all bytes.\n\n${largeChunk}`;
    const largeMd2 = `# Large 2\n\n## Owner's answer\n\n> Keep batch bytes.\n\n${largeChunk}`;
    writeFileSync(join(alphaDec, "2026-04-12-large1.md"), largeMd1);
    writeFileSync(join(alphaDec, "2026-04-12-large2.md"), largeMd2);

    const singleLarge = readVerifiedDecisionFile({
      vaultRoot,
      zoneDir: "projects",
      projectSlug: "alpha",
      filename: "2026-04-12-large1.md",
    });
    assert.equal(singleLarge.ok, true);
    if (singleLarge.ok) {
      assert.equal(singleLarge.content.length, largeMd1.length);
    }

    const largeBatch = readVerifiedDecisionBatch({
      vaultRoot,
      items: [
        { zoneDir: "projects", projectSlug: "alpha", filename: "2026-04-12-large1.md" },
        { zoneDir: "projects", projectSlug: "alpha", filename: "2026-04-12-large2.md" },
      ],
    });
    assert.equal(largeBatch.ok, true);
    assert.equal(largeBatch.results.length, 2);
    assert.equal(largeBatch.results[0]?.ok, true);
    assert.equal(largeBatch.results[1]?.ok, true);
    if (largeBatch.results[0]?.ok && largeBatch.results[1]?.ok) {
      assert.equal(largeBatch.results[0].content.length, largeMd1.length);
      assert.equal(largeBatch.results[1].content.length, largeMd2.length);
    }

    /** @type {number[]} */
    const streamedLengths = [];
    const streamRes = await streamVerifiedDecisionBatch(
      {
        vaultRoot,
        items: [
          { zoneDir: "projects", projectSlug: "alpha", filename: "2026-04-12-large1.md" },
          { zoneDir: "projects", projectSlug: "alpha", filename: "2026-04-12-large2.md" },
        ],
      },
      (idx, res) => {
        assert.equal(res.ok, true);
        if (res.ok) {
          streamedLengths[idx] = res.content.length;
        }
      },
    );
    assert.equal(streamRes.ok, true);
    assert.deepEqual(streamedLengths, [largeMd1.length, largeMd2.length]);
  });

  it("traverses a search-only vault root on macOS without listing it while preserving symlink, identity, and drift checks", async (t) => {
    if (process.platform !== "darwin") {
      t.skip("Darwin O_SEARCH traversal check");
      return;
    }

    const root = makeTmp();
    const vaultRoot = join(root, "vault");
    const alphaDir = join(vaultRoot, "projects", "alpha");
    const alphaDec = join(alphaDir, "decisions");
    const unrelatedDir = join(vaultRoot, "unrelated");
    mkdirSync(alphaDec, { recursive: true });
    mkdirSync(unrelatedDir, { recursive: true });

    writeFileSync(
      join(alphaDir, "PROJECT.md"),
      [
        "---",
        'schema: "projects.charter.v1"',
        'project_id: "prj-44444444444444444444444444"',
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
    const decisionBody = [
      "---",
      'schema: "pi-decisions.record.v1"',
      `decision_id: ${JSON.stringify(decisionId)}`,
      'date: "2026-04-10"',
      'project: "alpha"',
      'answered_at: "2026-04-10T10:00:00Z"',
      "---",
      "# Search-only root traversal",
      "",
      "## Owner's answer (verbatim, captured)",
      "",
      "> Traverse the vault root without listing it.",
      "",
    ].join("\n");
    writeFileSync(join(alphaDec, "2026-04-10-search-only.md"), decisionBody);
    writeFileSync(join(unrelatedDir, "secret.txt"), "unrelated sibling\n");

    const regularFileRoot = join(root, "not-a-dir");
    writeFileSync(regularFileRoot, "plain file\n");
    const symVaultRoot = join(root, "vault-symlink");
    symlinkSync(vaultRoot, symVaultRoot);
    const movedVaultRoot = join(root, "moved-vault-root");

    chmodSync(vaultRoot, 0o111);
    try {
      // Prove directory listing of the vault root is actually denied by POSIX mode 0o111.
      assert.throws(
        () => readdirSync(vaultRoot),
        (/** @type {NodeJS.ErrnoException} */ err) => err?.code === "EACCES",
      );

      const scan = scanVaultDecisions({
        vaultName: "main",
        vaultRoot,
        projectsDir: "projects",
        archiveDir: "archive/projects",
        includeArchived: false,
      });
      assert.equal(scan.ok, true);
      assert.ok(scan.rootDev);
      assert.ok(scan.rootIno);
      assert.equal(scan.verified.length, 1);
      assert.equal(scan.verified[0]?.projectSlug, "alpha");
      assert.equal(scan.verified[0]?.filename, "2026-04-10-search-only.md");

      const charters = scanVaultProjectCharters({
        vaultRoot: scan.vaultRootReal ?? vaultRoot,
        expectedRootDev: scan.rootDev,
        expectedRootIno: scan.rootIno,
        projectsDir: "projects",
        archiveDir: "archive/projects",
        includeArchived: false,
      });
      assert.equal(charters.ok, true);
      assert.equal(charters.projects.length, 1);
      assert.equal(charters.projects[0]?.slug, "alpha");

      const readOne = readVerifiedDecisionFile({
        vaultRoot: scan.vaultRootReal ?? vaultRoot,
        expectedRootDev: scan.rootDev,
        expectedRootIno: scan.rootIno,
        zoneDir: "projects",
        projectSlug: "alpha",
        filename: "2026-04-10-search-only.md",
      });
      assert.equal(readOne.ok, true);
      if (readOne.ok) {
        assert.equal(readOne.content, decisionBody);
      }

      /** @type {string[]} */
      const streamed = [];
      const streamRes = await streamVerifiedDecisionBatch(
        {
          vaultRoot: scan.vaultRootReal ?? vaultRoot,
          expectedRootDev: scan.rootDev,
          expectedRootIno: scan.rootIno,
          items: [{ zoneDir: "projects", projectSlug: "alpha", filename: "2026-04-10-search-only.md" }],
        },
        (_idx, res) => {
          assert.equal(res.ok, true);
          if (res.ok) streamed.push(res.content);
        },
      );
      assert.equal(streamRes.ok, true);
      assert.deepEqual(streamed, [decisionBody]);

      // Identity, symlink, non-directory, and open-time drift checks stay enforced.
      const badIno = readVerifiedDecisionFile({
        vaultRoot: scan.vaultRootReal ?? vaultRoot,
        expectedRootDev: scan.rootDev,
        expectedRootIno: "999999999999999999",
        zoneDir: "projects",
        projectSlug: "alpha",
        filename: "2026-04-10-search-only.md",
      });
      assert.equal(badIno.ok, false);
      if (!badIno.ok) assert.equal(badIno.code, "confinement_failed");

      const badDev = readVerifiedDecisionFile({
        vaultRoot: scan.vaultRootReal ?? vaultRoot,
        expectedRootDev: "999999999999999999",
        expectedRootIno: scan.rootIno,
        zoneDir: "projects",
        projectSlug: "alpha",
        filename: "2026-04-10-search-only.md",
      });
      assert.equal(badDev.ok, false);
      if (!badDev.ok) assert.equal(badDev.code, "confinement_failed");

      const symScan = scanVaultDecisions({
        vaultName: "main",
        vaultRoot: symVaultRoot,
        projectsDir: "projects",
        archiveDir: "archive/projects",
        includeArchived: false,
      });
      assert.equal(symScan.ok, false);
      assert.equal(symScan.code, "ELOOP");

      const fileScan = scanVaultDecisions({
        vaultName: "main",
        vaultRoot: regularFileRoot,
        projectsDir: "projects",
        archiveDir: "archive/projects",
        includeArchived: false,
      });
      assert.equal(fileScan.ok, false);
      assert.equal(fileScan.code, "ENOTDIR");

      // Still not listable. macOS 15 renames only a folder its owner may write to.
      chmodSync(vaultRoot, 0o311);
      const openDrift = scanVaultDecisions({
        vaultName: "main",
        vaultRoot,
        projectsDir: "projects",
        archiveDir: "archive/projects",
        includeArchived: false,
        testHooks: {
          renameRootDuringOpen: {
            from: vaultRoot,
            to: movedVaultRoot,
          },
        },
      });
      if (existsSync(movedVaultRoot)) {
        renameSync(movedVaultRoot, vaultRoot);
      }
      assert.equal(openDrift.ok, false);
      assert.equal(openDrift.code, "confinement_failed");
    } finally {
      if (existsSync(movedVaultRoot) && !existsSync(vaultRoot)) {
        renameSync(movedVaultRoot, vaultRoot);
      }
      chmodSync(vaultRoot, 0o700);
    }
  });

  it("resolves lease.release() immediately when the lease helper dies from a signal before release", async () => {
    const root = makeTmp();
    const lockPath = join(root, "gen-0000000000000001.lock");
    writeFileSync(lockPath, "");
    const lease = await acquireSharedGenerationLease(lockPath);
    assert.equal(lease.ok, true);
    if (lease.ok) {
      assert.equal(typeof lease.pid, "number");
      if (lease.pid) {
        process.kill(lease.pid, "SIGKILL");
      }
      // Give the kernel a moment to reap/signal before release() is invoked.
      await new Promise((r) => setTimeout(r, 50));
      await lease.release();
    }
  });
});

/**
 * Parses one record in the project `alpha` with the built-in headings.
 * @param {string[]} lines
 * @param {string} [filename]
 */
function parseLines(lines, filename = "sample-record.md") {
  return parseDecisionRecord(lines.join("\n"), { vault: "main", projectSlug: "alpha", archived: false, filename });
}

describe("decision record text that people write by hand", () => {
  it("reads a single number as a work ID", () => {
    assert.deepEqual(parseLines(["---", "work: 12", "---", "# Sample"]).workIds, ["12"]);
    assert.deepEqual(parseLines(["---", "work: [12]", "---", "# Sample"]).workIds, ["12"]);
  });

  it("keeps a deeper heading with the question or interpretation above it", () => {
    const parsed = parseLines([
      "# Sample",
      "",
      "## Question",
      "",
      "Which color?",
      "",
      "### Options",
      "",
      "Red or blue.",
      "",
      "#### Costs",
      "",
      "Both are free.",
      "",
      "### Owner's answer",
      "",
      "> Blue.",
      "",
      "#### Source",
      "",
      "Said in a call.",
      "",
      "## Interpretation",
      "",
      "### Scope",
      "",
      "Applies to buttons.",
      "",
      "## Provenance",
      "",
      "Sample notes.",
      "",
    ]);
    assert.equal(parsed.questionText, "Which color?\n\n### Options\n\nRed or blue.\n\n#### Costs\n\nBoth are free.");
    assert.equal(parsed.ownerWords, "Blue.");
    assert.deepEqual(parsed.interpretations, ["### Scope\n\nApplies to buttons."]);
    assert.equal(parsed.unstructuredBody, "Source\nSaid in a call.\n\nProvenance\nSample notes.");
  });

  it("treats a date that is not in the calendar as no date", () => {
    for (const bad of ["2026-13-45", "2026-02-30", "2026-00-10"]) {
      assert.equal(parseLines(["---", `date: ${bad}`, "---", "# Sample"]).date, null, bad);
      assert.equal(parseLines(["# Sample", "", `- **Date:** ${bad}`]).date, null, `bullet ${bad}`);
      assert.equal(parseLines(["# Sample"], `${bad}-sample.md`).date, null, `file name ${bad}`);
    }
    assert.equal(parseLines(["---", "date: 2026-13-45", "---"], "2026-03-04-sample.md").date, "2026-03-04");
    assert.equal(parseLines(["---", "date: 2028-02-29", "---", "# Sample"]).date, "2028-02-29");
  });

  it("prints no warning that quotes the record for an unknown YAML tag", async () => {
    /** @type {string[]} */
    const warnings = [];
    const listen = (/** @type {Error} */ warning) => warnings.push(warning.message);
    process.on("warning", listen);
    try {
      const parsed = parseLines(["---", "note: !sampletag private text", "date: 2026-03-04", "---", "# Sample"]);
      assert.equal(parsed.date, "2026-03-04");
      await new Promise((done) => setImmediate(done));
    } finally {
      process.off("warning", listen);
    }
    assert.deepEqual(warnings, []);
  });

  it("reads the ID and date of a file that starts with a byte order mark", () => {
    const parsed = parseLines(["\uFEFF---", "decision_id: dec-cdcdcdcdcdcd", "date: 2026-03-04", "---", "# Sample"]);
    assert.equal(parsed.decisionId, "dec-cdcdcdcdcdcd");
    assert.equal(parsed.date, "2026-03-04");
    assert.equal(parseLines(["\uFEFF# Sample title"]).title, "Sample title");
  });

  it("clips a snippet between characters and never past the limit", () => {
    assert.equal(clipOwnerAnswerSnippet("abcd\u{1F600}efgh", 8), "abcd...");
    assert.equal(clipOwnerAnswerSnippet("abcd\u{1F600}efgh", 9), "abcd\u{1F600}...");
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    assert.equal(clipOwnerAnswerSnippet(`ab${family}cdefgh`, 8), "ab...");
    assert.equal(clipOwnerAnswerSnippet("a\u{1F600}bcd", 2), "a");
    assert.equal(clipOwnerAnswerSnippet("abcdefghij", 8), "abcde...");
  });

  it("refuses a decisionParser field that does nothing, and names it", () => {
    const configPath = join(makeTmp(), "settings.json");
    writeFileSync(
      configPath,
      JSON.stringify({ schema: "projects.settings.v1", decisionParser: { schemas: ["acme.document"] } }),
    );
    assert.throws(() => loadSettings({ configPath, stateDir: join(dirname(configPath), "state") }), {
      code: "invalid_settings",
      exitCode: 2,
      message: /schemas/,
    });
  });

  it("lists every built-in heading and the quote rule in docs/settings.md", () => {
    const doc = readFileSync(join(REPO, "docs", "settings.md"), "utf8");
    const config = normalizeDecisionParserConfig();
    for (const name of [...config.ownerAnswerHeadings, ...config.questionHeadings, ...config.interpretationHeadings]) {
      assert.ok(doc.includes(`\`${name}\``), `docs/settings.md must list "${name}"`);
    }
    assert.match(doc, /answer must be a Markdown quote/);
  });
});

describe("streamed reads that stop early", () => {
  const READER_URL = pathToFileURL(join(REPO, "lib", "decision-reader.mjs")).href;

  /**
   * Runs a short program that streams 300 records and prints how the read ended. The test's signal stops a
   * program that never ends, which is the fault under test.
   * @param {AbortSignal} signal
   * @param {string} vaultRoot
   * @param {string} onItem
   * @param {NodeJS.ProcessEnv} [env]
   */
  function streamInOwnProcess(signal, vaultRoot, onItem, env = process.env) {
    const program = `
      import { streamVerifiedDecisionBatch } from ${JSON.stringify(READER_URL)};
      const items = Array.from({ length: 300 }, (_, i) => ({
        zoneDir: "projects", projectSlug: "alpha", filename: "r" + i + ".md",
      }));
      try {
        const res = await streamVerifiedDecisionBatch({ vaultRoot: ${JSON.stringify(vaultRoot)}, items }, ${onItem});
        console.log("result " + res.ok + " " + res.code);
      } catch (err) {
        console.log("thrown " + err.message);
      }
    `;
    /** @type {Promise<{ stdout: string, status: number | null, killed: NodeJS.Signals | null }>} */
    const ended = new Promise((done, fail) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
        env,
        signal,
        stdio: ["ignore", "pipe", "inherit"],
      });
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
      child.on("error", fail);
      child.on("close", (status, killed) => done({ stdout, status, killed }));
    });
    return ended;
  }

  it("ends the command after saving a record fails in the middle of the read", async (t) => {
    const vaultRoot = join(makeTmp(), "vault");
    const decisions = join(vaultRoot, "projects", "alpha", "decisions");
    mkdirSync(decisions, { recursive: true });
    for (let i = 0; i < 300; i += 1) writeFileSync(join(decisions, `r${i}.md`), "x".repeat(4096));

    const run = await streamInOwnProcess(t.signal, vaultRoot, '() => { throw new Error("save failed"); }');
    assert.equal(run.stdout, "thrown save failed\n");
    assert.equal(run.killed, null, "the command must end by itself");
    assert.equal(run.status, 0);
  });

  it("ends the command after a malformed reply", async (t) => {
    const root = makeTmp();
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "python3"), "#!/bin/sh\necho not-json\nexec yes\n");
    chmodSync(join(bin, "python3"), 0o755);

    const run = await streamInOwnProcess(t.signal, root, "() => {}", { ...process.env, PATH: `${bin}:/usr/bin:/bin` });
    assert.equal(run.stdout, "result false helper_failed\n");
    assert.equal(run.killed, null, "the command must end by itself");
    assert.equal(run.status, 0);
  });
});
