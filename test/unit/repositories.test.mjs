// A project's reviews folder, the repositories its charter names, and the match from a repository to its project,
// all through the public `project` command.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin");

/** @param {Record<string, unknown>} [extra] */
function setup(extra = {}) {
  const root = tempDir("projects-repositories-test-");
  const configPath = join(root, "settings.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      defaultVault: "main",
      vaults: {
        main: { root: join(root, "v-main"), kind: "system" },
        other: { root: join(root, "v-other"), kind: "personal" },
      },
      ...extra,
    }),
  );
  return { root, configPath, stateDir: join(root, "state"), vault: join(root, "v-main") };
}

/** @param {ReturnType<typeof setup>} env @param {string[]} args @param {NodeJS.ProcessEnv} [vars] */
function project(env, args, vars = {}) {
  return runCommand(join(BIN, "project"), args, {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: env.root,
      PROJECTS_CONFIG: env.configPath,
      PROJECTS_STATE_DIR: env.stateDir,
      ...vars,
    },
  });
}

/**
 * Writes one charter by hand, as an older tool or a person would.
 * @param {ReturnType<typeof setup>} env @param {string} slug @param {string} fields YAML lines
 * @param {{ zone?: string, sealed?: boolean, vault?: string }} [opts]
 */
function charter(env, slug, fields, opts = {}) {
  const dir = join(env.root, opts.vault ?? "v-main", opts.zone ?? "projects", slug);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "PROJECT.md");
  writeFileSync(path, `---\nschema: projects.charter.v1\nstatus: active\n${fields}\n---\n\n# ${slug}\n`);
  if (opts.sealed) writeFileSync(join(dir, SEALED_MANIFEST_FILE), "{}\n");
  return { dir, path };
}

describe("the reviews folder", () => {
  it("project new creates evidence/reviews/ and project path prints it", async () => {
    const env = setup();
    const created = await project(env, ["new", "sample-project"]);
    assert.equal(created.status, 0, created.stderr);
    const reviews = join(env.vault, "projects", "sample-project", "evidence", "reviews");
    assert.equal(existsSync(reviews), true, "project new creates evidence/reviews/");
    for (const name of ["review", "reviews"]) {
      const res = await project(env, ["path", "sample-project", "--class", name]);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, `${reviews}\n`);
    }
  });

  it("project path creates nothing in a project that lacks the folder", async () => {
    const env = setup();
    const { dir } = charter(env, "sample-project", "key: smp");
    const res = await project(env, ["path", "sample-project", "--class", "review"]);
    assert.equal(res.stdout, `${join(dir, "evidence", "reviews")}\n`);
    assert.deepEqual(readdirSync(dir), ["PROJECT.md"]);
  });
});

describe("the repositories a charter names", () => {
  const app = "https://github.com/example-org/sample-app";
  const site = "https://github.com/example-org/sample-site";

  for (const field of ["repo", "repository"]) {
    it(`list, show, and open read one value or a list in ${field}`, async () => {
      const env = setup();
      charter(env, "one-app", `${field}: ${app}`);
      charter(env, "two-apps", `${field}:\n  - ${app}\n  - ${site}`);
      charter(env, "no-app", "key: smp");

      const rows = JSON.parse((await project(env, ["list", "--json"])).stdout);
      assert.deepEqual(
        rows.map((/** @type {any} */ r) => [r.slug, r.repo, r.repos]),
        [
          ["no-app", null, []],
          ["one-app", app, [app]],
          ["two-apps", app, [app, site]],
        ],
      );
      for (const command of ["show", "open"]) {
        const shown = JSON.parse((await project(env, [command, "two-apps", "--json"])).stdout);
        assert.deepEqual([shown.repo, shown.repos], [app, [app, site]], command);
      }
      const text = (await project(env, ["list"])).stdout;
      assert.match(text, /two-apps .* repo=https:\S+sample-app, https:\S+sample-site\n/);
      assert.doesNotMatch(text, /no-app .*repo=/);
    });

    it(`charter set adds and removes values in ${field} and keeps every other byte`, async () => {
      const env = setup();
      const before = "# Keep   this comment\nowner:   'sample owner'  # and this";
      const after = "custom_field: [1,   2]";
      const { path } = charter(env, "sample-project", `${before}\n${field}: ${app}\n${after}`);
      const original = readFileSync(path, "utf8");
      const withValue = (/** @type {string} */ text) => original.replace(`${field}: ${app}`, text);

      const added = await project(env, ["charter", "set", "sample-project", "--add-repo", site, "--add-repo", app]);
      assert.equal(added.status, 0, added.stderr);
      assert.equal(readFileSync(path, "utf8"), withValue(`${field}:\n  - ${app}\n  - ${site}`));

      const removed = await project(env, ["charter", "set", "sample-project", "--remove-repo", app, "--json"]);
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal(readFileSync(path, "utf8"), withValue(`${field}:\n  - ${site}`));
      assert.deepEqual(JSON.parse(removed.stdout).repos, [site]);

      const replaced = await project(env, ["charter", "set", "sample-project", "--repo", app]);
      assert.equal(replaced.status, 0, replaced.stderr);
      assert.equal(readFileSync(path, "utf8"), original);
    });
  }

  it("charter set adds a first value to a charter that names no repository, and can remove the last one", async () => {
    const env = setup();
    const { path } = charter(env, "sample-project", "key: smp");
    const added = await project(env, ["charter", "set", "sample-project", "--add-repo", app]);
    assert.equal(added.status, 0, added.stderr);
    assert.match(readFileSync(path, "utf8"), new RegExp(`key: smp\\nrepo: ${app}\\n---`));
    await project(env, ["charter", "set", "sample-project", "--remove-repo", app]);
    assert.deepEqual(JSON.parse((await project(env, ["show", "sample-project"])).stdout).repos, []);
  });

  it("charter set leaves the file alone when the change is already true", async () => {
    const env = setup();
    const { path } = charter(env, "sample-project", `repo:\n    - "${app}"  # main code`);
    const original = readFileSync(path, "utf8");
    const res = await project(env, ["charter", "set", "sample-project", "--add-repo", app, "--remove-repo", site]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(path, "utf8"), original);
  });

  it("an empty repo beside a filled repository reads and edits repository", async () => {
    const env = setup();
    const { path } = charter(env, "sample-project", `repo:\nrepository: ${app}`);
    const original = readFileSync(path, "utf8");
    const res = await project(env, ["charter", "set", "sample-project", "--add-repo", site, "--json"]);
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout).repos, [app, site]);
    assert.equal(
      readFileSync(path, "utf8"),
      original.replace(`repository: ${app}`, `repository:\n  - ${app}\n  - ${site}`),
    );
  });
});

describe("project path --repo", () => {
  const records = (/** @type {string} */ dir) => join(dir, "evidence", "reviews", ".records", "sample-app.git");
  const find = (/** @type {ReturnType<typeof setup>} */ env, /** @type {string} */ repo, vars = {}) =>
    project(env, ["path", "--repo", repo, "--class", "review-records", "--json"], vars);

  it("prints the review folder and the records store of the project that names the repository, creating neither", async () => {
    const env = setup();
    const { dir } = charter(env, "sample-project", "repo: https://github.com/example-org/sample-app");
    const store = await project(env, ["path", "--repo", "example-org/sample-app", "--class", "review-records"]);
    assert.equal(store.status, 0, store.stderr);
    assert.equal(store.stdout, `${records(dir)}\n`);
    const reviews = await project(env, ["path", "--repo", "example-org/sample-app", "--class", "review"]);
    assert.equal(reviews.stdout, `${join(dir, "evidence", "reviews")}\n`);
    assert.deepEqual(readdirSync(dir), ["PROJECT.md"]);
    assert.equal(existsSync(env.stateDir), false);
  });

  const forms = [
    "sample-app",
    "Sample-App.git",
    "example-org/sample-app",
    "Example-Org/Sample-App.git/",
    "github.com/example-org/sample-app",
    "https://github.com/example-org/sample-app",
    "https://sample-user@github.com/example-org/sample-app.git/",
    "git@github.com:example-org/sample-app.git",
    "ssh://git@github.com:22/example-org/sample-app.git",
  ];
  for (const field of ["repo", "repository"]) {
    it(`matches every form of one value and of a list entry in ${field}`, async () => {
      const env = setup();
      for (const form of forms) {
        for (const value of [`"${form}"`, `["https://github.com/example-org/sample-site", "${form}"]`]) {
          const { dir } = charter(env, "sample-project", `${field}: ${value}`);
          const res = await find(env, "example-org/sample-app");
          assert.equal(res.status, 0, `${value}: ${res.stdout}${res.stderr}`);
          assert.equal(JSON.parse(res.stdout).path, records(dir), value);
        }
      }
    });
  }

  it("accepts every form in the request and prints one store name for all of them", async () => {
    const env = setup();
    const { dir } = charter(env, "sample-project", "repo: https://github.com/example-org/sample-app");
    for (const form of forms) {
      const res = await find(env, form);
      assert.equal(res.status, 0, `${form}: ${res.stdout}${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).path, records(dir), form);
    }
  });

  it("answers with one JSON shape, and an exit code for each result", async () => {
    const env = setup();
    const { dir } = charter(env, "sample-project", "repo: example-org/sample-app");
    charter(env, "twin-a", "repo: example-org/sample-twin");
    charter(env, "twin-b", "repository: [example-org/sample-twin]", { vault: "v-other" });
    charter(env, "old-project", "repo: example-org/sample-sealed", { sealed: true });
    const answer = {
      schema: "projects.repository-path.v1",
      artifactClass: "review-records",
      slug: null,
      vault: null,
      path: null,
      reason: null,
    };

    const matched = await find(env, "https://github.com/Example-Org/Sample-App.git");
    assert.equal(matched.status, 0);
    assert.deepEqual(JSON.parse(matched.stdout), {
      ...answer,
      result: "matched",
      repository: "example-org/sample-app",
      slug: "sample-project",
      vault: "main",
      path: records(dir),
      projects: [{ slug: "sample-project", vault: "main" }],
    });

    const unmatched = await find(env, "example-org/sample-other");
    assert.equal(unmatched.status, 20);
    const { reason: noneReason, ...none } = JSON.parse(unmatched.stdout);
    assert.deepEqual(
      { ...none, reason: null },
      { ...answer, result: "unmatched", repository: "example-org/sample-other", projects: [] },
    );
    assert.match(noneReason, /example-org\/sample-other/);

    const ambiguous = await find(env, "example-org/sample-twin");
    assert.equal(ambiguous.status, 21);
    const { reason: twoReason, ...two } = JSON.parse(ambiguous.stdout);
    assert.deepEqual(
      { ...two, reason: null },
      {
        ...answer,
        result: "ambiguous",
        repository: "example-org/sample-twin",
        projects: [
          { slug: "twin-a", vault: "main" },
          { slug: "twin-b", vault: "other" },
        ],
      },
    );
    assert.match(twoReason, /main\/twin-a, other\/twin-b/);

    const sealed = await find(env, "example-org/sample-sealed");
    assert.equal(sealed.status, 3);
    const { reason: sealedReason, ...closed } = JSON.parse(sealed.stdout);
    assert.deepEqual(
      { ...closed, reason: null },
      {
        ...answer,
        result: "sealed",
        repository: "example-org/sample-sealed",
        slug: "old-project",
        vault: "main",
        projects: [{ slug: "old-project", vault: "main" }],
      },
    );
    assert.match(sealedReason, /sealed/);

    const plain = await project(env, ["path", "--repo", "example-org/sample-other", "--class", "review"]);
    assert.deepEqual([plain.status, plain.stdout, plain.stderr], [20, "", `${noneReason}\n`]);
    const oneVault = await project(env, ["path", "--repo", "sample-twin", "--class", "review", "--vault", "other"]);
    assert.equal(oneVault.status, 0, oneVault.stderr);
  });

  it("matches owners exactly unless repositoryOwners lists both as one account", async () => {
    const strict = setup();
    charter(strict, "sample-project", "repo: https://github.com/old-org/sample-app");
    assert.equal((await find(strict, "example-org/sample-app")).status, 20);
    assert.equal((await find(strict, "sample-app")).status, 0, "a request without an owner matches by name");

    const renamed = setup({ repositoryOwners: ["Example-Org", "old-org"] });
    const { dir } = charter(renamed, "sample-project", "repo: https://github.com/old-org/sample-app");
    const res = await find(renamed, "example-org/sample-app");
    assert.equal(res.status, 0, res.stdout);
    assert.equal(JSON.parse(res.stdout).path, records(dir));
    assert.equal((await find(renamed, "stranger-org/sample-app")).status, 20);
    charter(renamed, "other-project", "repo: https://github.com/stranger-org/sample-site");
    assert.equal((await find(renamed, "example-org/sample-site")).status, 20, "one listed owner is not enough");
  });

  it("never matches an archived project, and prefers a live project to a sealed one", async () => {
    const env = setup();
    charter(env, "old-project", "repo: example-org/sample-app", { zone: "archive/projects" });
    assert.equal((await find(env, "example-org/sample-app")).status, 20);
    charter(env, "sealed-project", "repo: example-org/sample-app", { sealed: true });
    assert.equal((await find(env, "example-org/sample-app")).status, 3);
    charter(env, "live-project", "repo: example-org/sample-app");
    assert.equal(JSON.parse((await find(env, "example-org/sample-app")).stdout).slug, "live-project");
  });

  it("refuses a request that names no repository or no known class with exit code 2", async () => {
    const env = setup();
    charter(env, "sample-project", "repo: example-org/sample-app");
    for (const args of [
      ["--repo", "https://github.com/"],
      ["--repo", "example-org/sample-other", "--class", "wrong"],
      ["sample-project", "--repo", "example-org/sample-app"],
      ["sample-project", "--class", "review-records"],
    ]) {
      const res = await project(env, ["path", ...args]);
      assert.equal(res.status, 2, `${args.join(" ")}: ${res.stdout}${res.stderr}`);
    }
  });

  it("rejects a repositoryOwners value that is not a list of names", async () => {
    const env = setup({ repositoryOwners: "example-org" });
    const res = await find(env, "example-org/sample-app");
    assert.equal(res.status, 2);
    assert.match(res.stderr, /repositoryOwners/);
  });

  it("gives the same answers and exit codes over ssh, using the canonical host's settings", async () => {
    const host = setup({ repositoryOwners: ["example-org", "old-org"] });
    charter(host, "sample-project", "repo: old-org/sample-app");
    charter(host, "twin-a", "repo: sample-twin");
    charter(host, "twin-b", "repo: sample-twin");
    charter(host, "sealed-project", "repo: sample-sealed", { sealed: true });
    const client = setup({
      vaults: {},
      transport: { mode: "ssh" },
      remote: { host: "example.test", identityFile: "/dev/null" },
    });
    writeFileSync(
      join(client.root, "ssh"),
      '#!/bin/sh\nexec "$TEST_RPC" --config "$TEST_CONFIG" --state-dir "$TEST_STATE"\n',
      {
        mode: 0o700,
      },
    );
    const vars = {
      PATH: `${client.root}:${process.env.PATH}`,
      TEST_RPC: join(BIN, "project-rpc"),
      TEST_CONFIG: host.configPath,
      TEST_STATE: host.stateDir,
    };
    for (const [repo, code] of /** @type {[string, number][]} */ ([
      ["example-org/sample-app", 0],
      ["example-org/sample-other", 20],
      ["example-org/sample-twin", 21],
      ["example-org/sample-sealed", 3],
    ])) {
      const local = await find(host, repo);
      const remote = await find(client, repo, vars);
      assert.equal(remote.status, code, `${repo}: ${remote.stdout}${remote.stderr}`);
      assert.equal(remote.stdout, local.stdout);
    }
    assert.equal(existsSync(host.stateDir), false, "the read leaves no state on the host");
  });
});

describe("project check", () => {
  it("warns when two active projects claim the same repository, and only then", async () => {
    const env = setup();
    charter(env, "first-project", "repo: https://github.com/example-org/sample-app");
    charter(env, "second-project", "repository:\n  - example-org/sample-site\n  - Sample-App.git", {
      vault: "v-other",
    });
    charter(env, "other-owner", "repo: [stranger-org/sample-app, stranger-org/sample-app.git]");
    charter(env, "old-project", "repo: example-org/sample-app", { zone: "archive/projects" });
    charter(env, "sealed-project", "repo: example-org/sample-app", { sealed: true });

    const claims = JSON.parse((await project(env, ["check", "--json"])).stdout).warnings.filter(
      (/** @type {string} */ w) => /repository/i.test(w),
    );
    assert.equal(claims.length, 2, claims.join("\n"));
    assert.match(claims[0], /main\/first-project and other\/second-project .*sample-app/);
    assert.match(claims[1], /main\/other-owner and other\/second-project .*sample-app/);
  });
});
