// Review filing through the public commands: project-file-review, project, and project-rpc behind a stand-in ssh.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SEALED_MANIFEST_FILE } from "../../lib/charter.mjs";
import { newOpId, readJsonl, sha256 } from "../../lib/io.mjs";
import { identifyCanonicalRequest } from "../../lib/rpc.mjs";
import { runCommand } from "../helpers/run-command.mjs";
import { tempDir } from "../helpers/temp.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin");
const PRODUCER = "sample-reviewer";
const ID = `rev-${"1a2b3c4d".repeat(4)}`;
const OTHER_ID = `rev-${"5e6f7a8b".repeat(4)}`;
const NAME = "2026-01-02-pr-12-abc1234-1a2b3c4d.md";
const MARKDOWN = "---\nreview: sample\n---\n\n# Review\r\n\nNo findings – “done”.\n";

/** @param {Record<string, unknown>} [extra] */
function setup(extra = {}) {
  const root = realpathSync(tempDir("projects-reviews-test-"));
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
  return { root, configPath, stateDir: join(root, "state"), inbox: join(root, "state", "unassigned") };
}
/** @typedef {ReturnType<typeof setup>} Env */

/** @param {Env} env @param {NodeJS.ProcessEnv} [vars] @returns {NodeJS.ProcessEnv} */
function environment(env, vars = {}) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: env.root,
    PROJECTS_CONFIG: env.configPath,
    PROJECTS_STATE_DIR: env.stateDir,
    ...vars,
  };
}

/** @param {Env} env @param {string[]} args @param {NodeJS.ProcessEnv} [vars] */
function project(env, args, vars) {
  return runCommand(join(BIN, "project"), args, { cwd: env.root, env: environment(env, vars) });
}

/** @param {Env} env @param {string[]} args */
async function projectOk(env, args) {
  const res = await project(env, [...args, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

/** @param {Record<string, unknown>} [over] */
function request(over = {}) {
  const markdown = typeof over.markdown === "string" ? over.markdown : MARKDOWN;
  return {
    schema: "projects.review-filing.v1",
    id: ID,
    producer: PRODUCER,
    repository: "example-org/sample-app",
    fileName: NAME,
    markdown,
    bytes: Buffer.byteLength(markdown),
    sha256: sha256(Buffer.from(markdown)),
    pullRequest: 12,
    base: "a".repeat(40),
    head: "b".repeat(40),
    ...over,
  };
}

/** @param {Env} env @param {unknown} body @param {NodeJS.ProcessEnv} [vars] */
function fileReview(env, body, vars) {
  return runCommand(join(BIN, "project-file-review"), [], {
    cwd: env.root,
    env: environment(env, vars),
    input: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** @param {{ status: number | null, stdout: string, stderr: string }} res @param {string} location */
function assertReceipt(res, location, body = request()) {
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    res.stdout,
    `${JSON.stringify({ schema: "projects.review-receipt.v1", id: body.id, location, bytes: body.bytes, sha256: body.sha256 })}\n`,
  );
  assert.equal(readFileSync(location, "utf8"), body.markdown);
}

/**
 * Writes a charter by hand, with nothing else in the folder, as an older project has it.
 * @param {Env} env @param {string} slug @param {string} repo @param {{ vault?: string, sealed?: boolean }} [opts]
 */
function charter(env, slug, repo, opts = {}) {
  const dir = join(env.root, `v-${opts.vault ?? "main"}`, "projects", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "PROJECT.md"),
    `---\nschema: projects.charter.v1\nstatus: active\nrepo: ${repo}\n---\n\n# ${slug}\n`,
  );
  if (opts.sealed) seal(dir);
  return dir;
}

/** @param {string} dir */
function seal(dir) {
  writeFileSync(join(dir, SEALED_MANIFEST_FILE), "{}\n");
}

/** @param {string} dir */
const reviewsIn = (dir) => join(dir, "evidence", "reviews");
/** @param {Env} env @param {string} bucket */
const bucketRows = (env, bucket) => readJsonl(join(env.inbox, bucket, "unassigned-index.jsonl"));

/**
 * Kills the command right after its Nth atomic rename, which is how each durable step is published.
 * @param {Env} env @param {number} step @returns {NodeJS.ProcessEnv}
 */
function crashAfter(env, step) {
  const preload = join(env.root, "crash.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
let step = 0;
fs.renameSync = (from, to) => {
  rename(from, to);
  step += 1;
  if (step === ${step}) {
    process.kill(process.pid, "SIGKILL");
    for (;;);
  }
};
syncBuiltinESMExports();
`,
  );
  return { NODE_OPTIONS: `--import=${preload}` };
}

/**
 * Repeats a scenario with a crash after step 1, 2, and so on, until the command survives.
 * @param {(vars: (env: Env) => NodeJS.ProcessEnv) => Promise<{ signal: NodeJS.Signals | null, verify: () => Promise<void> }>} scenario
 */
async function crashEverywhere(scenario) {
  for (let step = 1; ; step += 1) {
    const { signal, verify } = await scenario((env) => crashAfter(env, step));
    if (signal !== "SIGKILL") return step - 1;
    try {
      await verify();
    } catch (err) {
      throw new Error(`after a crash at step ${step}`, { cause: err });
    }
  }
}

/** @param {Env} env @param {string} folder */
async function assertFiledOnce(env, folder) {
  assert.deepEqual(readdirSync(folder), [NAME]);
  // The stand-in seal fails its manifest check, so the exit code says nothing about this review.
  assert.equal(JSON.parse((await project(env, ["check", "--json"])).stdout).stats.pendingOps, 0);
}

describe("filing a review", () => {
  it("writes the unchanged report to the project its repository names and prints one receipt line", async () => {
    const env = setup();
    await projectOk(env, ["new", "sample-project", "--repo", "https://github.com/example-org/sample-app"]);
    const dir = join(env.root, "v-main", "projects", "sample-project");
    const res = await fileReview(env, request());
    assertReceipt(res, join(reviewsIn(dir), NAME));
    assert.equal(res.stderr, "");
    assert.equal(existsSync(env.inbox), false, "nothing goes to the inbox");
  });

  it("creates evidence/reviews/ in an older project that lacks it", async () => {
    const env = setup();
    const dir = charter(env, "sample-project", "sample-app");
    assertReceipt(await fileReview(env, request()), join(reviewsIn(dir), NAME));
  });

  it("accepts a request without pullRequest, base, and head", async () => {
    const env = setup();
    const dir = charter(env, "sample-project", "sample-app");
    const { pullRequest: _p, base: _b, head: _h, ...body } = request();
    assertReceipt(await fileReview(env, body), join(reviewsIn(dir), NAME));
  });

  /** @type {{ name: string, bucket: string, reason: string, charters: [string, string, { vault?: string, sealed?: boolean }?][] }[]} */
  const cases = [
    {
      name: "no project names the repository",
      bucket: "unknown",
      reason: "unknown-repository",
      charters: [["a", "x"]],
    },
    {
      name: "two projects name the repository",
      bucket: "unknown",
      reason: "ambiguous-repository",
      charters: [
        ["a", "sample-app"],
        ["b", "sample-app"],
      ],
    },
    {
      name: "one sealed project names the repository",
      bucket: "other",
      reason: "sealed-project",
      charters: [["a", "sample-app", { sealed: true, vault: "other" }]],
    },
    {
      name: "two sealed projects name the repository",
      bucket: "unknown",
      reason: "sealed-project",
      charters: [
        ["a", "sample-app", { sealed: true }],
        ["b", "sample-app", { sealed: true, vault: "other" }],
      ],
    },
  ];
  for (const { name, bucket, reason, charters } of cases) {
    it(`goes to the ${bucket} bucket of the inbox with ${reason} when ${name}`, async () => {
      const env = setup();
      const dirs = charters.map(([slug, repo, opts]) => charter(env, slug, repo, opts));
      const before = dirs.map((dir) => readdirSync(dir));
      const res = await fileReview(env, request());
      const location = join(env.inbox, bucket, "reviews", NAME);
      assertReceipt(res, location);
      assert.equal(statSync(location).mode & 0o777, 0o600);
      assert.match(res.stderr, new RegExp(`^Review ${PRODUCER}/${ID} .*${bucket}.*${reason}.*${NAME}\n$`));
      const [row, ...rest] = bucketRows(env, bucket);
      assert.deepEqual(rest, []);
      assert.ok(row);
      const { filed_at: filedAt, ...fields } = row;
      assert.match(String(filedAt), /^\d{4}-\d\d-\d\dT/);
      assert.deepEqual(fields, {
        schema: "projects.unassigned-index.v1",
        kind: "review",
        producer: PRODUCER,
        id: ID,
        bucket,
        reason,
        manifest_sha256: request().sha256,
        original_project: null,
        original_vault: null,
        origin_cwd: env.root,
        origin_session_folder: null,
        repository: "example-org/sample-app",
        pull_request: 12,
        base: "a".repeat(40),
        head: "b".repeat(40),
        stored_path: location,
      });
      assert.deepEqual(
        dirs.map((dir) => readdirSync(dir)),
        before,
      );
    });
  }

  it("refuses a malformed request with exit 2 and writes nothing", async () => {
    const env = setup();
    const dir = charter(env, "sample-project", "sample-app");
    for (const [body, detail] of /** @type {[unknown, RegExp][]} */ ([
      ["{", /stdin JSON/],
      [[], /JSON object/],
      [request({ schema: "projects.review-filing.v2" }), /projects\.review-filing\.v1/],
      [request({ id: "rev-123" }), /rev-123/],
      [request({ producer: " " }), /producer/],
      [request({ repository: undefined }), /repository/],
      [request({ repository: "/" }), /repository/],
      [request({ fileName: "../escape.md" }), /fileName/],
      [request({ fileName: "report.txt" }), /fileName/],
      [request({ markdown: "" }), /markdown/],
      [request({ bytes: 1 }), /bytes/],
      [request({ sha256: "0".repeat(64) }), /sha256/],
    ])) {
      const res = await fileReview(env, body);
      assert.equal(res.status, 2, `${JSON.stringify(body)}: ${res.stderr}`);
      assert.match(res.stderr, detail);
      assert.equal(res.stdout, "");
    }
    assert.deepEqual(readdirSync(dir), ["PROJECT.md"]);
    assert.equal(existsSync(env.stateDir), false);
  });

  it("is not available through the read-only relay", async () => {
    const res = await fileReview(setup(), request(), { PROJECTS_RELAY_MODE: "search-broker" });
    assert.deepEqual([res.status, res.stdout], [2, ""]);
  });
});

describe("filing the same review again", () => {
  it("files once and returns the same receipt", async () => {
    const env = setup();
    const dir = charter(env, "sample-project", "sample-app");
    const first = await fileReview(env, request());
    assertReceipt(first, join(reviewsIn(dir), NAME));
    assert.equal((await fileReview(env, request())).stdout, first.stdout);
    await assertFiledOnce(env, reviewsIn(dir));
  });

  it("keeps an inbox review where it is when a charter names its repository later", async () => {
    const env = setup();
    const first = await fileReview(env, request());
    const location = join(env.inbox, "unknown", "reviews", NAME);
    assertReceipt(first, location);
    const dir = charter(env, "sample-project", "sample-app");
    assert.equal((await fileReview(env, request())).stdout, first.stdout);
    assert.equal(existsSync(reviewsIn(dir)), false);
    assert.equal(bucketRows(env, "unknown").length, 1);
  });

  it("follows the project through a rename and an archive", async () => {
    const env = setup();
    await projectOk(env, ["new", "sample-project", "--repo", "example-org/sample-app"]);
    const zone = join(env.root, "v-main");
    assertReceipt(await fileReview(env, request()), join(reviewsIn(join(zone, "projects", "sample-project")), NAME));

    await projectOk(env, ["rename", "sample-project", "renamed-project"]);
    const renamed = join(zone, "projects", "renamed-project");
    assertReceipt(await fileReview(env, request()), join(reviewsIn(renamed), NAME));

    await projectOk(env, ["archive", "renamed-project"]);
    const archived = join(zone, "archive", "projects", "renamed-project");
    assertReceipt(await fileReview(env, request()), join(reviewsIn(archived), NAME));
    await assertFiledOnce(env, reviewsIn(archived));
    assert.equal(existsSync(env.inbox), false);

    // A new project may take the archived one's name, and may then be renamed itself.
    await projectOk(env, ["new", "renamed-project", "--repo", "example-org/sample-app"]);
    await projectOk(env, ["rename", "renamed-project", "third-project"]);
    assertReceipt(await fileReview(env, request()), join(reviewsIn(archived), NAME));

    const next = request({ id: OTHER_ID });
    assertReceipt(await fileReview(env, next), join(reviewsIn(join(zone, "projects", "third-project")), NAME), next);
  });

  it("returns the receipt from a project that was sealed later, without writing in it", async () => {
    const env = setup();
    const dir = charter(env, "sample-project", "sample-app");
    const first = await fileReview(env, request());
    seal(dir);
    assertReceipt(first, join(reviewsIn(dir), NAME));
    assert.equal((await fileReview(env, request())).stdout, first.stdout);
    assert.equal(existsSync(env.inbox), false);
    assert.equal((await fileReview(env, request({ markdown: "Other\n" }))).status, 2);
  });

  it("answers a repeated operation ID with the file's place now", async () => {
    const env = setup();
    await projectOk(env, ["new", "sample-project", "--repo", "example-org/sample-app"]);
    const line = `${JSON.stringify({ op: "review.file", params: identifyCanonicalRequest("review.file", { envelope: request(), opId: newOpId() }) })}\n`;
    const send = async () => {
      const res = await runCommand(join(BIN, "project-rpc"), [], { env: environment(env), input: line });
      return JSON.parse(res.stdout);
    };
    const at = (/** @type {string} */ slug) => join(reviewsIn(join(env.root, "v-main", "projects", slug)), NAME);
    assert.equal((await send()).result?.receipt.location, at("sample-project"));
    await projectOk(env, ["rename", "sample-project", "renamed-project"]);
    assert.equal((await send()).result?.receipt.location, at("renamed-project"));
  });
});

describe("conflicting reviews", () => {
  for (const zone of ["project", "inbox"]) {
    const start = () => {
      const env = setup();
      const folder =
        zone === "project"
          ? reviewsIn(charter(env, "sample-project", "sample-app"))
          : join(env.inbox, "unknown", "reviews");
      return { env, folder };
    };
    /** @param {Env} env @param {string} folder @param {Record<string, unknown>} over */
    const assertRefused = async (env, folder, over) => {
      const res = await fileReview(env, request(over));
      assert.equal(res.status, 2, `${JSON.stringify(over)}: ${res.stdout}${res.stderr}`);
      assert.equal(res.stdout, "");
      assert.match(res.stderr, new RegExp(`^Review file .*${NAME} .*Nothing was written\\.\n$`));
      assert.equal(readFileSync(join(folder, NAME), "utf8"), MARKDOWN);
      await assertFiledOnce(env, folder);
    };

    it(`refuses the same id with other bytes in the ${zone}`, async () => {
      const { env, folder } = start();
      assertReceipt(await fileReview(env, request()), join(folder, NAME));
      await assertRefused(env, folder, { markdown: "# Another review\n" });
      await assertRefused(env, folder, { markdown: "# Another review\n", fileName: "another-name.md" });
    });

    it(`refuses another id with the same file name in the ${zone}, even with the same bytes`, async () => {
      const { env, folder } = start();
      assertReceipt(await fileReview(env, request()), join(folder, NAME));
      await assertRefused(env, folder, { id: OTHER_ID, markdown: "# Another review\n" });
      await assertRefused(env, folder, { id: OTHER_ID });
      await assertRefused(env, folder, { producer: "another-reviewer" });
    });

    it(`keeps the file name for an interrupted filing in the ${zone}`, async () => {
      const { env, folder } = start();
      assert.equal((await fileReview(env, request(), crashAfter(env, 2))).signal, "SIGKILL");
      assert.equal(existsSync(folder), false);
      const res = await fileReview(env, request({ id: OTHER_ID }));
      assert.equal(res.status, 2, res.stdout);
      assert.equal((await projectOk(env, ["recover-ops"])).recovered.length, 1);
      assertReceipt(await fileReview(env, request()), join(folder, NAME));
    });
  }

  it("refuses a file name that a file outside the tool's records already uses", async () => {
    const env = setup();
    const folder = reviewsIn(charter(env, "sample-project", "sample-app"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, NAME), "written by hand\n");
    assert.equal((await fileReview(env, request())).status, 2);
    assert.equal(readFileSync(join(folder, NAME), "utf8"), "written by hand\n");
  });

  it("refuses to confirm a filed report that was edited", async () => {
    const env = setup();
    const folder = reviewsIn(charter(env, "sample-project", "sample-app"));
    assertReceipt(await fileReview(env, request()), join(folder, NAME));
    appendFileSync(join(folder, NAME), "edited\n");
    assert.equal((await fileReview(env, request())).status, 2);
  });
});

describe("interrupted and simultaneous reviews", () => {
  for (const zone of ["project", "inbox"]) {
    for (const recovery of ["recover-ops", "the same request"]) {
      it(`${recovery} finishes a filing to the ${zone} after a crash at any durable step`, async () => {
        const steps = await crashEverywhere(async (vars) => {
          const env = setup();
          const folder =
            zone === "project"
              ? reviewsIn(charter(env, "sample-project", "sample-app"))
              : join(env.inbox, "unknown", "reviews");
          return {
            signal: (await fileReview(env, request(), vars(env))).signal,
            verify: async () => {
              if (recovery === "recover-ops") {
                assert.deepEqual((await projectOk(env, ["recover-ops"])).failed, []);
                assert.equal((await projectOk(env, ["check"])).stats.pendingOps, 0);
              }
              assertReceipt(await fileReview(env, request()), join(folder, NAME));
              await assertFiledOnce(env, folder);
              if (zone === "inbox") assert.equal(bucketRows(env, "unknown").length, 1);
            },
          };
        });
        assert.ok(steps >= (zone === "project" ? 5 : 6), `the crash reached ${steps} steps`);
      });
    }
  }

  it("files to the inbox when the project was sealed during an interrupted filing", async () => {
    for (const bucket of ["main", "unknown"]) {
      const env = setup();
      const dir = charter(env, "sample-project", "sample-app");
      assert.equal((await fileReview(env, request(), crashAfter(env, 2))).signal, "SIGKILL");
      seal(dir);
      if (bucket === "unknown") charter(env, "another-project", "sample-app", { sealed: true });
      const location = join(env.inbox, bucket, "reviews", NAME);
      assertReceipt(await fileReview(env, request()), location);
      assert.deepEqual((await projectOk(env, ["recover-ops"])).failed, []);
      await assertFiledOnce(env, dirname(location));
      assert.equal(existsSync(reviewsIn(dir)), false);
    }
  });

  it("keeps the receipt after a crash at any step of a rename or an archive", async () => {
    for (const [args, moved] of /** @type {[string[], string][]} */ ([
      [["rename", "sample-project", "renamed-project"], "projects/renamed-project"],
      [["archive", "sample-project"], "archive/projects/sample-project"],
    ])) {
      const steps = await crashEverywhere(async (vars) => {
        const env = setup();
        await projectOk(env, ["new", "sample-project", "--repo", "example-org/sample-app"]);
        const source = join(env.root, "v-main", "projects", "sample-project");
        assertReceipt(await fileReview(env, request()), join(reviewsIn(source), NAME));
        return {
          signal: (await project(env, args, vars(env))).signal,
          verify: async () => {
            assert.deepEqual((await projectOk(env, ["recover-ops"])).failed, []);
            const dir = existsSync(source) ? source : join(env.root, "v-main", moved);
            assertReceipt(await fileReview(env, request()), join(reviewsIn(dir), NAME));
            assert.equal(existsSync(env.inbox), false);
          },
        };
      });
      assert.ok(steps >= 5, `the crash reached ${steps} steps`);
    }
  });

  it("finishes an interrupted filing before its project is archived", async () => {
    // Steps 2 to 4 leave the intent alone, then the file, then the pin as well.
    for (const step of [2, 3, 4]) {
      const env = setup();
      await projectOk(env, ["new", "sample-project", "--repo", "example-org/sample-app"]);
      await projectOk(env, ["recover-ops"]); // Writes the list of finished operations, which is a step of its own.
      assert.equal((await fileReview(env, request(), crashAfter(env, step))).signal, "SIGKILL");
      await projectOk(env, ["archive", "sample-project"]);
      const folder = reviewsIn(join(env.root, "v-main", "archive", "projects", "sample-project"));
      assertReceipt(await fileReview(env, request()), join(folder, NAME));
      await assertFiledOnce(env, folder);
    }
  });

  it("archives a project whose interrupted filing cannot finish", async () => {
    const env = setup();
    await projectOk(env, ["new", "sample-project", "--repo", "example-org/sample-app"]);
    await projectOk(env, ["recover-ops"]); // Writes the list of finished operations, which is a step of its own.
    assert.equal((await fileReview(env, request(), crashAfter(env, 2))).signal, "SIGKILL");
    const folder = reviewsIn(join(env.root, "v-main", "projects", "sample-project"));
    writeFileSync(join(folder, NAME), "written by hand\n");
    await projectOk(env, ["archive", "sample-project"]);
    const archived = reviewsIn(join(env.root, "v-main", "archive", "projects", "sample-project"));
    assert.equal(readFileSync(join(archived, NAME), "utf8"), "written by hand\n");
  });

  it("files reviews and copies of each that arrive at once, and lists each inbox item", async () => {
    const env = setup();
    const folder = reviewsIn(charter(env, "sample-project", "sample-app"));
    const bodies = Array.from({ length: 8 }, (_, i) =>
      request({
        id: `rev-${String(i).repeat(32)}`,
        fileName: `2026-01-02-abc1234-${i}.md`,
        markdown: `# Review ${i}\n`,
        repository: i < 2 ? "example-org/sample-app" : "example-org/sample-other",
      }),
    );
    const results = await Promise.all(
      [...bodies, ...bodies].map(async (body) => ({ body, res: await fileReview(env, body) })),
    );
    const inbox = join(env.inbox, "unknown", "reviews");
    for (const { body, res } of results) {
      const target = body.repository === "example-org/sample-app" ? folder : inbox;
      assertReceipt(res, join(target, body.fileName), body);
    }
    assert.equal(readdirSync(folder).length, 2);
    assert.deepEqual(
      bucketRows(env, "unknown")
        .map((row) => row.id)
        .sort(),
      bodies.slice(2).map((body) => body.id),
    );
  });
});

describe("filing a review over ssh", () => {
  it("files on the canonical host by its settings, with the same receipts, warnings, and exit codes", async () => {
    const host = setup();
    const dir = charter(host, "sample-project", "sample-app");
    const client = setup({
      vaults: {},
      transport: { mode: "ssh" },
      remote: { host: "example.test", identityFile: "/dev/null" },
    });
    writeFileSync(
      join(client.root, "ssh"),
      '#!/bin/sh\nexec "$TEST_RPC" --config "$TEST_CONFIG" --state-dir "$TEST_STATE"\n',
      { mode: 0o700 },
    );
    const vars = {
      PATH: `${client.root}:${process.env.PATH}`,
      TEST_RPC: join(BIN, "project-rpc"),
      TEST_CONFIG: host.configPath,
      TEST_STATE: host.stateDir,
    };
    const first = await fileReview(client, request(), vars);
    assertReceipt(first, join(reviewsIn(dir), NAME));
    assert.equal((await fileReview(client, request(), vars)).stdout, first.stdout);
    assert.equal((await fileReview(host, request())).stdout, first.stdout, "the host answers alike");
    assert.equal((await fileReview(client, request({ markdown: "# Another review\n" }), vars)).status, 2);

    const lost = request({ id: OTHER_ID, repository: "example-org/sample-other" });
    const unmatched = await fileReview(client, lost, vars);
    assertReceipt(unmatched, join(host.inbox, "unknown", "reviews", NAME), lost);
    assert.match(unmatched.stderr, /unknown-repository/);
    assert.equal(bucketRows(host, "unknown")[0]?.origin_cwd, client.root);
    assert.equal(existsSync(client.stateDir), false, "the client keeps no state");

    const away = await fileReview(client, request(), { ...vars, TEST_RPC: "/usr/bin/false" });
    assert.deepEqual([away.status, away.stdout], [1, ""]);
  });
});

describe("reviews in the unassigned inbox", () => {
  /** @param {string[]} [extra] */
  const assign = (extra = []) => [
    "unassigned",
    "assign",
    ID,
    "--project",
    "sample-project",
    "--kind",
    "review",
    ...extra,
  ];

  it("list and check show it, and assign moves it, keeping its receipt", async () => {
    const env = setup();
    const dir = charter(env, "sample-project", "x");
    assertReceipt(await fileReview(env, request()), join(env.inbox, "unknown", "reviews", NAME));
    assert.match(
      (await project(env, ["unassigned", "list"])).stdout,
      new RegExp(`^\\[unknown\\] review ${ID} \\(unknown-repository\\) -> .*${NAME}\n$`),
    );
    assert.equal((await projectOk(env, ["check"])).stats.unassignedItems, 1);

    const moved = await projectOk(env, assign());
    const location = join(reviewsIn(dir), NAME);
    assert.deepEqual([moved.kind, moved.producer, moved.id, moved.destPath], ["review", PRODUCER, ID, location]);
    assert.deepEqual(bucketRows(env, "unknown"), []);
    assert.deepEqual(readdirSync(join(env.inbox, "unknown", "reviews")), []);
    assert.equal((await projectOk(env, ["check"])).stats.unassignedItems, 0);
    assertReceipt(await fileReview(env, request()), location);
    await assertFiledOnce(env, reviewsIn(dir));
  });

  it("assign leaves the review in the inbox when another one has its file name in the project", async () => {
    for (const markdown of [MARKDOWN, "# Another review\n"]) {
      const env = setup();
      const dir = charter(env, "sample-project", "sample-app");
      const taken = request({ id: OTHER_ID, markdown });
      assertReceipt(await fileReview(env, taken), join(reviewsIn(dir), NAME), taken);
      const waiting = request({ repository: "example-org/sample-other" });
      assertReceipt(await fileReview(env, waiting), join(env.inbox, "unknown", "reviews", NAME), waiting);
      const res = await project(env, assign());
      assert.equal(res.status, 2, res.stdout);
      assert.equal(bucketRows(env, "unknown").length, 1);
      assert.equal(readFileSync(join(reviewsIn(dir), NAME), "utf8"), markdown);
    }
  });

  it("keeps the same id from two producers apart", async () => {
    const env = setup();
    const dir = charter(env, "sample-project", "x");
    const theirs = request({ producer: "another-reviewer", fileName: "another-name.md", markdown: "# Theirs\n" });
    await fileReview(env, request());
    await fileReview(env, theirs);
    assert.equal(bucketRows(env, "unknown").length, 2);
    assert.equal((await project(env, assign())).status, 2, "the id alone is ambiguous");
    await projectOk(env, assign(["--producer", "another-reviewer"]));
    assert.deepEqual(readdirSync(reviewsIn(dir)), ["another-name.md"]);
    assertReceipt(await fileReview(env, theirs), join(reviewsIn(dir), "another-name.md"), theirs);
    assertReceipt(await fileReview(env, request()), join(env.inbox, "unknown", "reviews", NAME));
  });

  it("assign finishes after a crash at any durable step", async () => {
    const steps = await crashEverywhere(async (vars) => {
      const env = setup();
      const dir = charter(env, "sample-project", "x");
      assertReceipt(await fileReview(env, request()), join(env.inbox, "unknown", "reviews", NAME));
      return {
        signal: (await project(env, assign(), vars(env))).signal,
        verify: async () => {
          assert.deepEqual((await projectOk(env, ["recover-ops"])).failed, []);
          // A crash before the intent leaves the review in the inbox.
          if (bucketRows(env, "unknown").length > 0) await projectOk(env, assign());
          assertReceipt(await fileReview(env, request()), join(reviewsIn(dir), NAME));
          await assertFiledOnce(env, reviewsIn(dir));
          assert.deepEqual(readdirSync(join(env.inbox, "unknown", "reviews")), []);
        },
      };
    });
    assert.ok(steps >= 6, `the crash reached ${steps} steps`);
  });
});
