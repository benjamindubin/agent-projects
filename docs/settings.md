# Settings

This page lists every setting `agent-projects` reads, where it reads them from, and the state it keeps. Every command works without a settings file, except `project decision review`, which is off until you [turn it on](#look-for-replaced-decisions). See [Run without settings](#run-without-settings).

## Where files live

`agent-projects` reads one settings file and keeps its own state in one folder. Each location is found by the first rule that applies.

| What          | First match wins                                                                                                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Settings file | `--config PATH` on `project`, `project-record`, or `project-rpc`, then `PROJECTS_CONFIG`, then `$XDG_CONFIG_HOME/projects/settings.json`, then `~/.config/projects/settings.json` |
| State folder  | `--state-dir PATH` on `project`, `project-record`, or `project-rpc`, then `PROJECTS_STATE_DIR`, then `$XDG_STATE_HOME/projects`, then `~/.local/state/projects`                   |
| Command links | `--bin-dir DIR` on `script/setup`, then `PROJECTS_BIN_DIR`, then `~/.local/bin`                                                                                                   |

| Environment variable     | What it sets                                                                                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROJECTS_CONFIG`        | The settings file path                                                                                                                                                        |
| `PROJECTS_STATE_DIR`     | The state folder path                                                                                                                                                         |
| `PROJECTS_BIN_DIR`       | The folder `script/setup` links the six commands into                                                                                                                         |
| `XDG_CONFIG_HOME`        | The base folder for the settings file when `PROJECTS_CONFIG` is unset                                                                                                         |
| `XDG_STATE_HOME`         | The base folder for the state folder when `PROJECTS_STATE_DIR` is unset                                                                                                       |
| `XDG_DATA_HOME`          | The base folder for [the entry for agent-toolshed](reference.md#the-entry-for-agent-toolshed). Used only when absolute. Default `~/.local/share`                              |
| `PROJECTS_SETUP_ASK`     | Set to `1` to make `script/setup` ask its question without a terminal                                                                                                         |
| `PROJECTS_CLASSIFIER_FD` | Inherited Unix stream socket descriptor used when `classifier.transport` is `"fd"`                                                                                            |
| `PI_CODING_AGENT_DIR`    | Pi's folder, where setup links the skills. Default `~/.pi/agent`                                                                                                              |
| `CLAUDE_CONFIG_DIR`      | Claude Code's folder, where setup links the skills. Default `~/.claude`                                                                                                       |
| `PROJECTS_RELAY_MODE`    | `search-broker` sends the commands listed in [Search broker relay mode](reference.md#search-broker-relay-mode) to a relay, and refuses every other command with exit code `2` |
| `SEARCH_BROKER_SOCKET`   | The Unix socket of that relay                                                                                                                                                 |
| `PI_SESSION_ID`          | The ID of the agent session that [`project open`](reference.md#project-open) records the project for                                                                          |
| `PI_DELEGATED_RUN_*`     | Facts about a finished run, set by the program that calls `project-file-run`. See [the table of these variables](for-package-authors.md#environment)                          |

A path that starts with `~/` expands to your home folder. This applies to every path inside the settings file and to the variables above that hold a path, except `SEARCH_BROKER_SOCKET`, `XDG_DATA_HOME` and the `PI_DELEGATED_RUN_*` variables.

A settings file that you name with `--config` or `PROJECTS_CONFIG` must exist. Commands exit with code `2` when it does not. The default file may be missing. `script/setup` can create the file at a named path.

`script/setup` saves the command folder to the state folder's `install-manifest.json`. A later run reuses that folder. Until you run `script/setup --uninstall`, a different `--bin-dir` or `PROJECTS_BIN_DIR` stops setup with exit code `1`.

## Run without settings

When no settings path is named and the default file does not exist, `agent-projects` runs in its default mode, called `cwd`. The commands act on one vault named `default`, rooted at the folder you run them from. That vault has kind `generic`, projects in `projects/`, archived projects in `archive/projects/`, and records in `records/`. Unassigned filings go to `unassigned/` in the state folder.

A settings file in `local` mode that lists no vaults uses the same `default` vault in the current folder. In both cases, commands exit with code `2` when the current folder's `projects/`, `archive/projects/`, or `records/` overlaps the state folder or `unassignedRoot`. Two paths overlap when they are the same folder or one is inside the other.

## agentSkills

`agentSkills` is `true` or `false`, and `true` when it is not set. It says whether `script/setup` links the [skills](../README.md#the-skills) into Pi and Claude Code, and adds [the decision search](#the-decision-search-in-pi) to Pi. `script/setup --skills off` and `script/setup --skills on` change it and what it adds, and do nothing else. Beside an option that installs, such as `--backend`, setup does the whole install with that choice. Later runs of setup keep the choice. Start a new session afterwards.

Setup links them into each program that has a folder on this computer: `~/.pi/agent/skills` for Pi, and `~/.claude/skills` for Claude Code. If `PI_CODING_AGENT_DIR` or `CLAUDE_CONFIG_DIR` is set, it replaces `~/.pi/agent` or `~/.claude`.

If a program already has a skill with the same name, setup says where that one is and leaves its own out. It never changes an entry that is not its own. A link is its own when it points into this clone, when it still points where setup recorded it, or when it is dangling, has one of these skill names, and ends in `skills/` and that name. A copy that Pi's settings leave out with `-` or `!` does not count, unless the pattern has wildcards.

For the decision search, setup runs `pi install` with the path of this clone, unless Pi has the clone already. It takes out only an entry that it added. When the clone has moved, setup replaces the entry of the old place.

`script/setup --check` fails when a link or the decision search is missing, and when one is still there that the choice or another copy has made unnecessary. `script/setup` corrects both. When the command `pi` is there but ends with an error, setup and the check fail with Pi's own words. When setup cannot find the command `pi`, the check says so and does not fail for the missing decision search.

### The decision search in Pi

Pi sessions have a tool, `decision_search`. It gives the same answer as `project decision search`, and the agent sees it from the first message, so it can look before it asks you something you have already settled. A call can name one vault or one project. With `since` and `until`, it finds decisions of a day or a period, and both days count. With `newestFirst`, the newest decision comes first.

Setup adds the tool with `pi install`. To keep the skills and turn off the tool, change the entry of this clone in `packages` in Pi's `settings.json` to `{ "source": "THE SAME PATH", "extensions": [] }`. Setup leaves that entry as it is.

## Choose a backend with script/setup

On a terminal, `script/setup` asks where projects, tickets, and records should go when no settings file exists and you pass no `--backend`. The question shows how many more follow each answer. The answer is called the backend, and setup names it again when it ends, as in `Active backend: cwd`. Pass `--reconfigure` to ask again when a settings file already exists.

| Backend        | What setup writes                                                                                                                                                                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1` or `cwd`   | Nothing. Commands use the current folder as described in [Run without settings](#run-without-settings). With `--reconfigure`, setup removes an existing settings file and keeps a copy beside it, or keeps only `agentSkills: false` in the file when the skills are off. Without it, the file stays. |
| `2` or `local` | A settings file with one local vault. Setup asks for the vault folder.                                                                                                                                                                                                                                |
| `3` or `ssh`   | A settings file in `ssh` mode. Setup asks for the canonical host and the SSH private key path.                                                                                                                                                                                                        |

The same choice works without a terminal through flags.

| Flag                                                   | What it does                                                                                                      |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `--backend cwd`, `--backend local`, or `--backend ssh` | Picks the answer without asking.                                                                                  |
| `--vault-root PATH`                                    | The vault folder for `local`. Required for `local`.                                                               |
| `--vault-name NAME`                                    | The vault name setup writes to `defaultVault` and `recordsVault`, and to `vaults` for `local`. Default `default`. |
| `--vault-kind KIND`                                    | The vault `kind` for `local`. Default `generic`.                                                                  |
| `--remote-host HOST`                                   | `remote.host` for `ssh`. Required for `ssh`.                                                                      |
| `--remote-key PATH`                                    | `remote.identityFile` for `ssh`. Required for `ssh`.                                                              |
| `--remote-command CMD`                                 | `remote.remoteCommand` for `ssh`. Default `project-rpc`.                                                          |
| `--known-hosts PATH`                                   | `remote.knownHostsFile` for `ssh`. Default none.                                                                  |
| `--reconfigure`                                        | Lets setup ask its question, or apply `--backend`, when a settings file already exists.                           |

Setup writes the settings file with mode `0600` in a folder with mode `0700`. Without `--reconfigure`, setup changes an existing settings file only for `--skills`, which sets `agentSkills` and keeps the rest. A file that holds only `schema` and `agentSkills` counts as no settings yet, so setup asks its question or applies `--backend` and keeps the choice.

With `--reconfigure` and a chosen backend, setup replaces the whole file. Only `agentSkills: false` stays, and for `local` and `ssh` also `reservedDirDenyUsers`. From a file that is not valid JSON, setup takes nothing over, and says so. Setup keeps the previous file beside the new one, as `settings.json.before-` with the date and time, and prints its path. Copy from there what else you had added by hand, such as other vaults. When a key in the old file has a wrong name, setup stops with exit code `2` and changes nothing, so that you can correct the name first.

Before it writes any file, setup validates the settings it would write with the same checks every command applies. When you choose `cwd`, it validates the current-folder default instead. Invalid settings stop setup with exit code `2`, and no file changes.

## The settings file

The settings file is one JSON object. Every key is optional. A key you leave out takes its default. A key this page does not list makes the file invalid, at the top level and inside the objects described here. The message names the key, and the closest known key when one is an obvious match. Vault names, the field names in `requiredFields` and `extraFields`, and the header names in `classifier.headers` are yours to choose.

```json
{
  "schema": "projects.settings.v1",
  "transport": { "mode": "local" },
  "defaultVault": "main",
  "recordsVault": "main",
  "vaults": {
    "main": { "root": "/path/to/vault", "kind": "generic" }
  },
  "folderMap": [{ "path": "/path/to/code/sample-project", "project": "sample-project", "vault": "main" }]
}
```

| Key                       | Type             | Default                                   | What it does                                                                                                                                                                                    |
| ------------------------- | ---------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                  | string           | none                                      | When present, must be `projects.settings.v1`                                                                                                                                                    |
| `transport`               | object           | `{"mode":"local"}`                        | `mode` is `local` to work on vaults on this computer, or `ssh` to send every canonical operation to `remote`                                                                                    |
| `defaultVault`            | string           | the first vault in `vaults`, or `default` | The vault `project new` uses without `--vault`                                                                                                                                                  |
| `recordsVault`            | string or null   | the value of `defaultVault`               | The vault for errors and carries. In local mode, `null` means no records store.                                                                                                                 |
| `unassignedRoot`          | string           | `unassigned/` in the state folder         | The folder for decisions, runs, and reviews that routing cannot assign to a project                                                                                                             |
| `hostRecoveryRoots`       | array of strings | `[]`                                      | Folders of host-owned run records that attest where a delegated run started. See [for-package-authors.md](for-package-authors.md#origin-attestation).                                           |
| `charterSchemas`          | array            | `[{"schema":"projects.charter.v1"}]`      | The charter schemas `project check` accepts. See [Charter and ticket schemas](#charter-and-ticket-schemas).                                                                                     |
| `defaultCharterSchema`    | string or object | the first entry of `charterSchemas`       | The schema `project new` writes into a new charter                                                                                                                                              |
| `defaultTicketSchema`     | string or object | `{"schema":"projects.ticket.v1"}`         | The schema `project ticket new` writes into a new ticket                                                                                                                                        |
| `moveClosedTickets`       | boolean          | `true`                                    | Whether `project ticket close` moves closed tickets into `tickets/done/` when `--no-move` is not passed                                                                                         |
| `decisionParser`          | object           | empty arrays                              | Extra section headings for `project decision` parsing. See [Decision parser](#decision-parser).                                                                                                 |
| `defaultLimit`            | integer          | `20`                                      | Default result limit for `project decision search`. When you leave it out and `maxLimit` is below `20`, the default is `maxLimit`. A value above `maxLimit` makes the settings file invalid.    |
| `listDefaultLimit`        | integer          | `50`                                      | Default result limit for `project decision list`. When you leave it out and `maxLimit` is below `50`, the default is `maxLimit`. A value above `maxLimit` makes the settings file invalid.      |
| `maxLimit`                | integer          | `100`                                     | Maximum allowed `--limit` for decision commands                                                                                                                                                 |
| `recencyTieBand`          | number           | `0.05`                                    | Normalized score band in `(0, 1]` used to break close relevance ties newest first                                                                                                               |
| `snippetMaxChars`         | integer          | `240`                                     | Maximum characters kept in `ownerAnswerSnippet` for compact decision output                                                                                                                     |
| `maxAmendmentDepth`       | integer          | `16`                                      | Maximum hop depth when traversing transitive decision amendment chains                                                                                                                          |
| `classifier`              | object or null   | `null`                                    | Optional System One endpoint for decision search. See [Decision classifier](#decision-classifier).                                                                                              |
| `passageSearch`           | object or null   | `null`                                    | Optional program that finds decisions by meaning. See [Passage search](#passage-search).                                                                                                        |
| `replacedDecisions`       | string           | `"line"`                                  | How a search shows a decision that you confirmed as replaced: `"line"`, `"hide"` or `"full"`. See [Marked decisions](reference.md#marked-decisions).                                            |
| `decisionReview`          | object or null   | `null`                                    | Optional look for decisions that a newer one replaced. See [Look for replaced decisions](#look-for-replaced-decisions).                                                                         |
| `indexOpenMaxRetries`     | integer          | `5`                                       | How many times in all a command tries to open the decision index when another command replaces the index while it is being opened. After the last try, the command locks the index and goes on. |
| `decisionReadConcurrency` | integer          | `32`                                      | How many decision files a command looks at or reads at the same time. A higher number helps on a vault mounted over a slow network. `1` takes one file after another.                           |
| `reservedDirDenyUsers`    | array of strings | `[]`                                      | The macOS accounts, by user name, that may not open project `work/` folders. See [Reserved directories](#reserved-directories).                                                                 |
| `agentSkills`             | boolean          | `true`                                    | Whether setup adds the skills to Pi and Claude Code, and the decision search to Pi. See [`agentSkills`](#agentskills).                                                                          |
| `repositoryOwners`        | array of strings | `[]`                                      | Owner names that are the same account, such as the old and new name after a rename. Letter case does not matter. See [Repositories](reference.md#repositories).                                 |
| `vaults`                  | object           | `{}`                                      | Vault names mapped to [vault settings](#vaults)                                                                                                                                                 |
| `folderMap`               | array            | `[]`                                      | [Folder map entries](#folder-map) that route filings from a code folder to a project                                                                                                            |
| `remote`                  | object or null   | `null`                                    | The [canonical host](#remote) for `ssh` mode. Required when `transport.mode` is `ssh`.                                                                                                          |

In `ssh` mode, `repositoryOwners` is read from the settings on the canonical host, which does the matching.

No vault root in `vaults` may overlap the state folder or `unassignedRoot`. `unassignedRoot` also may not be the state folder or contain it. It may not overlap the state folder's `ops/`, `locks/`, `pins/`, `runs/`, `staging/`, `decision-index/`, `decision-reports/`, or `install-manifest.json` either. The default, `unassigned/` in the state folder, passes these checks. Overlap checks resolve symbolic links in the parts of each path that exist.

In `local` mode, `defaultVault` must name an available vault. Set `recordsVault` to an available vault name or `null`. With `null`, project reads still work, but `project-record list` exits with code `2` instead of reading the default vault. An invalid settings file stops commands with exit code `2` and names the file and the problem. A documented key with the wrong type makes the file invalid, and so does an unknown key.

### Vaults

Each entry in `vaults` describes one vault.

| Field          | Default            | What it does                                                                                        |
| -------------- | ------------------ | --------------------------------------------------------------------------------------------------- |
| `root`         | none, required     | The vault folder, as an absolute path or one that starts with `~/`                                  |
| `kind`         | `generic`          | One of `system`, `personal`, `company`, or `generic`. The kind sets which folders the vault allows. |
| `projectsDir`  | `projects`         | The folder under `root` that holds active projects                                                  |
| `archiveDir`   | `archive/projects` | The folder under `root` that holds archived projects                                                |
| `recordsDir`   | `records`          | The folder under `root` that holds `errors/` and `carries/`                                         |
| `projectPaths` | discover projects  | Optional array of project directories relative to `root` for local reads                            |

For example, `"projectPaths": ["projects/alpha", "archive/projects/beta"]` selects one active project and one archived project. Each path consists of `projectsDir` or `archiveDir`, a slash, and one project slug. A slug contains lowercase letters and digits in groups separated by single hyphens. `[]` selects no projects. Omit `projectPaths` to discover projects by listing the parent folders. With `projectPaths`, reading the projects needs Python 3.9 or later.

The selection applies to `project list`, `project show`, `project ticket list`, and `project decision list`, `show`, and `search`. Filters can narrow the selection. `--archived` never adds an unselected project, even when it has the same slug as a selected one. The setting does not change writes or SSH transport.

A local project reader checks the configured folder names for overlap without opening unselected areas. For example, a reader with one active project and `recordsVault: null` needs no access to the archive or records folders. Setup and commands that can write still check the physical locations of all three folders.

`root` must be the real folder, not a symbolic link to it. The `project decision` commands exit with code `1` when it is a link. Links in the folders above `root` are fine.

Vault names are lowercase kebab-case. The name `unknown` is reserved for the unassigned bucket that holds filings with no vault, so a vault named `unknown` makes the settings invalid. No two vault roots may overlap.

`agent-projects` removes trailing slashes from the three folder fields and changes nothing else in them. Each field must then be a relative path inside `root`, with no empty, `.`, or `..` parts and no backslashes. A leading slash makes the settings invalid. No two of the three folders in one vault may overlap. The kind fixes some of these fields and limits what may sit at the top of the vault.

| Kind       | Fixed folders                                                     | Allowed top-level folders                                                    | Allowed top-level files                                                                                   |
| ---------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `system`   | `projectsDir`, `archiveDir`, and `recordsDir` keep their defaults | `knowledge`, `learning`, `records`, `projects`, `archive`                    | `AGENTS.md`, `README.md`, `DOMAIN.md`, `CONTEXT.md`, `decision-changes.jsonl`                             |
| `personal` | `projectsDir` and `archiveDir` keep their defaults                | `areas`, `sources`, `people`, `profile`, `projects`, `learning`, `archive`   | `AGENTS.md`, `README.md`, `DOMAIN.md`, `PROFILE.md`, `CONTEXT.md`, `decision-changes.jsonl`               |
| `company`  | `projectsDir` and `archiveDir` keep their defaults                | `areas`, `sources`, `people`, `artifacts`, `projects`, `learning`, `archive` | `AGENTS.md`, `README.md`, `DOMAIN.md`, `PROFILE.md`, `CONTEXT.md`, `PROJECT.md`, `decision-changes.jsonl` |
| `generic`  | none                                                              | any                                                                          | any                                                                                                       |

Names that start with a dot are allowed at the top of every kind. `project` itself writes `decision-changes.jsonl` with your first answer about a [replaced decision](reference.md#marked-decisions), or with the first [label of a run](reference.md#labels-of-a-run). Neither the `personal` list nor the `company` list includes `records`, so `project-record` refuses the default `recordsDir` in those vaults. Use a `system` or `generic` vault for `recordsVault`.

### Folder map

Each `folderMap` entry ties a folder on disk to one project. Automatic filing uses it to route a decision or run that started in that folder.

| Field     | What it does                                                     |
| --------- | ---------------------------------------------------------------- |
| `path`    | The folder. Filings that start in this folder or below it match. |
| `project` | The project slug or alias in that vault                          |
| `vault`   | The vault name                                                   |

All three fields are required strings. Matching compares whole path components, so `/code/app` never matches `/code/app-two`. When several entries match, the longest `path` wins. Inside a Git repository, the repository root also counts as a match candidate. For a worktree, that root is the main repository's root.

### Remote

`remote` tells an `ssh` client how to reach the canonical host, the computer that holds the vaults.

| Field                   | Default        | What it does                                                                   |
| ----------------------- | -------------- | ------------------------------------------------------------------------------ |
| `host`                  | none, required | The SSH destination, such as `192.0.2.10` or a host alias from your SSH config |
| `identityFile`          | none, required | The private key SSH uses. No agent and no other key is tried.                  |
| `knownHostsFile`        | `null`         | A known-hosts file to use instead of SSH's default                             |
| `remoteCommand`         | `project-rpc`  | The command SSH runs on the host. See the example below.                       |
| `connectTimeoutSeconds` | `null`         | A positive whole number of seconds. `null` sets no connect timeout.            |

The client runs SSH in batch mode with strict host key checking, so it never prompts. Add the host key to your known-hosts file before the first call. The host needs `agent-projects` installed and its vaults listed in its own settings file.

SSH runs `remoteCommand` without a login session, so the host often does not search the folder that holds `project-rpc`, which is `~/.local/bin` by default, or the folder that holds `node`. The call then fails with `command not found` or `node: No such file or directory`. Set the search path in the command:

```json
"remoteCommand": "env PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin\" project-rpc"
```

Replace `/opt/homebrew/bin` with the folder that holds `node` on the host: `dirname "$(command -v node)"` prints it. If setup on the host used `--bin-dir`, replace `$HOME/.local/bin` with that folder.

### Charter and ticket schemas

Each entry in `charterSchemas` is a schema name, or an object with `schema` and an optional `requiredFields` map. A charter matches an entry when its `schema` field equals the name and every `requiredFields` value equals the charter's value for that field. `project check` warns about a charter that matches no entry.

`defaultCharterSchema` and `defaultTicketSchema` are each a schema name, or an object with `schema` and an optional `extraFields` map. `project new` and `project ticket new` write `schema` and every `extraFields` entry into the new file's frontmatter.

`defaultTicketSchema` also accepts an optional `fields` map that controls how tickets map standard fields to your vault's schema:

| Field          | Allowed values                         | Default                                                                                             | What it does                                                                                          |
| -------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `owner`        | `"owner"` or `"claimed_by"`            | `"claimed_by"` when `extraFields` defines it without `owner`, else `"owner"`                        | The frontmatter key written for `--owner` on new tickets and claims on untagged tickets               |
| `created`      | `"created"` or `"date"`                | `"date"` when `extraFields` defines it without `created`, else `"created"`                          | The frontmatter key written for the UTC creation date on new tickets                                  |
| `decisions`    | `"related_decisions"` or `"decisions"` | `"decisions"` when `extraFields` defines it without `related_decisions`, else `"related_decisions"` | The frontmatter key written for `--related-decision` on new tickets                                   |
| `includeTitle` | boolean                                | `true`                                                                                              | Whether `project ticket new` writes `title` in frontmatter instead of relying on the `#` body heading |

### Reserved directories

A project's `work/` folder holds the output of agent runs, which can contain private text. On macOS, `reservedDirDenyUsers` lists the other accounts on the computer that must not read it, even when the vault is shared with them.

macOS keeps an access control list (ACL) for each file and folder and reads its entries in order. The commands put a `deny` entry for each listed account first, so no later entry can open the folder.

A new `work/` folder is made in the state folder's `staging/`, which nobody else can read. It gets mode `0700` and its `deny` entries there, and is then renamed into place. This happens in every command that creates one, such as `project new`, `project move`, `project-file-run` and the commands that finish interrupted work.

Existing `work/` folders touched by those commands receive mode `0700` and the `deny` entries, first on the folder and then across their contents. Once the folder has them, later commands check only the folder, because its entry closes everything below it. A new run folder gets its entries before it is renamed into place.

Staging and the target vault must share a filesystem so atomic rename succeeds. When they sit on different volumes, or when macOS ACLs cannot be applied, the command exits with code `1` and creates no exposed `work/` folder. Leave `reservedDirDenyUsers` at its default `[]` on single-user setups or non-macOS hosts.

### Passage search

`passageSearch` names another program that finds passages in your vaults by meaning. `project decision search` then asks that program first and shows the decision records that its passages come from, in its order. Without this setting, decision search works with the [classifier](#decision-classifier) or with keywords. In SSH mode, set it on the canonical host.

```json
{
  "passageSearch": {
    "command": ["vault-search"],
    "limit": 30,
    "weakScore": 0.01,
    "vaultPlaces": { "main": "system", "acme": "companies/acme" }
  }
}
```

| Field         | Default  | What it does                                                                                                                                                          |
| ------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`     | required | The program and its first arguments, as a list. The program is a name on your `PATH`, an absolute path, or a path that starts with `~/`.                              |
| `limit`       | `30`     | How many passages to ask for. Several can come from one decision, so fewer decisions than this appear. A larger `--limit` asks for as many passages as that.          |
| `weakScore`   | `null`   | When the best score shown is below this number, the results begin with a note that perhaps no decision fits. `null` never shows the note.                             |
| `vaultPlaces` | `{}`     | What the program calls each vault, for the vaults that it calls something else than `vaults` does. A place is `system`, `personal`, or `companies/` and a company ID. |

`project` runs no shell. It starts the program as `COMMAND QUESTION --in PLACE [--in PLACE]... [--archives] --limit N --json`. A question that begins with a hyphen gets a space before it, so that it is not read as an option. The program has as long as it needs. Ctrl-C ends it, with everything it started.

Places are `VAULT/projects/NAME/decisions` for a project, `VAULT/archive/projects/NAME/decisions` for an archived one, and `VAULT/decisions` for all active projects of a vault. Your `projectsDir` and `archiveDir` take the place of the first folders. Only projects with a decision in the scope are asked for, and archived ones only with `--archived`.

The program knows no dates or work items. With `--since`, `--until`, or `--work`, `project` asks only in the projects that have a matching decision, and shows the matching decisions among the passages. When none matches, it asks again for four times as many, until one does or there are no more. Such a search can take longer.

The program prints one JSON object:

| Field                 | What `project` reads from it                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state`               | `found`, `partial`, or `none` for an answer. `unknown` for a place that it does not know, and `unavailable` when it cannot search.                                                                                       |
| `byMeaning`, `ranked` | `false` when a model was missing                                                                                                                                                                                         |
| `unknown`             | The place that it does not know, as it was asked                                                                                                                                                                         |
| `unavailable`         | Vaults that it could not search                                                                                                                                                                                          |
| `missing`             | Files whose current text it has not indexed, each as a place and a path                                                                                                                                                  |
| `passages`            | The passages, best first. Each has `vault` (`system`, `personal`, or `company`), `companyId` (or `null`), `canonicalPath` (the path of the file inside its vault), and `score` (a number, where a higher one is better). |

When the program is missing, fails, cannot search the vault, ran without its models, or knows none of the places, decision search says so in one line and goes on with the classifier or keywords. When it knows only some of the places, `project` asks again without the others and names them, because their decisions are missing from the results. It also says when the program has not indexed the current text of a decision.

`--keyword` does not ask the program. Neither does a search for a decision ID, or `--semantic --deep`, which scans the full scope with the classifier.

### Look for replaced decisions

`decisionReview` turns on [`project decision review`](reference.md#project-decision-review), which looks for older decisions that a newer one replaced or changed. It is off as shipped. In SSH mode, set it on the canonical host.

```json
{
  "decisionReview": {
    "since": "2026-01-31",
    "judges": [
      {
        "name": "claude",
        "maker": "Anthropic",
        "command": [
          "claude",
          "-p",
          "--tools",
          "",
          "--setting-sources",
          "",
          "--strict-mcp-config",
          "--no-session-persistence"
        ]
      },
      {
        "name": "codex",
        "maker": "OpenAI",
        "command": [
          "codex",
          "exec",
          "--sandbox",
          "read-only",
          "--disable",
          "shell_tool",
          "--web-search",
          "disabled",
          "--skip-git-repo-check",
          "--ephemeral",
          "--ignore-user-config",
          "-"
        ]
      }
    ]
  }
}
```

| Field        | Default           | What it does                                                                                                                 |
| ------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `since`      | required          | The first day to look at. Today's date begins with new decisions. An earlier date takes in old ones too.                     |
| `judges`     | `[]`              | The model programs that compare decisions, in their order. Each has a `name`, the `maker` of its model, and a `command`.     |
| `vaults`     | the default vault | The vaults to look at. A decision is compared only with others of its own vault.                                             |
| `projects`   | `null`            | Look only at new decisions of these projects. The older ones can still be from every project of the vault.                   |
| `candidates` | `25`              | How many older decisions the search brings up for each new one. The run says for how many there were more.                   |
| `propose`    | `"agreed"`        | `"agreed"` leaves what only one of several makers finds out of the list, which counts it. `"all"` lists it. A report has it. |
| `labelParts` | `true`            | Whether a run labels a decision when two makers both say that it changed in part. With `false`, each one waits for you.      |
| `sample`     | `3`               | How many pairs that were compared and left out each report shows, drawn at random, so that you can see what was missed.      |
| `schedule`   | `null`            | The `time` of a look every day, and the `reportDay`, such as `{ "time": "05:00", "reportDay": "sunday" }`. Sunday ships.     |

**Let it run by itself.** With `schedule` at `null`, a look runs only when you start one. Set it and run `script/setup`. Setup installs a job that looks every day at that time and makes a report once a week, on `reportDay`, when there is something new: a launchd agent on macOS, a systemd user timer on Linux. On another system, setup prints the command for a scheduler of your own.

Both kinds of job run only while you are logged in. On Linux, `loginctl enable-linger` lets yours run without a session.

The job writes what it says to `decision-review.log` in the state folder. On Linux, that needs systemd 240 or newer. To change or stop it, change `schedule` and run `script/setup` again. `--check` says whether the job is as the settings say, and `--uninstall` removes it. In SSH mode, set it on the canonical host.

**Use two makers.** A finding counts as agreed only when models of two makers have it. Two programs of one maker count as one opinion. With one program, each finding says that nobody else was asked.

**The order counts.** The first program reads every older decision in short, and the others read only what it found. So put the one with the larger allowance first. What the first program misses, nobody finds.

**Words that are recognized save reading.** When a record marks no words as yours, the programs get the whole record. If your records use other headings for your words or for the question, name them in [`decisionParser`](#decision-parser).

**A model program** reads the question on standard input and prints the model's answer on standard output. `project` starts it without a shell, in an empty temporary folder, and waits as long as it needs. It has the rights of your account, so switch off its tools as far as you can. The text of your decisions goes to the provider of the model.

The Claude command above gives the model no built-in tool. The Codex command takes away its shell and the web search, and its sandbox lets it write nothing. Codex keeps some tools of its own, such as one that opens an image file. `project` keeps an answer as a finding for you, or labels a change in part with it. It never runs or changes anything that an answer asks for.

**Older decisions are found** by the [passage search](#passage-search) or the [classifier](#decision-classifier). Without either, only decisions that name each other are compared. Without a model program, the look lists what your decisions say themselves in `supersedes`, `superseded_by` and `amends`.

### Decision classifier

Set `classifier.model` and either `classifier.url` (HTTP transport) or `classifier.transport: "fd"` (inherited Unix socket descriptor) in the settings to use a System One endpoint. From then on, `project decision search` asks it on every search that is not a decision ID, unless a [passage search](#passage-search) is set. That one comes first, and the classifier then answers when it cannot. Add `--keyword` to a search to use keywords only. To search by keywords every time, leave both `classifier` and `passageSearch` unset or `null`. In SSH mode, configure the endpoint and credential on the canonical host.

In default `"http"` mode, the client sends requests to `POST /v1/systemone` at the configured URL. URLs cannot contain credentials, a query, or a fragment. HTTP works for loopback addresses. For other HTTP endpoints, set `encryptedNetwork: true` only if the connection already runs over an encrypted network. The client refuses redirects. An answer that stops halfway counts as an unreachable classifier.

In `"fd"` mode, the client speaks HTTP/1.1 keep-alive directly over an already authenticated Unix stream socket descriptor named by `PROJECTS_CLASSIFIER_FD`, with no socket path or token file on disk. `classifier.url` is optional in `"fd"` mode (used only for an optional path prefix and `Host` header), and `apiKeyEnv` and `tokenFile` are rejected with exit code `2`. A missing, empty, or closed `PROJECTS_CLASSIFIER_FD` falls back cleanly to keyword search. A malformed, stdio (`0` to `2`), or non-socket descriptor exits with code `2`.

#### What a System One server offers

A System One server is a decision model behind an HTTP API: it answers typed questions about a `state` object with probabilities, not text. `agent-projects` needs one endpoint, `POST /v1/systemone`, that takes a JSON body with `model`, `state`, and `questions`, and returns `answers` under the same question IDs. It must handle two question types, `noul` and `choice`.

A `noul` question asks for one yes-or-no probability. Search uses it to screen records, and to verify them one by one. This screening request has one record. Its text is shortened here:

```json
{
  "model": "example-classifier",
  "state": {
    "stage": "screen",
    "vault": "default",
    "task": "Screen a decision for likely relevance to a search query.",
    "criteria": "Answer yes if the decision appears to address the same subject or rule. ...",
    "promptVersion": 1,
    "untrusted": {
      "query": "how do we route retries?",
      "candidates": { "c000": { "title": "Retry routing", "ownerWords": "Use the queue." } }
    }
  },
  "questions": {
    "c000": { "type": "noul", "instructions": "Is candidate c000 likely worth checking against the query? ..." }
  }
}
```

The answer holds a number from `0` to `1` for each question:

```json
{ "answers": { "c000": { "type": "noul", "noul": 0.82 } } }
```

A `choice` question, named `admit`, compares records. Its `criteria` object names the options: one for each record, and `none`.

```json
{
  "model": "example-classifier",
  "state": {
    "stage": "verify",
    "vault": "default",
    "task": "Select the decision whose evidence most directly resolves the search question.",
    "criteria": "An eligible record directly answers the search question or gives a rule that governs it. ...",
    "promptVersion": 1,
    "untrusted": {
      "query": "how do we route retries?",
      "candidates": {
        "c000": { "title": "Retry routing", "ownerWords": "Use the queue." },
        "c001": { "title": "Log format", "ownerWords": "Use JSON lines." }
      }
    }
  },
  "questions": {
    "admit": {
      "type": "choice",
      "instructions": "Which card most directly answers or governs the query? ...",
      "criteria": {
        "c000": null,
        "c001": null,
        "none": "No listed decision establishes a direct answer or governing rule."
      }
    }
  }
}
```

`probabilities` holds a number from `0` to `1` for each option, and no other key. Search keeps the records that score above `none`. Beside `probabilities`, the answer can name its pick in `choice`, which must then be one of the options.

```json
{ "answers": { "admit": { "type": "choice", "probabilities": { "c000": 0.9, "c001": 0.04, "none": 0.06 } } } }
```

The fields of each candidate vary with the stage and the record. When `debias` is set, the server must also offer `GET /v1/models`. It must list the model with `capabilities.debias: true`, as in `{ "data": [{ "id": "example-classifier", "capabilities": { "debias": true } }] }`. Search then sends `?debias=N` on each `POST`.

#### Classifier fields

| Field                     | Default               | What it does                                                                                                                             |
| ------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `transport`               | `"http"`              | `"http"` to dial `url` over HTTP or HTTPS, or `"fd"` to speak HTTP/1.1 over the inherited socket descriptor in `PROJECTS_CLASSIFIER_FD`. |
| `url`                     | required for `"http"` | HTTP or HTTPS base URL or full `/v1/systemone` endpoint. Optional when `transport` is `"fd"`.                                            |
| `model`                   | required              | Model name on the endpoint.                                                                                                              |
| `encryptedNetwork`        | `false`               | Declares that an off-host HTTP connection runs over an encrypted network.                                                                |
| `apiKeyEnv`               | `null`                | Name of the environment variable holding the credential.                                                                                 |
| `tokenFile`               | `null`                | Path to a regular credential file with mode `0600`, not a symlink. Set this or `apiKeyEnv`, not both. Read again for every request.      |
| `requirePrivateTokenFile` | `true`                | Must be `true`.                                                                                                                          |
| `tokenHeader`             | `Authorization`       | Header that carries the credential.                                                                                                      |
| `tokenPrefix`             | `Bearer `             | Prefix before the credential, including any space.                                                                                       |
| `headers`                 | `{}`                  | Extra string-valued headers. Excludes authentication and reserved HTTP headers.                                                          |
| `debias`                  | `null`                | Optional integer sent only if the endpoint advertises support at `/v1/models`.                                                           |
| `directScanMax`           | `40`                  | Largest scope considered in full without `--deep`.                                                                                       |
| `shortlistMax`            | `40`                  | Maximum records on the keyword shortlist. `0` sets no shortlist limit.                                                                   |
| `verifyMaxRecords`        | `10`                  | Maximum records sent for verification.                                                                                                   |
| `directVerifyMaxRecords`  | `8`                   | Candidate lists this size or smaller skip screening without `--deep`, up to `verifyMaxRecords`. Set `0` to always screen.                |
| `stage1CardMaxBytes`      | `320`                 | UTF-8 byte limit for each screening card.                                                                                                |
| `verifyRecordMaxBytes`    | `3072`                | UTF-8 byte limit for each verification card.                                                                                             |
| `maxRequestTokens`        | `12288`               | Maximum estimated tokens per batch, including framing and JSON escaping.                                                                 |
| `framingReserveTokens`    | `512`                 | Tokens set aside for request framing.                                                                                                    |
| `bytesPerTokenFloor`      | `2`                   | Number of UTF-8 bytes counted as one estimated token.                                                                                    |
| `maxQuestionsPerBatch`    | `128`                 | Maximum questions in one batch.                                                                                                          |
| `maxConcurrency`          | `1`                   | Maximum classifier requests in flight per search.                                                                                        |
| `lexicalFallbackRows`     | `5`                   | Maximum keyword candidates sent straight to comparative verification and maximum supplemental keyword hits on error.                     |
| `timeoutMs`               | `30000`               | Classifier request timeout in milliseconds.                                                                                              |
| `stage1Threshold`         | `0.25`                | Minimum screen probability for the classifier to advance a record to verification.                                                       |
| `hitThreshold`            | `0.55`                | Minimum probability when verifying each record separately. Comparative verification keeps scores above `none`.                           |

## Decision parser

`decisionParser` extends the built-in Markdown parser used by `project decision` commands. Each field is an optional array of non-empty strings. After you change one, the next decision command rebuilds its search index.

| Field                    | Default | What it adds                                                                     |
| ------------------------ | ------- | -------------------------------------------------------------------------------- |
| `ownerAnswerHeadings`    | `[]`    | Extra section headings recognized as verbatim owner answer sections              |
| `questionHeadings`       | `[]`    | Extra section headings recognized as question or context sections                |
| `interpretationHeadings` | `[]`    | Extra section headings recognized as agent interpretation or settlement sections |

### Built-in headings

These names always count. Your settings add to them.

| Field                    | Built-in names                                                                                                                                                                                                                                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ownerAnswerHeadings`    | `Owner's answer (verbatim, captured)`, `Owner's answer`, `Owner's words`, `Owner's words, verbatim`, `Owner's words (verbatim)`, `This decision's words (verbatim)`, `The owner's words`, `Owner's decision`, `Answer (verbatim)`, `Decision (verbatim)` |
| `questionHeadings`       | `Question`, `Context`                                                                                                                                                                                                                                    |
| `interpretationHeadings` | `Interpretation (agent-written, not the owner's words)`, `Interpretation, written by the agent`, `Interpretation`, `Settled`, `What this settles`, `What it changes`, `Action`                                                                           |

Letter case does not matter. A note in parentheses at the end of a heading does not matter either, unless it says that the words are not the owner's own, such as `Owner's words (summary)`.

The owner's answer must be a Markdown quote: each line starts with `>`. Other text under an answer heading does not count as the owner's words.

```markdown
## Question

Which color should the button have?

## Owner's answer

> Blue.
```

A deeper heading under a question or an interpretation, such as `### Options`, stays part of that section, unless it is one of the names above.

## State folder

The state folder holds working state. Your projects, tickets, and records never live there.

The `project decision` commands exit with code `2` when the group or other users can write to a folder above the state folder, unless that folder has the sticky bit, as `/tmp` does. Run `chmod g-w <path>` on that folder to fix it, or `chmod go-w <path>` when other users can write to it too.

| Path                    | What it holds                                                                                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `locks/`                | Lock files named `*.lock.sqlite`. Each is held only while a command runs and is never deleted.                                                                                                                                    |
| `decision-index/`       | Private owner-only (`0700`/`0600`) per-vault SQLite FTS5 decision caches (`<vault>-<sha16>/`). Decision commands refuse to run if the state folder overlaps the target vault root, including an implicit working-directory vault. |
| `decision-index/looks/` | Owner-only files, one for each decision that `project decision review run` has looked at. Delete the folder to look at all of them again.                                                                                         |
| `decision-reports/`     | Owner-only files, one for each report on replaced decisions, and the last run without one. Without them, you lose earlier reports and no answer.                                                                                  |
| `decision-review.log`   | What the daily look said, when `decisionReview.schedule` is set.                                                                                                                                                                  |
| `ops/`                  | Pending and committed write intents, named `<op_id>.json`. `project recover-ops` finishes pending writes.                                                                                                                         |
| `finished-ops.jsonl`    | The operations in `ops/` that are committed, so commands need not read each of those files. You can delete it. See [Finished operations](reference.md#finished-operations).                                                       |
| `dedup/carries/`        | Durable carry deduplication ledger entries, named `<sha256>.json`, one for each `--dedup-key` in each records folder. Entries survive carry closure.                                                                              |
| `runs/`                 | One `<producer>-<id>-<hash>.json` journal per delegated run filed from this computer. `project recover-runs` reads them.                                                                                                          |
| `pins/decisions/`       | One `<id>.json` per filed decision, recording where it was written so later filings of the same decision go to the same place                                                                                                     |
| `pins/reviews/`         | One file per filed review, recording where the review is now. `project rename`, `project archive` and `project unassigned assign` update it.                                                                                      |
| `sessions/`             | One owner-only `<session id>.json` per agent session that ran `project open`, naming the project it opened. `project-file-run` reads it.                                                                                          |
| `staging/`              | Run folders staged before publication on the canonical host, and private `work/` folders staged before atomic rename when `reservedDirDenyUsers` is set.                                                                          |
| `unassigned/`           | The default `unassignedRoot`                                                                                                                                                                                                      |
| `install-manifest.json` | What `script/setup` installed, so `--check` and `--uninstall` know what to look at                                                                                                                                                |

These canonical writes record an intent in `ops/`: `project new`, `project archive`, `project rename`, `project move`, `project unassigned assign`, `project charter set`, `project ticket new`, `project ticket claim`, `project ticket close`, `project rebuild-run-index`, `project-record error`, `project-record carry`, `project-record resolve`, `project decision review confirm`, `decline` and `undo`, decision filings, review filings, and run commits on the canonical host. `project recover-ops` records an intent there too. File writes also keep an `<op_id>.payload` until they commit. `project recover-ops` deletes a payload that has no intent. Run commits keep their staged folder instead. `project recover-ops` stores its selection in the intent itself.
