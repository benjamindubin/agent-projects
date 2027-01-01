# agent-projects

Coding agents forget between sessions. The plan is in one chat and the decision in another, and two agents can start on the same job without knowing it.

agent-projects gives each project one folder of plain Markdown files, with a place for its plans, tickets, decisions and handoffs. You and your agents share one command, `project`, so every session starts from the same state:

![A terminal: an agent called pi claims ticket gar-1, and the claim of a second agent, claude, is refused because pi has it](docs/claimed-ticket.png)

Several agents can work in the same folders at once. Each ticket ID is given out once, an agent that wants a taken ticket is told so, and a write that a crash interrupted can be finished later. The files stay yours: use any editor, and Git if you like.

It comes with eight [skills](#the-skills) that teach two coding agents, [Pi](https://pi.dev) and [Claude Code](https://claude.com/claude-code), to use it, from questioning a plan to leaving a handoff.

## What it needs

- macOS or Linux
- Node 22.16 or later in version 22, or Node 24 or later
- Python 3.9 or later, for the decision commands and for vaults with [`projectPaths`](docs/settings.md#vaults)
- Git, to clone the repository
- OpenSSH 8.0 or later, only to keep your projects on another computer

You need no account, and nothing leaves your computer unless you choose to work over SSH, or add a [classifier](docs/settings.md#decision-classifier) or [model programs](docs/settings.md#look-for-replaced-decisions).

## Install

```sh
git clone https://github.com/benjamindubin/agent-projects.git
cd agent-projects
npm ci --omit=dev
script/setup
```

After an update, run the last two commands again.

Setup links the commands into `$HOME/.local/bin` and the skills into the skills folders of Pi and Claude Code, if you use them. Pi also gets [a decision search](docs/settings.md#the-decision-search-in-pi). If that directory is not on your path, setup prints the line to add to your shell profile. Keep the clone where it is, because everything runs from there.

Setup also writes [a small file](docs/reference.md#the-entry-for-agent-toolshed) that tells other programs what `project` does.

On a terminal, setup asks where projects, tickets and records should go.

| Answer                    | Result                                                                           |
| ------------------------- | -------------------------------------------------------------------------------- |
| `1` or `cwd`, the default | Commands work in the folder you run them from, and setup writes no settings file |
| `2` or `local`            | Commands work in one folder you name, wherever you run them                      |
| `3` or `ssh`              | Commands send every operation over SSH to the computer that holds your projects  |

On success, setup prints a line that ends with your answer, called the backend:

```text
Installed 6 command links in /home/sam/.local/bin. Active backend: cwd (default current working directory).
```

To change the answer later, run `script/setup --reconfigure`. Setup keeps a copy of the old settings and prints its path. Going back to `cwd` removes the settings file, unless you turned the skills off: then it keeps only that choice. Several folders at once, and a map from your code folders to their projects, are in [settings](docs/settings.md).

The options and the reference call a folder that holds projects a **vault**. A vault has a [kind](docs/settings.md#vaults), which sets what else may be in it. The default, `generic`, allows anything.

| Flag                                                | What it does                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `--check`                                           | Checks the links and the entry file, prints where commands write, and changes nothing. |
| `--uninstall`                                       | Removes what setup installed. See [Uninstall](#uninstall).                             |
| `--skills on`, `--skills off`                       | Adds or removes the skills and the Pi tool, and keeps that choice.                     |
| `--reconfigure`                                     | Asks the question again, or applies `--backend`, when a settings file already exists.  |
| `--backend cwd`, `--backend local`, `--backend ssh` | Picks the answer without asking.                                                       |
| `--vault-root PATH`                                 | Names the folder for `local`, which needs it.                                          |
| `--vault-name NAME`                                 | Names the vault. The default is `default`.                                             |
| `--vault-kind KIND`                                 | Sets the vault kind for `local`. The default is `generic`.                             |
| `--remote-host HOST`                                | Names the computer for `ssh`, which needs it.                                          |
| `--remote-key PATH`                                 | Names the SSH private key for `ssh`, which needs it.                                   |
| `--remote-command CMD`                              | Sets the command run there. The default is `project-rpc`.                              |
| `--known-hosts PATH`                                | Names the SSH known hosts file for `ssh`.                                              |
| `--bin-dir DIR`                                     | Links the commands into `DIR` instead of `~/.local/bin`.                               |
| `--help`, `-h`                                      | Prints usage.                                                                          |

[Choose a backend with script/setup](docs/settings.md#choose-a-backend-with-scriptsetup) says what setup writes for each answer.

## Use

In a new Pi or Claude Code session, tell the agent what you want to work on:

```text
Start a project for my garden app. It should tell me which plants need water.
```

The `project` skill has the agent look for an existing project first. If there is none, it creates one, and may first ask you about the name. Later sessions can open it, list its tickets, read the newest handoff, and go on.

A project is a folder. `PROJECT.md`, its **charter**, says what the project is for. These are the main places for the rest ([full layout](docs/reference.md#projects-and-vaults)):

```text
projects/garden-app/
  PROJECT.md
  plans/  specs/  design/  decisions/  handoffs/
  tickets/build/gar-2-send-a-reminder.md
  tickets/done/gar-1-read-the-soil-sensor.md
```

You can also type the commands yourself:

```console
$ project new garden-app --key gar --purpose "Tell me which plants need water"
Created default/garden-app at /home/sam/work/projects/garden-app
$ project ticket new garden-app --title "Read the soil sensor"
Created ticket gar-1 at /home/sam/work/projects/garden-app/tickets/build/gar-1-read-the-soil-sensor.md
$ project ticket new garden-app --title "Send a reminder" --blocked-by gar-1
Created ticket gar-2 at /home/sam/work/projects/garden-app/tickets/build/gar-2-send-a-reminder.md
$ project ticket claim gar-1 --owner pi
Claimed gar-1 (in-progress)
$ project ticket claim gar-2 --owner claude
Ticket gar-2 is blocked by gar-1 (in-progress). Close those first, or pass --force to claim it anyway.
```

The key, two to six lowercase letters, starts the ID of every ticket. A project needs one before it can have tickets.

To see where a project stands, or to let an agent do so:

```console
$ project open garden-app
default/garden-app (active)
Key: gar  Project ID: prj-e246f239b9139b80b7c8cc6394
Directory: /home/sam/work/projects/garden-app
Open tickets: 2  Decisions: 0
Newest handoff: none
Recorded as this session's project.
```

The last line is for agents. Pi gives each session an ID, and a program that files results looks up the project that the session opened. Outside Pi, the line says that nothing was recorded. The commands work the same.

`project-record` keeps what does not belong in a ticket: an `error` that you saw, or a `carry`, which is a finding worth keeping that blocks nothing.

| Command or key                                             | What it does                                                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `project --version`                                        | Prints the version                                                                                                |
| `project list`                                             | Lists active projects in every vault                                                                              |
| `project show <slug>`                                      | Prints one project's charter as JSON                                                                              |
| `project open <slug>`                                      | Shows status, open tickets and decisions, and the newest handoff                                                  |
| `project new <slug>`                                       | Creates a project folder and its charter                                                                          |
| `project path <slug>`                                      | Prints where a file of a given class belongs in a project                                                         |
| `project path --repo <owner/name>`                         | Prints where a file belongs in a repository's project                                                             |
| `project check`                                            | Checks every vault for duplicates, naming problems, and changed files in sealed projects, which are kept for good |
| `project archive <slug>`                                   | Moves a project to the vault's archive                                                                            |
| `project rename <old-slug> <new-slug>`                     | Renames an active project, adds the old slug as an alias, and updates links                                       |
| `project move <item> --to <project>`                       | Moves a ticket, decision, run, document, or evidence entry to a project                                           |
| `project unassigned list`                                  | Lists filings without a project                                                                                   |
| `project unassigned assign <id> --project <slug>`          | Moves one inbox item into an active project                                                                       |
| `project charter set <slug>`                               | Changes chosen charter fields                                                                                     |
| `project ticket new <slug> --title <title>`                | Creates a ticket with the next free ID                                                                            |
| `project ticket list`                                      | Lists tickets                                                                                                     |
| `project ticket claim <id>`                                | Marks a ticket in progress, after checking its blockers                                                           |
| `project ticket close <id>`                                | Closes a ticket and moves it to `tickets/done/`                                                                   |
| `project decision search <query>`                          | Finds filed decisions by keyword, decision ID, or meaning                                                         |
| `project decision list`                                    | Lists filed decisions in one vault, newest first                                                                  |
| `project decision show <id>`                               | Shows one decision by ID or file key                                                                              |
| `project decision review run`                              | Looks for [replaced decisions](docs/settings.md#look-for-replaced-decisions)                                      |
| `project decision review list`                             | Lists them                                                                                                        |
| `project decision review report`                           | Shows the weekly report                                                                                           |
| `project decision review confirm <id>`                     | Marks one as replaced or changed                                                                                  |
| `project decision review decline <id>`                     | Keeps both valid                                                                                                  |
| `project decision review undo <id>`                        | Takes either back                                                                                                 |
| `project extract-run <dir> --to <dir>`                     | Rebuilds a filed run folder with its original names                                                               |
| `project rebuild-run-index <slug>`                         | Rebuilds a project's run index                                                                                    |
| `project recover-ops`                                      | Finishes writes a crash interrupted                                                                               |
| `project recover-runs`                                     | Finishes run filings a crash interrupted                                                                          |
| `project reconcile-decisions --source-dir <dir> --dry-run` | Shows which decision records it would file. `--apply` files them                                                  |
| `project reconcile-runs --source-dir <dir> --dry-run`      | Shows which run folders it would file. `--apply` files them                                                       |
| `project-record error --title <title>`                     | Logs an observed fault                                                                                            |
| `project-record carry --title <title>`                     | Logs a finding that blocks nothing                                                                                |
| `project-record resolve <id>`                              | Marks an error fixed or a carry resolved                                                                          |
| `project-record list`                                      | Lists errors and carries                                                                                          |
| `project-file-decision`                                    | Internal: files one decision                                                                                      |
| `project-file-run <dir>`                                   | Internal: files one run folder                                                                                    |
| `project-file-review`                                      | Internal: files one code review                                                                                   |
| `project-rpc`                                              | Internal: answers requests from another computer over SSH                                                         |

`project decision search 'how do we route retries?'` finds decisions by their words, or by meaning when you add a [passage search](docs/settings.md#passage-search) program or a [classifier](docs/settings.md#decision-classifier), a small model that picks one option. If that fails, it says so and uses words.

Programs can file their results into a project by themselves: a decision you gave in a form, a **run** (the folder that a subagent leaves behind), or a code review. Without a confirmed project, the item goes to an inbox, which `project unassigned list` shows. [For package authors](docs/for-package-authors.md) describes the formats.

Every option, rule and exit code is in the [command reference](docs/reference.md).

### The skills

A skill is a page of instructions that an agent loads when needed.

| Skill             | What it does                                                |
| ----------------- | ----------------------------------------------------------- |
| `project`         | Finds, opens and creates projects, and files things in them |
| `grilling`        | Interviews you about a plan until no decision is open       |
| `domain-modeling` | Settles what the project's words mean                       |
| `grill-with-docs` | Does both, and writes down the results                      |
| `wayfinder`       | Maps the open decisions of a large effort                   |
| `to-spec`         | Turns what was agreed into a written spec                   |
| `to-tickets`      | Breaks a spec into tickets                                  |
| `handoff`         | Leaves a record for the next session                        |

Start one by name with `/skill:handoff` in Pi, or `/handoff` in Claude Code. `grill-with-docs` and `wayfinder` start only that way. `script/setup --skills off` takes them out again.

`domain-modeling`, `grilling`, `to-spec`, `to-tickets` and `wayfinder` contain text from [mattpocock/skills](https://github.com/mattpocock/skills), under the MIT license in each skill's folder. `grill-with-docs` and `handoff` follow ideas from there.

## Run the tests

```sh
npm ci
script/test
```

Format, lint, type and security checks run beside the tests, except for checkers you have not installed. On macOS, run the tests outside a sandbox, because one starts its own. The [reference](docs/reference.md#tests) names useful settings.

## Uninstall

```sh
script/setup --uninstall
```

This removes what setup added: the links, the Pi tool, and the entry file unless it was changed. Your projects, your settings file and the state folder stay. Delete the clone to finish. If setup finds a link and cannot tell whether it made it, it stops and removes nothing.

To remove the settings file and the state folder too, find them under [Where files live](docs/settings.md#where-files-live) and delete them. Earlier settings lie beside the settings file, or the file it links to, as `settings.json.before-` with a date and time. By default, the state folder also holds the inbox, in `unassigned/`: first move out what you want to keep.

## Works well with

These packages work beside agent-projects. Each is optional: agent-projects needs none of them, and none of them needs agent-projects.

- [home-repo-template](https://github.com/benjamindubin/home-repo-template) creates a home repository for the Pi coding agent, with instructions, skills and pointers to your other repositories. Sessions that start there can use `project` and its skills.
- [agent-toolshed](https://github.com/benjamindubin/agent-toolshed) helps agents find the right tool for a job among your programs. It finds `project` without an entry from you.
- [pi-decisions](https://github.com/benjamindubin/pi-decisions) asks you one question at a time in Pi and files exactly what you picked or typed. It can file each decision into the project it belongs to.
