---
name: wayfinder
description: "Chart a large effort, more than one session can hold, as a plan map of decision tickets in the project, and resolve them one at a time until the way to its destination is clear."
disable-model-invocation: true
---

# Wayfinder

A loose idea has arrived, too big for one session, and wrapped in fog: the way from here to the **destination** isn't visible yet. Wayfinding finds that way instead of charging at the destination. Chart the way as a **plan map** in the project, then work its **decision tickets**, questions whose resolution is a decision rather than a slice of a build, one at a time until the route is clear.

Naming the destination is the first act of charting, and it shapes every ticket. It might be a spec to hand off, a decision to lock before planning starts, or a change made in place, such as a data migration. The map works for any domain.

## Plan, don't do

Wayfinding is planning. Each ticket resolves a decision, and the map is done when the way is clear, with nothing left to decide before someone does the work. The pull to just do the work usually means you have reached the edge of the map, and it is time to hand off, often to `to-spec`. An effort carries execution into the map only when its Notes say so.

## Refer by name

Every map and ticket has a name: its title. In everything a person reads, refer to it by that name, with its ID inside the link, never by a bare ID. A wall of IDs is illegible, and names read at a glance.

## The map

The map is one file in the project's maps folder, dated the day you chart it. Get its path from the Projects tool, which also checks the name: `project path <id> --class map --name <YYYY-MM-DD>-<effort-slug>.md`. Each effort has one map. The map is an **index, not a store**: it lists the decisions made and points at the tickets and records that hold the detail. A decision lives in exactly one place, so the map gives only its gist and a link.

```markdown
---
id: {map ID}
date: {YYYY-MM-DD}
project: {project slug}
type: map
status: charting
supersedes: {earlier map's file, or none}
decisions: []
tickets: []
---

# {Effort name}

## Destination

{What reaching the end of this map looks like: the spec, decision or change this effort is finding its way to. One or two lines.}

## Notes

{The domain, the skills every session should load, and standing preferences for this effort.}

## Open tickets

- [{ticket title}]({link}): {type}, blocked by {ticket names, or nothing}

## Decisions so far

- [{closed ticket title}]({link}): {one-line gist of the answer, with a link to the user's decision when there is one}

## Design records and specs

- [{record or spec title}]({link})

## Not yet specified

{In-scope fog you can't ticket yet. It graduates as the frontier advances.}

## Out of scope

{Work ruled beyond the destination. It never graduates.}
```

The front matter fields are the ones every project record shares. The map's `status` is `charting`, `active` or `done`.

## Tickets

Each ticket is a decision ticket in the project, created with `project ticket new <id> --kind decision --title <title> --body-file <file> --blocked-by <ticket>`, which gives it a stable ID. Its body is the question, sized to one session:

```markdown
**Map:** [{effort name}]({map link})

**Type:** {research, prototype, grilling or task}

## Question

{The decision or investigation this ticket resolves.}
```

- A session **claims** a ticket with `project ticket claim` before any work, so concurrent sessions skip it.
- A ticket is **unblocked** when every ticket blocking it is closed. The **frontier** is the open, unblocked, unclaimed tickets on the map: the edge of the known.
- The answer is recorded when the ticket is resolved, not in its question. Link anything made while resolving it, instead of pasting it in.

## Ticket types

Every ticket is either worked **with the user**, who speaks for themselves in a live exchange, or **by the agent alone**. A ticket worked with the user resolves only through that exchange. The agent never answers their side of it.

- **Research** (agent alone). Find a fact a decision waits on, from documentation, outside APIs or local sources. When a research skill is installed, use it. Pick this type when the knowledge lies outside the working folder.
- **Prototype** (with the user). Raise the fidelity of the discussion with a cheap, rough artifact to react to, such as an outline, a stub or UI code. When a prototype skill is installed, use it. Pick this type when how something should look or behave is the key question.
- **Grilling** (with the user). The default: a conversation, with the `grilling` and `domain-modeling` skills.
- **Task** (agent alone, or with the user). Work that must happen before a decision can be made, such as signing up for a service so its API can be judged, or moving data so its shape can be seen. It earns its place by unblocking a decision, not by delivering the destination. The agent does it wherever it can, and only a step that needs the user's hands goes to them, kept short and with its reason. The answer records what was done and the facts later tickets depend on, such as where a credential is kept, never the credential itself.

## Fog of war

The map is incomplete on purpose: don't chart what you can't yet see. Beyond the open tickets lies the **fog of war**, the dim view of decisions you can tell are coming but can't pin down yet, because they hang on questions still open. Resolving a ticket clears the fog ahead of it, and whatever has become specifiable graduates into new tickets, until the way to the destination is clear and no ticket remains.

The map's **Not yet specified** section holds that dim view: the suspected question, the area to revisit. Everything in it is in scope, just not sharp enough to ticket. Write it as loosely or as fully as the view allows.

The test for fog or ticket is whether you can state the question precisely now, not whether you can answer it now:

- **Ticket it** when the question is already sharp, even if it is blocked.
- **Leave it in Not yet specified** when you can't phrase it that sharply yet. Don't pre-slice the fog into ticket-sized pieces: one patch may become several tickets, or none, once the frontier reaches it.

Not yet specified excludes what is already decided, what is already an open ticket, and what is out of scope.

## Out of scope

Fog gathers only toward the destination. The destination fixes the scope, so work beyond it is **out of scope**, not fog, and goes in its own section: work consciously ruled out of this effort. It never graduates. It returns only if the destination is redrawn, and then as a new effort.

Ruling work out of scope is a scoping act, not a step on the route. When an existing ticket turns out to lie past the destination, close it with the reason, and leave one line under Out of scope that gives the gist and links the closed ticket. It stays out of Decisions so far, which records the route actually walked.

## Chart the map

The user starts this with a loose idea.

1. **Name the destination** with the `grilling` and `domain-modeling` skills. The destination fixes the scope, so settle it first.
2. **Map the frontier.** Grill again, breadth-first this time: fan out across the whole space instead of going deep on one thread, to surface the open decisions and the first steps takeable now. If no fog appears, because the way is already clear and the journey fits one session, no map is needed. Stop and ask the user how to proceed.
3. **Create the map** in the maps folder, with the Destination and Notes filled in, Decisions so far empty, and the fog sketched into Not yet specified.
4. **Create the tickets you can specify now**, blockers first so that each blocking edge names a real ID, and list them under Open tickets.
5. **Start the research tickets on the frontier.** Claim each one before its work starts. When subagents are available, run them as subagents, in parallel. Otherwise work them one after another. A blocked research ticket waits until its blockers are closed. Each records its findings as the ticket's resolution, and files a report worth keeping under the project's `evidence/`.
6. **Stop.** Charting is one session's work, and it resolves no other ticket.

## Work through the map

The user starts this with a map. Naming a ticket is optional: without one, the agent picks the next decision.

1. Load the map: its low-resolution view, not every ticket body.
2. Choose the ticket the user named, or else the first ticket on the frontier, and claim it before any work.
3. Resolve it. Read a related or closed ticket in full when you need it, and load the skills that the ticket's type and the map's Notes name.
4. Record the resolution. The user's decision lands in the project's decisions folder, recorded word for word unless a program files it. An engineering choice that earns a record goes to the design records. Close the ticket with `project ticket close <id> --resolution <gist and link>`, and add its line to Decisions so far.
5. Update the map. Add newly surfaced tickets, blockers first. Graduate the fog the answer made specifiable, and remove it from Not yet specified. Rule out of scope any ticket the answer shows lies past the destination. Update or close the tickets the decision invalidated. When the way is clear and no ticket remains, set the map's status to `done` and hand off.

Resolve one ticket per session, apart from research tickets: each decision deserves a fresh context. Other sessions may work unblocked tickets at the same time, so expect concurrent edits to the map and its tickets.

When the project tracks work on an outside tracker, such as GitHub issues, and the user asked for the map there, use its issues for the map and tickets, its native blocking links, and the same sections.
