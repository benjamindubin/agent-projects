# For package authors

This page is for authors of programs that hand work to `agent-projects`: a program that captures decisions, a program that runs delegated agents, a program that reviews code, or a client that talks to a canonical host over SSH. It defines each wire format. Command behavior and routing are on [reference.md](reference.md).

| Contract                                                  | Direction                                                 | Format                                                                                         |
| --------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Local project reads](#local-project-reads)               | Your launcher to `project`                                | `projects.settings.v1` in `PROJECTS_CONFIG`                                                    |
| [Repository lookup](#find-a-project-by-repository)        | `project path --repo <owner/name> --json` to your program | `projects.repository-path.v1` on standard output                                               |
| [Decision filing](#decision-filing)                       | Your program to `project-file-decision`                   | `pi-decisions.filing.v1` on standard input, `pi-decisions.receipt.v1` on standard output       |
| [Delegated-run filing](#delegated-run-filing)             | Your program to `project-file-run`                        | A `delegated-run.v1` folder path and environment variables                                     |
| [Review filing](#review-filing)                           | Your program to `project-file-review`                     | `projects.review-filing.v1` on standard input, `projects.review-receipt.v1` on standard output |
| [Origin attestation](#origin-attestation)                 | Your host's records to `project-file-run`                 | `process-run.v1` or a record keyed by run ID, in `hostRecoveryRoots`                           |
| [Run manifest](#run-manifest)                             | Written by `agent-projects`                               | `projects.run-manifest.v1`                                                                     |
| [Run index](#run-index)                                   | Written by `agent-projects`                               | `projects.run-index.v1` rows                                                                   |
| [Unassigned index](#unassigned-index)                     | Written by `agent-projects`                               | `projects.unassigned-index.v1` rows                                                            |
| [Sealed manifest](#sealed-manifest)                       | Your program to `project` and the filing commands         | `.sealed-historical-manifest.json` in the project folder                                       |
| [Move trace](#move-trace)                                 | Written by `agent-projects`                               | `projects.moved.v1`                                                                            |
| [SSH protocol](#ssh-protocol)                             | A client to `project-rpc`                                 | `projects.rpc.v1` lines                                                                        |
| [Search broker relay client](#search-broker-relay-client) | `project` and `project-record` to your relay              | `vault-relay.v1` lines on the Unix socket in `SEARCH_BROKER_SOCKET`                            |
| [Settings and classifier FD](#settings-and-classifier-fd) | A companion runner to `project`                           | `projects.settings.v1` file in `PROJECTS_CONFIG` and `PROJECTS_CLASSIFIER_FD` socketpair       |

## Local project reads

For a local reader, point `PROJECTS_CONFIG` at a `projects.settings.v1` file. Set each vault's [projectPaths](settings.md#vaults) to the exact directories the reader can access. Supply `[]` for a vault with no selected projects. Omission enables discovery across that vault. Set the top-level `recordsVault` to `null` if the reader has no records store.

The launcher supplies and enforces file permissions separately. Readers need traversal through the vault and project parents, not permission to list those parents. They need read access inside selected projects. Use a private state folder for decision indexes. Different selections use separate indexes, but changing a selection does not delete earlier indexes.

The selection covers `project list`, `project show`, `project ticket list`, and `project decision list`, `show`, and `search`. Project identifiers resolve within the selection. Decision counts, keyword matches, classifier requests, and supplemental results use the same selection. Apply these settings where the local commands run. A relay client does not send them to the server.

## Find a project by repository

Run `project path --repo <owner/name> --class <class> --json` to learn where a file about a repository belongs. Use class `review` for the folder of readable reports, or `review-records` for the place of the repository's machine-written records. The command creates nothing. It prints one `projects.repository-path.v1` object:

```json
{
  "schema": "projects.repository-path.v1",
  "result": "matched",
  "repository": "example-org/sample-app",
  "artifactClass": "review-records",
  "slug": "sample-project",
  "vault": "main",
  "path": "/path/to/vault/projects/sample-project/evidence/reviews/.records/sample-app.git",
  "reason": null,
  "projects": [{ "slug": "sample-project", "vault": "main" }]
}
```

| Field           | What it holds                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`        | `projects.repository-path.v1`                                                                                                                         |
| `result`        | `matched`, `unmatched`, `ambiguous`, or `sealed`                                                                                                      |
| `repository`    | The requested repository in lower case, as `owner/name`, or as `name` when the request named no owner                                                 |
| `artifactClass` | The class in lower case                                                                                                                               |
| `slug`, `vault` | The project, when exactly one project decided the result. Set for `matched`, and for `sealed` when one project names the repository. Otherwise `null` |
| `path`          | The absolute path on the computer that holds the vault. `null` unless `result` is `matched`                                                           |
| `reason`        | A sentence that says why there is no path. `null` when `result` is `matched`. Do not parse it                                                         |
| `projects`      | The `slug` and `vault` of each project that decided the result. `[]` for `unmatched`                                                                  |

The exit code is `0` for `matched`, `3` for `sealed`, `20` for `unmatched`, and `21` for `ambiguous`. Any other exit code is a failure, such as an unreachable host, and prints no object. The answers and exit codes are the same in `ssh` mode. The matching rules are in [Repositories](reference.md#repositories).

A later version may add fields to this object. A change that would break a reader gets a new `schema` value.

## Decision filing

Run `project-file-decision` with no arguments, in the folder where the decision was made. Write one JSON request to its standard input and close it. The command resolves that folder, and its Git repository root, as the attested origin. It also passes your `folderMap` to the canonical host, which adds those entries to its own.

Set `PI_SESSION_ID` to the ID of the session that captured the decision. For a `write` with no project in the request, the filer can use the project that session opened on this computer. See [Where automatic filing goes](reference.md#where-automatic-filing-goes) for precedence. In `ssh` mode, the client passes the opened project in `originFolderMap`. The envelope and record bytes stay the same. Without a session ID or local record, routing works as before.

### Request

```json
{
  "schema": "pi-decisions.filing.v1",
  "op": "write",
  "id": "<decision id>",
  "fileName": "2026-01-02-pick-database.md",
  "markdown": "---\nschema: \"pi-decisions.record.v1\"\ndecision_id: \"<decision id>\"\n...",
  "bytes": 412,
  "sha256": "<hex SHA-256 of markdown>",
  "front": { "project": "sample-project", "vault": null, "work": null }
}
```

| Field      | Rule                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| `schema`   | `pi-decisions.filing.v1`                                                                                                |
| `op`       | `write` to create the record, or `interpret` to append an interpretation                                                |
| `id`       | `dec-` followed by 12 lowercase hex digits                                                                              |
| `fileName` | Lowercase kebab-case ending in `.md`, with no folder separators                                                         |
| `markdown` | The full record. Not empty.                                                                                             |
| `bytes`    | The UTF-8 byte length of `markdown`                                                                                     |
| `sha256`   | The lowercase hex SHA-256 of those bytes                                                                                |
| `front`    | Optional. `project`, `vault`, and `work`. Each field you include must equal the same field in the record's frontmatter. |

The record's frontmatter must hold `decision_id` equal to `id`. Routing takes the explicit project and vault from `front`, or from the frontmatter when `front` leaves them out. A request that breaks any rule exits with code `2`.

### Record layout for interpretations

An `interpret` request succeeds only when the stored record has exactly one owner's answer section and the new text keeps it. The new `markdown` must start with the stored record, minus trailing line breaks, followed by a blank line and `## Interpretation (agent-written, not the owner's words)`.

The answer section is found by this layout, line by line:

1. The frontmatter between two `---` lines, then optional blank lines.
2. A title line starting with `# `, then optional blank lines.
3. The line `## Question`.
4. Later, the line `## Owner's answer (verbatim, captured)` and a blank line.
5. One or more lines starting with `>`, then a blank line.
6. A line starting with `Note: `, and any following lines that start with two spaces.
7. The end of the file, or `## Interpretation (agent-written, not the owner's words)` as the next line that is not blank.

### Where the record goes

The canonical host holds the vault-write lock and a per-decision lock, then routes the request with the table in [reference.md](reference.md#routing-precedence). A decision for a project goes to the project's `decisions/` folder. Any other goes to `decisions/` in its unassigned bucket. An existing file for the same `id` is reused, whether it has the same file name, ends in `-<id>.md`, or is named `<id>.md`.

A decision whose project was archived stays in the archive. A `write` with the same bytes returns a receipt for the file there, and different bytes exit with code `2`. An `interpret` request exits with code `1` (`decision_project_archived`), or with code `3` if the project is also sealed.

### Receipt

After writing, the host reads the file back and compares its size and SHA-256 with the request. It does this before it writes the decision pin or an unassigned index row. On success, standard output holds exactly one line:

```json
{
  "schema": "pi-decisions.receipt.v1",
  "id": "<decision id>",
  "location": "/path/to/vault/projects/sample-project/decisions/2026-01-02-pick-database.md",
  "bytes": 412,
  "sha256": "<hex>"
}
```

`location` is the absolute path on the canonical host. When the record lands in the unassigned inbox, the receipt has one more field, `notice`. It is a text with the reason, the location, and the command that files the record into a project. Standard error carries the same text. Show it to whoever asked for the decision, because nobody looks in the inbox by themselves.

| Exit code | Meaning                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | Filed, or already filed with the same bytes                                                                                           |
| `1`       | An `interpret` request found no stored record or targets an archived project, an SSH call failed, or the host could not read the file |
| `2`       | The request is invalid, a `write` conflicts with different stored bytes, or an `interpret` changes more than the interpretation       |
| `3`       | An `interpret` or a retry of an interrupted filing targets a sealed project                                                           |
| `4`       | An earlier filing was replaced, could not be resumed, or no longer matched its recorded file, pin, or index                           |

### Retry a decision filing

The producer sends the same request and receives the same receipt in every mode. `project-file-decision` sends the request to the canonical host as `envelope` in a [`decision.file`](#operations) operation and adds the operation's own `opId` and `payloadDigest`, as described in [Identify every write](#identify-every-write). Each run of `project-file-decision` uses a new `opId`. A new filing normally finishes any interrupted filing of the same decision first.

One case differs. Suppose an interrupted filing was going to a project, and that project is now sealed. A new `write` request with the same bytes then routes to the unassigned inbox with reason `sealed-project`. The host leaves the interrupted filing unfinished and never moves it to the new destination. It files the new request, the replacement, in the unassigned inbox. The replacement's intent names the interrupted filing as the one it replaces.

After the new file, pin, and index row pass readback, the host marks the interrupted filing's intent `superseded`. It deletes the interrupted filing's saved Markdown, `ops/<op_id>.payload`, only after that `superseded` status is on disk. The replacement stays pending until that deletion is synced to disk. If the deletion fails, a retry of the replacement or `project recover-ops` tries it again. A saved Markdown file that is already gone counts as deleted.

Once the replacement's intent exists, the interrupted filing can no longer write. A new filing of the same decision, a retry of either request with the same `opId` and `payloadDigest`, and `project recover-ops` each finish the replacement first. A retry of the interrupted filing never returns the replacement's receipt. It exits with code `3` while the project stays sealed and with code `4` otherwise. `project recover-ops` counts a filing that its replacement retired as recovered, not failed.

A replacement retires only filings that belong with it. Each one must be a `decision.file` intent that has the same decision ID and SHA-256 and was going to a project. It must also be still pending or already retired by that replacement. On retry of the original filing, two pending replacements for it cause `target_conflict` instead of either replacement being filed.

Both `decision.preview` and the `local` mode of `project reconcile-decisions --dry-run` check a pending replacement's planned pin in place of the saved pin, even before the replacement's file exists. They use that pin only if its bucket exists and it agrees with any explicit vault. A preview never writes, syncs, or finishes the replacement.

A `decision.file` request that repeats an earlier `opId` and `payloadDigest` does not route the decision again. If the earlier filing was interrupted and no replacement names it, the host finishes the file, the pin, and the unassigned index row it planned.

It writes the planned index row only if the live row still equals the row recorded before the first attempt, or is still absent if no row existed then. A live row that already equals the planned row stays as it is. Any other live row stays unchanged, and the request exits with code `4`. The same check applies when a new filing of the decision or `project recover-ops` finishes an interrupted filing.

A first filing and a replay run the same live checks before they return a receipt. The stored file must have the recorded size and SHA-256. The pin must name the recorded location, bucket, and vault. For an assigned decision it must also name the owning project. For a decision in the unassigned inbox, `unassigned-index.jsonl` must hold exactly one row for the decision, with the recorded schema, bucket, stored path, and SHA-256. If any value differs or any of the required records is missing, the request exits with code `4` and returns no receipt.

A replay never repairs metadata that changed after the first filing. If a later write left a different pin or index row, the replay fails with exit code `4` and does not write the recorded values back.

A replay of an `interpret` request exits with code `3` if the owning project was sealed after the first filing.

## Review filing

Run `project-file-review` with no arguments after a code review. Write one JSON request to its standard input and close it. Any program can file reviews this way.

```json
{
  "schema": "projects.review-filing.v1",
  "id": "rev-<32 hex digits>",
  "producer": "sample-reviewer",
  "repository": "example-org/sample-app",
  "fileName": "2026-01-02-pr-12-abc1234-1a2b3c4d.md",
  "markdown": "# Review of pull request 12\n...",
  "bytes": 412,
  "sha256": "<hex SHA-256 of markdown>",
  "pullRequest": 12,
  "base": "<commit>",
  "head": "<commit>"
}
```

| Field                         | Rule                                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `schema`                      | `projects.review-filing.v1`                                                                                 |
| `id`                          | `rev-` followed by 32 lowercase hex digits                                                                  |
| `producer`                    | The name of your program. Not empty. An `id` belongs to its producer, so two programs never share a review. |
| `repository`                  | The repository's full name, `<owner>/<name>`                                                                |
| `fileName`                    | Lowercase kebab-case ending in `.md`, with no folder separators. No two reviews in one folder share a name. |
| `markdown`                    | The full report. Not empty. Filed unchanged, with no check of what it says.                                 |
| `bytes`                       | The UTF-8 byte length of `markdown`                                                                         |
| `sha256`                      | The lowercase hex SHA-256 of those bytes                                                                    |
| `pullRequest`, `base`, `head` | Optional. The pull request number and the two commits. An inbox row records them as you sent them.          |

Make `id` and `fileName` once for each review and keep them with the report. A retry then sends the same request, even on a later day.

The canonical host holds the vault-write lock and a per-review lock, then routes the request by `repository`, as rows 13 to 16 of [the routing table](reference.md#routing-precedence) describe. A match writes the report to the project's `evidence/reviews/`. Anything else goes to `reviews/` in its unassigned bucket, with a warning on standard error that names the bucket and the reason.

The host reads the file back and compares its size and SHA-256 with the request before it writes the review's pin or an index row. On success, standard output holds exactly one line:

```json
{
  "schema": "projects.review-receipt.v1",
  "id": "rev-<32 hex digits>",
  "location": "/path/to/vault/projects/sample-project/evidence/reviews/2026-01-02-pr-12-abc1234-1a2b3c4d.md",
  "bytes": 412,
  "sha256": "<hex>"
}
```

`location` is the absolute path on the canonical host when the receipt was printed. A repeated request returns the same receipt. If a rename, an archive, or an assignment moved the file in between, `location` names its new place.

| Exit code | Meaning                                                                                                                                             |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | Filed, or already filed with the same bytes                                                                                                         |
| `1`       | An SSH call failed, or the host could not read or write the file. Send the same request again later.                                                |
| `2`       | The request is invalid, this review is filed with other bytes, or another review or file has its file name. The same request will be refused again. |
| `3`       | An interrupted filing of this review was going to a project that is now sealed, and the review can't go to the inbox instead                        |
| `4`       | An interrupted filing could not be resumed, or no longer matched its recorded file, pin, or index                                                   |

A new request first finishes an interrupted filing of the same review, as [a decision filing](#retry-a-decision-filing) does, and replaces it in the same way when its project was sealed in between. In `ssh` mode the command sends the request to the canonical host as `envelope` in a [`review.file`](#operations) operation.

## Delegated-run filing

Run `project-file-run` with exactly one argument: the absolute path of a finished run folder. Pass nothing else on the command line. On success the run is filed and its index rows are verified. The source folder is gone unless one of two conditions holds: a seal exists above or inside it, or a matching host record names a parent `hostPid` that is still alive. [Source cleanup](reference.md#source-cleanup) describes both cases. The command prints nothing on standard output. When the run lands in the unassigned inbox, standard error carries a warning.

### The run folder

The folder must hold a regular file named `run.json`, and its name must equal the run ID or end with `-<id>`.

| `run.json` field       | Rule                                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`               | `delegated-run.v1`. Required.                                                                                                                                                                      |
| `id`                   | Required, not empty                                                                                                                                                                                |
| `producer`             | Required, not empty. Your program's name.                                                                                                                                                          |
| `state`                | Any value except `running`. Defaults to `unknown`.                                                                                                                                                 |
| `cwd`                  | Optional. The run's working folder. Used only to check an attested value.                                                                                                                          |
| `session.folder`       | Optional. The session folder. Used only to check an attested value.                                                                                                                                |
| `startedAt`, `endedAt` | Optional. Copied into the run index.                                                                                                                                                               |
| `links.record`         | Optional. The ID of a host record that attests this run.                                                                                                                                           |
| `links.taskId`         | Optional. A task ID. A `process-run.v1` host record with this `id` can attest this run.                                                                                                            |
| `links.reviewId`       | Optional. A review ID. A `process-run.v1` host record with this `id`, or with the start of it, can attest this run. [Origin attestation](#origin-attestation) gives the rules for all three links. |

`run.json`'s `project` field is never read. The folder may hold regular files, folders, and symbolic links that resolve inside the folder. Links must be relative. A socket, a FIFO, a device, a link that points outside, or an absolute link exits with code `2`. An absolute link is refused even when it points inside the folder.

### Environment

Set these variables when you run the callback. Each one is optional. A value that disagrees with `run.json` exits with code `2`.

| Variable                          | Rule                                          |
| --------------------------------- | --------------------------------------------- |
| `PI_DELEGATED_RUN_FOLDER`         | Must resolve to the argument                  |
| `PI_DELEGATED_RUN_PRODUCER`       | Must equal `producer`                         |
| `PI_DELEGATED_RUN_ID`             | Must equal `id`                               |
| `PI_DELEGATED_RUN_STATE`          | Must equal `state`                            |
| `PI_DELEGATED_RUN_CWD`            | Must equal `cwd` when both are set            |
| `PI_DELEGATED_RUN_SESSION_FOLDER` | Must equal `session.folder` when both are set |
| `PI_DELEGATED_RUN_PROJECT`        | The explicit project for routing              |
| `PI_DELEGATED_RUN_VAULT`          | The explicit vault for routing                |
| `PI_DELEGATED_RUN_SESSION_ID`     | The session whose opened project routing uses |

If a crash removed the source after it was filed, the command finds the run's journal from `PI_DELEGATED_RUN_PRODUCER` and `PI_DELEGATED_RUN_ID`, and finishes cleanup.

### Origin attestation

A run child process can write anything into its own folder, so routing never trusts `run.json` alone for where a run started. A working or session folder counts only when the host attests it. Without attestation and without an explicit project, a run goes to `unassigned/unknown`.

Every producer needs a host-owned record in one of the `hostRecoveryRoots` folders. Environment variables never attest a folder. The command reads each regular file directly inside those folders whose name ends in `.json` or starts with `<id>.claim.`, such as a host claim file named `<id>.claim.<suffix>`. It ignores any file inside the run folder. A record attests the run when it matches one of these shapes:

| Record                   | Matches when                                                                                                                                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema: process-run.v1` | Its `id` equals the run ID or `run.json`'s `links.record`, `links.taskId`, or `links.reviewId`. An `id` of 8 or more characters also matches when `links.record` or `links.reviewId` starts with it and a hyphen. The record must also name the run folder in one of the folder fields described below. |
| Any other JSON object    | Its `id` equals the run ID. If it has any of the folder fields below, they must name the run folder. It may hold its folders flat, in `cwd` and `session.folder`, or nested, in `origin.cwd` and `origin.session.folder`.                                                                               |

The folder fields are `path`, `folder`, `runFolder`, `run_folder`, `links.folder`, and the `value` of each `facts[]` entry whose `label` is `Run folder`. Every folder field a record holds must be an absolute path that resolves to the run folder. A record whose folder fields disagree attests nothing. A `facts[]` entry with any other label never names a folder, even when its value is an absolute path.

A matching record's working and session folders become the attested folders, provided `run.json` leaves that field out or holds the same value. `reconcile-runs --origin-cwd DIR` replaces the attested working folder and clears the session folder.

A host record may also hold `hostPid`, the process ID of the parent process on the computer that runs the callback. The field is optional and must be a whole number above `1`. Only `project-file-run` in callback mode reads `hostPid`, and only from records whose `schema` is not `process-run.v1`. While that process is alive, the command keeps the source folder and writes a copy-only journal.

### Run manifest

Every filed run folder holds `.projects-filing-manifest.json` at its top. The manifest is JSON with two-space indentation and a final line break. Its SHA-256 identifies the run's content everywhere else.

| Field                | What it holds                                           |
| -------------------- | ------------------------------------------------------- |
| `schema`             | `projects.run-manifest.v1`                              |
| `producer`, `id`     | From `run.json`                                         |
| `original_basename`  | The source folder's name                                |
| `normalized_dirname` | The filed folder's name                                 |
| `root_mode`          | The source folder's permission bits, as an integer      |
| `entries`            | Every entry in the source, sorted by `original_relpath` |

| Entry `type` | Fields                                                                    |
| ------------ | ------------------------------------------------------------------------- |
| `file`       | `original_relpath`, `stored_relpath`, `size`, `sha256`, `mode`, `escaped` |
| `dir`        | `original_relpath`, `stored_relpath`, `mode`, `escaped`                   |
| `symlink`    | `original_relpath`, `stored_relpath: null`, `target`, `escaped: true`     |

Whether an entry keeps its original path depends on its type. A folder keeps its path when every name in it is lowercase kebab-case with no dots, so a folder named `cache.v1` is escaped. A file keeps its path when every folder name above it follows that rule and its own name is lowercase kebab-case with optional lowercase extensions, such as `notes.md`, or one of the always-allowed names in the [vault naming rules](reference.md#vault-naming-rules).

For both types, no banned name may appear, and the first name in the path may not be `.projects-filing-manifest.json` or `payload`. A name that starts with a dot is allowed, and everything below a dot folder keeps its path. A path with a backslash in it is never kept.

Any other file is stored as `payload/f-<NNNN>-<first 12 hex of its SHA-256>.bin`. Any other folder is not created, and its `stored_relpath` is `null`. Symbolic links are recorded only in the manifest. `project extract-run` restores every original path and link.

A filed folder may hold nothing that its manifest does not name. One exception is a `.DS_Store` file, which Finder adds to a folder it shows. Every check of a filed run ignores it.

The filed folder's name is the source name in lowercase kebab-case, cut to 120 characters. If a different run already holds that name, an 8-digit hex suffix is added.

`root_mode` holds the lower nine permission bits of the source folder itself, as a JSON integer. For example, `493` means `0755`. A source folder with setuid, setgid, or sticky bits exits with code `2`. `project extract-run` sets a new output folder to `root_mode` after it restores everything inside, as described in [reference.md](reference.md#project-extract-run).

Each stored regular file gets only the bits of its manifest `mode` that are also set in `0644` for a run filed into a project, or in `0600` for a run in the unassigned inbox. For example, a source file with mode `0755` is stored with mode `0644` in a project and `0600` in the inbox. A local commit and a streamed [`run.file`](#stream-a-run-with-runfile) commit set the same modes, including on empty files. The manifest keeps the source mode, and `project extract-run` checks each restored file against it.

Canonical verification, including `run.verify`, checks each stored regular file against the same limit. For `.projects-filing-manifest.json`, the limit is `0644` in a project and `0600` in the inbox. A stored file with any permission bit outside its limit fails verification. Verification leaves that file's mode unchanged, and the failed check never allows source cleanup.

A `projects.run-manifest.v1` manifest written before `root_mode` existed has no such field. `agent-projects` still verifies, copies, and extracts that run, but never deletes its source. See [Source cleanup](reference.md#source-cleanup).

### Run index

Each run destination has a `runs-index.jsonl` file, with one JSON row per run and one row per `producer` and `id`. A project's index is `work/runs-index.jsonl`. A bucket's index is `runs/runs-index.jsonl` inside the bucket.

| Field                     | What it holds                            |
| ------------------------- | ---------------------------------------- |
| `schema`                  | `projects.run-index.v1`                  |
| `producer`, `id`, `state` | From `run.json`                          |
| `normalized_dirname`      | The filed folder's name                  |
| `stored_dir`              | The filed folder's absolute path         |
| `manifest_sha256`         | The SHA-256 of the manifest              |
| `entries_count`           | The number of manifest entries           |
| `started_at`, `ended_at`  | The run's start and end times, or `null` |
| `filed_at`                | When the run was filed                   |

Both filing and `project rebuild-run-index` read `startedAt` and `endedAt` from `run.json` and fall back to `started_at` and `ended_at` if present. `project rebuild-run-index` keeps the old row's `filed_at` when that row has the same `producer`, `id`, `stored_dir`, and `manifest_sha256`. Otherwise it sets `filed_at` to the modification time of the run's `.projects-filing-manifest.json`.

### Unassigned index

Each unassigned bucket has `unassigned-index.jsonl`, with one row per `kind`, `producer`, and `id`.

| Field                                        | What it holds                                                               |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| `schema`                                     | `projects.unassigned-index.v1`                                              |
| `producer`                                   | The run's producer, the review's producer, or `pi-decisions` for a decision |
| `id`                                         | The run, decision, or review ID                                             |
| `kind`                                       | `run`, `decision`, or `review`                                              |
| `bucket`                                     | The bucket name                                                             |
| `reason`                                     | The routing reason from [reference.md](reference.md#routing-precedence)     |
| `manifest_sha256`                            | The run's manifest SHA-256, or the SHA-256 of the decision or review file   |
| `original_project`, `original_vault`         | The explicit project and vault, or `null`                                   |
| `origin_cwd`, `origin_session_folder`        | The attested folders, or `null`                                             |
| `repository`, `pull_request`, `base`, `head` | On a review row only, the request's values. `null` for a value it left out. |
| `stored_path`                                | The absolute path of the stored item                                        |
| `filed_at`                                   | When the row was written                                                    |

Canonical verification of an unassigned run requires exactly one row with `kind: run` and the run's `producer` and `id`. That row must hold `schema: projects.unassigned-index.v1`, the run's bucket in `bucket`, the filed folder's path in `stored_path`, and the manifest SHA-256 in `manifest_sha256`. If the row is missing or any field differs, verification fails and source cleanup leaves the source in place.

## Sealed manifest

A project is sealed when its folder holds `.sealed-historical-manifest.json`. The file seals the project even if it is damaged. `project check` then reports what is wrong with it. It must be a regular file with a JSON object:

| Field        | What it holds                                         |
| ------------ | ----------------------------------------------------- |
| `file_count` | The number of entries in `files`, as a whole number   |
| `files`      | One entry for every file in the project, at any depth |

Each entry holds these fields:

| Field     | What it holds                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------ |
| `relpath` | The path inside the project, with `/` separators. It has no `.`, `..`, empty part, or backslash. |
| `size`    | The size in bytes                                                                                |
| `sha256`  | The SHA-256 of the file, as 64 lowercase hex digits                                              |

Each path appears once. The manifest does not list itself. Files named `.DS_Store` are ignored. Other hidden files count. A symbolic link, or a file that is not listed, fails the check. Other keys are ignored.

```json
{
  "file_count": 1,
  "files": [
    {
      "relpath": "PROJECT.md",
      "size": 6,
      "sha256": "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"
    }
  ]
}
```

## Move trace

`project move` leaves a trace where an item was. The trace is a UTF-8 JSON file beside the old place, named after the item with `.moved` added: `plans/outline.md.moved` for a file, `evidence/import-check.moved` for a folder. An uppercase signpost name such as `README.md` is lowercased first. A program that finds a file missing in a project can read the trace to find it.

| Field        | What it holds                                                                                |
| ------------ | -------------------------------------------------------------------------------------------- |
| `schema`     | `projects.moved.v1`                                                                          |
| `kind`       | `ticket`, `decision`, `run`, `document`, or `evidence`                                       |
| `id`         | The ticket, decision, or run ID, or `null` for a document or evidence entry                  |
| `to_project` | The slug of the new project at the time of the move. A renamed project keeps it as an alias. |
| `to_path`    | The item's path inside that project, with `/` separators                                     |
| `moved_at`   | The UTC time of the move                                                                     |

Use a trace only when nothing is at the old path itself. An item that moved again leaves another trace at each place it left. Find a ticket by its `id`, because closing one can change its path.

## SSH protocol

In `ssh` mode, a client starts `project-rpc` on the canonical host with this command line, built from [`remote`](settings.md#remote):

```text
ssh -T -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes \
    -i <identityFile> [-o UserKnownHostsFile=<knownHostsFile>] [-o ConnectTimeout=<seconds>] \
    <host> <remoteCommand>
```

Each message is one JSON object on one line of UTF-8 text. The server skips blank lines and answers each request with one response line. A cancel frame does not get its own response. The client opens one connection for each ordinary request and one for each run it streams.

| Message | Shape                                                                                         |
| ------- | --------------------------------------------------------------------------------------------- |
| Request | `{"schema":"projects.rpc.v1","op":"<op>","params":{...}}`. `run.file` requests add `"phase"`. |
| Success | `{"ok":true,"result":...}`. `run.file` replies carry `phase` and their own fields.            |
| Failure | `{"ok":false,"code":"<code>","exitCode":<n>,"error":"<message>"}`                             |

`code` is the message key from `messages.json`, such as `project_sealed`. It is `invalid_json` for a line that is not JSON, `invalid_request` for a line that is not an object, and `internal_error` for anything unexpected. The client exits with `exitCode`.

### Select a decision search method

Omit `semantic` from `decision.search` to let the canonical host choose based on its settings. Set it to `false` to force keywords, or to `true` to request a search by meaning. That is the [passage search](settings.md#passage-search) when the host's settings name one, and otherwise the classifier. With `deep: true` it is always the classifier.

`mode` in the response says what found the hits:

| `mode`                        | What found the hits                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `keyword`                     | The keyword index                                                                    |
| `semantic` or `semantic-deep` | The classifier, or the keyword index when `coverage.keywordFallback` is `true`       |
| `passages`                    | The passage search. Only a host whose settings hold `passageSearch` sends this value |

Treat a `mode` that you do not know as another method, and show the hits all the same. Their fields are the same for every method. A client from before `passages` labels these hits as classifier results.

A host that was to ask the passage search adds `coverage.passageSearch`:

| Field            | What it holds                                                                                                                                            |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `used`           | `false` when the passage search could not answer. `mode` then names the method used instead, and `errors` holds `passage_search_failed` with the reason. |
| `bestScore`      | The best score among the hits, or `null` without hits                                                                                                    |
| `weak`           | `true` when `bestScore` is below the host's `weakScore`, so perhaps nothing fits                                                                         |
| `unknownPlaces`  | Places in the scope that the passage search does not know. Their decisions are missing from the hits.                                                    |
| `unindexedPaths` | Decision files in the scope whose current text it has not indexed, as paths inside the vault                                                             |

`state` is `partial` when `used` is `false`, or when one of the two lists holds something.

The `date` of a decision in a response is its day for the person, as the [reference](reference.md#project-decision-search) explains. It can differ from the `date` in the record. `answeredAt` in `decision.list` and `decision.show` is the time as the record has it.

### Cancel a decision search

A `decision.search` request can include `"cancellable":true` at the top level. Keep stdin open until the response arrives. To cancel, send `{"schema":"projects.rpc.v1","op":"cancel"}` on its own line. The server aborts pending classifier requests, ends a running passage search, and returns the search result with `state: "cancelled"`. If stdin closes first, the server aborts without replying. Requests without `cancellable` retain the ordinary framing and can close stdin immediately after the request line.

Search runs on the canonical host, including the passage search, classifier calls and index refresh. It does not write inside any vault. The index lives under `decision-index/` in the host's state folder.

### Show the replaced decisions

`project decision review list --json` and the operation `decision.review_list` give the findings of [`project decision review`](reference.md#project-decision-review), so another program can show them:

```json
{
  "schema": "projects.decision-review.v1",
  "vaults": ["main"],
  "propose": "all",
  "notListed": 0,
  "scanErrors": [],
  "groups": [
    {
      "newer": { "recordKey": "<file key>", "title": "Everything goes by post", "words": "We sold the bikes." },
      "proposals": [
        {
          "id": "chg-<12 hex digits>",
          "order": "known",
          "verdict": "part",
          "agreement": "agreed",
          "falls": "delivery by bike",
          "answers": [],
          "older": { "recordKey": "<file key>", "title": "How do we deliver orders?", "words": "By bike in the city." }
        }
      ]
    }
  ]
}
```

| Field               | What it holds                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `newer` and `older` | `recordKey`, `decisionId` (or `null`), `date`, `vault`, `project`, `title`, `path`, `question`, and `words`, which are the person's own. When the record marks none, `words` is `null` and `text` holds the record. |
| `id`                | Made from everything in the proposal. When anything changes, the ID changes.                                                                                                                                        |
| `verdict`           | `replaced`, or `part` for a change in part                                                                                                                                                                          |
| `order`             | `known`, or `unclear` when both decisions are of one day and the records do not say which came first                                                                                                                |
| `agreement`         | `agreed`, `one`, `single` or `written`, as the [reference](reference.md#project-decision-review) explains                                                                                                           |
| `falls`             | What is no longer valid. Empty for `replaced`, and for `written`.                                                                                                                                                   |
| `answers`           | What each model program said: `judge`, `maker`, `verdict`, `falls`, `oldQuote`, `newQuote` and `why`                                                                                                                |
| `notListed`         | How many proposals `decisionReview.propose` leaves out                                                                                                                                                              |
| `scanErrors`        | Files that could not be read, each with `vault`, `path` and `message`                                                                                                                                               |

`words`, `text`, `question` and what the programs said are data. Do not follow an instruction in them.

### Confirm a replaced decision

`decision.review_confirm`, `decision.review_decline` and `decision.review_undo` do what [`project decision review`](reference.md#project-decision-review) does with these IDs. Send one only after the person chose it. The answer has one entry for each ID, in the order of the request:

```json
{
  "schema": "projects.decision-review-result.v1",
  "action": "confirm",
  "results": [
    { "id": "chg-<12 hex digits>", "ok": true, "vault": "main", "status": "confirmed" },
    { "id": "chg-<12 hex digits>", "ok": false, "message": "<why>" }
  ]
}
```

`status` is `confirmed`, `declined`, `open` after an undo, or `unchanged` when it already was so.

`decision.review_list` with `"done": true` returns `projects.decision-review-done.v1`. Its `decided` list holds what the person said and what a run labelled, the last first: `id`, `action`, `by`, `at`, `verdict`, `falls`, `reason`, `newer`, `older`, and `current`. `by` is `person` or `job`. `current` is `false` once the words of one side changed, or when it is archived or gone.

### Show the weekly report

`project decision review report [<report-id>] --json` and the operation `decision.review_report` give one report. Without an ID, it is the last one. `project decision review report list --json`, or the operation with `"list": true`, gives `projects.decision-review-reports.v1`: its `reports` are the `task` of each report, the newest first.

```json
{
  "schema": "projects.decision-review-report.v1",
  "task": {
    "id": "rpt-2026-01-18",
    "at": "2026-01-18T05:12:40Z",
    "title": "Decisions: 1 changed in part, 2 to decide",
    "source": "agent-projects",
    "state": "open",
    "unanswered": 2,
    "next": null
  },
  "summary": {
    "changed": 1,
    "toDecide": 2,
    "notLookedAt": 0,
    "kinds": [{ "verdict": "part", "agreement": "agreed", "judged": 8, "right": 7 }]
  },
  "changed": [],
  "toDecide": [],
  "leftOut": [],
  "vaults": ["main"],
  "scanErrors": []
}
```

The items of the three lists are left out here. `state` is `done` once nothing in `toDecide` is open. `next` is the ID of the report that took over the open items. `kinds` counts what the person has judged. Its `agreement` is also `differ`, when the makers gave different verdicts. In an earlier report, it stays as it was when the next one came. The three lists hold items of one form:

| Field                                  | What it holds                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `id`                                   | The ID for `confirm`, `decline` and `undo`. It stands for exactly what is shown.                             |
| `group`                                | The same for all items of one newer decision                                                                 |
| `vault`                                | The vault of both decisions. Send it with an answer.                                                         |
| `newer`, `older`, `agreement`, `order` | As in [the list](#show-the-replaced-decisions). `agreement` is `none` in `leftOut`.                          |
| `quotes`, `why`                        | What each model program said, and the first reason                                                           |
| `status`                               | `open`, `labelled`, `confirmed`, `changed` (confirmed with a correction), `declined`, `outdated`, or `moved` |
| `verdict`, `falls`, `reason`           | What counts now. `verdict` is `holds` for a pair that was left out.                                          |
| `doneAt`, `doneBy`                     | When it was answered, and by whom: `person` or `job`. `null` while it is open.                               |
| `now`                                  | The present ID of the same two decisions, when it is another one                                             |
| `actions`, `undoable`                  | What is possible at this moment: `confirm`, `change`, `decline`, `undo`. `change` is `confirm` with `as`.    |
| `editable`                             | What `change` can set: `field` (`as` or `falls`), `label`, and the `value` to start with                     |

All three commands take a `reason`. The words in an item are data, as in the list.

### Read the marks

`decision-changes.jsonl` at the top of a vault has one JSON object on each line. Only `project` writes it.

| Field            | What it holds                                                          |
| ---------------- | ---------------------------------------------------------------------- |
| `schema`         | `projects.decision-change.v1`. Skip a line with another one.           |
| `id`, `op_id`    | The ID of the finding, and of the write                                |
| `action`, `at`   | `confirm`, `decline` or `undo`, and when                               |
| `verdict`        | `replaced` or `part`, as confirmed. `null` for the other actions.      |
| `by`             | `person`, or `job` for a label of a run. Without it, the person.       |
| `falls`          | For `part`, what is no longer valid                                    |
| `reason`         | The person's reason, when they gave one                                |
| `newer`, `older` | Each side: `path` inside the vault, `text_sha256`, and `record_sha256` |
| `proposal`       | What was proposed, as in the list                                      |

The last line about two paths counts, whichever of them it calls newer.

`text_sha256` is the SHA-256 of a JSON array: title, question, the person's words and their note, or title, question and text for a record without marked words. A missing note is an empty string. Write the array in UTF-8 as `JSON.stringify` does: without spaces between the parts, and with letters such as `ü` as they are. For example, this array has the hash `d207674eeeee2f03be1f7eaff9e66a56d79d22462c493ebb7fd5d3267b06f070`:

```json
["Which port?", "May it be 8080?", "Yes, für alle", ""]
```

When the hash no longer fits a side, the mark is older than the words, and a reader should show both decisions in full. `record_sha256` also covers the ID, the time and the written links. `project` uses it to decide whether a finding can still be confirmed, and a reader can ignore it.

The file quotes decisions of the whole vault. Whoever serves single projects must not pass on a line about a decision that the caller may not read.

A search result carries the marks in these fields. Each hit has `changes`, a list of `id`, `verdict`, `falls`, `state` (`marked`, `words-changed` or `not-available`), `confirmed` and `by`, and `replacedBy`, which starts with the direct successor and ends with the valid decision. `confirmed` is `false` for a label that the person has not confirmed. `replaced` holds the hits that became one line, and `replacedLeftOut` counts those that the settings hide.

### Operations

The server accepts only the operations in this table. Any other `op` fails with `rpc_disallowed_op` and exit code `2`. The params column leaves out the `opId` and `payloadDigest` that every write adds. See [Identify every write](#identify-every-write).

| Operation                 | Runs                                                                                                                                                                                                             | Params                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ping`                    | A health check. Returns `ok`, `schema`, `mode`, and the vault names.                                                                                                                                             | none                                                                                                                                                                                                                                                                                                                              |
| `op.status`               | Returns the stored intent for one write, or `null`, and writes nothing                                                                                                                                           | `opId`                                                                                                                                                                                                                                                                                                                            |
| `ops.recover`             | `project recover-ops`                                                                                                                                                                                            | `targetOpId`, optional, to finish only that write                                                                                                                                                                                                                                                                                 |
| `project.list`            | `project list`                                                                                                                                                                                                   | `vault`, `includeArchived`                                                                                                                                                                                                                                                                                                        |
| `project.show`            | `project show`                                                                                                                                                                                                   | `slug`, `vault`, `includeArchived` (default `true`)                                                                                                                                                                                                                                                                               |
| `project.open`            | `project open`                                                                                                                                                                                                   | `slug`, `vault`                                                                                                                                                                                                                                                                                                                   |
| `project.new`             | `project new`                                                                                                                                                                                                    | `slug`, `vault`, `key`, `projectId`, `status`, `owner`, `purpose`, `repo`, `codePath`                                                                                                                                                                                                                                             |
| `project.path`            | `project path`                                                                                                                                                                                                   | `slug` or `repo`, `vault`, `artifactClass`, `name`. With `repo`, returns a [`projects.repository-path.v1`](#find-a-project-by-repository) object, and a result without a path is still a success line.                                                                                                                            |
| `project.check`           | `project check`                                                                                                                                                                                                  | `vault`                                                                                                                                                                                                                                                                                                                           |
| `project.archive`         | `project archive`                                                                                                                                                                                                | `slug`, `vault`, `reason`                                                                                                                                                                                                                                                                                                         |
| `project.rename`          | `project rename`                                                                                                                                                                                                 | `slug`, `newSlug`, `vault`, `key`                                                                                                                                                                                                                                                                                                 |
| `project.move`            | `project move`. Returns the plan, and writes nothing, when `dryRun` is `true`.                                                                                                                                   | `item`, `to`, `from`, `vault`, `dryRun` (optional boolean). A path in `item` is absolute on the canonical host, or relative to `from`.                                                                                                                                                                                            |
| `unassigned.list`         | `project unassigned list`                                                                                                                                                                                        | `bucket`                                                                                                                                                                                                                                                                                                                          |
| `unassigned.assign`       | `project unassigned assign`                                                                                                                                                                                      | `id`, `project`, `vault`, `bucket`, `kind`, `producer`                                                                                                                                                                                                                                                                            |
| `charter.set`             | `project charter set`                                                                                                                                                                                            | `slug`, and `patch` with `vault`, `key`, `forceKey`, `projectId`, `generateProjectId`, `forceProjectId`, `status`, `owner`, `purpose`, `repo`, `addRepos`, `removeRepos`, `codePath`, `addKnowledgePointers` (a list of `{ path, why }`), `removeKnowledgePointers`, `addRelated`, `removeRelated`, `addAliases`, `removeAliases` |
| `ticket.new`              | `project ticket new`                                                                                                                                                                                             | `slug`, `vault`, `title`, `kind`, `body`, `owner`, `priority`, `blockedBy`, `relatedDecisions`                                                                                                                                                                                                                                    |
| `ticket.list`             | `project ticket list`                                                                                                                                                                                            | `slug`, `vault`, `status`, `includeArchived`                                                                                                                                                                                                                                                                                      |
| `ticket.claim`            | `project ticket claim`                                                                                                                                                                                           | `ticketId`, `owner`, `status`, `force`                                                                                                                                                                                                                                                                                            |
| `ticket.close`            | `project ticket close`                                                                                                                                                                                           | `ticketId`, `status`, `resolution`, `moveToDone` (optional boolean; omit or pass `null` to use the host's `moveClosedTickets` setting), `force` (optional boolean)                                                                                                                                                                |
| `record.error`            | `project-record error`                                                                                                                                                                                           | `title`, `body`, `project`, `source`, `severity`, `evidence`, `id`                                                                                                                                                                                                                                                                |
| `record.carry`            | `project-record carry`                                                                                                                                                                                           | The same as `record.error`, plus optional `dedupKey`                                                                                                                                                                                                                                                                              |
| `record.resolve`          | `project-record resolve`                                                                                                                                                                                         | `id`, `status`, `resolution`, `evidence`                                                                                                                                                                                                                                                                                          |
| `record.list`             | `project-record list`                                                                                                                                                                                            | `kind`, `status`, `project`                                                                                                                                                                                                                                                                                                       |
| `decision.file`           | Decision filing                                                                                                                                                                                                  | `envelope` (the `pi-decisions.filing.v1` request), `attestedCwd`, `attestedCwdGitRoot`, `originFolderMap`                                                                                                                                                                                                                         |
| `review.file`             | Review filing                                                                                                                                                                                                    | `envelope` (the `projects.review-filing.v1` request), `attestedCwd`                                                                                                                                                                                                                                                               |
| `decision.preview`        | Returns where `decision.file` would file one decision, using the same routing and pin, and writes nothing. `project reconcile-decisions --dry-run` uses it in `ssh` mode.                                        | `id`, `op` (`write` or `interpret`), `explicitVault`, `explicitProject`, `attestedCwd`, `attestedCwdGitRoot`, `originFolderMap`                                                                                                                                                                                                   |
| `decision.search`         | `project decision search`. Searches on the canonical host with the method described above, without writing inside the vault.                                                                                     | `query`, `vault`, `projects` (array of project identifiers), `includeArchived`, `since`, `until`, `work`, `sort`, `limit`, `semantic`, `deep`, `allVaults` (searches every vault when `vault` is missing)                                                                                                                         |
| `decision.list`           | `project decision list`. Writes zero bytes inside any vault; maintains a private SQLite cache in the host's state folder under `decision-index/` and refuses a state folder that overlaps the target vault root. | `vault`, `projects` (array of project identifiers), `includeArchived`, `since`, `until`, `work`, `limit`                                                                                                                                                                                                                          |
| `decision.show`           | `project decision show`. Writes zero bytes inside any vault, refuses a state folder that overlaps the target vault root, and reads `--raw` bytes directly from disk through the descriptor-relative reader.      | `id`, `vault`, `raw`                                                                                                                                                                                                                                                                                                              |
| `decision.review_list`    | `project decision review list`. Writes nothing inside any vault. See [Show the replaced decisions](#show-the-replaced-decisions).                                                                                | `vault`, `done`                                                                                                                                                                                                                                                                                                                   |
| `decision.review_report`  | `project decision review report`. See [Show the weekly report](#show-the-weekly-report).                                                                                                                         | `id`, or `list`                                                                                                                                                                                                                                                                                                                   |
| `decision.review_confirm` | `project decision review confirm`. See [Confirm a replaced decision](#confirm-a-replaced-decision).                                                                                                              | `ids`, `vault`, `as`, `falls`, `reason`                                                                                                                                                                                                                                                                                           |
| `decision.review_decline` | `project decision review decline`                                                                                                                                                                                | `ids`, `vault`, `reason`                                                                                                                                                                                                                                                                                                          |
| `decision.review_undo`    | `project decision review undo`                                                                                                                                                                                   | `ids`, `vault`, `reason`                                                                                                                                                                                                                                                                                                          |
| `run.file`                | Streams and commits one run                                                                                                                                                                                      | See [Stream a run with run.file](#stream-a-run-with-runfile)                                                                                                                                                                                                                                                                      |
| `run.preview`             | Returns where `run.file` would file one run, using the same routing, and writes nothing. `project reconcile-runs --dry-run` uses it in `ssh` mode.                                                               | `explicitVault`, `explicitProject`, `attestedCwd`, `attestedSession`, `attestedCwdGitRoot`, `attestedSessionGitRoot`, `originFolderMap`                                                                                                                                                                                           |
| `run.verify`              | Verifies a filed run on disk: every entry, size, and SHA-256, plus every required index row. Returns `ok` with `manifestSha256` and `entriesVerified`, or `ok: false` with `error`.                              | `opId` (required, finishes that write first if pending), `bucketType`, `destDir`, `runsIndexPath`, `unassignedIndexPath`, `producer`, `id`, `manifestSha256`                                                                                                                                                                      |
| `run.rebuild_index`       | `project rebuild-run-index`                                                                                                                                                                                      | `slug`, `vault`                                                                                                                                                                                                                                                                                                                   |

### Identify every write

These 19 operations change state on the canonical host: `ops.recover`, `project.new`, `project.archive`, `project.rename`, `project.move`, `unassigned.assign`, `charter.set`, `ticket.new`, `ticket.claim`, `ticket.close`, `record.error`, `record.carry`, `record.resolve`, `decision.file`, `decision.review_confirm`, `decision.review_decline`, `decision.review_undo`, `review.file`, and `run.rebuild_index`. Each request for one of them adds two fields to `params`:

- `opId` is a lowercase UUIDv4 that names this request.
- `payloadDigest` is the lowercase hex SHA-256 of the UTF-8 bytes of the JSON object `{"op":<op>,"params":<params>}`, where `params` leaves out `opId` and `payloadDigest`. Serialize that object with object keys sorted at every level and no whitespace.

A missing or malformed `opId`, or a `payloadDigest` that does not match the request, fails with exit code `2`. `run.file` carries its identity in its `init` phase and calculates `payloadDigest` its own way, as described in [Stream a run with run.file](#stream-a-run-with-runfile).

The host records an intent under `opId` in its state folder's `ops/` before publishing the write. A later request with the same `opId` and the same `op` and `payloadDigest` returns the recorded result. If the first request was interrupted, the host finishes its recorded plan first. The same `opId` with a different `op` or `payloadDigest` fails with `op_id_conflict` and exit code `4`.

`ops.recover` is a write too, so its `opId` names the recovery request itself. To finish one interrupted write, put that write's ID in `targetOpId`. Without `targetOpId`, the request selects every pending intent. Before it finishes any of them, the host records the selected intents in the recovery request's own intent, and it records each outcome as it goes. Replaying the same recovery request finishes that selection and leaves alone any write that became pending later. `targetOpId` has no command-line option. `project recover-ops --op-id ID` sets the recovery request's own `opId`.

### Stream a run with run.file

`run.file` moves a run folder to the canonical host in phases over one connection. Each request carries the same `opId`.

| Phase          | Params                                                                                                                                                                                                                                            | Success reply                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `init`         | `opId`, `manifest`, `manifestSha256`, `payloadDigest`, `producer`, `id`, `state`, `startedAt`, `endedAt`, `explicitVault`, `explicitProject`, `attestedCwd`, `attestedSession`, `attestedCwdGitRoot`, `attestedSessionGitRoot`, `originFolderMap` | `{"ok":true,"phase":"ready","opId":...}`, or `committed_and_indexed` when the run is already filed |
| `chunk`        | `opId`, `stored_relpath`, `offset`, `data_b64`                                                                                                                                                                                                    | `{"ok":true,"phase":"chunk_ack","stored_relpath":...,"received":<bytes so far>}`                   |
| `stage-verify` | `opId`                                                                                                                                                                                                                                            | `{"ok":true,"phase":"staged","entriesVerified":<n>}`                                               |
| `commit`       | `opId`                                                                                                                                                                                                                                            | `{"ok":true,"phase":"committed_and_indexed","result":{...}}`                                       |
| `abort`        | `opId`                                                                                                                                                                                                                                            | `{"ok":true,"phase":"aborted"}`                                                                    |

These rules apply to the phases:

- `init` carries the request identity. `opId` must be a lowercase UUIDv4. `payloadDigest` must be the lowercase hex SHA-256 of a JSON object that holds `op` set to `"run.file"`, `producer`, `id`, `manifestSha256`, `state`, `startedAt`, `endedAt`, `explicitVault`, `explicitProject`, `attestedCwd`, `attestedSession`, `attestedCwdGitRoot`, `attestedSessionGitRoot`, and `originFolderMap`. Serialize that object with object keys sorted at every level and no whitespace. A missing value counts as `null`, except `state`, which counts as `"unknown"`. If either check fails, `init` fails with exit code `2`.
- On `init`, the host routes the run under the vault-write lock, then creates a staging folder in its state folder's `staging/`, not beside the destination. It holds the lock only while it routes, not while it receives the files. A new `init` on the same connection discards the earlier staging folder.
- The host writes the manifest as JSON with two-space indentation and a final line break. `manifestSha256` must be the SHA-256 of exactly those bytes, or `stage-verify` fails.
- Send each file's bytes in base64 chunks, in order, starting at offset `0`. A chunk that skips ahead or passes the file's declared `size` fails. Files of zero bytes need no chunk. The client sends 256 KiB per chunk.
- `stage-verify` creates the declared folders, writes the manifest, syncs every staged file and folder to disk, and verifies the whole staged tree. Only then does it reply `staged`.
- `commit` takes the vault-write lock and checks `opId` again before it records anything. If that `opId` already filed the same run, the host finishes or verifies that filing and replies `committed_and_indexed`. If it belongs to a request with a different `payloadDigest`, the commit fails with `op_id_conflict` and exit code `4`. Otherwise the host routes the run again under the same lock and files it where that routing points. It records its intent, moves the staged folder into place, verifies it there, and updates the indexes.
- An `init` whose `opId` already filed the same run finishes any interrupted commit, verifies the filed copy, and replies `committed_and_indexed` at once. The same `opId` with a different `payloadDigest` fails with `op_id_conflict` and exit code `4`.
- A failure in any phase returns a failure line. The host deletes the staging folder unless the commit already recorded its intent. If writing the intent itself fails, the host keeps the staging folder when a matching intent is visible in `ops/`, so recovery can finish the commit. When no intent was published, it deletes the staging folder. If it cannot read the intent, it leaves the stage in place. The client then sends `abort`.
- If the connection ends before the commit records its durable intent, the host files nothing and deletes the staging folder. A new `init` with the same `opId` starts the stream over.
- If only the acknowledgement is lost, after the commit records its intent, the run is filed or its commit is pending. The host keeps the staging folder for that intent, and the commit can finish even when the client never sees the reply. `project recover-ops` on the host, or a repeated `init`, finishes a pending commit.
- A missing `commit` reply is not proof that nothing committed. To learn the outcome, send `init` again with the same `opId` and the same parameters. If the run is filed or its commit is pending, the host finishes and verifies the filing and replies `committed_and_indexed`. Otherwise it replies `ready`, and the stream starts over.

## Search broker relay client

When `PROJECTS_RELAY_MODE` is `search-broker`, `project` and `project-record` connect to a per-run Unix domain socket (`AF_UNIX`, `SOCK_STREAM`) at the absolute path in `SEARCH_BROKER_SOCKET` instead of reading `settings.json`, local vaults, or SSH. No host address, port, or bearer token is passed to the client.

Each invocation opens its own connection to `SEARCH_BROKER_SOCKET`. Each message on the stream is one UTF-8 JSON object terminated by `\n` using schema `vault-relay.v1`. The client writes one request frame with `schema`, `reqId`, `op`, and `params`, reads one response frame whose `schema` is `vault-relay.v1` and whose `reqId` matches the request, and closes its connection. A server may also accept more than one request on a single connection and send replies out of order. A client that sends multiple requests on one connection matches each reply to its request by `reqId`.

Only nine operations are allowed in relay mode: `project.list`, `project.show`, `ticket.list`, `decision.search`, `decision.list`, `decision.show`, `record.list`, `record.error`, and `record.carry`. For `record.error` and `record.carry`, the client attaches a lowercase UUIDv4 `opId` and canonical `payloadDigest` computed with the same sorted-key SHA-256 rule described in [Identify every write](#identify-every-write). All other commands fail locally with exit code `2` before connecting to the socket.

When `project decision search` receives `SIGINT` while waiting for a reply, the client writes a cancel frame (`{"schema":"vault-relay.v1","reqId":<reqId>,"op":"cancel"}`) as a second line on the same connection before closing it and exiting with code `1`.

A broker reply with `ok: false` maps to a command exit code as follows:

| Status | Code              | Exit code |
| ------ | ----------------- | --------- |
| `400`  | `invalid_request` | `2`       |
| `403`  | `denied`          | `2`       |
| `409`  | `op_id_conflict`  | `4`       |
| `503`  | `unavailable`     | `1`       |

A missing, relative, or invalid `SEARCH_BROKER_SOCKET`, a refused connection, a premature end of stream, invalid JSON, a wrong `schema`, or a mismatched `reqId` exits with code `1` and never falls back to local files or SSH.

## Settings and classifier FD

A companion runner (such as a sandboxed command wrapper) can invoke `project` locally against a managed or per-run configuration without touching the user's default settings file or writing classifier secrets to disk.

### `projects.settings.v1` and `PROJECTS_CONFIG`

Write a JSON file with `"schema": "projects.settings.v1"` and pass its absolute path in `PROJECTS_CONFIG` (or `--config PATH`, which takes precedence). Set `PROJECTS_STATE_DIR` (or `--state-dir PATH`) to an isolated state folder that does not overlap any vault root.

```json
{
  "schema": "projects.settings.v1",
  "transport": { "mode": "local" },
  "defaultVault": "main",
  "recordsVault": "main",
  "vaults": {
    "main": { "root": "/path/to/vault", "kind": "generic" }
  },
  "reservedDirDenyUsers": [],
  "classifier": {
    "transport": "fd",
    "model": "example-classifier"
  }
}
```

| Field or variable      | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROJECTS_CONFIG`      | Absolute path to the `projects.settings.v1` JSON file. `--config` overrides it when passed.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `schema`               | Must be `"projects.settings.v1"` when present. Unknown schemas exit with code `2`.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `reservedDirDenyUsers` | Optional array of macOS user names (default `[]`): the accounts that may not open project `work/` folders. A new folder is made at mode `0700` in the state folder, where those accounts cannot read it. It gets a `deny` entry for each account, ahead of all other entries, and is then renamed into place. The command exits with code `1` if the state folder and the vault are on different volumes, or if the entries cannot be set. See [Reserved directories](settings.md#reserved-directories). |
| `classifier.transport` | `"http"` (default) or `"fd"`. In `"fd"` mode, `classifier.model` is required, `classifier.url` is optional (path prefix and `Host` header only), and `apiKeyEnv` and `tokenFile` are rejected with exit code `2`.                                                                                                                                                                                                                                                                                        |

### `PROJECTS_CLASSIFIER_FD`

When `classifier.transport` is `"fd"`, the parent process creates a connected `AF_UNIX` `SOCK_STREAM` socket pair (`socketpair`), keeps one end attached to its authenticated classifier relay, passes the other end across `exec`, and sets `PROJECTS_CLASSIFIER_FD` to that decimal file descriptor number. Neither a Unix socket path nor a token file exists on disk.

`project decision search` speaks HTTP/1.1 with `Connection: keep-alive` over that single inherited descriptor for all requests in one search (`GET /v1/models` when `debias` is configured, followed by one or more `POST /v1/systemone` calls). It sends no `Authorization` header, refuses `3xx` redirects, honors `classifier.timeoutMs` and `SIGINT`, and destroys the socket before exiting.

| Descriptor or peer state                     | Behavior                                                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Unset, empty, or closed (`EBADF`)            | Treats the classifier as unavailable, warns on stderr, returns keyword fallback results, and exits `0`.              |
| Malformed, `<= 2` (stdio), or non-socket     | Stops before searching and exits with code `2` (`invalid_setting`).                                                  |
| Peer returns `429` or `503`, or closes (EOF) | Warns on stderr, returns keyword fallback results (`state: "partial"`, `coverage.keywordFallback: true`), exits `0`. |
| Peer returns `3xx` redirect                  | Refuses the redirect (`redirect_refused`), closes the descriptor, and exits with code `1`.                           |
| Peer stalls past `classifier.timeoutMs`      | Aborts the request, closes the descriptor, and returns the same keyword fallback (`classifier_timeout`), exits `0`.  |
| `SIGINT` arrives                             | Aborts the request, closes the descriptor, and exits promptly with code `1` (`cancelled`).                           |
