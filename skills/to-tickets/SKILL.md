---
name: to-tickets
description: "Load when a saved spec is to be broken into tickets, on the user's request or after to-spec. Slices the work into dependency-ordered tracer-bullet tickets, creates them through the Projects tool with stable IDs, and reports the breakdown and frontier. Creating tickets starts no work."
---

# To tickets

Break a saved spec into **tickets**: tracer-bullet vertical slices, each naming the tickets that **block** it, created in the project through the Projects tool. Creating tickets starts no work. Nothing here launches a builder, claims a ticket or merges anything.

## 1. Start from a saved spec

- Read the whole saved spec, and the record of its review when there is one.
- When there is no saved spec, or the agreed scope has not been written down yet, go back to `to-spec` to save it.
- Carry each of the spec's open questions into the breakdown as a decision ticket (`project ticket new --kind decision`) that blocks the tickets depending on it. The user's answer lands in the project's decisions folder.

## 2. Explore the code

Learn the current state of the code, if you have not already. Use the terms in the project's `CONTEXT.md` glossary, and follow the design records in the area you touch. Look for prefactoring that makes the change easy: make the change easy, then make the easy change. Prefactoring tickets come first.

## 3. Draft vertical slices

Carry the spec's **Rules** that a slice touches into its ticket.

- Each slice cuts a narrow but complete path through every layer it touches, such as schema, API, UI and tests. It is vertical, never one horizontal layer.
- A completed slice can be shown working, or verified, on its own.
- Each slice is sized to land as its own small pull request, or paired with at most one tightly coupled slice, unless an integration-branch exception below applies.
- Each slice fits in one fresh context window.
- Each slice names its blocking edges: the tickets that must finish before it can start.
- Note shared files and shared live state on each ticket's "Shared with" line, so that a builder never reads a missing edge as safe parallel work.
- When the spec has a scenario table, name the rows each ticket covers and their tests. The table stays in the spec.

A **wide refactor** is the exception to vertical slicing. It is one mechanical change, such as renaming a column or retyping a shared symbol, that breaks every call site at once, so no vertical slice can land green. Sequence it as expand and contract:

1. An expand ticket adds the new form beside the old one, so nothing breaks.
2. Migration tickets move the callers in batches sized by how far the change reaches, such as one package or folder each. Each batch is blocked by the expand ticket, and each keeps the checks green, because the old form still exists.
3. A contract ticket deletes the old form once no caller remains. Every migration batch blocks it.

When even the batches cannot stay green alone, let them share an integration branch, and end with an integrate-and-verify ticket that every batch blocks. Green is promised only there.

## 4. Decide the split yourself, and ask only real decisions

Choose the slice sizes, order, and blocking edges yourself, by the best engineering option that meets the user's intent.

Ask the user before creating a ticket only when the split would change the agreed scope or needs a decision only they can make, such as a removal, a public release, or a direction that is genuinely unclear. A change to size or order alone does not reopen the spec. A change to scope updates the saved spec first.

## 5. Create the tickets

1. Create them in dependency order, blockers first, so that each blocking edge names a real ID: `project ticket new <id> --title <title> --body-file <file> --blocked-by <ticket>`, with `--related-decision` for each decision a ticket rests on. The tool gives each ticket a stable, unique ID.
2. Make one new lowercase UUIDv4 for each ticket, note it beside its slice, and pass it as `--op-id`. When a create is interrupted, run it again with the same UUID and the same words, so it cannot make a duplicate.
3. Write each body from [the ticket template](references/ticket-template.md), with a link to the source spec.
4. When a breakdown already exists, keep its tickets and IDs, and create only what is missing.
5. Publish to an outside tracker, such as GitHub issues, only when the project uses one and the user asked for it.

## 6. Report the breakdown and frontier, then stop

Report the created breakdown (each ticket's ID, title, end-to-end behavior, and blockers) and the frontier: the tickets whose blockers are all done. Then stop. Claiming a ticket with `project ticket claim` starts the work, and that belongs to whoever will build it.
