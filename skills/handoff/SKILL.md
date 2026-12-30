---
name: handoff
description: "Load when the user asks for a handoff, when unfinished work goes to another session, or when a finished session is to be recorded. Settles the worked tickets, files a short record in the project, updates the project's handoff pointer, and proposes improvements the session showed. Not for ordinary work or an internal context-compaction note."
---

# Handoff

Leave a short record that another session can use without repeating finished work or mistaking a proposal for permission. When nothing remains, record the outcome without inventing another task.

A handoff allows nothing new. It starts no work, and approves no merge, installation, release, new ticket or larger scope.

## 1. Settle what you know

Start from what the session did: its decisions, promises, outputs and worked tickets. Check again only what can have changed, such as a branch, uncommitted work, a ticket's status or a file's final content. Reuse results already verified.

Keep apart what was tested, reviewed, merged and installed. Record a fact you cannot settle as a gap, instead of starting a new investigation.

Look at what the session leaves behind: branches, working copies, stashes, temporary files and running tasks. Remove what is the session's own, finished and provably kept elsewhere. Leave everything else, and name it in the record with the reason. Follow the user's or the repository's own rules for cleaning up when there are any.

## 2. Write the record

Use four sections. State each fact once, and link a report instead of repeating it.

- **Outcome.** What was delivered, what remains, and whether the work is complete, unfinished or blocked.
- **Work state and continuation.** Each worked ticket's status and proof, what was cleaned up, what was kept and why, and the remaining actions with who does each and when. For a running task, give its identifier, its output and how to read the result.
- **Evidence and settled decisions.** The checks that matter, what was not tested, where the outputs are, and links to the decisions that govern the work.
- **Retro.** The recommendations from step 3.

For unfinished work, begin the continuation with opening the project, then give the exact next action: its repository and folder, the skills it needs, when it is done and when to stop. Name a failed approach only when it prevents a likely repeat. Do not hand another person's task to the next session.

When nothing remains, write: "No unfinished work remains in this session's scope. No continuation is required."

## 3. Draw the retro from evidence

Use what happened in the session: corrections, failures, and methods that worked. Give each recommendation its observation, its proof, the change you propose and how to know that it is done. Prefer fixing a cause to adding a rule.

Before you propose a ticket, look for one that covers it: `project ticket list <id>` and `project-record list --project <id>`. Mark each recommendation "Proposed, not approved", and create or change nothing for it without the user's yes. When there is nothing to recommend, say so.

A task that was repeated by hand may deserve a script. When a skill for keeping lasting notes is installed, use it for a fact that later sessions need. Leave the project's own state in the project.

## 4. File it and close the tickets

Follow [the filing steps](references/filing.md): save the record in the project, close each finished ticket, and update the project's handoff pointer. A failed step leaves the handoff incomplete. Say which one failed, and keep the text.

## 5. Report

Show the user the four sections in short, with the facts themselves and not only a link, then say where the full record is. Keep proposals apart from finished work.

This skill adapts work under the MIT License. See [the source](UPSTREAM.txt) and [the license](LICENSE) before you reuse it.
