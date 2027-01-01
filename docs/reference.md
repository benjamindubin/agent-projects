# Command reference

This page describes the six commands `agent-projects` installs, the folders they write, how automatic filing picks a destination, how interrupted work recovers, and the exit codes. Settings and state paths are on [settings.md](settings.md). Wire formats for other programs are on [for-package-authors.md](for-package-authors.md).

## Commands

| Command                 | Who runs it               | What it does                                                                                                                     |
| ----------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `project`               | You                       | Creates and inspects projects, edits charters, manages tickets, archives projects, files backlogs, and recovers interrupted work |
| `project-record`        | You                       | Logs, resolves, and lists operational errors and carries                                                                         |
| `project-file-decision` | Another program, internal | Files one decision record from a JSON request on standard input and prints a receipt                                             |
| `project-file-run`      | Another program, internal | Files one finished delegated-run folder into a project                                                                           |
| `project-file-review`   | Another program, internal | Files one code review into the project that names its repository, and prints a receipt                                           |
| `project-rpc`           | SSH, internal             | Answers requests from `agent-projects` on another computer in `ssh` mode                                                         |

The **canonical host** is the computer that holds the vaults. In `ssh` mode, `project` and `project-record` send each operation to it through `project-rpc`. `extract-run` runs locally in local and `ssh` modes. `recover-runs`, `reconcile-decisions`, and `reconcile-runs` read sources locally and send each filing to the canonical host. In `search-broker` relay mode, only nine read and append-only record commands run. See [Search broker relay mode](#search-broker-relay-mode).

The commands and `script/setup` look up Node and every other program they start, such as `git`, `ssh`, and `python3`, only in the absolute folders `PATH` names. They skip an empty or a relative entry, such as `./node_modules/.bin`, so those entries cannot make a file in the current folder run in place of an installed program. `PYTHONPATH` does not change what the Python helper loads.

## Common options

These options work on `project` and `project-record`.

| Option             | What it does                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `--json`           | Prints the result as JSON. Without it, most subcommands print short readable lines.                  |
| `--config PATH`    | Reads this settings file, which must exist. See [settings.md](settings.md#where-files-live).         |
| `--state-dir PATH` | Uses this state folder                                                                               |
| `--op-id ID`       | Makes a retry with the same ID and input return the first result. The ID must be a lowercase UUIDv4. |
| `--help`, `-h`     | Prints usage                                                                                         |
| `--version`        | Prints the version, as `project --version` alone                                                     |

`--op-id` works on these subcommands: `project new`, `project archive`, `project rename`, `project move`, `project unassigned assign`, `project charter set`, `project ticket new`, `project ticket claim`, `project ticket close`, `project decision review confirm`, `decline` and `undo`, `project rebuild-run-index`, `project recover-ops`, `project-record error`, `project-record carry`, and `project-record resolve`. Without it, each run uses a new ID. If a crash interrupted the first attempt, a retry with the same ID finishes that write before it returns. The same ID with a different subcommand or different input exits with code `4`. See [Crash recovery](#crash-recovery).

A wrong name stops a command with exit code `2`: a settings file named by `--config` or `PROJECTS_CONFIG` that does not exist, an unknown key in the settings file, or a vault `root` that is neither absolute nor starts with `~/`. `project check`, `project list`, `project ticket list`, and `project decision list` also refuse a `--vault` name that the settings do not have.

`project show`, `project reconcile-decisions`, and `project reconcile-runs` always print JSON. Options that take a value accept `--name value` or `--name=value`.

## The entry for agent-toolshed

[agent-toolshed](https://github.com/benjamindubin/agent-toolshed) finds the command for a job. `script/setup` writes one file for it, which describes `project` and its main forms:

```text
$XDG_DATA_HOME/toolshed/entries/agent-projects.json
```

`XDG_DATA_HOME` counts when it holds an absolute path. Otherwise the folder is `~/.local/share`. Setup writes the file whether or not agent-toolshed is installed, and creates the folders that are missing.

A later run updates the file when it is as setup wrote it. A file that was changed, or that setup did not write, stays as it is, and setup says so. If such a file already says the same, setup counts it as up to date and `--uninstall` leaves it. `script/setup --check` reports whether the file is up to date, missing, out of date or changed. It fails when the file is missing or out of date.

`script/setup --uninstall` removes the file only when it is as setup wrote it. It removes the `entries` and `toolshed` folders only when setup made them and they are empty.

## Projects and vaults

A vault is a folder that holds projects. A project is a folder at `<root>/<projectsDir>/<slug>/` with a charter file, `PROJECT.md`. Archived projects move to `<root>/<archiveDir>/<slug>/`. Only direct children of those two folders count as projects. A `PROJECT.md` deeper inside a project is never read as a project.

`project new` creates this layout:

| Path                | What it holds                                                                          |
| ------------------- | -------------------------------------------------------------------------------------- |
| `PROJECT.md`        | The charter: YAML frontmatter, a title, and the purpose                                |
| `plans/`            | Plans                                                                                  |
| `specs/`            | Specifications                                                                         |
| `decisions/`        | Decision records filed by `project-file-decision`. The owner is the person who decided |
| `design/`           | Design records: engineering choices made inside owner decisions                        |
| `maps/`             | Plan maps for large efforts                                                            |
| `tickets/build/`    | Open tickets of the default kind, `build`. Other kinds get `tickets/<kind>/`.          |
| `tickets/done/`     | Closed tickets, when `moveClosedTickets` is `true`                                     |
| `handoffs/`         | Handoff notes. `project open` shows the last one by file name.                         |
| `work/`             | Filed delegated runs and `work/runs-index.jsonl`                                       |
| `artifacts/`        | Things the project produces                                                            |
| `evidence/`         | Proof gathered for the project. Files here are exempt from the naming rules.           |
| `evidence/reviews/` | Review reports about the project and its repositories, filed by `project-file-review`  |

### Project identifiers

Commands find a project by its slug, its `project_id`, or one of its aliases, ignoring case. A slug or project ID beats an alias. Then an active project beats an archived one. If more than one project still matches, the command exits with code `2` and asks for `--vault`.

If a charter's frontmatter cannot be read at all, such as when a value starts with `*`, a command on that project names the file and exits with code `1`. Other projects work as usual, and `project check` reports the file. Its key and project ID are unknown until you fix it. A `PROJECT.md` that is a symbolic link is not read.

| Identifier | Format                                          | Where it comes from                                       |
| ---------- | ----------------------------------------------- | --------------------------------------------------------- |
| Slug       | lowercase kebab-case, such as `sample-project`  | The folder name                                           |
| Key        | 2 to 6 lowercase letters, such as `smp`         | `key` in the charter. Ticket IDs start with it.           |
| Project ID | `prj-` and 12 to 32 lowercase letters or digits | `project_id` in the charter. `project new` generates one. |
| Alias      | lowercase kebab-case                            | `aliases` in the charter                                  |

Keys and project IDs are unique across every project in every vault, including archived and sealed ones.

### Charter fields

`project new` writes these frontmatter fields, except `aliases`. `project charter set` edits every field except `schema`, `slug`, and `created`.

| Field                           | What it holds                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `schema`                        | The value of `defaultCharterSchema`, plus any of its `extraFields`                                                  |
| `project_id`                    | The project ID                                                                                                      |
| `slug`                          | The slug                                                                                                            |
| `key`                           | The ticket key, when set                                                                                            |
| `status`                        | `active`, `complete`, `paused`, or `archived`                                                                       |
| `created`                       | The UTC creation date, formatted as `YYYY-MM-DD`                                                                    |
| `owner`, `purpose`, `code_path` | Free text, when set                                                                                                 |
| `repo`                          | The addresses of the project's code repositories, when set: one value or a list. See [Repositories](#repositories). |
| `knowledge_pointers`            | A list of `{ path, why }` entries                                                                                   |
| `related_projects`              | A list of project slugs                                                                                             |
| `aliases`                       | A list of aliases, when set                                                                                         |

### Repositories

A charter names its repositories in `repo`, as one address or as a list. A charter that uses the older field name `repository` keeps it. If a charter holds both fields, commands use `repo` when it has a value and `repository` when it does not.

```yaml
repo:
  - https://github.com/example-org/sample-app
  - https://github.com/example-org/sample-site
```

JSON output from `project list`, `project show`, `project open`, and `project charter set` reports the repositories in two fields:

| Field   | What it holds                                                              |
| ------- | -------------------------------------------------------------------------- |
| `repo`  | One string: the first repository in the charter. `null` when there is none |
| `repos` | Every repository, in charter order. `[]` when there is none                |

`project path --repo` finds a project by repository, and `project check` compares repositories between projects. Both compare names without regard to case, after they remove the host, the owner, a trailing `.git`, and a closing slash. So `sample-app`, `example-org/sample-app`, `https://github.com/example-org/sample-app`, and `git@github.com:example-org/sample-app.git` can all name one repository.

When both sides name an owner, the owners must also be equal, or both must be in the [`repositoryOwners`](settings.md#the-settings-file) setting. When either side leaves the owner out, the name alone decides. The host never decides.

### Record frontmatter and glossary

Plain Markdown files are the source of truth for project records rather than per-folder databases or hand-kept index files. A project may also hold a `CONTEXT.md` file at its root when it needs a glossary of project terms.

Owner decisions live in `decisions/`, and engineering design records live in `design/` (one immutable file per choice, named `YYYY-MM-DD-<slug>.md`). Automatically filed owner decision records use `schema: pi-decisions.record.v1` and `decision_id` (see [project-file-decision](#project-file-decision)). Authored design records in `design/` follow a separate frontmatter convention that `agent-projects` does not write or validate:

| Field        | What it holds                                                        |
| ------------ | -------------------------------------------------------------------- |
| `id`         | Unique design record identifier (filed decisions use `decision_id`)  |
| `date`       | Creation date, formatted as `YYYY-MM-DD`                             |
| `project`    | Project slug                                                         |
| `type`       | Record kind, such as `design`                                        |
| `status`     | Lifecycle state, such as `proposed`, `accepted`, or `superseded`     |
| `supersedes` | Identifier or file name of an earlier record replaced by this record |
| `decisions`  | Owner decision identifiers (`decision_id`) the record rests on       |
| `tickets`    | Related ticket identifiers                                           |

### Vault naming rules

Every write into a vault passes these checks first. A write that breaks one exits with code `2` and changes nothing.

- Folder names are lowercase kebab-case. File names are lowercase kebab-case with optional extensions, such as `notes.md`.
- These file names are always allowed: `AGENTS.md`, `README.md`, `PROJECT.md`, `DOMAIN.md`, `PROFILE.md`, `CONTEXT.md`, `_STATUS`, and `_STATUS.md`. Names that start with a dot are allowed too.
- File names that start with `_moc` are refused. Folder names of the form `expenses-YYYY` are refused.
- A file may not sit directly inside a folder named `areas`, `sources`, `artifacts`, `projects`, `archive`, or `knowledge`. A file also may not sit beside subfolders. Paths inside a project folder, inside `evidence/`, inside a dot folder, or under `records/` in a `system` vault are exempt from these two checks. So is [`decision-changes.jsonl`](#marked-decisions), which `project` itself keeps at the top of every kind of vault.
- In `system`, `personal`, and `company` vaults, no non-hidden file (not even `README.md`, `CONTEXT.md`, or `AGENTS.md`) may sit directly inside the top-level `learning/` folder. Place every learning file inside a topic folder under `learning/<topic>/`.
- Paths under `archive/` are exempt from the naming checks. So are paths under `records/` in a `system` vault.
- The vault kind limits the top level of the vault. See [settings.md](settings.md#vaults).

No write may leave the vault root, including through a symbolic link.

### Sealed projects

A project that contains `.sealed-historical-manifest.json` is sealed. Sealing overrides the charter's `status`. `project` refuses every change to a sealed project and exits with code `3`. `project-file-decision` also exits with code `3` when asked to add an interpretation to a decision in a sealed project.

Automatic filings never write inside a sealed project. A new decision, run, or review for one goes to the unassigned bucket for that project's vault. A run with a seal above or inside its source folder is copied, but its source is never removed. See [Source cleanup](#source-cleanup). `project check` verifies every sealed file's size and SHA-256 against the manifest without changing anything. The file format is in [Sealed manifest](for-package-authors.md#sealed-manifest).

## project

Each subcommand below lists its options. The [common options](#common-options) also apply.

### project list

```text
project list [--vault V] [--archived]
```

Lists active projects with their vault, slug, key, status, and [repositories](#repositories). `--archived` adds archived projects. Read-only.

### project show

```text
project show <slug> [--vault V]
```

Prints the full parsed charter of one project as JSON, including archived projects. Read-only.

### project open

```text
project open <slug> [--vault V]
```

Prints what you need to start work on a project: status, key, project ID, folder, the number of open tickets and decisions, and the newest handoff. `project ticket list <slug>` lists the tickets. It changes nothing in any vault.

When `PI_SESSION_ID` names the agent session, `open` records the project on this computer so the session's later runs and decisions can file there. The owner-only `sessions/<id>.json` in the state folder is the one file `open` writes. The last project opened wins. Without a usable session ID, `open` records nothing and says so. With `--json`, `sessionRecorded` says whether it recorded. See [Where automatic filing goes](#where-automatic-filing-goes).

### project new

```text
project new <slug> [--vault V] [--key K] [--project-id ID] [--status S] [--owner NAME]
            [--purpose TEXT] [--repo URL] [--code-path PATH] [--op-id ID]
```

Creates the project folder layout and `PROJECT.md` in `--vault`, or in `defaultVault`. `tickets/done/` is created only when `moveClosedTickets` is `true`. Without `--project-id`, it generates one. `--status` defaults to `active`. The command refuses the slug of an active project in the same vault, and a key or project ID that another project already uses. The old slug of a renamed or archived project is free.

### project path

```text
project path (<slug> | --repo OWNER/NAME) [--class CLASS] [--name FILE] [--vault V]
```

Prints where a file of a given class belongs in a project and checks that path against the [vault naming rules](#vault-naming-rules). It creates nothing. Without `--name`, it prints the folder. When you name the project by its slug and the named file left through [`project move`](#project-move), it prints the file's new path, and `--json` adds the old path as `movedFrom`. With `--repo`, it does not follow a moved file. Read-only.

| `--class`                     | Path                                                    |
| ----------------------------- | ------------------------------------------------------- |
| `root` (default)              | The project folder                                      |
| `plan` or `plans`             | `plans/`                                                |
| `spec` or `specs`             | `specs/`                                                |
| `decision` or `decisions`     | `decisions/`                                            |
| `design` or `designs`         | `design/`                                               |
| `map`, `maps`, or `wayfinder` | `maps/`                                                 |
| `handoff` or `handoffs`       | `handoffs/`                                             |
| `ticket` or `tickets`         | `tickets/build/`                                        |
| `work`                        | `work/`                                                 |
| `artifact` or `artifacts`     | `artifacts/`                                            |
| `evidence`                    | `evidence/`                                             |
| `review` or `reviews`         | `evidence/reviews/`                                     |
| `review-records`              | `evidence/reviews/.records/<name>.git`. Needs `--repo`. |

With `--class work`, the command also prints a note on standard error: `work/` holds filed delegated runs and their transcripts only, and documents belong in `design/`, `artifacts/`, `evidence/`, or `plans/`. Standard output stays the path alone.

`--repo` takes the place of the slug. It finds the active project whose charter names that repository, by the rules in [Repositories](#repositories). It accepts any form a charter accepts. `--vault` limits the search to one vault. Every project in `projectsDir` counts as active, whatever its `status`. Archived projects never match.

`review-records` is the place for a bare Git repository of machine-written review records. Its `<name>` is the repository's name in lower case, without the owner, so two repositories with the same name in one project share one path.

| Result      | When                                                                      | Exit code |
| ----------- | ------------------------------------------------------------------------- | --------- |
| `matched`   | One active, unsealed project names the repository                         | `0`       |
| `sealed`    | No unsealed active project names it, and at least one sealed project does | `3`       |
| `unmatched` | No active project names it                                                | `20`      |
| `ambiguous` | More than one active, unsealed project names it                           | `21`      |

For any result but `matched`, the command prints the reason on standard error and nothing on standard output. With `--json`, it prints one object on standard output for all four results. [Find a project by repository](for-package-authors.md#find-a-project-by-repository) describes that object.

### project check

```text
project check [--vault V]
```

Checks every vault and prints `PASS` or `FAIL` with counts. It is read-only, so it takes no locks and writes nothing. It exits with code `1` when it finds an error. Warnings and notes never change the exit code. With `--json`, notes are in `notes`. Entries whose names start with a dot are never noted.

| Result  | What it reports                                                                                                                                                                                                                                                                                                                                                              |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Error   | A duplicate key, project ID, or ticket ID. A charter that breaks the vault naming rules. A sealed file that differs from its manifest. A charter whose frontmatter is not valid YAML. A ticket file whose frontmatter is not valid YAML, is not a mapping, is empty, or is never closed.                                                                                     |
| Warning | A charter that matches no entry in `charterSchemas`. An active project without a key or project ID. Live decision files that share a decision ID in the same vault. Two active, unsealed projects that name the same [repository](#repositories). Interrupted writes waiting for `project recover-ops`. Items in the unassigned inbox.                                       |
| Note    | In an active, unsealed project: an entry in `work/` that is not a filed run folder, `runs-index.jsonl`, or a [move trace](for-package-authors.md#move-trace), and a root entry that is neither a folder `project new` creates nor one of the files `PROJECT.md`, `AGENTS.md`, `README.md`, `DOMAIN.md`, `PROFILE.md` or `CONTEXT.md`, which `project check` calls signposts. |

Key, project ID, ticket ID, and repository checks always cover every vault. `--vault` limits the other checks of charters, ticket files, sealed files, and duplicate decisions to one vault, and the notes too.

### project archive

```text
project archive <slug> [--vault V] [--reason TEXT] [--op-id ID]
```

Moves an active project into the vault's `archiveDir` and sets its `status` to `archived`. Pins in the state folder's `pins/decisions/` and `pins/reviews/` follow the project's records to their new place, and so do the [marks](#marked-decisions) of its decisions. Relative links to the project are not updated, unlike in `project rename` and `project move`.

Interrupted writes to the project are finished first: filings of decisions, reviews and runs, `project unassigned assign`, ticket commands, `project charter set`, `project rebuild-run-index`, `project move` into or out of the project, and `project rename`. After an interrupted rename, the project is archived under its new slug. A write that cannot finish stays pending, and `project check` reports it. The command refuses a sealed project, and a slug that already exists in the archive.

### project rename

```text
project rename <old-slug> <new-slug> [--vault V] [--key K] [--op-id ID]
```

Moves an active project folder to `<new-slug>`, sets `slug` in `PROJECT.md` to `<new-slug>`, and adds the previous slug to `aliases`. The project keeps its `project_id` and its existing ticket IDs. Pass `--key K` to set a new ticket key for future tickets.

After moving the folder, the command updates assigned pins under the state folder's `pins/decisions/` and `pins/reviews/`, updates `stored_dir` paths in the project's `work/runs-index.jsonl`, keeps the [marks](#marked-decisions) of its decisions on them, replaces the old slug in `related_projects` of other active unsealed charters, and rewrites relative Markdown links that target the moved folder in active unsealed vault files. Markdown link rewriting skips sealed projects, archived folders, each vault's configured `recordsDir`, `decisions/`, `work/`, `evidence/`, fenced code blocks, inline code spans, external URLs, and plain prose.

Links are read as CommonMark defines them. A link can wrap to the next line of its paragraph. A definition such as `[label]: target "title"` counts when nothing else follows it, also inside a `>` quote. A footnote such as `[^1]: text` is not a definition, but links in its text are updated.

The command searches for links before it moves the folder. If it cannot read a note, or cannot write in the folder of a file that needs a change, it exits with code `1` and changes nothing. Each file is read again just before its links are updated, so an edit made in the meantime stays. Files keep their permissions.

The command writes a durable intent in `ops/` before moving the folder, so `project recover-ops` can finish an interrupted rename. A retry with the same `--op-id` returns the first result. The command refuses sealed projects (exit code `3`), archived projects (exit code `1`), colliding slugs or keys (exit code `2`), and projects with another pending operation in `ops/` (exit code `4`).

### project move

```text
project move <item> --to <project> [--from <project>] [--vault V] [--dry-run] [--op-id ID]
```

Moves one item from an active project to the same standard folder of another active project in the same vault. `--to` and `--from` take a slug, project ID, or alias. `<item>` is an ID, or a path if it contains a slash:

| Item           | How to name it                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| Ticket         | Its ID, such as `smp-12`. It keeps its place in `tickets/<kind>/` or `tickets/done/`.                    |
| Filed decision | Its `dec-<12-hex>` ID                                                                                    |
| Filed run      | Its run ID, as in `work/runs-index.jsonl`, or the path of its folder if two runs in the project share it |
| Document       | The path of a file in `plans/`, `specs/`, `design/`, `maps/`, `handoffs/`, or `artifacts/`, at any depth |
| Evidence entry | The path of a file or folder directly under `evidence/`                                                  |

A path is absolute, or relative to the `--from` project. Without `--from`, a relative path starts at the current folder. In `ssh` mode the canonical host reads the path, so give `--from` or an absolute path on that host. `--from` also picks one project when more than one holds the ID.

The item keeps its ID and its bytes, with two exceptions in tickets and documents: a text `project` field in the frontmatter gets the new slug, and relative Markdown links are updated. A decision record is never changed. Its pin and its [mark](#marked-decisions) move to the new path. A run keeps its manifest, and its row moves from one `work/runs-index.jsonl` to the other.

Links follow the rules of [`project rename`](#project-rename), and so does the check before the move: if the command cannot write in the folder of a file that needs a change, it exits with code `1` and changes nothing. It rewrites relative links to the item, and the item's own relative links, and skips the same places. It lists each link that this leaves broken, by file and line, and does not change it.

The broken links are those in sealed projects, archived folders, `recordsDir`, `decisions/`, `work/`, and `evidence/`, including the item's own links when it is a decision, a run, or evidence. Files and folders whose names start with a dot are not read, and a file in those places that cannot be read is left out of the list.

The item leaves a trace at its old place, a small JSON file named after it with `.moved` added, such as `outline.md.moved`. The trace names the item's new project and path. See [Move trace](for-package-authors.md#move-trace).

- `project path` with the old name prints the new path, and a note on standard error.
- `project decision show` with the old `file:` key shows the record at its new place. The decision ID works as before.
- `project ticket list` lists the ticket once, under its new project.

No list, search, or check counts a trace as an item. When an item returns to a project it left, the command removes its outdated trace there.

`--dry-run` prints everything the move would change, takes no locks, and writes nothing.

The command writes a durable intent in `ops/` before it moves the item, so `project recover-ops` can finish an interrupted move. A retry with the same `--op-id` returns the first result. The command uses these [exit codes](#exit-codes) when it refuses a move:

| Exit code | When                                                                                                                                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1`       | The item or a project is not found, either project is archived, or a run failed verification                                                                         |
| `2`       | The item is not one of those above, is in another vault, or is already in the project. More than one item matches. The new project already has an item of that name. |
| `3`       | Either project is sealed                                                                                                                                             |
| `4`       | Another pending operation holds the item or a file whose links would change, or a file that is not a trace has the trace's name                                      |

### project unassigned list

```text
project unassigned list [--bucket B]
```

Lists decisions, runs, and reviews that routing could not assign to a project, with each item's bucket, kind, ID, reason, and stored path. `--bucket` shows one bucket. Read-only. See [The unassigned inbox](#the-unassigned-inbox).

### project unassigned assign

```text
project unassigned assign <id> --project SLUG [--vault V] [--bucket B] [--kind run|decision|review]
                          [--producer P] [--op-id ID]
```

Moves one run, decision, or review from the unassigned inbox into an active project. `<id>` is the item ID that `project unassigned list` prints. `--project` takes the project's slug, project ID, or alias, and `--vault` limits that lookup to one vault. When several items in the inbox share the ID, `--bucket`, `--kind`, and `--producer` narrow the match to one.

For a run, the command copies the run folder into the project's `work/` folder and verifies the copy. Each stored file gets the permissions of a run filed into a project, as described in [Run manifest](for-package-authors.md#run-manifest). The command adds the run's row to `work/runs-index.jsonl`. Then it removes the folder from the bucket's `runs/` and removes the run's rows from `runs/runs-index.jsonl` and `unassigned-index.jsonl`. A direct call points any source-cleanup journal for the run on the canonical host at the new location. `project recover-ops` skips that step to avoid racing origin cleanup. Verification and commit replay still use the moved copy.

For a decision, the command writes the record into the project's `decisions/` folder, reads it back, and points the decision's pin in the state folder's `pins/decisions/` at the new file. Then it removes the record from the bucket's `decisions/` and removes its row from `unassigned-index.jsonl`. If `decisions/` already holds a record with the same ID and different content, the command exits with code `2`.

A review moves the same way, from the bucket's `reviews/` to the project's `evidence/reviews/`, with its pin in `pins/reviews/`. If another review or file there already has its file name, the command exits with code `2` and the review stays in the inbox.

The command records an intent in `ops/` before it writes anything, so `project recover-ops` can finish an interrupted move. A retry with the same `--op-id` returns the first result. See [Crash recovery](#crash-recovery).

The command uses these [exit codes](#exit-codes) for the failures specific to it.

| Exit code | When                                                                                            |
| --------- | ----------------------------------------------------------------------------------------------- |
| `1`       | The project or the item is not found, or a verification failed                                  |
| `2`       | More than one item matches. Add `--bucket`, `--kind`, or `--producer`.                          |
| `3`       | The target project is sealed or archived                                                        |
| `4`       | An interrupted write for the same item is waiting. Run `project recover-ops` first, then retry. |

### project charter set

```text
project charter set <slug> [--vault V] [--op-id ID] [options]
```

Changes only the named frontmatter fields of an active project's `PROJECT.md`. Every other line, comment, and the body stay byte for byte. `--repo` replaces every repository with one value. A change to a list rewrites the whole field, so comments inside it are lost. A field that holds one plain value counts as a list of one. Other values and extra keys in the list are kept.

| Option                                                             | What it does                                                                                                         |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `--key K`                                                          | Sets the key. Replacing a different existing key needs `--force-key`.                                                |
| `--project-id ID`                                                  | Sets the project ID. Replacing a different existing ID needs `--force-project-id`.                                   |
| `--generate-project-id`                                            | Generates a project ID when the charter has none                                                                     |
| `--status S`                                                       | Sets `status` to `active`, `complete`, `paused`, or `archived`                                                       |
| `--owner TEXT`, `--purpose TEXT`, `--repo URL`, `--code-path PATH` | Sets that field                                                                                                      |
| `--add-knowledge-pointer "PATH\|WHY"`                              | Adds a knowledge pointer, or replaces the one with the same path. Repeatable.                                        |
| `--remove-knowledge-pointer PATH`                                  | Removes a knowledge pointer. Repeatable.                                                                             |
| `--add-related SLUG`, `--remove-related SLUG`                      | Adds or removes a related project. Repeatable.                                                                       |
| `--add-alias ALIAS`, `--remove-alias ALIAS`                        | Adds or removes an alias. Repeatable.                                                                                |
| `--add-repo URL`, `--remove-repo URL`                              | Adds or removes a [repository](#repositories). `--remove-repo` takes the value as the charter spells it. Repeatable. |

### project ticket new

```text
project ticket new <slug> --title TEXT [--vault V] [--kind K] [--body TEXT | --body-file PATH]
                   [--owner O] [--priority P] [--blocked-by ID]... [--related-decision ID]... [--op-id ID]
```

Creates a ticket in `tickets/<kind>/`. `--kind` defaults to `build`. The project needs a key. The ticket ID is the key, a hyphen, and the next number after the highest one used with that key in any project, such as `smp-12`. The file name is the ID followed by the title in kebab-case.

The ticket's frontmatter holds `schema`, any `defaultTicketSchema.extraFields` defaults, `id`, `project`, `kind`, `status: open`, `title` (unless `defaultTicketSchema.fields.includeTitle` is `false`), the creation date (`created`, or `date` under `defaultTicketSchema.fields.created`), and, when given, the owner (`owner` or `claimed_by`), `priority`, `blocked_by`, and related decisions (`related_decisions` or `decisions`). The creation date uses the UTC date, formatted as `YYYY-MM-DD`. A `blocked_by` you write by hand can hold one ID or a list.

### project ticket list

```text
project ticket list [slug] [--vault V] [--status S] [--archived]
```

Lists tickets in one project, or in every active project. `--status` keeps one status. `--archived` includes archived projects.

A Markdown file under `tickets/` counts as a ticket only when it starts with a valid YAML frontmatter mapping. Ticket commands and `project check` ignore files without frontmatter, such as cross-project pointers. `project check` reports files whose YAML frontmatter cannot be parsed, and `project ticket new` does not reuse their filename IDs.

When a ticket's frontmatter has no `title`, the commands use its first `#`-style heading that is not empty and has no spaces before it. They pass over headings inside fenced code blocks whose fences have no spaces before them. If the heading starts with a ticket ID and `:`, or a spaced `-`, `–`, or `—`, they drop that part, unless nothing would remain. `owner` reads `claimed_by` when `owner` is absent, null, blank, or not a string. Read-only.

### project ticket claim

```text
project ticket claim <id> [--owner O] [--status S] [--force] [--op-id ID]
```

Sets the ticket's `status`, `owner`, and `claimed_at`. `--owner` updates `claimed_by` instead of `owner` when the ticket defines `claimed_by` without `owner`, when both fields exist with `owner` null, blank, or not a string and `claimed_by` set, or when neither field exists and `defaultTicketSchema` selects `claimed_by` via `fields.owner` or `extraFields`.

`--status` defaults to `in-progress`. A status other than `in-progress`, `in_progress`, or `claimed` does not hold the ticket, so someone else can claim it too, and a warning on standard error says so. Without `--force`, the command refuses a ticket that is closed, a ticket already claimed, and a ticket whose `blocked_by` list names a ticket that is open or missing. Blockers may live in any vault.

### project ticket close

```text
project ticket close <id> [--status done|closed|retired] [--resolution TEXT] [--no-move] [--force] [--op-id ID]
```

Sets the ticket's `status` and `closed_at`, and its `resolution` when given. `--status` defaults to `done`. Without `--force`, the command refuses a ticket that is already closed with exit code `2`. When `moveClosedTickets` is `true` (the default), the ticket moves to `tickets/done/` unless you pass `--no-move`. When `moveClosedTickets` is `false`, the ticket stays in place. If moving to `tickets/done/` would overwrite a file with the same name, the command exits with code `4` and changes nothing.

A retry with the same `--op-id` and the same input returns the first result. If a crash interrupted the close, the retry finishes it first. The same `--op-id` with different input exits with code `4`.

### project decision search

```text
project decision search <query> [--semantic | --keyword] [--deep] [--vault V] [--project SLUG]... [--archived] [--since YYYY-MM-DD]
                        [--until YYYY-MM-DD] [--work ID] [--sort relevance|recent] [--limit N]
```

Finds verified decisions in every vault of the settings, or in the one that `--vault` names. Pass the query as one argument. Prose terms match by word stem, while identifiers such as `queue-worker` match as whole tokens. All query terms must match, except that common words, such as "how" and "do", are left out when the query has other words or an identifier. A query consisting solely of a decision ID finds records with that ID, not records that mention it. The same project, date, work, and archive filters as `project decision list` apply.

**The day of a decision** is the day it was for the person. A program that files answers may write the date in world time (UTC), which can be the next day while it is still evening. So when the written date is the UTC day of `answered_at` (or, without that, of `settled_at`), the day is the local one of that moment, on the computer that holds the vault. Any other written date stands. `--since`, `--until`, the newest-first order and the dates in the results go by this day, so it can differ from the date in the file name.

Search asks the [passage search](settings.md#passage-search) when the settings name one, and otherwise the [classifier](settings.md#decision-classifier) when one is configured. Use `--keyword` to force keyword search. `--semantic` asks for a search by meaning, which is the passage search or else the classifier. `--semantic --deep` always uses the classifier. An exact decision ID always uses the index.

Without `--vault`, the passage search gets one question for all vaults and ranks their decisions together. The classifier and the keyword search look at each vault by itself, and the results are put in order by their scores. With `--project`, only the vaults that have such a project count. A vault that cannot be read is named in a warning, and the others still answer. In relay mode, the relay decides which vault it searches.

The passage search is another program. Its hits keep its order, and `--sort recent` puts the newest first instead. When their best score is below `passageSearch.weakScore`, the results begin with a note that perhaps no decision fits.

With the classifier, the search first ranks verified records inside the selected scope by keywords. It screens a shortlist in larger scopes and sends small scopes straight to verification. The verifier compares the title, original question, owner answer, and other source fields. It can choose no match. If the comparison does not fit the request budget, the search verifies records separately. `--semantic --deep` instead screens the full scope and verifies records separately.

The most relevant match comes first. When the classifier compares the records with each other, its scores set the order, and the newer of two equal scores comes first.

Keyword matches, and records that the classifier verifies separately, are ordered in steps. Each has a score from `0` to `1`, and that range is split into steps, each at most as wide as [`recencyTieBand`](settings.md#the-settings-file). Matches in a higher step come first, and within one step the newest comes first.

Use `--sort recent` to put the newest matches first regardless of score. `--limit` defaults to `defaultLimit`, and a value above `maxLimit` exits with code `2`.

Results show a snippet from the owner's answer when one is available. With `--json`, keyword hits list their matched sections in `matchedSections`. Semantic hits have an empty `matchedSections` array. Shortlisted hits that also match the keyword index list those sections in `lexicalMatchedSections`.

The first line labels the results as vault search, classifier, or keyword. JSON provides `mode`: `passages`, `semantic`, `semantic-deep`, or `keyword`. If the passage search cannot answer, the search says why in one line and uses the classifier or keywords. JSON then sets `state: "partial"`, names the method used in `mode`, sets `coverage.passageSearch.used` to `false`, and lists `passage_search_failed` in `errors`.

If a requested classifier is unconfigured, returns HTTP 429 or 503, times out, cannot be reached, or cuts an answer off halfway, the search stops sending requests, warns, and returns keyword hits from the same scope. JSON sets `state: "partial"` and `coverage.keywordFallback: true` for that fallback, regardless of the requested `mode`.

Other incomplete runs may include keyword matches in `supplementalLexical`. A partial run exits with code 0. Other failures and cancellation exit with code 1. Invalid requests and classifier settings exit with code 2.

Search keeps amended matches visible and flags verified newer citations when it can establish their date order. It follows formal amendment links across the vault, including outside the selected projects. The output reports when the configured amendment depth leaves more links to follow.

Search lists each decision ID at most once. When byte-identical copies share a decision ID in scope, any copy's indexed fields can match the query. To display that decision, search selects the copy whose project folder matches the record's frontmatter `project`. If no folder matches, it selects the active copy over an archived copy, then the lowest modification time (`mtime_ns`), then the lowest record key. When copies differ, search keeps the highest-ranked match.

An outgoing `amends` link appears only when the target resolves to a verified record in the vault. Archived targets also require `--archived`. Each link shows a decision ID or, for a record without an ID, its file key. Use `project decision show --raw` to read every amendment declaration as written.

Search writes no files inside the vault. It uses the same private index as `project decision list`. If some paths cannot be verified, search excludes those records from matches and links, warns on standard error, and exits with code `0` with `state: "partial"` in JSON.

### project decision list

```text
project decision list [--vault V] [--project SLUG]... [--archived] [--since YYYY-MM-DD]
                      [--until YYYY-MM-DD] [--work ID] [--limit N]
```

Lists verified decision records in one vault (`--vault`, or `defaultVault`) sorted newest first by [day](#project-decision-search), `answered_at`, and record key. Archived projects under `archiveDir` are excluded unless `--archived` is passed, and unassigned inbox items are never included. Pass `--project` one or more times to filter by project slug, key, project ID, or alias inside the target vault. `--since` and `--until` filter by `YYYY-MM-DD` date, `--work` filters by work ID, and `--limit` defaults to `listDefaultLimit` (a value above `maxLimit` exits with code `2`). Outgoing `amends` links follow the same verification and `--archived` rules as `project decision search`.

This command writes zero bytes inside any vault folder and exits with code `2` if the state folder overlaps the target vault root (including the implicit working-directory vault). To keep reads fast, it maintains a private owner-only (`0700`/`0600`) per-vault SQLite cache in the state folder's `decision-index/` on the canonical host. If any project subtree or file fails verification, it excludes those unverified entries, prints a warning to standard error, sets `state: "partial"`, and exits with code `0`.

A record must be a regular file with one name. The command leaves out a symbolic link, and a file that has a second hard link, because the other name can lie outside the vault. With `--json`, `coverage.scanErrors` gives the `path` and the reason, in `message`, for each path left out. To bring back a record with a second hard link, replace it with a copy of the file.

### project decision show

```text
project decision show <decision-id-or-key> [--vault V] [--raw]
```

Shows one verified decision record from a single vault (`--vault`, or `defaultVault`) by its `dec-<12-hex>` ID or exact `file:<vault>:<active|archived>:<slug>/<filename>` key, searching both active and archived projects in that vault. Returns full parsed fields (`ownerWords` joins every recognized owner-answer section in the record, separate from `ownerNote` and `interpretations`) plus verified `amends`, `amendedBy`, and `citedByNewer` links across active and archived projects in that vault. Outgoing `amends` links include targets declared under frontmatter `amends`, `supersedes`, and inverted `superseded_by` headers. Each link gives the target's decision ID or, for a record without an ID, its file key.

When a `dec-...` ID matches byte-identical verified files, the command returns the copy whose project folder matches the record's frontmatter `project`. If no folder matches, it selects the active copy over an archived copy, then the lowest modification time (`mtime_ns`), then the lowest record key. When copies differ, it exits with code `2` and lists the verified `file:...` keys so you can select one. If the target fails scan verification, it exits with code `1` (`scan_verification_failed`), and the message gives each path that failed and the reason.

The old `file:` key of a decision that [`project move`](#project-move) moved shows the record at its new place, and `--json` adds the old key as `movedFrom`.

With `--raw`, the command reads the file from disk and writes its exact bytes to standard output (or returns `rawMarkdown` and `rawBase64` inside the JSON output with `--json`). This command writes zero bytes inside any vault folder and refuses a state folder that overlaps the target vault root.

### project decision review

```text
project decision review run [--vault V] [--project SLUG]... [--since YYYY-MM-DD] [--dry-run | --report | --report-day DAY]
project decision review list [--done] [--vault V]
project decision review report [<report-id> | list]
project decision review confirm <id>... [--as replaced | --as part --falls "WORDS"] [--reason "WORDS"] [--vault V] [--op-id ID]
project decision review decline <id>... [--reason "WORDS"] [--vault V] [--op-id ID]
project decision review undo <id>... [--reason "WORDS"] [--vault V] [--op-id ID]
```

Finds older decisions that a newer one replaced or changed, and lists them for you. You then say which of them are right. Turn it on with [`decisionReview`](settings.md#look-for-replaced-decisions). It never changes a decision. `list` writes nothing into a vault, and `run` only its [labels](#labels-of-a-run).

`run` looks at each decision dated on or after `since` that it has not looked at yet, however the decision was filed. It takes the oldest first. For each one it does this:

1. It finds older decisions in the same vault: those that name each other, and those that the search by meaning brings up. When both decisions of one day have a time, only the earlier one counts as older. When one of them has none, they are compared too, and the list says that the order is not recorded.
2. It asks the first model program which of them the newer decision replaces, changes in part, or leaves as they are. That program reads the older ones in short: without the options you did not take, and without what an agent wrote. When a record marks no question, an agent's text stays, because it might contain the question. The other programs then read in full only what the first one found.
3. It checks the quotations. Both have to stand letter for letter in the title, the question or your own words. What an agent wrote does not count. If one does not, or if a change in part does not say what falls, it asks that program once more. What fails again is left out and counted.
4. It saves the result in the state folder.

A program that is asked again answers the whole question again, and only that second answer counts. When the second one cannot be read, the first one does.

A decision is looked at again when its title, its question, your words, its ID, its date or its written links change. The same holds for an older decision that is linked with it or that it was said to replace, and when their order changes. An added interpretation changes nothing by itself. A look without a search or without a model program is repeated once you add it.

When the search could not look at every older decision, the run says so. The next run searches again, and asks the programs only when it finds others. It also searches again once a file can be read that could not be read before.

`--vault`, `--project` and `--since` take the place of the settings for one run. `--dry-run` says how many decisions are left to look at, and starts no program. A second `run` waits until the first has ended.

The run stops when a model program cannot start or fails, or when the search by meaning fails. It names the cause and exits with code `1`. The same happens on Ctrl-C. Finished looks are kept, and the next run goes on from there. When a program twice gives no answer that can be read, that decision is left for the next run, the others go on, and the exit code is `1`. In SSH mode, `run` exits with code `2`, because the model programs run on the canonical host.

`list` shows the findings below the newer decision, the newest first. Each has an ID and both decisions in your words. When a record marks no words as yours, the list says so and shows its text. A finding of the model programs also has the quotations and the reason. A finding is left out once either decision has changed, until the next run.

| It says                                                  | Meaning                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------ |
| `and two makers agree`                                   | Models of two makers found the same change                               |
| `but the makers differ on whether all of it is replaced` | One says replaced, another says in part. The list goes by "in part".     |
| `but only one maker says so`                             | The models of the other makers read the pair in full and found no change |
| `says the only maker asked`                              | The settings have programs of one maker only                             |
| `as a decision itself says`                              | No program was asked. One decision names the other in its front matter.  |

The look can miss a replaced decision. A decision that is not in the list is not proven to be valid.

`confirm` marks the older decision as the list says. `--as replaced` or `--as part --falls "WORDS"` corrects that first, and the words say what is no longer valid. A finding of a written `amends` has no such words, so it needs them from you. `decline` records that both decisions are valid. The pair comes back only when the words of one of them change. `undo` takes either back, and the finding is open again, also when one of the two has moved since or the state folder is lost.

Each of the three takes several IDs. Each ID succeeds or fails by itself, and the exit code is `1` when one failed. An ID stands for exactly what the list showed. Once a decision in it has changed, the ID is refused. `list --done` shows what you confirmed or declined, and what a run labelled, with the same IDs. `--reason` keeps your reason with the answer. `list --done` shows it for what you confirmed or declined. The reason of an `undo` is only in the file.

**For agents:** run `confirm`, `decline` or `undo` only after the person said so for these findings.

#### Labels of a run

When models of two makers both say that a decision changed in part, `run` labels it without asking you. The searches show that decision in full, with what is no longer valid and the note that you have not confirmed it.

These findings get no label and wait for you in `list`:

- A replacement of the whole decision.
- A pair that one maker calls replaced and another changed in part.
- Two decisions of one day without times, when each is said to have changed the other.

A finding that only one of several makers has gets no label either. With `propose` as shipped, `list` only counts it. Set it to `"all"` to see it.

`confirm` makes the label yours. `decline` takes it away, and so does `undo`, which also puts the finding back into `list`. After any answer of yours, a run labels that pair again only once the words of one side have changed. A run also labels what earlier runs found and what was finished before it stopped, but only for the newer decisions that it is about: those of its projects, dated on or after its first day. `--dry-run` labels nothing. To get no labels, set [`labelParts`](settings.md#look-for-replaced-decisions) to `false`.

#### The report

`run --report` looks first and then makes a report, when there is something new for you: a label, a finding that the last report did not have, or decisions that it could not look at. When the run stops early, the report says how many are left. With `--dry-run`, there is no report. With `--vault`, the report is about that vault, and what waits in the others stays in the list. A run takes the place of the weekly report only when it looked in every vault of the settings, also with `--vault`.

`--report-day DAY` does the same once a week: on that day of this computer, such as `sunday`, or on the next run when none ran that day. A run on that day with nothing new makes no report, and what is found later waits for the next week. The first run counts as such a day. [`schedule`](settings.md#look-for-replaced-decisions) uses it every day.

`report` shows the last one, and `report <report-id>` an earlier one. `report list` shows all of them, the newest first. A report has up to three lists:

- **Changed in part:** what the runs labelled since the last report. Confirm, correct or take back each one.
- **To decide:** every finding that waits for you, also one that only one of several makers has, whatever `propose` says. Once you have answered all of them, the report is done.
- **Left out:** a few pairs that were compared without a finding, drawn at random. `decline` says that both are valid. When a change was missed, name it: `confirm <id> --as replaced`, or `--as part --falls "WORDS"`.

What you have not answered moves into the next report, so there is one open list. An earlier report stays as it was when the next one came, and `undo` still works on its answers. An answer with an ID that is out of date is refused, and the report shows the present one. For a vault that `decisionReview.vaults` does not name, add `--vault`, as the report says.

Below the lists, the report says for each kind of finding how many you have judged and how many of these were right. A correction counts as not right. What you have not answered does not count. An earlier report keeps its figures.

Reports are in `decision-reports/` in the state folder, with the time of the last run that had nothing new. Your answers are in the vault, so without that folder you lose earlier reports and no answer.

### Marked decisions

What you confirm, decline or take back stands in `decision-changes.jsonl` at the top of the vault, and so do the [labels of a run](#labels-of-a-run). The last line about a pair of decisions counts. `undo` works even when the state folder is lost.

`project decision search`, `list` and `show`, and the Pi tool `decision_search`, read it:

| The decision is                                            | A search shows                                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| replaced                                                   | One line with the decision that replaced it. When that one was replaced too, the line names both. The valid one comes along in full. |
| changed in part                                            | The whole decision, with the newer one and what is no longer valid. For a label of a run, also that you have not confirmed it.       |
| marked, and the words of one of the two changed since      | The whole decision, and that the mark is older than the words                                                                        |
| changed by one that is archived, gone or not yours to read | The whole decision, and that a decision that is not available here changed it. Nothing else about that one.                          |

[`replacedDecisions`](settings.md#the-settings-file) changes the first row. With `"hide"`, a search only counts them. With `"full"`, it shows them whole, with the decision that replaced them. When nothing else matches, the lines are shown even with `"hide"`. In SSH mode, the setting of the canonical host counts.

A decision without a line about a later one can still have been changed since. The mark is missing until a run has looked at it, and a run can miss a change.

A search for the exact ID, `project decision list` and `project decision show` never shorten the decision. They name the newer one where it is available. `project decision show --raw` prints only the bytes of the file.

### project extract-run

```text
project extract-run <filed-run-dir> --to <output-dir> [--force]
```

Verifies a filed run folder and rebuilds the original folder in `--to`, with the original file names, empty folders, and internal symbolic links. Without `--force`, it refuses an output folder that is not empty. Runs locally in local and `ssh` modes. In `search-broker` relay mode, it exits with code `2`.

The command exits with code `2` if the output overlaps the filed run folder or if `--to` is a symbolic link or not a folder. It also refuses existing symbolic links in place of folders or files it would write, and refuses to restore links that would point outside the merged output.

The command checks for a seal before it writes anything, including the hidden scratch folder described below. A folder is under a seal when it, or any folder above it, holds `.sealed-historical-manifest.json`. If the output folder is under a seal, the command exits with code `3`. This check comes before the check for an empty output folder, so a sealed output folder that is not empty exits with code `3` even without `--force`.

With `--force` and an output folder that already exists, the command also checks every folder inside the output that the merge would create or write into. If any of those folders is under a seal, the command exits with code `3` and restores nothing.

Before it restores anything, the command creates every name from the manifest in a hidden scratch folder inside the output folder, then deletes that folder. The output folder's file system decides which names collide. If two names alias each other there, for example two names that differ only in letter case on a file system that ignores case, the command exits with code `2` and restores nothing.

After it writes each file, it checks the file's SHA-256 and permission mode against the manifest. A mismatch exits with code `1`. After writing the files and links, it restores recorded folder permissions, deepest folder first. With `--force`, it makes read-only folders it writes into writable until then.

If the command created the output folder, it sets that folder to the manifest's `root_mode` last, after everything inside it is restored. An output folder that already existed keeps its own permissions. A manifest without `root_mode` leaves a new output folder with the permissions it was created with.

### project rebuild-run-index

```text
project rebuild-run-index <slug> [--vault V] [--op-id ID]
```

Rebuilds the project's `work/runs-index.jsonl` from every run folder in `work/` that passes verification. It skips folders that fail verification, names each one with the reason, and refuses sealed or archived projects. A `.DS_Store` file that Finder added to a filed run does not count as a failure. Verification includes the permission limit for files stored in a project, described in [Run manifest](for-package-authors.md#run-manifest), so a run that holds a stored file with broader permissions is skipped. If two verified folders have the same producer and run ID, it exits with code `4` and leaves the old index unchanged.

### project recover-ops

```text
project recover-ops [--op-id ID]
```

Attempts each pending intent in the state folder's `ops/`. It also deletes each `<op_id>.payload` there that has no intent, which a write stopped before recording its intent leaves behind. In `ssh` mode it runs on the canonical host. It exits with code `1` if any selected write cannot finish. See [Crash recovery](#crash-recovery).

`--op-id` names this recovery request, not a write to recover. The command records which pending intents it selected before it finishes any of them. A retry with the same `--op-id` returns the recorded result, or finishes the same selection, and leaves alone any write that became pending later.

### project recover-runs

```text
project recover-runs
```

Finishes every run filing on this computer whose journal allows deletion of the source. It commits, verifies, and then cleans up the source as described in [Source cleanup](#source-cleanup). It skips copy-only journals. It exits with code `1` when any run fails.

### project reconcile-decisions

```text
project reconcile-decisions --source-dir DIR (--dry-run | --apply [--delete-source]) [--origin-cwd DIR]
```

Files decision records left in a folder. The command reads every Markdown file below `--source-dir` whose frontmatter has `schema: pi-decisions.record.v1` and a valid `decision_id`. It skips other files and names that start with a dot. A decision record that is not UTF-8 text counts as a conflict. The command does not file, change, or delete it.

Before it files or previews anything, the command lists every candidate Markdown file below `--source-dir` and notes the device and inode numbers of each file and each folder from `--source-dir` down to it. Before it previews, files, or deletes a candidate, it checks that the folder chain and file still keep those device and inode numbers.

If a candidate file or folder is gone, or its path now names a different file or folder, that path counts as a conflict. The command still reports the records it already handled and goes on to the next candidate. A dry run reports the same conflict and writes nothing.

Routing uses each record's `project` and `vault` frontmatter, and `--origin-cwd` as the attested origin. The folder you run the command from plays no part. `--dry-run` prints the planned destination for each record. In `ssh` mode the dry run asks the canonical host through the read-only `decision.preview` operation, which routes with the host's settings and decision pins. `--apply` files them.

The dry run can use a pending replacement's planned pin before the replacement has finished. See [Retry a decision filing](for-package-authors.md#retry-a-decision-filing).

`--delete-source` deletes each source file after its filing, but only when the receipt matches and the source is unchanged. In `local` mode the filed copy must match too.

A source is unchanged while every folder from `--source-dir` down to it keeps the device and inode numbers noted at scan time, and its path still names that regular file with the same bytes. The command checks those conditions before it files the record and again immediately before it deletes the file. A symbolic link, a moved or replaced folder, or a different regular file with the same bytes counts as changed, and the command leaves it in place.

Because Node.js unlinks files by pathname rather than an open directory descriptor, the final check and deletion are separate system calls. Run `--delete-source` only on an idle backlog folder you control. It cannot guard against another process swapping a directory inside `--source-dir` in the window between that check and `unlink`.

A source file is under a seal when the folder that holds it, or any folder above that one, holds `.sealed-historical-manifest.json`. With `--delete-source`, the command refuses each source file under a seal before it files that record, and checks for a seal again just before it deletes the file. A refused record, or a record whose source changed, counts as a conflict.

The seal check reads the folders on disk, so it works even when the settings on this computer name no vaults. Without `--delete-source`, `--apply` still files records under a seal and leaves every source in place. With `--delete-source`, the command refuses a source folder that overlaps a vault root or `unassignedRoot`. It exits with code `1` when any record conflicts.

### project reconcile-runs

```text
project reconcile-runs --source-dir DIR (--dry-run | --apply [--delete-source]) [--origin-cwd DIR]
                       [--project SLUG] [--vault V]
```

Files finished delegated-run folders left in a folder. The command finds every folder below `--source-dir` with a `run.json` whose `schema` is `delegated-run.v1`, and skips runs still in state `running`. A folder it cannot read, or whose `run.json` is not valid JSON, is listed under `failed`, and the command goes on with the next one. If `--source-dir` does not exist, the command says so on standard error, files nothing, and exits with code `0`. `--project` and `--vault` set an explicit destination for routing. `--origin-cwd` sets the attested origin.

`--dry-run` reports a saved destination when this computer already has a matching filing journal. For a journal still in `manifested`, the dry run first reads the canonical host's stored intent for the journal's op ID, through `op.status` in `ssh` mode. If the host recorded a pending or committed intent for the same run, the dry run reports that intent's destination. This way a dry run still finds the destination when the commit reply was lost. Without an intent, the dry run routes with the journal's saved inputs, also when the source changed since.

In `ssh` mode, it sends new routing requests to the canonical host using the read-only `run.preview` operation. A run goes in the failed list when its journal is from another source folder, when the host's intent belongs to a different request, or when the source changed after the host had recorded an intent or the journal had left `manifested`.

`--apply` copies each run and leaves its source in place. Add `--delete-source` to remove the source after the commit passes verification. With that option, the command refuses a source folder that overlaps a vault root or `unassignedRoot`. The command exits with code `1` when any run fails.

## project-record

`project-record` writes operational records as Markdown files in the `recordsVault`. Errors go to `<recordsDir>/errors/` and carries go to `<recordsDir>/carries/`.

### Pick the right place for a finding

`project-record --help` prints this routing rule:

| Finding                                  | Where it goes                         |
| ---------------------------------------- | ------------------------------------- |
| A fault you observed                     | `project-record error`                |
| A worthwhile finding that blocks nothing | `project-record carry`                |
| Planned project work                     | `project ticket new`                  |
| A defect in a code repository            | An issue in that repository's tracker |

### project-record error and carry

```text
project-record error --title TEXT [--body TEXT] [--project SLUG] [--source SRC] [--severity SEV]
                     [--evidence TEXT] [--id ID] [--op-id ID]
project-record carry --title TEXT [--body TEXT] [--project SLUG] [--source SRC] [--severity SEV]
                     [--evidence TEXT] [--id ID] [--dedup-key KEY] [--op-id ID]
```

Writes one record named `<date>-<title>-<random>.md`, where `<date>` is the UTC date formatted as `YYYY-MM-DD`. The record ID is `err-<date>-<random>` for an error or `cry-<date>-<random>` for a carry, unless you pass `--id`. The frontmatter holds `schema: projects.record.v1`, `kind`, `id`, `status: open`, `date`, `recorded_at`, `title`, and the `project`, `source`, `severity`, `evidence`, and `dedup_key` you passed. Both `date` and `recorded_at` use UTC. `--body` becomes the record's body.

When you pass `--dedup-key` to `project-record carry`, the writer stores a durable ledger entry in `dedup/carries/` inside the state folder under the `vault-write` lock. It reserves the planned carry ID and path, writes and syncs the carry file, and then marks the ledger entry committed. Repeating the same key returns the recorded carry without creating a duplicate, even after the carry closes or is removed, and resumes any interrupted write. Keys are kept per records folder. Two folders that share a state folder can each use the same key once.

### project-record resolve

```text
project-record resolve <id> [--status STATUS] [--resolution TEXT] [--evidence TEXT] [--op-id ID]
```

Finds a record by ID or file name and sets its `status` and `resolved_at`, plus `resolution` and `evidence` when given. `--status` defaults to `fixed` for an error and `resolved` for a carry.

### project-record list

```text
project-record list [--kind error|carry] [--status STATUS] [--project SLUG]
```

Lists records with their ID, kind, status, and title. Read-only.

## project-file-decision

`project-file-decision` is an internal callback. A decision-capture program runs it with a `pi-decisions.filing.v1` JSON request on standard input. The folder it runs in is the attested origin. On success it prints exactly one `pi-decisions.receipt.v1` JSON line on standard output.

A `write` request creates the record. Sending the same bytes again changes nothing and returns the same receipt. Different bytes for an existing record exit with code `2`. An `interpret` request may only append an interpretation section and must keep the owner's answer section unchanged. When the decision lands in the unassigned inbox, a warning names the reason, the location, and the command that files it into a project. It is on standard error and in the receipt's `notice` field.

The first filing of a decision records its location in the state folder's `pins/decisions/`. Later filings of the same decision go to that location while the file exists, no explicit vault contradicts it, and its project is not sealed. A record in an archived project stays there: a `write` with the same bytes returns its receipt, different bytes exit with code `2`, and an `interpret` request is refused because the project is archived. The request format is on [for-package-authors.md](for-package-authors.md#decision-filing).

## project-file-run

`project-file-run` is an internal callback. A delegated-run program runs it with exactly one argument, the absolute path of a finished run folder. The command copies the folder into a project's `work/` or into the unassigned inbox, verifies the copy, and updates the run indexes. Then it removes the source folder as described in [Source cleanup](#source-cleanup). If a seal exists above or inside the source folder, the command copies the run and leaves the source in place.

The command also leaves the source in place while the parent session that started the run is alive. It reads the `hostPid` field of each matching host record in `hostRecoveryRoots` other than a `process-run.v1` record. See [Origin attestation](for-package-authors.md#origin-attestation). If that process is alive, the command copies and verifies the run in canonical storage and records a copy-only journal in state `copied_and_indexed`. It keeps the source folder so the parent session can still read files in it.

After the parent process exits, a later callback or `project reconcile-runs --apply --delete-source` removes the verified source. Only the callback checks `hostPid`. `reconcile-runs --apply --delete-source` removes the source even while the parent process runs.

The command refuses a run still in state `running`, a folder whose name does not end with the run ID, and a folder that holds a socket, a FIFO, a device, or a symbolic link that points outside the folder. `run.json`'s `project` field never affects routing. The folder format is on [for-package-authors.md](for-package-authors.md#delegated-run-filing).

## project-file-review

`project-file-review` is an internal callback. A code-review program runs it with a `projects.review-filing.v1` JSON request on standard input. The request names a repository, and the review goes to the one active project whose charter names that repository. The command writes the Markdown unchanged to the project's `evidence/reviews/`, and creates that folder when an older project lacks it. On success it prints exactly one `projects.review-receipt.v1` JSON line on standard output.

A review is filed once. Sending the same request again writes no second copy and returns the same receipt, with the file's place now in `location`. That holds after `project rename`, `project archive`, or `project unassigned assign` moved the file, and after its project was sealed. The same review with different bytes exits with code `2`. So does a review whose file name another review or file already has. Neither changes the filed copy.

When no single active project can take the review, it goes to the unassigned inbox, and a warning on standard error names the bucket, the reason, and the location. The request format is on [for-package-authors.md](for-package-authors.md#review-filing).

## project-rpc

```text
project-rpc [--config PATH] [--state-dir PATH]
```

`project-rpc` is the internal SSH endpoint. A client in `ssh` mode starts it on the canonical host through SSH and exchanges one JSON line per message. It accepts only the operations on its allowlist. The protocol is on [for-package-authors.md](for-package-authors.md#ssh-protocol).

## Where automatic filing goes

`project-file-decision`, `project-file-run`, `project-file-review`, `reconcile-decisions`, and `reconcile-runs` share one routing table. For a decision or a run, it reads four inputs:

- An explicit vault and an explicit project. A decision takes them from its `project` and `vault` frontmatter. A run callback takes them from `PI_DELEGATED_RUN_VAULT` and `PI_DELEGATED_RUN_PROJECT`. `reconcile-runs` takes them from `--vault` and `--project`.
- An attested working folder and an attested session folder. Only a source the host trusts can attest a folder. Any other folder counts as absent. See [for-package-authors.md](for-package-authors.md#origin-attestation).

For a review, the table reads one input: the repository the request names. The folder the callback runs in never routes a review. Rows 13 to 16 match the repository against the charters of active projects, as [`project path --repo`](#repositories) does.

A run callback without an explicit project can use its session's project instead. When `PI_DELEGATED_RUN_SESSION_ID` names a session that ran `project open`, the opened project becomes the run's explicit project and vault. Three cases skip this. The working folder may name a project other than the session folder's, through `folderMap` or a vault's project folder. An explicit vault may differ from the recorded one. Or neither folder is attested.

For a new decision without an explicit project, `project-file-decision` looks up `PI_SESSION_ID` on the computer where it runs. The opened project takes precedence over the project that the working folder names, because a session often starts in one folder and works on another project. An explicit vault that differs from the recorded one skips the opened project. The filer maps the working folder, and its Git repository's main clone, to the opened project for that request only. In `ssh` mode it sends that mapping to the canonical host. The decision's Markdown does not change.

Filing to a renamed project follows its old slug as an alias. If the opened project was archived, sealed, or deleted, the new decision goes to that project's vault inbox. One case differs: when the project was archived or deleted and the working folder is inside another active project of the same vault, the decision goes to that other project. Opening another project does not change an interrupted filing's saved destination. Interpretations, reconciliation, and previews do not use the opened project.

An explicit project matches an active project by slug or alias, and a slug beats an alias. An attested folder belongs to the vault of its longest `folderMap` match, or else to the vault whose root contains it. An attested folder inside an active project's folder, `<vault.root>/<projectsDir>/<slug>` or any folder below it, matches that project with reason `vault-project-path`. A `folderMap` match for the same folder takes precedence.

A folder in a linked git worktree also matches `folderMap` through its repository's main clone, so a run from the worktree files where a run from the clone would. In `ssh` mode the origin computer resolves the main clone and sends it with the run, because the worktree is not on the canonical host. A folder whose `.git` file points nowhere routes as a plain folder.

### Routing precedence

Rows 1 to 12 apply to decisions and runs, and rows 13 to 16 to reviews. The first row that applies decides. A result of `unassigned/<name>` means the bucket `<name>` in the unassigned inbox. The reason is stored with each unassigned item.

A vault name that is not in `vaults` counts as no vault when the request also names a project, so rows 6 to 8 decide.

| Row | When                                                                                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Reason                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | Explicit vault without a project, and the vault is not in `vaults`                                         | `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `unknown-vault`                                                               |
| 2   | Explicit project and vault, and exactly one unsealed match in that vault                                   | The project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `explicit-project`                                                            |
| 3   | Explicit project and vault, and the one match in that vault is sealed                                      | An interpretation exits with code `3`. Everything else goes to `unassigned/<vault>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `sealed-project`                                                              |
| 4   | Explicit project and vault, and the project matches only in another vault, or more than once in that vault | `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `contradictory-domain` or `ambiguous-project`                                 |
| 5   | Explicit project and vault, and the project matches nowhere                                                | `unassigned/<vault>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `unknown-project`                                                             |
| 6   | Explicit project without a vault, and exactly one unsealed match in any vault                              | The project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `explicit-project`                                                            |
| 7   | Explicit project without a vault, and the one match is sealed                                              | An interpretation exits with code `3`. Everything else goes to `unassigned/<its vault>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `sealed-project`                                                              |
| 8   | Explicit project without a vault, and no match or several matches                                          | `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `unknown-project` or `ambiguous-project`                                      |
| 9   | No explicit project and no attested folder                                                                 | `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `unattested-origin`                                                           |
| 10  | Explicit vault without a project, and attested folders                                                     | If either attested folder belongs to another vault, `unassigned/unknown` with `contradictory-domain`. Else routing checks the working folder, then the session folder. For each folder, a `folderMap` match in that vault files to its project with `folder-map`, and else a folder inside an active project in that vault files to that project with `vault-project-path`. When the matched project is sealed, an interpretation exits with code `3` and everything else goes to `unassigned/<vault>` with `sealed-project`. Else `unassigned/<vault>` with `unmapped-in-vault`. | `folder-map`, `vault-project-path`, or `unmapped-in-vault`                    |
| 11  | No explicit vault or project, and the attested working and session folders belong to different vaults      | `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `contradictory-domain`                                                        |
| 12  | No explicit vault or project, and no conflict                                                              | Routing checks the working folder, then the session folder. For each folder, a `folderMap` match files to its project with `folder-map`, and else a folder inside an active project files to that project with `vault-project-path`. When the matched project is sealed, an interpretation exits with code `3` and everything else goes to `unassigned/<vault>` with `sealed-project`. Else an origin inside a vault root goes to `unassigned/<vault>` with `unmapped-in-vault`. Else `unassigned/unknown`.                                                                       | `folder-map`, `vault-project-path`, `unmapped-in-vault`, or `unmapped-origin` |
| 13  | A review, and exactly one unsealed active project names its repository                                     | The project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `charter-repository`                                                          |
| 14  | A review, and several unsealed active projects name its repository                                         | `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `ambiguous-repository`                                                        |
| 15  | A review, and only sealed projects name its repository                                                     | `unassigned/<its vault>` when there is one such project, else `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `sealed-project`                                                              |
| 16  | A review, and no active project names its repository                                                       | `unassigned/unknown`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `unknown-repository`                                                          |

### The unassigned inbox

The inbox lives at `unassignedRoot`. Each bucket is a folder named after a vault, or `unknown` when no vault applies. No vault may be named `unknown`. See [settings.md](settings.md#vaults).

| Path in a bucket         | What it holds                                              |
| ------------------------ | ---------------------------------------------------------- |
| `reviews/`               | Reviews                                                    |
| `decisions/`             | Decision records                                           |
| `runs/`                  | Run folders and `runs/runs-index.jsonl`                    |
| `unassigned-index.jsonl` | One row per item, with its reason and original destination |

[`project unassigned assign`](#project-unassigned-assign) moves one item out of the inbox into an active project. `project check` counts what is waiting.

## Crash recovery

These canonical writes record a durable intent in the state folder's `ops/` before publication: `project new`, `project archive`, `project rename`, `project move`, `project unassigned assign`, `project charter set`, `project ticket new`, `project ticket claim`, `project ticket close`, `project rebuild-run-index`, `project-record error`, `project-record carry`, `project-record resolve`, `project decision review confirm`, `decline` and `undo`, decision filings, review filings, and run commits on the canonical host. `project recover-ops` records an intent for itself too. `project recover-ops` can resume an interrupted write from its intent. Run source cleanup keeps its own journal, described in [Source cleanup](#source-cleanup).

- `project new` writes its intent with the charter in `ops/<op_id>.payload`. It builds the project in a hidden temporary folder beside the destination, then renames that folder into place.
- New tickets and records write `ops/<op_id>.json` first, with the content in `ops/<op_id>.payload`. Then they publish the file and mark the intent committed. When a closed ticket moves to `tickets/done/`, the close also removes the open copy.
- `project charter set`, `project ticket claim`, `project-record resolve`, and `project rebuild-run-index` save the earlier file's SHA-256 (or note that no file existed) and put the new content in `ops/<op_id>.payload`. Recovery writes only if the earlier file still matches that record.
- The name of a staged folder, `.staging-<op_id>-<process ID>`, holds the ID of the process that fills it. A killed command leaves its folder behind. The next run commit deletes that folder under the vault-write lock when the process is gone and no pending intent has that op ID. A folder whose process ID is in use stays.
- `project rebuild-run-index` checks each planned row against the live folder before publishing or accepting the saved index. The folder path, producer, run ID, manifest SHA-256, and entry count must still match, and stored permissions must pass verification. The saved index must also hold exactly one planned row for every folder that passes verification now. A folder that started to pass after planning, for example because someone fixed its permissions, stops the write.

  Two verified folders in `work/` with the same producer and run ID also stop the write, even if the second folder arrived after planning. A failed check leaves the intent pending and does not change the index, even if the interrupted write already put it in place.
- `project decision review confirm`, `decline` and `undo` save their lines. Recovery adds those that are missing, also when the vault was moved as a whole. When the vault no longer holds both decisions with the same words, it marks nothing and says so. While the vault cannot be reached, the intent stays pending.
- An archive writes its intent, moves the folder, sets `status: archived`, and records each step in the intent.
- `project move` records both projects, both paths, and the item's SHA-256, or a folder's inode number, with any new content in `ops/<op_id>.payload`. It records three steps. The first moves the item, the second updates its content, pin, run index rows, and trace, and the third rewrites links in other files. Each attempt first checks that both projects are still active, unsealed, and in place. If the item changed since the plan, the write fails. `project ticket claim`, `project ticket close`, and a new filing of the same decision finish an interrupted move of their item first.
- A decision filing records its destination, its pin, and any unassigned index row, with the record in `ops/<op_id>.payload`. It writes the record and reads it back before it writes the index row or the pin. Recovery finishes that plan without routing the decision again. If a later filing replaced the interrupted one, recovery finishes the replacement instead and counts the interrupted filing as recovered. See [Retry a decision filing](for-package-authors.md#retry-a-decision-filing).
- A review filing follows the same steps as a decision filing.
- `project unassigned assign` records the item, its paths in the bucket, and its destination in the target project before it changes the project or the inbox. A decision or a review also saves its Markdown in `ops/<op_id>.payload`. A run moves through three recorded steps: copying into `work/`, removing the source from the bucket, and updating the run's journal. Recovery finishes that plan without looking up the item again. It first checks that the target project is still active, unsealed, and in the same folder.
- When `project recover-ops` finishes an interrupted run assignment, it leaves the run's journal in the state folder's `runs/` unchanged. Recovery does not hold that run's lock, so a journal write could race origin cleanup. Verification and commit replays follow the moved copy. Later, `recover-runs` updates the journal from it when the journal is delete-authorized and not yet cleaned. `reconcile-runs --apply` updates a copy-only journal whose source folder is still present. A journal that is already cleaned returns early, with no new verification.
- A run commit copies the run into the state folder's `staging/`, not beside the destination. It syncs every staged file and folder to disk and verifies the copy. It does not hold the vault-write lock during that work, so other commands can write. Then it takes the vault-write lock, routes the run again, and records its intent. It renames the staged folder into place, syncs the parent folder, verifies the published copy, and updates the indexes.

  Recovery verifies the staged copy again before the rename, and the published copy again after the index update. If the state folder is on another file system, the commit copies the staged folder to a hidden folder beside the destination, syncs it, and renames that instead.

A new `project ticket claim`, `project ticket close`, `project charter set`, or `project-record resolve` first finishes interrupted writes of the same file. One that cannot finish stays pending, and the new command goes on.

Sometimes such a write can no longer finish, because a later command already changed the file. For these four commands, `project recover-ops` settles it when a later committed write of the same file proves what happened. If the later write started from the same earlier content, the interrupted one was never written, and its status becomes `superseded`. If the later write started from the interrupted one's new content, it was written, and its status becomes `committed`. Without that proof, such as after a hand edit, it stays pending.

Recovery resumes each selected intent from its recorded step. A ticket number held by a pending intent is never handed out twice. Before it publishes a ticket, it checks that the owning project is still active, unsealed, and in the same folder. If a different file already sits at the destination, it leaves that file alone and reports the write as failed. A retry of the original command with the same `--op-id` exits with code `4` in that case.

Recovery also reports a write as failed, with exit code `1`, in these cases:

- The intent names an operation type that recovery does not know.
- A run commit's staged folder and its destination are both missing.
- The saved plan for a run in the unassigned inbox has no valid unassigned index row.

Reusing an `--op-id` with the same input returns the first result without writing again. If that write is still pending, the command finishes it first. A retry of `project new`, `project archive`, `project move`, `project unassigned assign`, `project charter set`, `project ticket new`, `project ticket claim`, `project ticket close`, or `project rebuild-run-index` exits with code `3` if the project is sealed by then, even when the first attempt finished. For `project move`, that is the project the item moved to. Reusing the ID with a different subcommand or different input exits with code `4`.

If the first attempt finished and recorded a folder identity, the seal check matches that folder's inode number in the vault's `projectsDir` or `archiveDir`. A different project that now uses the same slug does not affect the retry.

Recovery and retries sync a pending intent's file in `ops/` to disk before they change anything for that intent. A crash can leave the file visible before it is safely on disk. Before the canonical host returns the recorded result of a committed write again, it syncs that write's intent file and the `ops/` folder to disk. `op.status`, `decision.preview`, `run.preview`, and the `--dry-run` mode of the reconcile commands sync nothing and write nothing.

### Finished operations

Committed intents stay in `ops/` for good, because a retry with the same `--op-id` returns their result. `finished-ops.jsonl`, beside `ops/` in the state folder, names them, so a command that looks for pending writes does not read each of those files. For each one it holds the ID, the operation type, and the producer and ID of the run it concerns, if any.

- A file in `ops/` that the list does not name is always read, so the list never hides a new operation. What a command does with an operation depends only on the operation's own file.
- Superseded intents are not in the list.
- Only a command that looks up operations while it holds the vault-write lock writes the list. It adds the committed intents it had to read, after it syncs `ops/` to disk. Commands that only read use the list and never write it.
- Each line has a checksum. If the list is missing, damaged, cut off, or in another format, commands read the files it does not cover, and the next such lookup under the lock writes it again. A list that cannot be written stops no command.
- The list belongs to one `ops/` folder. If you restore or copy the whole folder, the next lookup under the lock reads every file once and writes a new list. If you put older files back into the existing folder, delete `finished-ops.jsonl` too.

### Locks

Writers hold exclusive locks on files in the state folder's `locks/`. The operating system releases a lock the moment its process exits, even after a kill, so no lock goes stale. Locks are always taken in this order:

1. `run-<producer>-<id>.lock.sqlite`, for one run on the computer it came from
2. `vault-write.lock.sqlite`, for every change to a vault
3. `dec-<id>.lock.sqlite`, for one decision, or `review-<id>.lock.sqlite`, for one review
4. `index-<hash>.lock.sqlite`, for one run destination and its index, or `decisions-<vault>-<hash>.lock.sqlite`, for the search index of one vault's decisions

`list`, `show`, `path`, `check`, `unassigned list`, `ticket list`, and `project-record list` take no locks and write nothing. The `project decision` commands take the lock of the search index while they refresh it. `open` takes no locks and writes only its session record in the state folder.

### Source cleanup

Each run filed from this computer has a journal in the state folder's `runs/`, named `<producer>-<id>-<hash>.json`. The hash comes from the producer and the ID. Journals from before the hash was added keep their name, `<producer>-<id>.json`. The journal moves through these states:

| State                       | Meaning                                                                                                   |
| --------------------------- | --------------------------------------------------------------------------------------------------------- |
| `manifested`                | The source is inventoried, the routing inputs are saved, and no commit is confirmed                       |
| `copied_and_indexed`        | The run is committed and the source stays. `reconcile-runs --apply` without `--delete-source` stops here. |
| `committed_and_indexed`     | The run is committed and the source may be removed                                                        |
| `quarantine_planned`        | The journal records the hidden folder the source moves to, before the move                                |
| `quarantined`               | The source sits in the hidden folder beside its old location                                              |
| `quarantine_unlink_planned` | Every inventoried entry is deleted. Only the empty hidden folder is left to remove.                       |
| `cleaned`                   | The source is gone                                                                                        |

A source is removed only when two conditions both hold. The journal must record that deletion is allowed, and the current command must be one that deletes: the `project-file-run` callback, `reconcile-runs --apply --delete-source`, or `recover-runs`. The callback or `reconcile-runs --apply --delete-source` can later promote a copy-only journal.

Deletion needs a manifest that records `root_mode`, the permission mode of the run's top folder. A manifest written before that field existed never allows deletion. For such a run, the command exits with code `1` and leaves the source in place. The filed copy stays readable. Copying the run without `--delete-source` and extracting it with `project extract-run` still work.

Before removing anything, the command checks the filed copy on the canonical host: every entry, size, and SHA-256 in the tree, without following symbolic links, and every required index row. Each stored regular file may hold no permission bit beyond the mode the commit sets, as described in [Run manifest](for-package-authors.md#run-manifest). The check rejects a stored file with broader permissions and leaves its mode unchanged.

For a run in the unassigned inbox, `unassigned-index.jsonl` must hold exactly one row for the run, with the correct schema, bucket, stored path, producer, ID, and manifest SHA-256. If that check fails, the command exits with code `1` and leaves the source in place.

A run can move after it is filed, when `project unassigned assign` promotes it from the unassigned inbox into a project. The live check then reports the promoted destination. `project-file-run`, `recover-runs`, and `reconcile-runs` copy that destination into the journal's routing fields: `bucketType`, `vault`, `projectSlug`, `destDir`, `runsIndexPath`, `unassignedIndexPath`, `unassignedBucket`, and `reason`. They write the journal while they hold the run's lock.

The source folder and the hidden folder must both lie outside canonical storage. Neither may overlap a vault's `projectsDir`, `archiveDir`, or `recordsDir`, or `unassignedRoot`. If one does, the command exits with code `2` and moves or deletes nothing.

A folder is under a seal when it, or any folder above it, holds `.sealed-historical-manifest.json`. Cleanup also checks every folder inside the source folder and the hidden folder for that file, without following symbolic links. A seal above or inside either folder blocks cleanup. The seal check reads the folders on disk, so it works even when the settings on this computer name no vaults.

Cleanup checks again before the rename, before deleting entries, and before removing the empty hidden folder. If a seal appears between those steps, cleanup stops and leaves everything it has not already removed.

The `project-file-run` callback still copies a run when a seal sits above or inside its source folder. It also copies a run when a matching host record names a parent `hostPid` that is still alive. In both cases it records a new journal as copy-only and leaves the source in place. `recover-runs` and `reconcile-runs --apply --delete-source` leave both paths untouched when they find a seal at the start.

The command also compares the source with its inventory, without following symbolic links. While the rename is only planned, in `committed_and_indexed` or `quarantine_planned`, the tree must be intact. Every inventoried entry must be present with the same type. Each file must keep its permission mode, size, and SHA-256, each folder its permission mode, and each symbolic link its target. No other entry may exist.

In `quarantine_planned`, the command checks whichever of the source folder and the hidden folder exists, because a crash can happen after the rename and before the journal records it. In `quarantined`, deletion may already have started, so inventoried entries may be missing. Every entry that remains must still match, and no other entry may appear. The top folder itself, source or hidden, must also keep the permission mode in `root_mode`. The error names the folder that holds the files. If the comparison fails, the command exits with code `1` and moves or deletes nothing more.

At every step, the journal must agree with the disk. The source folder and the hidden folder may not both exist, and the one that exists must have the inode number the journal saved. The device number may differ, because it can change when the computer restarts. The comparison of the whole content still applies. The journal state must match which of the two exists, and the hidden folder's path must match the path the journal recorded. If any check fails, the command exits with code `1` and moves or deletes nothing more.

Before it moves the source, the command records `quarantine_planned` and the hidden folder's path, `.projects-cleanup-<id>-<op_id>` beside the old location. It checks the whole inventoried tree before renaming the source to that path, checks the tree in the hidden folder after the rename, and then records `quarantined`. A retry in `quarantine_planned` runs that check on whichever path exists. If the check fails, the command exits with code `1`, deletes nothing, and leaves the journal in `quarantine_planned`.

After it records `quarantined`, the command gives the owner write permission on the inventoried folders, because a read-only folder keeps its entries. Then it deletes only the entries it inventoried: symbolic links first, without following them, then files, then folders, deepest first. A retry accepts the folders with that added permission.

When every inventoried entry is gone, it records `quarantine_unlink_planned`, a separate state that leaves only the empty hidden folder to remove. A retry from that state checks the hidden folder again if it still exists. The folder must still be empty and keep the permission mode in `root_mode`, or that mode with owner access added. The command then removes the folder and records `cleaned`.

A `manifested` journal means no commit is confirmed. It does not prove that nothing committed. The canonical host may have finished the commit after its reply was lost. A retry reuses the journal's op ID, so the host finishes or returns the existing commit instead of filing the run twice.

Before the retry sends the run, the command syncs the journal file and the state folder's `runs/` folder to disk. The retry also routes with the inputs the journal saved on the first attempt: the explicit vault and project, the attested folders, and the folder map. Current environment variables and options play no part in its routing.

If the source changed after that first attempt, the retry asks the canonical host for the journal's op ID. When the host has no intent for it, nothing was filed. The retry then takes a new inventory under a new op ID and keeps the saved routing. When the host has an intent, the retry exits with code `1` and changes nothing.

A `manifested` journal without saved routing inputs is never rerouted automatically. Each retry fails, names the missing saved routing, and leaves the source in place.

## Search broker relay mode

Set `PROJECTS_RELAY_MODE=search-broker` to send commands through a per-run Unix domain socket instead of reading local vaults or calling SSH. The client reads the socket path from `SEARCH_BROKER_SOCKET`, which must be a non-empty absolute path without NUL bytes.

In this mode, `project` and `project-record` never read `settings.json` and never fall back to local files or SSH. Any value of `PROJECTS_RELAY_MODE` other than `search-broker` or an empty string exits with code `2`. A missing, invalid, refused, or unreachable `SEARCH_BROKER_SOCKET` exits with code `1`.

Only nine commands run in relay mode: `project list`, `project show`, `project ticket list`, `project decision search`, `project decision list`, `project decision show`, `project-record list`, `project-record error`, and `project-record carry`. Every other `project` subcommand, `project-record resolve`, `project-file-decision`, `project-file-run`, `project-file-review`, and `project-rpc` exit with code `2` locally without connecting to the socket.

`project decision search` sends a `cancel` frame over the active `SEARCH_BROKER_SOCKET` connection when the process receives `SIGINT`. `project-record error` and `project-record carry` attach a lowercase UUIDv4 `opId` and canonical `payloadDigest` to each relay request. See [Search broker relay client](for-package-authors.md#search-broker-relay-client) for the wire format.

## Exit codes

| Code | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`  | Success                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `1`  | The operation failed. For example, a project, ticket, or record was not found, a verification failed, a source changed, an SSH call failed, the search broker relay was unavailable, `check` found an error, or a recover or reconcile run had failures.                                                                                                                                                                                                                 |
| `2`  | The request was refused. For example, an unknown command, a missing or invalid argument, invalid settings, a broken vault naming rule, a path outside its root, a name already in use, a blocked or claimed ticket, a conflicting decision, review, or run journal, an invalid filing request, or a relay refusal.                                                                                                                                                       |
| `3`  | The project is sealed. `project unassigned assign` and `project rebuild-run-index` also exit with code `3` when the project is archived.                                                                                                                                                                                                                                                                                                                                 |
| `4`  | The request conflicts with an earlier write or with a file that is already there. For example, an `--op-id` was reused with a different subcommand or different input, a relay reported an `op_id_conflict`, another record already has the ID, or a different file already exists where a command would put its file. `project rename`, `project move`, and `project unassigned assign` also exit with code `4` when an interrupted write for the same item is waiting. |
| `20` | `project path --repo` found no active project that names the repository.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `21` | `project path --repo` found more than one active, unsealed project that names the repository.                                                                                                                                                                                                                                                                                                                                                                            |

`script/setup` exits with code `127` when Node is not installed.

## Tests

These environment variables are the two that you are most likely to need for `script/test`. The comments in `script/test-workers`, `script/scan-code` and `script/test-pool.mjs` describe the others.

| Variable              | What it does                                                                 |
| --------------------- | ---------------------------------------------------------------------------- |
| `CHECK_REQUIRE_ALL=1` | Fails when a checker is not installed, instead of skipping it                |
| `TEST_LEASE_CORES`    | The number of cores that the run may use, for a computer that others use too |
