// Regression tests for duplicate decision IDs across projects:
// - decisionShow resolves byte-identical copies to frontmatter `project` match (else earliest file) and keeps
//   decision_ambiguous (exit 2) when copies differ;
// - decisionSearch never lists one decision ID twice (keyword, exact-ID, and amendment linkage);
// - projectCheck warns on live duplicate decision IDs without modifying files or warning on evidence/archive snapshots.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { decisionShow } from "../../lib/decision-query.mjs";
import { decisionSearch } from "../../lib/decision-search.mjs";
import { ProjectsError } from "../../lib/messages.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { projectCheck } from "../../lib/tickets.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { sharedTempDirs } from "../helpers/temp.mjs";

const inFile = sharedTempDirs();

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const BIN = join(REPO, "bin");

function makeTmp() {
  return inFile("projects-dup-decisions-");
}

let seq = 0;
function makeId() {
  seq += 1;
  return `dec-${createHash("sha256").update(`dup-test-${seq}`).digest("hex").slice(0, 12)}`;
}

/**
 * @param {{
 *   id: string,
 *   project?: string | null,
 *   date?: string,
 *   title: string,
 *   answer: string,
 *   amends?: string[],
 *   interpretation?: string | null,
 * }} opts
 */
function makeDecisionMd(opts) {
  const fm = [
    "---",
    'schema: "pi-decisions.record.v1"',
    `decision_id: "${opts.id}"`,
    `date: "${opts.date ?? "2026-04-10"}"`,
    `answered_at: "${opts.date ?? "2026-04-10"}T10:00:00Z"`,
    ...(opts.project ? [`project: "${opts.project}"`] : []),
    ...(opts.amends?.length ? [`amends: [${opts.amends.map((a) => `"${a}"`).join(", ")}]`] : []),
    "---",
    "",
    `# ${opts.title}`,
    "",
    "## Owner's answer (verbatim, captured)",
    "",
    `> ${opts.answer}`,
    "",
  ];
  if (opts.interpretation) {
    fm.push("## Interpretation (agent-written, not the owner's words)", "", opts.interpretation, "");
  }
  return fm.join("\n");
}

function buildFixture() {
  const root = makeTmp();
  const sysRoot = join(root, "vault-sys");
  const stateDir = join(root, "state");
  const cfgPath = join(root, "settings.json");

  /** @type {readonly { slug: string, key: string, prjNum: string, archived: boolean }[]} */
  const projects = [
    { slug: "alpha", key: "alp", prjNum: "1", archived: false },
    { slug: "beta", key: "bet", prjNum: "2", archived: false },
    { slug: "legacy", key: "leg", prjNum: "3", archived: true },
  ];
  for (const { slug, key, prjNum, archived } of projects) {
    const base = archived ? join(sysRoot, "archive", "projects", slug) : join(sysRoot, "projects", slug);
    mkdirSync(join(base, "decisions"), { recursive: true });
    mkdirSync(join(base, "evidence", "snapshot"), { recursive: true });
    writeFileSync(
      join(base, "PROJECT.md"),
      [
        "---",
        'schema: "projects.charter.v1"',
        `project_id: "prj-${prjNum.repeat(26)}"`,
        `slug: "${slug}"`,
        `key: "${key}"`,
        `status: "${archived ? "archived" : "active"}"`,
        'created: "2026-01-01"',
        "---",
        `# ${slug}`,
        "",
      ].join("\n"),
    );
  }

  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      unassignedRoot: join(root, "unassigned"),
      vaults: {
        sys: {
          root: sysRoot,
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
    }),
  );

  const settings = loadSettings({ configPath: cfgPath, stateDir });
  const env = { ...process.env, PROJECTS_CONFIG: cfgPath, PROJECTS_STATE_DIR: stateDir };

  const idBase = makeId();
  const idIdenticalFm = makeId();
  const idIdenticalNoFm = makeId();
  const idIdenticalUnmatchedFm = makeId();
  const idDiffering = makeId();
  const idEvidenceOnly = makeId();

  const alphaDec = join(sysRoot, "projects", "alpha", "decisions");
  const betaDec = join(sysRoot, "projects", "beta", "decisions");
  const legacyDec = join(sysRoot, "archive", "projects", "legacy", "decisions");
  const evidenceSnap = join(sysRoot, "projects", "alpha", "evidence", "snapshot");

  // Base decision amended by idIdenticalFm (verifies reverse links and relatedNewer deduplication).
  writeFileSync(
    join(alphaDec, "2026-04-01-base.md"),
    makeDecisionMd({
      id: idBase,
      project: "alpha",
      date: "2026-04-01",
      title: "Base quartz policy",
      answer: "Initial quartz baseline rule.",
    }),
  );

  // 1. Identical pair with frontmatter project: "beta", even though alpha has an earlier mtime.
  const fmText = makeDecisionMd({
    id: idIdenticalFm,
    project: "beta",
    date: "2026-04-10",
    title: "Identical quartz decision with frontmatter project",
    answer: "Use the quartz protocol across services.",
    amends: [idBase],
  });
  const fmAlphaPath = join(alphaDec, "2026-04-10-fm.md");
  const fmBetaPath = join(betaDec, "2026-04-10-fm.md");
  writeFileSync(fmAlphaPath, fmText);
  writeFileSync(fmBetaPath, fmText);
  utimesSync(fmAlphaPath, new Date("2026-04-10T08:00:00Z"), new Date("2026-04-10T08:00:00Z"));
  utimesSync(fmBetaPath, new Date("2026-04-10T12:00:00Z"), new Date("2026-04-10T12:00:00Z"));

  // 2. Identical pair with no frontmatter project: earliest file (beta) must win even though alpha sorts first.
  const noFmText = makeDecisionMd({
    id: idIdenticalNoFm,
    project: null,
    date: "2026-04-11",
    title: "Identical quartz decision without frontmatter project",
    answer: "Keep quartz defaults when frontmatter project is absent.",
  });
  const noFmAlphaPath = join(alphaDec, "2026-04-11-nofm.md");
  const noFmBetaPath = join(betaDec, "2026-04-11-nofm.md");
  writeFileSync(noFmAlphaPath, noFmText);
  writeFileSync(noFmBetaPath, noFmText);
  utimesSync(noFmBetaPath, new Date("2026-04-11T07:00:00Z"), new Date("2026-04-11T07:00:00Z"));
  utimesSync(noFmAlphaPath, new Date("2026-04-11T15:00:00Z"), new Date("2026-04-11T15:00:00Z"));

  // 3. Identical pair whose frontmatter project matches neither folder: earliest file (beta) wins.
  const unmatchedText = makeDecisionMd({
    id: idIdenticalUnmatchedFm,
    project: "renamed-origin",
    date: "2026-04-12",
    title: "Identical quartz decision with unmatched frontmatter project",
    answer: "Fallback to earliest file when frontmatter project matches no copy.",
  });
  const unmAlphaPath = join(alphaDec, "2026-04-12-unmatched.md");
  const unmBetaPath = join(betaDec, "2026-04-12-unmatched.md");
  writeFileSync(unmAlphaPath, unmatchedText);
  writeFileSync(unmBetaPath, unmatchedText);
  utimesSync(unmBetaPath, new Date("2026-04-12T06:00:00Z"), new Date("2026-04-12T06:00:00Z"));
  utimesSync(unmAlphaPath, new Date("2026-04-12T16:00:00Z"), new Date("2026-04-12T16:00:00Z"));

  // 4. Differing pair: beta copy adds an agent interpretation, so bytes differ.
  const diffAlphaPath = join(alphaDec, "2026-04-13-diff.md");
  const diffBetaPath = join(betaDec, "2026-04-13-diff.md");
  writeFileSync(
    diffAlphaPath,
    makeDecisionMd({
      id: idDiffering,
      project: "beta",
      date: "2026-04-13",
      title: "Differing quartz decision",
      answer: "Use quartz in strict mode.",
    }),
  );
  writeFileSync(
    diffBetaPath,
    makeDecisionMd({
      id: idDiffering,
      project: "beta",
      date: "2026-04-13",
      title: "Differing quartz decision",
      answer: "Use quartz in strict mode.",
      interpretation: "Strict mode rejects unverified quartz tokens.",
    }),
  );

  // 5. One live copy plus copies in evidence/ and archived legacy/: must NOT trigger live duplicate warnings.
  const evText = makeDecisionMd({
    id: idEvidenceOnly,
    project: "alpha",
    date: "2026-04-14",
    title: "Evidence and archive snapshot decision",
    answer: "Archive snapshots are deliberate.",
  });
  writeFileSync(join(alphaDec, "2026-04-14-snap.md"), evText);
  writeFileSync(join(evidenceSnap, "2026-04-14-snap.md"), evText);
  writeFileSync(join(legacyDec, "2026-04-14-snap.md"), evText);

  return {
    root,
    cfgPath,
    stateDir,
    sysRoot,
    settings,
    env,
    idBase,
    idIdenticalFm,
    idIdenticalNoFm,
    idIdenticalUnmatchedFm,
    idDiffering,
    idEvidenceOnly,
    fmText,
    fmAlphaPath,
    fmBetaPath,
    diffAlphaPath,
    diffBetaPath,
  };
}

describe("duplicate live decisions", () => {
  it("resolves identical copies in decisionShow by frontmatter project or earliest file and rejects differing copies", async () => {
    const f = buildFixture();

    // Identical pair with frontmatter project: "beta" resolves to beta even though alpha has earlier mtime.
    const shownFm = await decisionShow(f.settings, f.idIdenticalFm, { vault: "sys", raw: true });
    assert.equal(shownFm.state, "complete");
    assert.equal(shownFm.project, "beta");
    assert.equal(shownFm.recordKey, "file:sys:active:beta/2026-04-10-fm.md");
    assert.equal(shownFm.rawMarkdown, f.fmText);

    // Explicit file:... key still addresses the non-canonical copy directly.
    const shownAlphaExplicit = await decisionShow(f.settings, "file:sys:active:alpha/2026-04-10-fm.md", {
      vault: "sys",
    });
    assert.equal(shownAlphaExplicit.project, "alpha");

    // Identical pair with no frontmatter project falls back to the earliest file (beta).
    const shownNoFm = await decisionShow(f.settings, f.idIdenticalNoFm, { vault: "sys" });
    assert.equal(shownNoFm.project, "beta");
    assert.equal(shownNoFm.recordKey, "file:sys:active:beta/2026-04-11-nofm.md");

    // Identical pair with unmatched frontmatter project falls back to the earliest file (beta).
    const shownUnmatched = await decisionShow(f.settings, f.idIdenticalUnmatchedFm, { vault: "sys" });
    assert.equal(shownUnmatched.project, "beta");
    assert.equal(shownUnmatched.recordKey, "file:sys:active:beta/2026-04-12-unmatched.md");

    // Base decision's amendedBy lists idIdenticalFm once (pointing to canonical beta copy).
    const shownBase = await decisionShow(f.settings, f.idBase, { vault: "sys" });
    assert.deepEqual(
      shownBase.amendedBy.map((a) => ({ id: a.decisionId, project: a.project })),
      [{ id: f.idIdenticalFm, project: "beta" }],
    );

    // Differing pair keeps decision_ambiguous (exit 2) listing both verified file:... keys.
    await assert.rejects(
      () => decisionShow(f.settings, f.idDiffering, { vault: "sys" }),
      (err) =>
        err instanceof ProjectsError &&
        err.code === "decision_ambiguous" &&
        err.exitCode === 2 &&
        err.message.includes("file:sys:active:alpha/2026-04-13-diff.md") &&
        err.message.includes("file:sys:active:beta/2026-04-13-diff.md"),
    );

    // CLI parity: identical resolves exit 0; differing fails exit 2.
    const okCli = await runCommand(
      join(BIN, "project"),
      ["decision", "show", f.idIdenticalFm, "--vault", "sys", "--json"],
      { env: f.env },
    );
    assert.equal(okCli.status, 0, okCli.stderr);
    assert.equal(JSON.parse(okCli.stdout).project, "beta");

    const ambigCli = await runCommand(join(BIN, "project"), ["decision", "show", f.idDiffering, "--vault", "sys"], {
      env: f.env,
    });
    assert.equal(ambigCli.status, 2);
    assert.match(ambigCli.stderr, /file:sys:active:alpha\/2026-04-13-diff\.md/);
    assert.match(ambigCli.stderr, /file:sys:active:beta\/2026-04-13-diff\.md/);

    // No records were deleted.
    assert.equal(existsSync(f.fmAlphaPath), true);
    assert.equal(existsSync(f.fmBetaPath), true);
    assert.equal(existsSync(f.diffAlphaPath), true);
    assert.equal(existsSync(f.diffBetaPath), true);
  });

  it("keeps decisionSearch from listing any decision ID twice across keyword, exact-ID, and relatedNewer", async () => {
    const f = buildFixture();

    const kw = await decisionSearch(f.settings, "quartz", { vault: "sys", limit: 20 });
    const hitIds = kw.hits.map((h) => h.decisionId);
    assert.equal(hitIds.length, new Set(hitIds).size, `duplicate decisionId in hits: ${JSON.stringify(hitIds)}`);
    assert.ok(hitIds.includes(f.idIdenticalFm));
    assert.ok(hitIds.includes(f.idIdenticalNoFm));
    assert.ok(hitIds.includes(f.idIdenticalUnmatchedFm));
    assert.ok(hitIds.includes(f.idDiffering));

    // Identical pairs resolve to their canonical copy in search hits.
    assert.equal(kw.hits.find((h) => h.decisionId === f.idIdenticalFm)?.project, "beta");
    assert.equal(kw.hits.find((h) => h.decisionId === f.idIdenticalNoFm)?.project, "beta");
    assert.equal(kw.hits.find((h) => h.decisionId === f.idIdenticalUnmatchedFm)?.project, "beta");

    // Exact-ID search never returns two hits for an identical or differing pair.
    const exactFm = await decisionSearch(f.settings, f.idIdenticalFm, { vault: "sys", limit: 20 });
    assert.equal(exactFm.hits.length, 1);
    assert.equal(exactFm.hits[0]?.project, "beta");

    const exactDiff = await decisionSearch(f.settings, f.idDiffering, { vault: "sys", limit: 20 });
    assert.equal(exactDiff.hits.length, 1);

    // Search for a word unique to beta's interpretation still finds the differing decision.
    const diffUnique = await decisionSearch(f.settings, "unverified", { vault: "sys", limit: 20 });
    assert.deepEqual(
      diffUnique.hits.map((h) => ({ id: h.decisionId, project: h.project })),
      [{ id: f.idDiffering, project: "beta" }],
    );

    // Unscoped search using a copy-specific indexed field (project folder slug "alpha") still matches the decision
    // and displays the canonical copy ("beta") instead of erasing the match before FTS.
    const copySpecific = await decisionSearch(f.settings, "alpha protocol", { vault: "sys", limit: 20 });
    assert.deepEqual(
      copySpecific.hits.map((h) => ({ id: h.decisionId, project: h.project, key: h.recordKey })),
      [{ id: f.idIdenticalFm, project: "beta", key: "file:sys:active:beta/2026-04-10-fm.md" }],
    );

    // Search scoped strictly to alpha still finds alpha's copy of an identical decision.
    const alphaOnly = await decisionSearch(f.settings, "protocol", { vault: "sys", projects: ["alpha"], limit: 20 });
    assert.deepEqual(
      alphaOnly.hits.map((h) => ({ id: h.decisionId, project: h.project })),
      [{ id: f.idIdenticalFm, project: "alpha" }],
    );

    // Related newer amendments list idIdenticalFm once (not twice).
    const baseSearch = await decisionSearch(f.settings, "baseline", { vault: "sys", limit: 20 });
    assert.deepEqual(
      baseSearch.relatedNewer.map((r) => ({ id: r.decisionId, project: r.project })),
      [{ id: f.idIdenticalFm, project: "beta" }],
    );
  });

  it("reports live duplicate decision IDs as warnings in projectCheck without touching disk or warning on archive/evidence copies", () => {
    const f = buildFixture();
    // stateDir does not exist yet: projectCheck must stay strictly read-only and create nothing.
    assert.equal(existsSync(f.stateDir), false);

    const chk = projectCheck(f.settings);
    assert.equal(chk.ok, true, `unexpected errors: ${JSON.stringify(chk.errors)}`);
    assert.equal(existsSync(f.stateDir), false, "projectCheck must not create stateDir or index files");

    const idWarnings = chk.warnings.filter((w) => w.includes("Decision ID "));
    assert.equal(idWarnings.length, 4, `expected 4 live duplicate warnings, got: ${JSON.stringify(idWarnings)}`);
    assert.ok(idWarnings.some((w) => w.includes(f.idIdenticalFm) && w.includes("identical")));
    assert.ok(idWarnings.some((w) => w.includes(f.idIdenticalNoFm) && w.includes("identical")));
    assert.ok(idWarnings.some((w) => w.includes(f.idIdenticalUnmatchedFm) && w.includes("identical")));
    assert.ok(idWarnings.some((w) => w.includes(f.idDiffering) && w.includes("differing")));
    assert.ok(
      !idWarnings.some((w) => w.includes(f.idEvidenceOnly)),
      "evidence/ and archived copies must not warn as live duplicates",
    );
  });

  it("collapses identical copies before semantic scoring and deduplicates differing copies in semantic hits", async (t) => {
    const f = buildFixture();
    /** @type {Record<string, Record<string, unknown>>[]} */
    const seenCandidateBatches = [];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const candidates = /** @type {Record<string, Record<string, unknown>>} */ (body.state.untrusted.candidates);
      seenCandidateBatches.push(candidates);
      const answers = body.questions.admit
        ? {
            admit: {
              type: "choice",
              probabilities: {
                ...Object.fromEntries(
                  Object.entries(candidates).map(([id, card]) => [
                    id,
                    JSON.stringify(card).includes("unverified") ? 0.5 : 0.2,
                  ]),
                ),
                none: 0.05,
              },
            },
          }
        : Object.fromEntries(Object.keys(candidates).map((id) => [id, { type: "noul", noul: 0.9 }]));
      response.end(JSON.stringify({ answers }));
    }).listen(0, "127.0.0.1");
    t.after(
      () =>
        new Promise((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => (err ? reject(err) : resolve(undefined)));
        }),
    );
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== "string");

    const semCfgPath = join(f.root, "settings-semantic.json");
    writeFileSync(
      semCfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        unassignedRoot: join(f.root, "unassigned"),
        classifier: { url: `http://127.0.0.1:${addr.port}`, model: "fixture-model" },
        vaults: {
          sys: {
            root: f.sysRoot,
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const semSettings = loadSettings({ configPath: semCfgPath, stateDir: f.stateDir });
    const result = await decisionSearch(semSettings, "quartz", { vault: "sys", semantic: true, limit: 20 });

    assert.equal(result.mode, "semantic");
    assert.ok(seenCandidateBatches.length >= 1);
    const candidateCount = Object.keys(seenCandidateBatches[0] ?? {}).length;
    // 6 distinct active decisions + 1 extra differing copy = 7 (the 3 identical duplicates collapse before scoring).
    assert.equal(candidateCount, 7);

    const hitIds = result.hits.map((h) => h.decisionId);
    assert.equal(
      hitIds.length,
      new Set(hitIds).size,
      `duplicate decisionId in semantic hits: ${JSON.stringify(hitIds)}`,
    );
    assert.equal(result.hits.find((h) => h.decisionId === f.idDiffering)?.project, "beta");
    assert.equal(result.hits.find((h) => h.decisionId === f.idIdenticalFm)?.project, "beta");
  });

  it("collapses identical copies before applying the semantic shortlist budget while keeping copy-specific evidence", async (t) => {
    const f = buildFixture();
    const idDup = makeId();
    const idOther = makeId();
    const idNoise = makeId();
    const alphaDec = join(f.sysRoot, "projects", "alpha", "decisions");
    const betaDec = join(f.sysRoot, "projects", "beta", "decisions");

    // Three byte-identical copies of idDup across alpha and beta; frontmatter names beta as owner.
    // The text itself does not mention "alpha", so matching "alpha" requires copy-specific metadata_tokens.
    const dupMd = makeDecisionMd({
      id: idDup,
      project: "beta",
      date: "2026-04-26",
      title: "Zirconium primary rule",
      answer: "Zirconium zirconium primary policy.",
    });
    writeFileSync(join(alphaDec, "2026-04-26-dup-a.md"), dupMd);
    writeFileSync(join(alphaDec, "2026-04-26-dup-b.md"), dupMd);
    writeFileSync(join(betaDec, "2026-04-26-dup.md"), dupMd);

    // Distinct decision matching "zirconium" with lower lexical frequency than idDup.
    writeFileSync(
      join(betaDec, "2026-04-27-other.md"),
      makeDecisionMd({
        id: idOther,
        project: "beta",
        date: "2026-04-27",
        title: "Zirconium companion rule",
        answer: "Companion policy for teams.",
      }),
    );
    // Unrelated decision so the collapsed corpus exceeds directScanMax=2 and triggers lexical shortlisting.
    writeFileSync(
      join(betaDec, "2026-04-28-noise.md"),
      makeDecisionMd({
        id: idNoise,
        project: "beta",
        date: "2026-04-28",
        title: "Unrelated storage note",
        answer: "Keep backups encrypted.",
      }),
    );

    /** @type {string[]} */
    let seenTitles = [];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const candidates = /** @type {Record<string, { title?: string }>} */ (body.state.untrusted.candidates);
      for (const card of Object.values(candidates)) {
        if (card.title) seenTitles.push(card.title);
      }
      const answers = body.questions.admit
        ? {
            admit: {
              type: "choice",
              probabilities: {
                ...Object.fromEntries(Object.keys(candidates).map((id) => [id, 0.4])),
                none: 0.05,
              },
            },
          }
        : Object.fromEntries(Object.keys(candidates).map((id) => [id, { type: "noul", noul: 0.9 }]));
      response.end(JSON.stringify({ answers }));
    }).listen(0, "127.0.0.1");
    t.after(
      () =>
        new Promise((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => (err ? reject(err) : resolve(undefined)));
        }),
    );
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== "string");

    const semCfgPath = join(f.root, "settings-shortlist.json");
    writeFileSync(
      semCfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        unassignedRoot: join(f.root, "unassigned"),
        classifier: {
          url: `http://127.0.0.1:${addr.port}`,
          model: "fixture-model",
          directScanMax: 2,
          shortlistMax: 2,
        },
        vaults: {
          sys: {
            root: f.sysRoot,
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const semSettings = loadSettings({ configPath: semCfgPath, stateDir: f.stateDir });

    // 1) Three identical copies of idDup take only one shortlist slot, so idOther still reaches the classifier.
    seenTitles = [];
    const res = await decisionSearch(semSettings, "zirconium", { vault: "sys", semantic: true, limit: 20 });
    assert.equal(res.coverage.narrowedByLexicalShortlist, true);
    assert.equal(res.coverage.shortlistedFromLexical, 2);
    assert.deepEqual(
      new Set(seenTitles),
      new Set(["Zirconium primary rule", "Zirconium companion rule"]),
      "three identical copies of idDup must take only one shortlist slot so idOther still reaches the classifier",
    );
    assert.equal(res.hits.find((h) => h.decisionId === idDup)?.project, "beta");
    assert.ok(res.hits.some((h) => h.decisionId === idOther));

    // 2) Copy-specific metadata_tokens ("alpha" folder) still brings idDup into the shortlist even though its
    // canonical display copy is in beta and the file text never mentions "alpha".
    seenTitles = [];
    const resCopyTerm = await decisionSearch(semSettings, "alpha zirconium", {
      vault: "sys",
      semantic: true,
      limit: 20,
    });
    assert.deepEqual(new Set(seenTitles), new Set(["Zirconium primary rule", "Zirconium companion rule"]));
    const dupHit = resCopyTerm.hits.find((h) => h.decisionId === idDup);
    assert.equal(dupHit?.project, "beta");
    assert.ok(dupHit?.lexicalMatchedSections?.includes("metadata"));

    // 3) Title-less byte-identical copy under a different filename keeps its alias filename title for lexical
    // shortlisting while still displaying the canonical copy and charging one shortlist slot.
    const idTitleless = makeId();
    const titlelessMd = [
      "---",
      'schema: "pi-decisions.record.v1"',
      `decision_id: "${idTitleless}"`,
      'date: "2026-04-29"',
      'answered_at: "2026-04-29T10:00:00Z"',
      'project: "beta"',
      "---",
      "",
      "## Owner's answer (verbatim, captured)",
      "",
      "> Keep the retention policy unchanged.",
      "",
    ].join("\n");
    writeFileSync(join(betaDec, "2026-04-29-plain.md"), titlelessMd);
    writeFileSync(join(alphaDec, "2026-04-29-vanadium-lantern.md"), titlelessMd);

    seenTitles = [];
    const resFilename = await decisionSearch(semSettings, "vanadium", {
      vault: "sys",
      semantic: true,
      limit: 20,
    });
    assert.equal(resFilename.coverage.narrowedByLexicalShortlist, true);
    assert.equal(resFilename.coverage.shortlistedFromLexical, 2);
    assert.ok(
      seenTitles.includes("2026-04-29-plain"),
      `canonical titleless copy must reach the classifier via its alias filename title; saw ${JSON.stringify(seenTitles)}`,
    );
    const titlelessHit = resFilename.hits.find((h) => h.decisionId === idTitleless);
    assert.equal(titlelessHit?.project, "beta");
    assert.equal(titlelessHit?.title, "2026-04-29-plain");
    assert.ok(titlelessHit?.lexicalMatchedSections?.includes("title"));
  });

  it("traverses verified file keys through differing copies of a hit to reach transitive amendments", async () => {
    const f = buildFixture();
    const idA = makeId();
    const idB = makeId();
    const idC = makeId();
    const alphaDec = join(f.sysRoot, "projects", "alpha", "decisions");
    const betaDec = join(f.sysRoot, "projects", "beta", "decisions");

    writeFileSync(
      join(alphaDec, "2026-04-20-a.md"),
      makeDecisionMd({
        id: idA,
        project: "alpha",
        date: "2026-04-20",
        title: "Amber baseline rule",
        answer: "Use amber baseline settings.",
      }),
    );
    // alpha's copy of B matches the query "amber" directly, with no amendment links.
    writeFileSync(
      join(alphaDec, "2026-04-21-b.md"),
      makeDecisionMd({
        id: idB,
        project: "alpha",
        date: "2026-04-21",
        title: "Amber alpha branch",
        answer: "Keep amber alpha overrides.",
      }),
    );
    // beta's differing copy of B amends A and carries superseded_by C (without matching "amber").
    writeFileSync(
      join(betaDec, "2026-04-21-b.md"),
      [
        "---",
        'schema: "pi-decisions.record.v1"',
        `decision_id: "${idB}"`,
        'date: "2026-04-21"',
        'answered_at: "2026-04-21T10:00:00Z"',
        'project: "beta"',
        `amends: ["${idA}"]`,
        `superseded_by: ["${idC}"]`,
        "---",
        "",
        "# Differing beta amendment",
        "",
        "## Owner's answer (verbatim, captured)",
        "",
        "> Replace the baseline rule.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(betaDec, "2026-04-22-c.md"),
      makeDecisionMd({
        id: idC,
        project: "beta",
        date: "2026-04-22",
        title: "Final replacement",
        answer: "Final policy after all amendments.",
      }),
    );

    const res = await decisionSearch(f.settings, "amber", { vault: "sys", limit: 20 });
    assert.deepEqual(new Set(res.hits.map((h) => h.decisionId)), new Set([idA, idB]));
    assert.deepEqual(
      res.relatedNewer.map((r) => r.decisionId),
      [idC],
      "must traverse through differing beta copy of B to reach C without re-emitting B",
    );
  });

  it("excludes relatedNewer decisions from supplementalLexical before taking the supplemental limit", async (t) => {
    const f = buildFixture();
    const idA = makeId();
    const idB = makeId();
    const idC = makeId();
    const alphaDec = join(f.sysRoot, "projects", "alpha", "decisions");

    writeFileSync(
      join(alphaDec, "2026-04-23-a.md"),
      makeDecisionMd({
        id: idA,
        project: "alpha",
        date: "2026-04-23",
        title: "Cobalt base decision",
        answer: "Baseline cobalt configuration.",
      }),
    );
    writeFileSync(
      join(alphaDec, "2026-04-24-b.md"),
      makeDecisionMd({
        id: idB,
        project: "alpha",
        date: "2026-04-24",
        title: "Cobalt cobalt cobalt amendment",
        answer: "Cobalt cobalt amendment replacing the base.",
        amends: [idA],
      }),
    );
    writeFileSync(
      join(alphaDec, "2026-04-25-c.md"),
      makeDecisionMd({
        id: idC,
        project: "alpha",
        date: "2026-04-25",
        title: "Other cobalt note",
        answer: "Separate cobalt detail.",
      }),
    );

    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const candidates = /** @type {Record<string, { title?: string }>} */ (body.state.untrusted.candidates);
      const titles = Object.values(candidates).map((c) => c.title ?? "");
      if (body.state.stage === "screen" && titles.some((title) => title.includes("amendment"))) {
        response.writeHead(500).end();
        return;
      }
      const answers = Object.fromEntries(
        Object.entries(candidates).map(([id, card]) => [
          id,
          { type: "noul", noul: card.title?.includes("base decision") ? 0.9 : 0.05 },
        ]),
      );
      response.end(JSON.stringify({ answers }));
    }).listen(0, "127.0.0.1");
    t.after(
      () =>
        new Promise((resolve, reject) => {
          server.closeAllConnections();
          server.close((err) => (err ? reject(err) : resolve(undefined)));
        }),
    );
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== "string");

    const semCfgPath = join(f.root, "settings-supplemental.json");
    writeFileSync(
      semCfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        transport: { mode: "local" },
        defaultVault: "sys",
        recordsVault: "sys",
        unassignedRoot: join(f.root, "unassigned"),
        classifier: {
          url: `http://127.0.0.1:${addr.port}`,
          model: "fixture-model",
          maxQuestionsPerBatch: 1,
          lexicalFallbackRows: 1,
        },
        vaults: {
          sys: {
            root: f.sysRoot,
            kind: "system",
            projectsDir: "projects",
            archiveDir: "archive/projects",
            recordsDir: "records",
          },
        },
      }),
    );
    const semSettings = loadSettings({ configPath: semCfgPath, stateDir: f.stateDir });
    const res = await decisionSearch(semSettings, "cobalt", { vault: "sys", semantic: true, deep: true, limit: 20 });

    assert.deepEqual(
      res.hits.map((h) => h.decisionId),
      [idA],
    );
    assert.deepEqual(
      res.relatedNewer.map((r) => r.decisionId),
      [idB],
    );
    assert.deepEqual(
      res.supplementalLexical.map((s) => s.decisionId),
      [idC],
      "supplementalLexical must exclude relatedNewer decisions before applying lexicalFallbackRows",
    );
  });
});
