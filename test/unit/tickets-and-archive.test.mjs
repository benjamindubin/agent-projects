import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { mainProject } from "../../lib/cli.mjs";
import { newOpId } from "../../lib/io.mjs";
import {
  finishPendingFilePublishOp,
  finishPendingProjectNew,
  OP_INTENT_SCHEMA,
  writeOpIntent,
  writeOpPayload,
} from "../../lib/ops.mjs";
import { dispatchRpcOp, identifyCanonicalRequest } from "../../lib/rpc.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import {
  projectArchive,
  projectCheck,
  projectNew,
  projectOpen,
  projectPath,
  ticketClaim,
  ticketClose,
  ticketList,
  ticketNew,
} from "../../lib/tickets.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTmp() {
  return tempDir("projects-tickets-test-");
}

/** @param {string} root */
function makeSettings(root) {
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      vaults: {
        sys: {
          root: join(root, "v-sys"),
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
        per: {
          root: join(root, "v-per"),
          kind: "personal",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
    }),
  );
  return loadSettings({ configPath: cfgPath, stateDir });
}

describe("project lifecycle, path preflight, cross-vault ticket claim/close, and archive", () => {
  it("creates full canonical skeleton including artifacts/, preflights paths, and runs read-only check with zero writes", async () => {
    const root = makeTmp();
    const settings = makeSettings(root);
    const created = await projectNew(settings, { slug: "demo", key: "dm", purpose: "Demo project" });
    assert.equal(existsSync(join(created.dir, "artifacts")), true);
    assert.equal(existsSync(join(created.dir, "design")), true);
    assert.equal(existsSync(join(created.dir, "evidence")), true);
    assert.equal(existsSync(join(created.dir, "maps")), true);
    assert.equal(existsSync(join(created.dir, "work")), true);

    const aliasFolder = projectPath(settings, "demo", { artifactClass: "wayfinder" });
    assert.ok(aliasFolder.path.endsWith("/maps"));
    const aliasMap = projectPath(settings, "demo", { artifactClass: "wayfinder", name: "2026-01-15-effort.md" });
    assert.ok(aliasMap.path.endsWith("/maps/2026-01-15-effort.md"));

    const des = projectPath(settings, "demo", { artifactClass: "design", name: "2026-11-28-cache-choice.md" });
    assert.ok(des.path.endsWith("/design/2026-11-28-cache-choice.md"));
    const desDir = projectPath(settings, "demo", { artifactClass: "designs" });
    assert.ok(desDir.path.endsWith("/design"));

    const mapFile = projectPath(settings, "demo", { artifactClass: "maps", name: "2026-11-28-milestones.md" });
    assert.ok(mapFile.path.endsWith("/maps/2026-11-28-milestones.md"));
    const mapDir = projectPath(settings, "demo", { artifactClass: "map" });
    assert.ok(mapDir.path.endsWith("/maps"));

    const art = projectPath(settings, "demo", { artifactClass: "artifacts", name: "report-v1.pdf" });
    assert.ok(art.path.endsWith("/artifacts/report-v1.pdf"));

    assert.throws(
      () => projectPath(settings, "demo", { artifactClass: "plans", name: "_moc-index.md" }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );
    assert.throws(
      () => projectPath(settings, "demo", { artifactClass: "plans", name: "BadUpper.md" }),
      (err) => /** @type {any} */ (err).code === "vault_guard_blocked",
    );

    // Point check at a fresh nonexistent stateDir to prove zero directories/locks are created by read-only check!
    const roSettings = loadSettings({
      configPath: join(root, "settings.json"),
      stateDir: join(root, "never-created-state"),
    });
    const chk = projectCheck(roSettings);
    assert.equal(chk.ok, true);
    assert.equal(
      existsSync(join(root, "never-created-state")),
      false,
      "read-only check created zero state files/locks",
    );
  });

  it("refuses a tickets folder redirected into a sibling project in the same vault", async () => {
    const settings = makeSettings(makeTmp());
    const origin = await projectNew(settings, { slug: "origin", key: "or" });
    const sibling = await projectNew(settings, { slug: "sibling", key: "si" });
    rmSync(join(origin.dir, "tickets"), { recursive: true });
    symlinkSync(join(sibling.dir, "tickets"), join(origin.dir, "tickets"), "dir");

    await assert.rejects(() => ticketNew(settings, "origin", { title: "Wrong owner" }), { code: "path_escape" });
    assert.equal(existsSync(join(sibling.dir, "tickets", "build", "or-1-wrong-owner.md")), false);
  });

  it("handles legacy suffixed ticket IDs (tk-07a), cross-vault blocked_by checks, claim/close, and archive", async () => {
    const root = makeTmp();
    const settings = makeSettings(root);
    const sysProj = await projectNew(settings, { slug: "core", vault: "sys", key: "cr" });
    const perProj = await projectNew(settings, { slug: "home-plan", vault: "per", key: "tk" });

    // Seed legacy suffixed ticket tk-07a in personal project.
    writeFileSync(
      join(perProj.dir, "tickets", "build", "tk-07a-legacy.md"),
      "---\nschema: projects.ticket.v1\nid: tk-07a\nproject: home-plan\nstatus: open\ntitle: Legacy\n---\n# tk-07a\n",
    );

    // Next allocated ticket in home-plan MUST be tk-8!
    const tNext = await ticketNew(settings, "home-plan", { title: "Follow-up task" });
    assert.equal(tNext.id, "tk-8");

    // Create ticket in sys vault blocked by tk-8 in personal vault (cross-vault!).
    const tBlocked = await ticketNew(settings, "core", { title: "Blocked task", blockedBy: ["tk-8"] });
    assert.equal(tBlocked.id, "cr-1");

    // Claiming cr-1 while tk-8 is open MUST fail closed.
    await assert.rejects(
      () => ticketClaim(settings, "cr-1", { owner: "agent-a" }),
      (err) => /** @type {any} */ (err).code === "ticket_blocked",
    );

    // Close tk-8 (moves to tickets/done/), then claim cr-1 succeeds with default status in-progress!
    const closedBlocker = await ticketClose(settings, "tk-8", { resolution: "completed" });
    assert.ok(closedBlocker.path.includes("/tickets/done/"));
    const claimed = await ticketClaim(settings, "cr-1", { owner: "agent-a" });
    assert.equal(claimed.status, "in-progress");

    // Re-claiming without --force fails closed.
    await assert.rejects(
      () => ticketClaim(settings, "cr-1", { owner: "agent-b" }),
      (err) => /** @type {any} */ (err).code === "ticket_already_claimed",
    );

    // Conflicting file in tickets/done/ refuses ticketClose with exit 4 (target_conflict) and keeps BOTH files intact.
    const tConflict = await ticketNew(settings, "core", { title: "Conflict target" });
    const conflictDest = join(sysProj.dir, "tickets", "done", `${tConflict.id}-conflict-target.md`);
    writeFileSync(conflictDest, "---\nstatus: done\n---\nindependent existing content\n");
    await assert.rejects(
      () => ticketClose(settings, tConflict.id, { resolution: "wont-overwrite" }),
      (err) => /** @type {any} */ (err).code === "target_conflict" && /** @type {any} */ (err).exitCode === 4,
    );
    assert.equal(readFileSync(conflictDest, "utf8"), "---\nstatus: done\n---\nindependent existing content\n");
    assert.equal(existsSync(tConflict.path), true);

    // Open overview works cleanly.
    const opened = projectOpen(settings, "core");
    assert.equal(opened.openTicketsCount, 2);

    // Archive sys project preserves body and sets status: archived.
    const arch = await projectArchive(settings, "core", { reason: "finished" });
    assert.equal(arch.status, "archived");
    assert.equal(existsSync(sysProj.dir), false);
    assert.match(readFileSync(join(arch.archivePath, "PROJECT.md"), "utf8"), /status: archived/);
  });

  it("validates projectNew inputs atomically before touching disk and refuses symlinked tickets/ escapes", async () => {
    const root = makeTmp();
    const settings = makeSettings(root);
    await assert.rejects(
      () => projectNew(settings, { slug: "clean-retry", vault: "sys", status: "bogus" }),
      (err) => /** @type {any} */ (err).code === "invalid_argument" && /** @type {any} */ (err).exitCode === 2,
    );
    assert.equal(
      existsSync(join(root, "v-sys", "projects", "clean-retry")),
      false,
      "refused projectNew created zero directory",
    );
    const created = await projectNew(settings, { slug: "clean-retry", vault: "sys", key: "cr", status: "active" });
    assert.equal(existsSync(created.charterPath), true);

    // Replace tickets/ with a symlink pointing to an outside directory containing a ticket file.
    const outsideDir = join(root, "outside-tickets");
    mkdirSync(join(outsideDir, "build"), { recursive: true });
    writeFileSync(
      join(outsideDir, "build", "cr-99-outside.md"),
      "---\nschema: projects.ticket.v1\nid: cr-99\nproject: clean-retry\nstatus: open\ntitle: Outside\n---\n# Outside\n",
    );
    rmSync(join(created.dir, "tickets"), { recursive: true, force: true });
    symlinkSync(outsideDir, join(created.dir, "tickets"));
    assert.equal(ticketList(settings, "clean-retry").length, 0, "no-follow walk ignores symlinked tickets/");
    await assert.rejects(
      () => ticketClaim(settings, "cr-99", { owner: "agent" }),
      (err) => /** @type {any} */ (err).code === "ticket_not_found",
    );

    // projectCheck emits cataloged warnings from messages.json (e.g. missing key).
    const noKeyProj = await projectNew(settings, { slug: "no-key-proj", vault: "sys" });
    assert.equal(existsSync(noKeyProj.charterPath), true);
    const chk = projectCheck(settings);
    assert.ok(chk.warnings.some((w) => w.includes("no-key-proj") && w.includes("has no key")));
  });

  it("falls back to the first Markdown heading when frontmatter has no title and ignores pointer files without frontmatter", async () => {
    const root = makeTmp();
    const settings = makeSettings(root);
    // Create alpha before beta alphabetically so a pointer file in alpha would be scanned before beta's real ticket.
    const alpha = await projectNew(settings, { slug: "alpha", vault: "sys", key: "al" });
    const beta = await projectNew(settings, { slug: "beta", vault: "sys", key: "bt" });

    // Real-shaped document ticket with no title field in frontmatter (title lives in the first heading).
    const realTicketPath = join(beta.dir, "tickets", "build", "bt-42-sync-settings-from-host.md");
    writeFileSync(
      realTicketPath,
      [
        "---",
        "schema: example.document",
        "doc_type: ticket",
        "date: 2026-11-26",
        "project: beta",
        "id: bt-42",
        "kind: build",
        "status: open",
        "blocked_by: []",
        "claimed_by: null",
        "claimed_at: null",
        "closed_at: null",
        "resolution: null",
        "---",
        "",
        "# bt-42: Sync settings from host",
        "",
        "## Acceptance",
        "",
        "Verify the synced values.",
        "",
      ].join("\n"),
    );

    // Separate ticket bodies verify each heading-extraction rule without later fences masking earlier errors.
    const writeHeadTicket = (/** @type {string} */ id, /** @type {string[]} */ bodyLines) => {
      writeFileSync(
        join(beta.dir, "tickets", "build", `${id}-heading-case.md`),
        [
          "---",
          "schema: example.document",
          "doc_type: ticket",
          `id: ${id}`,
          "project: beta",
          "kind: build",
          "status: open",
          "---",
          "",
          ...bodyLines,
          "",
        ].join("\n"),
      );
    };
    writeHeadTicket("bt-43", [
      "```sh",
      "# comment inside code fence is not a title",
      "``~",
      "# still inside backtick fence after mixed delimiter",
      "```",
      "",
      "\t# tab-indented code is not a heading",
      "# Support C# and strip closing hashes ###",
    ]);
    writeHeadTicket("bt-43a", ["- item", "  # Nested heading", "", "# Real after list heading"]);
    writeHeadTicket("bt-43b", ["- item", "", "    ~~~", "    code", "  ~~~", "", "# Real after list fence"]);
    writeHeadTicket("bt-43c", ["- item", "continued", "  # Nested after lazy line", "", "# Real after lazy line"]);
    writeHeadTicket("bt-43d", ["- > ~~~", "> ~~~", "# Real after quoted fence"]);
    writeHeadTicket("bt-43e", ["- * *", "  # Nested after markers", "", "# Real after markers"]);
    writeHeadTicket("bt-43f", ["# bt-43f:"]);
    writeHeadTicket("bt-43g", ["# BT-43G \u2014 Em-dash ID prefix stripped"]);
    writeHeadTicket("bt-43h", ["# bt-43h:NoSpaceAfterColon"]);

    // Ticket with an explicit frontmatter title keeps frontmatter title over the body heading.
    writeFileSync(
      join(beta.dir, "tickets", "build", "bt-44-explicit-frontmatter-title.md"),
      [
        "---",
        "schema: example.document",
        "doc_type: ticket",
        "id: bt-44",
        "project: beta",
        "kind: build",
        "status: open",
        "title: Frontmatter title wins",
        "---",
        "",
        "# Heading should not override frontmatter",
        "",
      ].join("\n"),
    );

    // Cross-project pointer file with no YAML frontmatter and the same bt-42 prefix in alpha.
    const pointerPath = join(alpha.dir, "tickets", "build", "bt-42-sync-settings-pointer.md");
    const pointerBody = [
      "# Sync settings follow-up",
      "",
      "[BT-42](../../../beta/tickets/build/bt-42-sync-settings-from-host.md) tracks this work. This file is a pointer, not a ticket.",
      "",
    ].join("\n");
    writeFileSync(pointerPath, pointerBody);

    // Non-frontmatter pointer file is never listed, never causes duplicate-ID errors, and never inflates ticket numbering.
    assert.equal(ticketList(settings, "alpha").length, 0);
    const betaTickets = ticketList(settings, "beta");
    assert.equal(betaTickets.length, 11);
    const byId = new Map(betaTickets.map((t) => [t.id, t]));
    assert.equal(byId.get("bt-42")?.title, "Sync settings from host");
    assert.equal(byId.get("bt-43")?.title, "Support C# and strip closing hashes");
    assert.equal(byId.get("bt-43a")?.title, "Real after list heading");
    assert.equal(byId.get("bt-43b")?.title, "Real after list fence");
    assert.equal(byId.get("bt-43c")?.title, "Real after lazy line");
    assert.equal(byId.get("bt-43d")?.title, "Real after quoted fence");
    assert.equal(byId.get("bt-43e")?.title, "Real after markers");
    assert.equal(byId.get("bt-43f")?.title, "bt-43f:");
    assert.equal(byId.get("bt-43g")?.title, "Em-dash ID prefix stripped");
    assert.equal(byId.get("bt-43h")?.title, "NoSpaceAfterColon");
    assert.equal(byId.get("bt-44")?.title, "Frontmatter title wins");

    // projectOpen exposes the heading fallback title too.
    const openedBeta = projectOpen(settings, "beta");
    assert.equal(openedBeta.openTickets.find((t) => t.id === "bt-42")?.title, "Sync settings from host");

    // projectCheck passes with zero duplicate-ID errors despite alpha's pointer file.
    const chk = projectCheck(settings);
    assert.equal(chk.ok, true, JSON.stringify(chk.errors));
    assert.equal(chk.errors.length, 0);

    // Claim updates claimed_by in place on a claimed_by-schema ticket without adding owner:, and ticketList/projectOpen expose it.
    const claimed = await ticketClaim(settings, "bt-42", { owner: "worker-a" });
    assert.equal(claimed.project, "beta");
    assert.equal(claimed.path, realTicketPath);
    assert.equal(claimed.status, "in-progress");
    assert.equal(claimed.owner, "worker-a");
    const claimedRaw = readFileSync(realTicketPath, "utf8");
    assert.match(claimedRaw, /^claimed_by:\s*worker-a$/m);
    assert.doesNotMatch(claimedRaw, /^owner:/m);
    assert.equal(ticketList(settings, "beta").find((t) => t.id === "bt-42")?.owner, "worker-a");
    assert.equal(projectOpen(settings, "beta").openTickets.find((t) => t.id === "bt-42")?.owner, "worker-a");
    await assert.rejects(() => ticketClaim(settings, "bt-42", { owner: "worker-b" }), /worker-a/);
    assert.equal(readFileSync(pointerPath, "utf8"), pointerBody);

    const closed = await ticketClose(settings, "bt-42", { resolution: "verified" });
    assert.equal(closed.project, "beta");
    assert.equal(closed.status, "done");
    assert.ok(closed.path.endsWith("/beta/tickets/done/bt-42-sync-settings-from-host.md"));
    assert.equal(readFileSync(pointerPath, "utf8"), pointerBody);

    // CRLF frontmatter and body lines work identically.
    writeFileSync(
      join(beta.dir, "tickets", "build", "bt-45-crlf-heading.md"),
      "---\r\nschema: example.document\r\nid: bt-45\r\nproject: beta\r\nstatus: open\r\n---\r\n\r\n# CRLF heading title\r\n",
    );
    assert.equal(ticketList(settings, "beta").find((t) => t.id === "bt-45")?.title, "CRLF heading title");

    // A pointer file with a higher number (bt-999) does not affect next ID allocation in beta.
    writeFileSync(join(alpha.dir, "tickets", "build", "bt-999-pointer.md"), "# Pointer only\n");
    const nextTicket = await ticketNew(settings, "beta", { title: "After pointer" });
    assert.equal(nextTicket.id, "bt-46");

    // Malformed YAML frontmatter (duplicate key) and non-mapping YAML (!!timestamp scalar) are NOT listed as tickets,
    // ARE reported by projectCheck, and preserve their filename IDs so ticketNew never reuses them.
    const dupKeyPath = join(beta.dir, "tickets", "build", "bt-50-broken-dup-key.md");
    writeFileSync(dupKeyPath, "---\nid: bt-50\nstatus: open\nstatus: closed\n---\n# Broken duplicate key\n");
    const scalarYamlPath = join(beta.dir, "tickets", "build", "bt-52-timestamp-scalar.md");
    writeFileSync(scalarYamlPath, "---\n!!timestamp 2020-01-01\n---\n# Timestamp scalar\n");

    const listedIds = new Set(ticketList(settings, "beta").map((t) => t.id));
    assert.equal(listedIds.has("bt-50"), false);
    assert.equal(listedIds.has("bt-52"), false);

    // Empty frontmatter (even when the body later contains a `---` rule) and unclosed/truncated frontmatter
    // also count as malformed, not pointers or phantom tickets from body text.
    const emptyFmPath = join(beta.dir, "tickets", "build", "bt-53-empty-frontmatter.md");
    writeFileSync(emptyFmPath, "---\n---\nid: bt-99\n---\n# Empty frontmatter\n");
    const unclosedFmPath = join(beta.dir, "tickets", "build", "bt-54-truncated-frontmatter.md");
    writeFileSync(unclosedFmPath, "---\nid: bt-54\nstatus: open\n");

    const afterEmptyList = new Set(ticketList(settings, "beta").map((t) => t.id));
    assert.equal(afterEmptyList.has("bt-53"), false);
    assert.equal(afterEmptyList.has("bt-99"), false);

    const chkMalformed = projectCheck(settings);
    assert.equal(chkMalformed.ok, false);
    assert.ok(chkMalformed.errors.some((e) => e.includes(dupKeyPath) && e.includes("invalid YAML frontmatter")));
    assert.ok(chkMalformed.errors.some((e) => e.includes(scalarYamlPath) && e.includes("key-value mapping")));
    assert.ok(chkMalformed.errors.some((e) => e.includes(emptyFmPath) && e.includes("closing delimiter")));
    assert.ok(chkMalformed.errors.some((e) => e.includes(unclosedFmPath) && e.includes("closing delimiter")));

    const afterMalformed = await ticketNew(settings, "beta", { title: "After malformed files" });
    assert.equal(afterMalformed.id, "bt-55");

    // Pending ticket.new recovery also refuses to publish when an empty-frontmatter file with a body `---` claims bt-53.
    const emptyPendingOpId = newOpId();
    const emptyPendingTarget = join(beta.dir, "tickets", "build", "bt-53-recovered-ticket.md");
    const emptyPendingPayload = writeOpPayload(
      settings.stateDir,
      emptyPendingOpId,
      "---\nschema: projects.ticket.v1\nid: bt-53\nproject: beta\nstatus: open\ntitle: Recovered\n---\n# Recovered\n",
    );
    const emptyPendingIntent = {
      schema: OP_INTENT_SCHEMA,
      opId: emptyPendingOpId,
      op: "ticket.new",
      payloadDigest: "1".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: "beta",
      projectDir: beta.dir,
      ticketId: "bt-53",
      targetPath: emptyPendingTarget,
      contentSha256: emptyPendingPayload.contentSha256,
      payloadFile: emptyPendingPayload.payloadFile,
      createdAt: "2026-11-26T00:00:00Z",
      result: { id: "bt-53", path: emptyPendingTarget },
    };
    writeOpIntent(settings.stateDir, emptyPendingIntent);
    assert.throws(
      () => finishPendingFilePublishOp(settings, emptyPendingIntent),
      (err) => /** @type {any} */ (err).code === "target_conflict" && /** @type {any} */ (err).exitCode === 4,
    );
    assert.equal(existsSync(emptyPendingTarget), false);

    // Pending ticket.new recovery also refuses to publish when a malformed file at another path claims the same ID.
    const pendingOpId = newOpId();
    const pendingTarget = join(beta.dir, "tickets", "build", "bt-54-recovered-ticket.md");
    const pendingPayload = writeOpPayload(
      settings.stateDir,
      pendingOpId,
      "---\nschema: projects.ticket.v1\nid: bt-54\nproject: beta\nstatus: open\ntitle: Recovered\n---\n# Recovered\n",
    );
    const pendingIntent = {
      schema: OP_INTENT_SCHEMA,
      opId: pendingOpId,
      op: "ticket.new",
      payloadDigest: "0".repeat(64),
      status: "pending",
      vault: "sys",
      projectSlug: "beta",
      projectDir: beta.dir,
      ticketId: "bt-54",
      targetPath: pendingTarget,
      contentSha256: pendingPayload.contentSha256,
      payloadFile: pendingPayload.payloadFile,
      createdAt: "2026-11-26T00:00:00Z",
      result: { id: "bt-54", path: pendingTarget },
    };
    writeOpIntent(settings.stateDir, pendingIntent);
    assert.throws(
      () => finishPendingFilePublishOp(settings, pendingIntent),
      (err) => /** @type {any} */ (err).code === "target_conflict" && /** @type {any} */ (err).exitCode === 4,
    );
    assert.equal(existsSync(pendingTarget), false);
  });

  it("honors claimed_by schema defaults and moveClosedTickets: false locally and over RPC", async () => {
    const tmp = makeTmp();
    const stateDir = join(tmp, "state");
    const sysRoot = join(tmp, "sys");
    mkdirSync(sysRoot, { recursive: true });

    // Settings validation rejects non-boolean moveClosedTickets and non-object extraFields.
    assert.throws(
      () =>
        loadSettings({
          cwd: tmp,
          stateDir,
          proposed: {
            schema: "projects.settings.v1",
            moveClosedTickets: "no",
            vaults: { sys: { root: sysRoot, kind: "system" } },
          },
        }),
      (err) => /** @type {any} */ (err).code === "invalid_settings" && /** @type {any} */ (err).exitCode === 2,
    );
    assert.throws(
      () =>
        loadSettings({
          cwd: tmp,
          stateDir,
          proposed: {
            schema: "projects.settings.v1",
            defaultTicketSchema: { schema: "example.document", extraFields: ["bad"] },
            vaults: { sys: { root: sysRoot, kind: "system" } },
          },
        }),
      (err) => /** @type {any} */ (err).code === "invalid_settings" && /** @type {any} */ (err).exitCode === 2,
    );

    const settings = loadSettings({
      cwd: tmp,
      stateDir,
      proposed: {
        schema: "projects.settings.v1",
        defaultVault: "sys",
        recordsVault: "sys",
        defaultTicketSchema: {
          schema: "example.document",
          extraFields: {
            doc_type: "ticket",
            claimed_by: null,
            claimed_at: null,
            closed_at: null,
            resolution: null,
          },
        },
        moveClosedTickets: false,
        vaults: { sys: { root: sysRoot, kind: "system" } },
      },
    });
    assert.equal(settings.moveClosedTickets, false);

    const gamma = await projectNew(settings, { slug: "gamma", key: "gm" });

    // ticketNew with --owner writes claimed_by (not owner) when extraFields defines claimed_by.
    const t1 = await ticketNew(settings, "gamma", { title: "Keep in place on close", owner: "worker-one" });
    const t1Raw = readFileSync(t1.path, "utf8");
    assert.match(t1Raw, /^claimed_by:\s*worker-one$/m);
    assert.doesNotMatch(t1Raw, /^owner:/m);
    assert.equal(ticketList(settings, "gamma").find((t) => t.id === "gm-1")?.owner, "worker-one");

    // Local ticketClose keeps the file in tickets/build/ and never creates tickets/done/.
    const closedLocal = await ticketClose(settings, "gm-1", { resolution: "fixed in place" });
    assert.equal(closedLocal.path, t1.path);
    assert.equal(existsSync(join(gamma.dir, "tickets", "done")), false);
    const t1ClosedRaw = readFileSync(t1.path, "utf8");
    assert.match(t1ClosedRaw, /^status:\s*done$/m);
    assert.match(t1ClosedRaw, /^resolution:\s*fixed in place$/m);

    // RPC ticket.close with omitted or null moveToDone honors host moveClosedTickets: false.
    const t2 = await ticketNew(settings, "gamma", { title: "Close over RPC in place" });
    assert.match(readFileSync(t2.path, "utf8"), /^claimed_by:\s*null$/m);
    await ticketClaim(settings, "gm-2", { owner: "worker-two" });
    assert.match(readFileSync(t2.path, "utf8"), /^claimed_by:\s*worker-two$/m);
    assert.doesNotMatch(readFileSync(t2.path, "utf8"), /^owner:/m);

    const closedRpc = await dispatchRpcOp(
      settings,
      "ticket.close",
      identifyCanonicalRequest("ticket.close", {
        ticketId: "gm-2",
        status: "done",
        resolution: "rpc in place",
        moveToDone: null,
      }),
    );
    assert.equal(closedRpc.path, t2.path);
    assert.equal(existsSync(join(gamma.dir, "tickets", "done")), false);

    // Explicit moveToDone: true over RPC still moves to tickets/done/.
    const t3 = await ticketNew(settings, "gamma", { title: "Explicit RPC move override" });
    const closedMoved = await dispatchRpcOp(
      settings,
      "ticket.close",
      identifyCanonicalRequest("ticket.close", {
        ticketId: "gm-3",
        status: "done",
        resolution: "moved explicitly",
        moveToDone: true,
      }),
    );
    assert.ok(closedMoved.path.endsWith("/gamma/tickets/done/gm-3-explicit-rpc-move-override.md"));
    assert.equal(existsSync(t3.path), false);
    assert.equal(existsSync(closedMoved.path), true);

    // RPC ticket.close with moveToDone omitted honors host moveClosedTickets: false.
    const t4 = await ticketNew(settings, "gamma", { title: "Close over RPC omitted moveToDone" });
    const closedOmitted = await dispatchRpcOp(
      settings,
      "ticket.close",
      identifyCanonicalRequest("ticket.close", {
        ticketId: "gm-4",
        status: "done",
        resolution: "rpc omitted",
      }),
    );
    assert.equal(closedOmitted.path, t4.path);

    // RPC ticket.close rejects non-boolean/non-null moveToDone before mutating the ticket.
    const t5 = await ticketNew(settings, "gamma", { title: "Reject invalid RPC moveToDone" });
    const t5Before = readFileSync(t5.path, "utf8");
    await assert.rejects(
      () =>
        dispatchRpcOp(
          settings,
          "ticket.close",
          identifyCanonicalRequest("ticket.close", {
            ticketId: "gm-5",
            status: "done",
            resolution: "bad move flag",
            moveToDone: "false",
          }),
        ),
      (err) => /** @type {any} */ (err).code === "invalid_argument" && /** @type {any} */ (err).exitCode === 2,
    );
    assert.equal(readFileSync(t5.path, "utf8"), t5Before);

    // Mixed owner + claimed_by precedence: blank/null owner falls back to claimed_by; populated owner wins.
    const mixedBlankPath = join(gamma.dir, "tickets", "build", "gm-6-mixed-blank-owner.md");
    writeFileSync(
      mixedBlankPath,
      "---\nschema: example.document\nid: gm-6\nproject: gamma\nstatus: open\nowner: null\nclaimed_by: worker-x\n---\n# Mixed blank owner\n",
    );
    assert.equal(ticketList(settings, "gamma").find((t) => t.id === "gm-6")?.owner, "worker-x");
    await ticketClaim(settings, "gm-6", { owner: "worker-y", force: true });
    const mixedBlankAfter = readFileSync(mixedBlankPath, "utf8");
    assert.match(mixedBlankAfter, /^claimed_by:\s*worker-y$/m);
    assert.match(mixedBlankAfter, /^owner:\s*null$/m);

    const mixedPopulatedPath = join(gamma.dir, "tickets", "build", "gm-7-mixed-populated-owner.md");
    writeFileSync(
      mixedPopulatedPath,
      "---\nschema: example.document\nid: gm-7\nproject: gamma\nstatus: open\nowner: worker-a\nclaimed_by: worker-x\n---\n# Mixed populated owner\n",
    );
    assert.equal(ticketList(settings, "gamma").find((t) => t.id === "gm-7")?.owner, "worker-a");
    await ticketClaim(settings, "gm-7", { owner: "worker-b", force: true });
    const mixedPopulatedAfter = readFileSync(mixedPopulatedPath, "utf8");
    assert.match(mixedPopulatedAfter, /^owner:\s*worker-b$/m);
    assert.match(mixedPopulatedAfter, /^claimed_by:\s*worker-x$/m);

    // Malformed ticket filename beyond Number.MAX_SAFE_INTEGER still allocates an exact BigInt successor.
    writeFileSync(
      join(gamma.dir, "tickets", "build", "gm-9007199254740992-broken.md"),
      "---\nid: gm-9007199254740992\nstatus: open\n",
    );
    const bigNext = await ticketNew(settings, "gamma", { title: "After huge malformed id" });
    assert.equal(bigNext.id, "gm-9007199254740993");

    // Pending project.new recovery honors the recorded includeDoneDir even after settings.moveClosedTickets flips,
    // and legacy intents without includeDoneDir default to creating tickets/done/.
    const settingsMoveTrue = loadSettings({
      cwd: tmp,
      stateDir,
      proposed: {
        schema: "projects.settings.v1",
        defaultVault: "sys",
        recordsVault: "sys",
        moveClosedTickets: true,
        vaults: { sys: { root: sysRoot, kind: "system" } },
      },
    });
    const noDoneOpId = newOpId();
    const noDoneDir = join(sysRoot, "projects", "delta");
    const noDoneCharter =
      "---\nschema: projects.charter.v1\nproject_id: prj-deltarecovery01\nslug: delta\nkey: dl\nstatus: active\ncreated: 2026-11-26\n---\n\n# delta\n\nRecovery test.\n";
    const noDonePayload = writeOpPayload(stateDir, noDoneOpId, noDoneCharter);
    const noDoneIntent = {
      schema: OP_INTENT_SCHEMA,
      opId: noDoneOpId,
      op: "project.new",
      payloadDigest: "2".repeat(64),
      status: "pending",
      phase: "staging",
      createdAt: "2026-11-26T00:00:00Z",
      vault: "sys",
      projectSlug: "delta",
      projectDir: noDoneDir,
      includeDoneDir: false,
      contentSha256: noDonePayload.contentSha256,
      payloadFile: noDonePayload.payloadFile,
      result: { slug: "delta", projectId: "prj-deltarecovery01", dir: noDoneDir },
    };
    writeOpIntent(stateDir, noDoneIntent);
    finishPendingProjectNew(settingsMoveTrue, noDoneIntent);
    assert.equal(existsSync(join(noDoneDir, "PROJECT.md")), true);
    assert.equal(existsSync(join(noDoneDir, "tickets", "done")), false);

    const legacyOpId = newOpId();
    const legacyDir = join(sysRoot, "projects", "epsilon");
    const legacyCharter =
      "---\nschema: projects.charter.v1\nproject_id: prj-epsilontest001\nslug: epsilon\nkey: ep\nstatus: active\ncreated: 2026-11-26\n---\n\n# epsilon\n\nLegacy recovery test.\n";
    const legacyPayload = writeOpPayload(stateDir, legacyOpId, legacyCharter);
    const legacyIntent = {
      schema: OP_INTENT_SCHEMA,
      opId: legacyOpId,
      op: "project.new",
      payloadDigest: "3".repeat(64),
      status: "pending",
      phase: "staging",
      createdAt: "2026-11-26T00:00:00Z",
      vault: "sys",
      projectSlug: "epsilon",
      projectDir: legacyDir,
      contentSha256: legacyPayload.contentSha256,
      payloadFile: legacyPayload.payloadFile,
      result: { slug: "epsilon", projectId: "prj-epsilontest001", dir: legacyDir },
    };
    writeOpIntent(stateDir, legacyIntent);
    finishPendingProjectNew(settings, legacyIntent);
    assert.equal(existsSync(join(legacyDir, "tickets", "done")), true);

    // CLI --no-move against a moveClosedTickets: true host keeps the ticket in place.
    const cfgPath = join(tmp, "move-true.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        defaultVault: "sys",
        recordsVault: "sys",
        moveClosedTickets: true,
        vaults: { sys: { root: sysRoot, kind: "system" } },
      }),
    );
    const tCli = await ticketNew(settingsMoveTrue, "epsilon", { title: "CLI no-move ticket" });
    const cliCode = await mainProject([
      "ticket",
      "close",
      tCli.id,
      "--no-move",
      "--resolution",
      "kept via cli",
      "--config",
      cfgPath,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(cliCode, 0);
    assert.equal(existsSync(tCli.path), true);
    assert.equal(existsSync(join(legacyDir, "tickets", "done", `${tCli.id}-cli-no-move-ticket.md`)), false);

    // Explicit moveToDone: true and host-default moveToDone: null conflict in BOTH directions.
    const tNewTrue = await ticketNew(settingsMoveTrue, "epsilon", { title: "New explicit true vs null" });
    const newTrueOpId = newOpId();
    await dispatchRpcOp(
      settingsMoveTrue,
      "ticket.close",
      identifyCanonicalRequest("ticket.close", {
        ticketId: tNewTrue.id,
        status: "done",
        resolution: null,
        moveToDone: true,
        opId: newTrueOpId,
      }),
    );
    await assert.rejects(
      () =>
        dispatchRpcOp(
          settingsMoveTrue,
          "ticket.close",
          identifyCanonicalRequest("ticket.close", {
            ticketId: tNewTrue.id,
            status: "done",
            resolution: null,
            moveToDone: null,
            opId: newTrueOpId,
          }),
        ),
      (err) => /** @type {any} */ (err).code === "op_id_conflict" && /** @type {any} */ (err).exitCode === 4,
    );

    const tNewNull = await ticketNew(settingsMoveTrue, "epsilon", { title: "New null vs explicit true" });
    const newNullOpId = newOpId();
    await dispatchRpcOp(
      settingsMoveTrue,
      "ticket.close",
      identifyCanonicalRequest("ticket.close", {
        ticketId: tNewNull.id,
        status: "done",
        resolution: null,
        moveToDone: null,
        opId: newNullOpId,
      }),
    );
    await assert.rejects(
      () =>
        dispatchRpcOp(
          settingsMoveTrue,
          "ticket.close",
          identifyCanonicalRequest("ticket.close", {
            ticketId: tNewNull.id,
            status: "done",
            resolution: null,
            moveToDone: true,
            opId: newNullOpId,
          }),
        ),
      (err) => /** @type {any} */ (err).code === "op_id_conflict" && /** @type {any} */ (err).exitCode === 4,
    );
  });

  it("matches a real-shaped fixture ticket key set via defaultTicketSchema.fields and protects closed tickets on re-close", async () => {
    const tmp = makeTmp();
    const stateDir = join(tmp, "state");
    const sysRoot = join(tmp, "sys");
    mkdirSync(sysRoot, { recursive: true });

    // Validation rejects unknown keys and invalid values in defaultTicketSchema.fields.
    for (const badFields of [
      { bogus: true },
      { owner: "assignee" },
      { created: "created_at" },
      { decisions: "dec" },
      { includeTitle: "no" },
      ["bad"],
    ]) {
      assert.throws(
        () =>
          loadSettings({
            cwd: tmp,
            stateDir,
            proposed: {
              schema: "projects.settings.v1",
              defaultTicketSchema: { schema: "example.document", fields: badFields },
              vaults: { sys: { root: sysRoot, kind: "system" } },
            },
          }),
        (err) => /** @type {any} */ (err).code === "invalid_settings" && /** @type {any} */ (err).exitCode === 2,
      );
    }

    const schemaSettings = loadSettings({
      cwd: tmp,
      stateDir,
      proposed: {
        schema: "projects.settings.v1",
        defaultVault: "sys",
        recordsVault: "sys",
        moveClosedTickets: false,
        defaultTicketSchema: {
          schema: "example.document",
          fields: {
            owner: "claimed_by",
            created: "date",
            decisions: "decisions",
            includeTitle: false,
          },
          extraFields: {
            doc_type: "ticket",
            date: null,
            blocked_by: [],
            claimed_by: null,
            claimed_at: null,
            closed_at: null,
            resolution: null,
            decisions: [],
          },
        },
        vaults: { sys: { root: sysRoot, kind: "system" } },
      },
    });

    const zeta = await projectNew(schemaSettings, { slug: "zeta", key: "zt" });
    assert.equal(existsSync(join(zeta.dir, "tickets", "done")), false);

    // Seed a real-shaped existing fixture ticket representing the vault's native frontmatter schema.
    const fixturePath = join(zeta.dir, "tickets", "build", "zt-1-existing-fixture.md");
    writeFileSync(
      fixturePath,
      [
        "---",
        "schema: example.document",
        "doc_type: ticket",
        "date: 2026-11-20",
        "project: zeta",
        "id: zt-1",
        "kind: build",
        "status: open",
        "blocked_by: []",
        "claimed_by: null",
        "claimed_at: null",
        "closed_at: null",
        "resolution: null",
        "decisions: []",
        "---",
        "",
        "# zt-1: Existing fixture ticket",
        "",
        "Fixture body.",
        "",
      ].join("\n"),
    );

    // Create two new tickets (plain and with flags) and verify their frontmatter key set matches the fixture exactly.
    const createdPlain = await ticketNew(schemaSettings, "zeta", { title: "Plain schema-matched ticket" });
    const createdWithFlags = await ticketNew(schemaSettings, "zeta", {
      title: "Flagged schema-matched ticket",
      owner: "worker-alpha",
      blockedBy: ["zt-1"],
      relatedDecisions: ["decision-example-1"],
    });

    const listed = new Map(ticketList(schemaSettings, "zeta").map((t) => [t.id, t]));
    const fixtureKeys = Object.keys(listed.get("zt-1")?.frontmatter ?? {}).sort();
    const plainFm = listed.get(createdPlain.id)?.frontmatter ?? {};
    const flaggedFm = listed.get(createdWithFlags.id)?.frontmatter ?? {};

    assert.deepEqual(Object.keys(plainFm).sort(), fixtureKeys);
    assert.deepEqual(Object.keys(flaggedFm).sort(), fixtureKeys);
    assert.equal(Object.hasOwn(plainFm, "title"), false);
    assert.equal(Object.hasOwn(plainFm, "created"), false);
    assert.equal(Object.hasOwn(plainFm, "owner"), false);
    assert.equal(Object.hasOwn(plainFm, "related_decisions"), false);
    assert.match(String(plainFm.date), /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(plainFm.blocked_by, []);
    assert.deepEqual(plainFm.decisions, []);
    assert.equal(listed.get(createdPlain.id)?.title, "Plain schema-matched ticket");
    assert.equal(listed.get(createdWithFlags.id)?.owner, "worker-alpha");
    assert.deepEqual(flaggedFm.blocked_by, ["zt-1"]);
    assert.deepEqual(flaggedFm.decisions, ["decision-example-1"]);

    // Claiming edits only status, claimed_by, and claimed_at; key set stays identical to the fixture.
    await ticketClaim(schemaSettings, createdPlain.id, { owner: "worker-beta" });
    const afterClaimFm = ticketList(schemaSettings, "zeta").find((t) => t.id === createdPlain.id)?.frontmatter ?? {};
    assert.deepEqual(Object.keys(afterClaimFm).sort(), fixtureKeys);
    assert.equal(afterClaimFm.status, "in-progress");
    assert.equal(afterClaimFm.claimed_by, "worker-beta");
    assert.equal(typeof afterClaimFm.claimed_at, "string");
    assert.equal(afterClaimFm.closed_at, null);
    assert.equal(afterClaimFm.resolution, null);

    // Closing edits only status, closed_at, and resolution in place; key set stays identical to the fixture.
    const closed = await ticketClose(schemaSettings, createdPlain.id, { resolution: "shipped" });
    assert.equal(closed.path, createdPlain.path);
    assert.equal(existsSync(join(zeta.dir, "tickets", "done")), false);
    const afterCloseRaw = readFileSync(createdPlain.path, "utf8");
    const afterCloseFm = ticketList(schemaSettings, "zeta").find((t) => t.id === createdPlain.id)?.frontmatter ?? {};
    assert.deepEqual(Object.keys(afterCloseFm).sort(), fixtureKeys);
    assert.equal(afterCloseFm.status, "done");
    assert.equal(afterCloseFm.resolution, "shipped");
    assert.equal(typeof afterCloseFm.closed_at, "string");

    // Re-closing an already-closed ticket without --force is refused with exit 2 and leaves the file unchanged.
    await assert.rejects(
      () => ticketClose(schemaSettings, createdPlain.id, { resolution: "overwrite attempt" }),
      (err) => /** @type {any} */ (err).code === "ticket_already_closed" && /** @type {any} */ (err).exitCode === 2,
    );
    assert.equal(readFileSync(createdPlain.path, "utf8"), afterCloseRaw);

    // Invalid RPC force value is rejected with exit 2 before mutation.
    await assert.rejects(
      () =>
        dispatchRpcOp(
          schemaSettings,
          "ticket.close",
          identifyCanonicalRequest("ticket.close", {
            ticketId: createdPlain.id,
            status: "retired",
            resolution: "bad force",
            moveToDone: null,
            force: "true",
          }),
        ),
      (err) => /** @type {any} */ (err).code === "invalid_argument" && /** @type {any} */ (err).exitCode === 2,
    );
    assert.equal(readFileSync(createdPlain.path, "utf8"), afterCloseRaw);

    // Malformed defaultTicketSchema (e.g. missing schema string) fails validation rather than falling back silently.
    assert.throws(
      () =>
        loadSettings({
          cwd: tmp,
          stateDir,
          proposed: {
            schema: "projects.settings.v1",
            defaultTicketSchema: { fields: { owner: "assignee" } },
            vaults: { sys: { root: sysRoot, kind: "system" } },
          },
        }),
      (err) => /** @type {any} */ (err).code === "invalid_settings" && /** @type {any} */ (err).exitCode === 2,
    );

    // Explicit fields work without matching extraFields, includeTitle: false strips extraFields.title, and extraFields are deep-cloned.
    const mutableExtra = { doc_type: "ticket", title: "Placeholder", tags: ["initial"] };
    const isolatedSettings = loadSettings({
      cwd: tmp,
      stateDir,
      proposed: {
        schema: "projects.settings.v1",
        defaultVault: "sys",
        recordsVault: "sys",
        moveClosedTickets: false,
        defaultTicketSchema: {
          schema: "example.document",
          fields: { owner: "claimed_by", created: "date", decisions: "decisions", includeTitle: false },
          extraFields: mutableExtra,
        },
        vaults: { sys: { root: sysRoot, kind: "system" } },
      },
    });
    mutableExtra.tags.push("mutated-after-load");
    const isolatedTicket = await ticketNew(isolatedSettings, "zeta", {
      title: "Explicit fields isolated",
      owner: "worker-iso",
      relatedDecisions: ["decision-example-2"],
    });
    const isolatedRow = ticketList(isolatedSettings, "zeta").find((t) => t.id === isolatedTicket.id);
    assert.equal(isolatedRow?.title, "Explicit fields isolated");
    assert.equal(isolatedRow?.owner, "worker-iso");
    assert.equal(Object.hasOwn(isolatedRow?.frontmatter ?? {}, "title"), false);
    assert.equal(Object.hasOwn(isolatedRow?.frontmatter ?? {}, "created"), false);
    assert.equal(Object.hasOwn(isolatedRow?.frontmatter ?? {}, "owner"), false);
    assert.equal(Object.hasOwn(isolatedRow?.frontmatter ?? {}, "related_decisions"), false);
    assert.match(String(isolatedRow?.frontmatter.date), /^\d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(isolatedRow?.frontmatter.decisions, ["decision-example-2"]);
    assert.deepEqual(isolatedRow?.frontmatter.tags, ["initial"]);

    // Re-closing with force: true works through RPC and through CLI --force.
    const reclosedRpc = await dispatchRpcOp(
      schemaSettings,
      "ticket.close",
      identifyCanonicalRequest("ticket.close", {
        ticketId: createdPlain.id,
        status: "retired",
        resolution: "superseded via rpc",
        moveToDone: null,
        force: true,
      }),
    );
    assert.equal(reclosedRpc.status, "retired");
    assert.equal(reclosedRpc.resolution, "superseded via rpc");
    assert.equal(reclosedRpc.path, createdPlain.path);

    const schemaCfgPath = join(tmp, "schema-settings.json");
    writeFileSync(
      schemaCfgPath,
      JSON.stringify({
        schema: "projects.settings.v1",
        defaultVault: "sys",
        recordsVault: "sys",
        moveClosedTickets: false,
        vaults: { sys: { root: sysRoot, kind: "system" } },
      }),
    );
    const cliForceCode = await mainProject([
      "ticket",
      "close",
      createdPlain.id,
      "--status",
      "closed",
      "--resolution",
      "reclosed via cli",
      "--force",
      "--config",
      schemaCfgPath,
      "--state-dir",
      stateDir,
      "--json",
    ]);
    assert.equal(cliForceCode, 0);
    const afterCliForce = ticketList(schemaSettings, "zeta").find((t) => t.id === createdPlain.id)?.frontmatter ?? {};
    assert.equal(afterCliForce.status, "closed");
    assert.equal(afterCliForce.resolution, "reclosed via cli");
  });
});
