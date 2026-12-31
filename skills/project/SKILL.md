---
name: project
description: "Load when work belongs to a project: finding which project owns it, opening a project before working in it, creating a project, finding an earlier decision, or placing a document, ticket or record in one. Uses the Projects tool (`project`) for discovery, identity, charters and file placement. Not for capturing Drive files or messages into a project."
---

# Project

The Projects tool, `project`, is the one way to find, open, create and change projects in the user's vaults, the folders that hold projects. When the vaults are on another computer, it reaches them there, so work on project files through it. Its `--help` lists every option. This skill says when to use each command and why.

## Find the project

Find the project that owns the work before you write anything.

- `project list` lists the active projects in every vault, and `project show <id>` prints one charter. A project answers to its slug, its project ID or one of its aliases. The list shows each key beside its slug.
- Match the work to a charter's purpose. A ticket ID starts with its project's key, so a ticket ID names its project.
- When the charters leave two candidates or none, ask the user instead of guessing.

Name the project's slug, and the ticket ID when there is one, in every brief, launch and handoff for the work, so the next session can find both.

## Open it before working

1. Run `project open <id>`. It prints the project's status, key, project ID, folder, number of open tickets and decisions, and newest handoff. `project ticket list <id>` lists the tickets.
2. Read the project's `AGENTS.md` and `PROJECT.md`. A missing charter field means unknown, not permission.
3. Read the newest handoff, then the user's decisions and the design records that bear on the work. A settled decision stays settled. To find an earlier one, run `project decision search "<a few words>"`; it searches every vault, `--vault <name>` limits it to one, and `--project <id>` limits it to one project.
4. Read plans, specs and evidence as the work needs them. `evidence/reviews/` holds the reports of past code reviews: read the ones that touch your change.

## Create a project only when the work needs one

- Work that fits an existing project goes in that project.
- When there are several vaults, choose the one whose existing projects belong to the same part of the user's life, such as personal, or one company. When that is unclear, ask the user.
- A project's charter can list its repositories. `project path --repo <owner/name> --class review --json` names the project that lists one.
- Propose the slug (lowercase kebab-case), the key (two to six letters) and the purpose together, and create the project when the user agrees. A clear request to create it by name is a yes.
- When the work has a code repository, name it with `--repo <address>` and its folder with `--code-path`.
- Read the new charter back with `project show`.

## Change the charter

`project charter set <id>` changes the fields you name and keeps the rest. Change a filled field only on the user's instruction, or to record a decision they made.

## Place documents, tickets and records

- Ask the tool where a file belongs before you write it: `project path <id> --class <class> --name <file>` prints the path and checks it against the vault's naming rules. It has a class for each standard project folder, such as `spec`, `decision`, `design` and `map`.
- The decisions folder holds only the user's decisions. Agents record their own engineering choices as design records.
- When a program files the user's decisions with `project-file-decision`, leave that to it. Write a decision record by hand only to record, word for word, what the user decided in chat. When the user makes a choice, corrects how something is done or sets a rule in chat, and later work will rely on it, write that record before you act on it; a simple go-ahead needs none. The file starts with frontmatter that holds `date: YYYY-MM-DD`, then has a `#` title and the question under `## Question`. Put it as a quote (`>`) under the heading `## Answer (verbatim)`. `project decision list` shows the user's words from there.
- `evidence/reviews/` is written by `project-file-review`, and `work/` by `project-file-run`. Write nothing there by hand.
- Create tickets with `project ticket new`, which gives each one a stable, unique ID. The `to-tickets` skill covers turning a spec into tickets.
- Claim a ticket with `project ticket claim` when you start it, and close it with `project ticket close` and a resolution when every acceptance criterion holds. Change a ticket's status only through these commands: they check blockers, record who claimed it and when, and move closed tickets.
- Log an observed fault with `project-record error`, and a worthwhile finding that blocks nothing with `project-record carry`.
- Pass a new lowercase UUIDv4 as `--op-id` when you create, close or archive something. When you retry it, pass the same one with the same words, so the retry cannot make a duplicate.
- A sealed project refuses every change. Report the refusal instead of working around it.
