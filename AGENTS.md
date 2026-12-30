# agent-projects instructions

Standalone Node.js ESM package providing six commands: `project`, `project-record`, `project-file-decision`, `project-file-run`, `project-file-review`, and `project-rpc`.

## Writing

- README, CHANGELOG and docs are for people: use the `technical-writing` skill when installed.
- AGENTS.md, prompts and skills are for agents: use `writing-for-agents` when installed, and `skill-writing` too for a skill.
- One idea per paragraph, at most 100 words; detail goes on the reference page.
- Match the siblings of anything you add; name nothing that will go out of date.
- When behavior changes, rewrite the sentences that describe it, and check each against the code.

## Core invariants

- **Stranger-clean repository:** Keep source, tests, docs, `messages.json`, and commits free of personal names, hostnames, home paths, organization names, and external ticket or decision identifiers. A person's own vaults, schema templates, SSH endpoints, and `folderMap` entries live only in their settings file (`PROJECTS_CONFIG`).
- **Universal strict lock order:** Acquire OS-released `node:sqlite` exclusive locks (`<state>/locks/*.lock.sqlite`, never unlinked) strictly in increasing rank order:
  1. `run-<producer>-<id>.lock.sqlite` (origin per-run)
  2. `vault-write.lock.sqlite` (canonical structural mutations, allocations, and commit-time target re-validation)
  3. `dec-<id>.lock.sqlite` or `review-<id>.lock.sqlite` (canonical per-decision or per-review)
  4. `index-<sha16(destParent)>.lock.sqlite` (canonical per-destination index and run commit/rebuild) or `decisions-<vault>-<sha16>.lock.sqlite` (the search index of one vault's decisions)
- **Read-only commands stay read-only:** `list`, `show`, `path`, `check`, `unassigned list`, `ticket list`, and `project-record list` acquire zero mutating locks and create or modify zero files or directories. `open` acquires zero locks and writes only the owner-only session record under the state folder's `sessions/`, never a vault.
- **Sealed projects never mutate:** Presence of `.sealed-historical-manifest.json` overrides charter `status`. Direct mutations and decision `interpret` exit `3`; automatic `write` callbacks route to `<unassignedRoot>/<vault>/` without writing inside the sealed folder.
- **Single unified routing table:** `project-file-decision`, `project-file-run`, and `project-file-review` all call `resolveFilingTarget` in `lib/routing.mjs`. A review routes only by the repository it names, never by a folder. Unattested origin paths are normalized to `null` before entering routing; `run.json.project` is never used for routing.
- **Dual-gated run cleanup:** Any source quarantine, rename, or unlink requires BOTH durable `journal.deleteAuthorized === true` AND invocation-level `invokeDelete === true`, preceded by live canonical `run.verify` (complete no-follow tree walk + all required JSONL indexes) and intact source/quarantine drift verification.
- **Skills stand alone:** The pages in `skills/` name only this repository's commands and the skills beside them. Name any other skill or tool with "when one is installed". A skill with text from elsewhere keeps the `LICENSE` of its source in its folder. `lib/skills.mjs` links them, and changes only links that are its own, as `docs/settings.md` defines them.
- **Messages catalog:** Keep all user-facing CLI errors, warnings, notices, help texts, and setup questions in `messages.json`, referenced by key through `lib/messages.mjs`.

## Layout

| Entry or check | Reason                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| `test/lease/`  | Its job runs last and alone, as `script/test-plan.json` says, because it measures how many files run at once. |

## Reference pointers

- Command behavior, exit codes, and routing rules: `docs/reference.md`
- Settings schema (`projects.settings.v1`) and XDG paths: `docs/settings.md`
- Producer wire contracts and SSH RPC framing: `docs/for-package-authors.md`

## Verification

Run `./script/test` before committing. It runs unit, integration, and installed test suites, with each checker of `./script/check` (Biome, strict `tsc --noEmit`, docs-table parity, shellcheck, shfmt, gitleaks, semgrep, osv-scanner) running beside them.
