import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFEST_FILENAME } from "../../lib/run-verify.mjs";
import { loadSettings } from "../../lib/settings.mjs";
import { tempDir } from "../helpers/temp.mjs";

export function makeTmp() {
  return tempDir("projects-runs-test-");
}

/** @param {string} root @param {Record<string, unknown>} [extra] */
export function setupEnv(root, extra = {}) {
  const repoDir = join(root, "code", "alpha-repo");
  const recoveryRoot = join(root, "host-recovery");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(recoveryRoot, { recursive: true });
  const cfgPath = join(root, "settings.json");
  const stateDir = join(root, "state");
  const unassignedRoot = join(stateDir, "unassigned");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: "projects.settings.v1",
      transport: { mode: "local" },
      defaultVault: "sys",
      recordsVault: "sys",
      unassignedRoot,
      hostRecoveryRoots: [recoveryRoot],
      vaults: {
        sys: {
          root: join(root, "v-sys"),
          kind: "system",
          projectsDir: "projects",
          archiveDir: "archive/projects",
          recordsDir: "records",
        },
      },
      folderMap: [{ path: repoDir, project: "alpha", vault: "sys" }],
      ...extra,
    }),
  );
  return { settings: loadSettings({ configPath: cfgPath, stateDir }), repoDir, recoveryRoot, unassignedRoot, stateDir };
}

/** @param {string} parentDir @param {{ id: string, producer: string, cwd: string, state?: string, extraFiles?: boolean }} o */
export function createSampleRun(parentDir, { id, producer, cwd, state = "succeeded", extraFiles = true }) {
  const folder = join(parentDir, `2026-11-26T04-05-25Z-${id}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "run.json"),
    JSON.stringify({
      schema: "delegated-run.v1",
      id,
      producer,
      cwd,
      project: "SPOOFED-CHILD-PROJECT",
      state,
      startedAt: "2026-11-26T04:05:25Z",
      endedAt: "2026-11-26T04:06:00Z",
      links: { record: `rec-${id}` },
    }),
  );
  writeFileSync(join(folder, "result.md"), "# Done\n");
  if (extraFiles) {
    // Escaped uppercase filename, colliding reserved payload/ dir & file, colliding .projects-filing-manifest.json, empty escaped dir, and safe internal relative symlink!
    writeFileSync(join(folder, "UpperCase Report.TXT"), "hello uppercase");
    mkdirSync(join(folder, "payload", "nested"), { recursive: true });
    writeFileSync(join(folder, "payload", "nested", "inner.txt"), "inside source payload");
    writeFileSync(join(folder, MANIFEST_FILENAME), "source-owned manifest collision");
    mkdirSync(join(folder, "EmptyBadDir"), { recursive: true });
    chmodSync(join(folder, "EmptyBadDir"), 0o700);
    mkdirSync(join(folder, "cache.v1"), { recursive: true });
    writeFileSync(join(folder, "cache.v1", "entry.bin"), "dot-in-dir-name");
    symlinkSync("result.md", join(folder, "latest-link.md"));
  }
  return folder;
}
