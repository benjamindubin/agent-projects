---
name: to-spec
description: "Load whenever a spec, specification, PRD or design write-up is asked for, or when to-tickets needs one: turning a discussion, plan or set of decisions into a written specification saved in the project. Use it even when the request only says to write up what was agreed. Binds every requirement to its source, saves the spec where the Projects tool puts specs, and checks it once against its sources. A spec is not approval to build."
---

# To spec

Turn what has been discussed and decided into a written spec, saved in the project. Synthesize what you already know instead of interviewing; an interview is the `grilling` skill's job.

A spec says what to build. It is not approval to build, and nothing in this skill starts implementation.

## 1. Gather the sources

- When a `design-rules` skill is installed, load it before you shape the spec.
- Read the conversation, the plan or ticket the work came from, the charter, the design records that bear on the work, the project's `CONTEXT.md` glossary, and the effort's plan map when it has one. Find the user's decisions with `project decision search`. A settled decision stays settled.
- Explore the repository to learn its current state, if you have not already.
- Use the glossary's terms, and follow the design records in the area you touch.
- Where the user's intent is clear, choose the best engineering option that meets it rather than stopping to ask for approval. List an open question only for a real decision no agent can make (such as a new repository's name, an access change, a limit on what people can do, or a direction that is genuinely unclear). A guess written as a requirement becomes a ticket.

## 2. Bind each requirement to its source

Every requirement, scope line and exclusion names where it comes from: a decision's ID, the charter, a plan, a ticket, or the conversation, quoted. Label a proposal as a proposal. A proposal written as if approved misleads every later step.

Add a carry-over table with one row for each finding in the source study or discussion. Cite the finding and name the section of this spec that takes it, the other spec that takes it, or the reason you dropped it.

## 3. Check who uses the feature and on what

In **Who and what**, name each person, program and agent that uses the feature, or that was considered. Give each caller and input type its own row. Name where that input actually lives, including when another package stores it outside the working folder. Cite evidence that the caller can reach the input with its effective tools and access. Mark excluded callers or inputs and say why. If access needs a change, state what is missing, name any approval needed, and say how a real run will prove access after the change. A planned test is not proof of access today.

## 4. Choose the test seams

Sketch the seams at which the feature will be tested. Prefer existing seams to new ones, and the highest seam possible: the fewer seams across the codebase, the better. Reuse seams already agreed in the plan or brief. Where none is agreed, propose one in the spec.

For stateful, identity-sensitive or recovery-sensitive work, add a compact scenario table. Give one row to each case that matters here, such as old state against new state, a changed identity or destination, fallback, retry, interruption and partial failure, with its expected outcome and the test that will show it. Leave the table out for other work.

## 5. Name each module's code home

State the repository and folder where each module will be built. Follow the instructions of that repository. When a module needs a new repository, list it and its name as an open question, unless the user has already decided them. Choose the names inside a repository yourself.

## 6. Write and save the spec

1. Write it from [the spec template](references/spec-template.md). Complete its **Rules** section from the rules that the project, the repository and an installed `design-rules` skill set.
2. Ask the Projects tool where specs go: `project path <id> --class spec --name <date>-<slug>.md`.
3. Give the spec the frontmatter its sibling specs carry, with its status and a revision number.
4. Link the spec to the design records it relies on. When the effort has a plan map, add the spec to it.
5. Publish it outside the project, such as to an issue tracker, only when the user asked for that.

## 7. Check the spec once

Read the saved spec once against its sources: every requirement has one, no source is missing, and nothing contradicts a settled decision. When a skill for reviewing specs is installed, use it for this pass. Apply what improves the spec, and record what you dropped and why. This is advice, not a gate, so it needs no second pass.

Bring the user only open questions that genuinely need their decision. Once those are answered, or at once when there are none, the spec is ready for tickets.

## 8. Continue to tickets when requested

When the user asked for tickets too, or `to-tickets` sent you here, continue with `to-tickets`. Carry an open question along as a decision ticket. Otherwise report the saved spec, what the check changed, and any open questions, and stop. A request to draft only, or to stop, comes first.
