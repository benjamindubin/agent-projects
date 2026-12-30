import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { listCanonicalProjects, SEALED_MANIFEST_FILE, verifySealedManifest } from "../../lib/charter.mjs";
import { sha256 } from "../../lib/io.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { charterSet } from "../../lib/tickets.mjs";
import { tempDir } from "../helpers/temp.mjs";

function makeTmp() {
  return tempDir("projects-charter-test-");
}

/** @param {string} root @param {Record<string, unknown>} [extra] */
function writeConfig(root, extra = {}) {
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "main",
      recordsVault: "main",
      charterSchemas: [
        { schema: "projects.charter.v1" },
        { schema: "custom.document.v1", requiredFields: { doc_type: "charter" } },
      ],
      vaults: {
        main: {
          root: join(root, "vault-main"),
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
        personal: {
          root: join(root, "vault-personal"),
          kind: "personal",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
      ...extra,
    }),
  );
  return loadSettings({ configPath: cfgPath, stateDir });
}

describe("charter enumeration, AST edits, uniqueness, and sealed manifests", () => {
  it("enumerates only direct canonical projects, ignores nested PROJECT.md, and matches structured charterSchemas", () => {
    const root = makeTmp();
    const settings = writeConfig(root);
    const p1 = join(root, "vault-main", "projects", "alpha");
    mkdirSync(join(p1, "artifacts"), { recursive: true });
    writeFileSync(
      join(p1, "PROJECT.md"),
      "---\nschema: custom.document.v1\ndoc_type: charter\nstatus: active\nrepository: https://example.com/a\ndomain: main\n---\n\n# Alpha\n",
    );
    // Nested historical PROJECT.md must NEVER be enumerated as a project.
    writeFileSync(
      join(p1, "artifacts", "PROJECT.md"),
      "---\nschema: projects.charter.v1\nstatus: active\n---\n# Nested\n",
    );

    const p2 = join(root, "vault-main", "projects", "beta");
    mkdirSync(p2, { recursive: true });
    writeFileSync(
      join(p2, "PROJECT.md"),
      "---\nschema: custom.document.v1\ndoc_type: note\nstatus: active\n---\n\n# Beta\n",
    );

    const list = listCanonicalProjects(settings);
    assert.equal(list.length, 2);
    const alpha = list.find((p) => p.slug === "alpha");
    const beta = list.find((p) => p.slug === "beta");
    assert.ok(alpha && beta);
    assert.equal(alpha.schemaMatched, true);
    assert.equal(alpha.repoField, "repository");
    assert.equal(alpha.vaultField, "domain");
    assert.equal(beta.schemaMatched, false);
  });

  it("preserves untouched frontmatter lines, comments, unknown keys, and body bytes byte-for-byte", async () => {
    const root = makeTmp();
    const settings = writeConfig(root);
    const p1 = join(root, "vault-main", "projects", "alpha");
    mkdirSync(p1, { recursive: true });
    const body = "\n# Alpha Charter\n\nKeep   exact   spacing & Unicode: café — 100% intact.\n";
    const original = [
      "---",
      "# top comment preserved",
      "schema: projects.charter.v1",
      "status: active",
      "custom_unknown_flag: keep-me",
      "repository: https://example.com/alpha.git",
      "---",
      body,
    ].join("\n");
    writeFileSync(join(p1, "PROJECT.md"), original);

    const updated = await charterSet(settings, "alpha", {
      key: "alp",
      generateProjectId: true,
      repo: "https://example.com/alpha-v2.git",
      addKnowledgePointers: [{ path: "knowledge/arch.md", why: "architecture" }],
      addRelated: ["beta"],
      addAliases: ["alpha-old"],
    });
    assert.equal(updated.key, "alp");
    assert.match(String(updated.projectId), /^prj-[a-f0-9]{26}$/);
    assert.equal(updated.repo, "https://example.com/alpha-v2.git");
    assert.deepEqual(updated.aliases, ["alpha-old"]);

    const afterRaw = readFileSync(join(p1, "PROJECT.md"), "utf8");
    assert.ok(afterRaw.includes("# top comment preserved"), "YAML comment preserved");
    assert.ok(afterRaw.includes("custom_unknown_flag: keep-me"), "unknown key preserved");
    assert.ok(afterRaw.includes("repository: https://example.com/alpha-v2.git"), "preserved repository field name");
    assert.ok(afterRaw.endsWith(body), "Markdown body preserved byte-for-byte");

    // CRLF frontmatter preserves exact CRLF line endings and EVERY untouched byte verbatim!
    const pCrlf = join(root, "vault-main", "projects", "crlf-proj");
    mkdirSync(pCrlf, { recursive: true });
    const crlfPrefix =
      "---\r\n# keep this CRLF comment\r\nschema: projects.charter.v1\r\nstatus: active  # inline spacing\r\ncustom_quote: 'exact-single'\r\n";
    const crlfSuffix = 'custom_tail: "kept"\r\n---\r\n\r\n# CRLF Body\r\nLine two\r\n';
    writeFileSync(join(pCrlf, "PROJECT.md"), `${crlfPrefix}owner: old-owner\r\n${crlfSuffix}`);
    await charterSet(settings, "crlf-proj", { owner: "new-owner" });
    const crlfAfter = readFileSync(join(pCrlf, "PROJECT.md"), "utf8");
    assert.equal(crlfAfter, `${crlfPrefix}owner: new-owner\r\n${crlfSuffix}`);
  });

  it("keeps the next field and its comments when changing adjacent block values", async () => {
    const root = makeTmp();
    const settings = writeConfig(root);
    const project = join(root, "vault-main", "projects", "alpha");
    mkdirSync(project, { recursive: true });
    const path = join(project, "PROJECT.md");
    const prefix = "---\r\nschema: projects.charter.v1\r\n";
    const suffix = "# Keep this comment\r\nkey: alp\r\nowner: old  # Keep this too\r\n---\r\n# Body\r\n";
    writeFileSync(path, `${prefix}aliases:\r\n  - old\r\npurpose: |\r\n  Old purpose\r\n${suffix}`);
    await charterSet(settings, "alpha", { addAliases: ["new"], purpose: "New purpose" });
    assert.equal(
      readFileSync(path, "utf8"),
      `${prefix}aliases:\r\n  - old\r\n  - new\r\npurpose: New purpose\r\n${suffix}`,
    );
    await charterSet(settings, "alpha", { owner: "new" });
    assert.match(readFileSync(path, "utf8"), /owner: new {2}# Keep this too\r\n/);
  });

  it("refuses unsupported flow frontmatter without writing the charter", async () => {
    const root = makeTmp();
    const settings = writeConfig(root);
    const project = join(root, "vault-main", "projects", "alpha");
    mkdirSync(project, { recursive: true });
    const path = join(project, "PROJECT.md");
    const original = "---\n{schema: projects.charter.v1, owner: old, key: alp}\n---\n# Body\n";
    writeFileSync(path, original);
    await assert.rejects(
      () => charterSet(settings, "alpha", { owner: "new" }),
      (err) => /** @type {any} */ (err).code === "invalid_argument",
    );
    assert.equal(readFileSync(path, "utf8"), original);
  });

  it("enforces global key and project_id uniqueness across active, archived, and sealed projects", async () => {
    const root = makeTmp();
    const settings = writeConfig(root);
    const activeDir = join(root, "vault-main", "projects", "alpha");
    const archivedDir = join(root, "vault-personal", "archive", "projects", "legacy");
    mkdirSync(activeDir, { recursive: true });
    mkdirSync(archivedDir, { recursive: true });
    writeFileSync(join(activeDir, "PROJECT.md"), "---\nschema: projects.charter.v1\nstatus: active\n---\n# Alpha\n");
    writeFileSync(
      join(archivedDir, "PROJECT.md"),
      "---\nschema: projects.charter.v1\nstatus: archived\nkey: leg\nproject_id: prj-1111222233334444\n---\n# Legacy\n",
    );

    await assert.rejects(
      () => charterSet(settings, "alpha", { key: "leg" }),
      (err) => /** @type {any} */ (err).code === "key_in_use",
    );
    await assert.rejects(
      () => charterSet(settings, "alpha", { projectId: "prj-1111222233334444" }),
      (err) => /** @type {any} */ (err).code === "project_id_in_use",
    );
  });

  it("verifies sealed manifest read-only and refuses direct charter mutation with exit code 3", async () => {
    const root = makeTmp();
    const settings = writeConfig(root);
    const sealedDir = join(root, "vault-main", "projects", "frozen");
    mkdirSync(sealedDir, { recursive: true });
    const charterContent = "---\nschema: projects.charter.v1\nstatus: active\n---\n# Frozen\n";
    writeFileSync(join(sealedDir, "PROJECT.md"), charterContent);
    writeFileSync(
      join(sealedDir, SEALED_MANIFEST_FILE),
      JSON.stringify({
        file_count: 1,
        files: [{ relpath: "PROJECT.md", size: Buffer.byteLength(charterContent), sha256: sha256(charterContent) }],
      }),
    );

    const okCheck = verifySealedManifest(sealedDir);
    assert.equal(okCheck.ok, true);
    assert.equal(okCheck.verified, 1);

    await assert.rejects(
      () => charterSet(settings, "frozen", { key: "frz" }),
      (err) => /** @type {any} */ (err).code === "project_sealed" && /** @type {any} */ (err).exitCode === 3,
    );
    assert.equal(readFileSync(join(sealedDir, "PROJECT.md"), "utf8"), charterContent);

    const marker = join(sealedDir, SEALED_MANIFEST_FILE);
    const manifestBytes = readFileSync(marker);
    unlinkSync(marker);
    symlinkSync("missing-manifest", marker);
    await assert.rejects(
      () => charterSet(settings, "frozen", { key: "frz" }),
      (err) => /** @type {any} */ (err).exitCode === 3,
    );
    assert.match(verifySealedManifest(sealedDir).errors.join("\n"), /not a regular file/);
    assert.equal(readFileSync(join(sealedDir, "PROJECT.md"), "utf8"), charterContent);
    unlinkSync(marker);
    writeFileSync(
      marker,
      JSON.stringify({ file_count: 1, files: [{ relpath: "PROJECT.md", sha256: sha256(charterContent) }] }),
    );
    assert.match(verifySealedManifest(sealedDir).errors.join("\n"), /invalid size/);
    writeFileSync(marker, manifestBytes);

    // Tamper and verify detection.
    writeFileSync(join(sealedDir, "PROJECT.md"), `${charterContent}\ntampered\n`);
    const badCheck = verifySealedManifest(sealedDir);
    assert.equal(badCheck.ok, false);
    assert.ok(badCheck.errors.some((e) => e.includes("size mismatch") || e.includes("sha256 mismatch")));

    // Restore charter, then verify extra unsealed file AND symlink AND `{}` manifest AND duplicates ALL fail!
    writeFileSync(join(sealedDir, "PROJECT.md"), charterContent);
    writeFileSync(join(sealedDir, "extra-unsealed.md"), "sneaky");
    const extraCheck = verifySealedManifest(sealedDir);
    assert.equal(extraCheck.ok, false);
    assert.ok(extraCheck.errors.some((e) => e.includes("extra unsealed file")));
    rmSync(join(sealedDir, "extra-unsealed.md"));

    symlinkSync("PROJECT.md", join(sealedDir, "sneaky-link.md"));
    const linkCheck = verifySealedManifest(sealedDir);
    assert.equal(linkCheck.ok, false);
    assert.ok(linkCheck.errors.some((e) => e.includes("unexpected unsealed entry")));
    unlinkSync(join(sealedDir, "sneaky-link.md"));

    writeFileSync(join(sealedDir, SEALED_MANIFEST_FILE), "{}");
    const emptyCheck = verifySealedManifest(sealedDir);
    assert.equal(emptyCheck.ok, false);
    assert.ok(emptyCheck.errors.some((e) => e.includes("file_count") || e.includes("files array")));

    writeFileSync(
      join(sealedDir, SEALED_MANIFEST_FILE),
      JSON.stringify({
        file_count: 2,
        files: [
          { relpath: "PROJECT.md", size: Buffer.byteLength(charterContent), sha256: sha256(charterContent) },
          { relpath: "PROJECT.md", size: Buffer.byteLength(charterContent), sha256: sha256(charterContent) },
        ],
      }),
    );
    const dupCheck = verifySealedManifest(sealedDir);
    assert.equal(dupCheck.ok, false);
    assert.ok(dupCheck.errors.some((e) => e.includes("duplicate")));
  });
});
