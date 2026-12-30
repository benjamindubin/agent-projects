# Spec template

Write the spec under these headings, in this order. Leave out a section only where this page says it is optional.

## Problem statement

The problem the user faces, from the user's point of view.

## Solution

The solution, from the user's point of view.

## Sources

Each governing source the spec relies on: the user's decisions by ID, the charter, the plan or ticket the work came from, the plan map when there is one, and the design records it rests on. Requirements below cite these.

## Carry-over

If the spec comes from a study or discussion, account for every finding. Otherwise omit this section.

| Finding and source | Section in this spec, other named spec, or reason dropped |
| --- | --- |

## Who and what

List each caller and input type. Distinguish current access proof from access that the design must provide. State why excluded callers or inputs are out of scope.

| Caller | Input type | Where it lives | Proof of access, or access still needed and how to verify it |
| --- | --- | --- | --- |

## User stories

A numbered list of user stories that covers every part of the feature. Write each one in this form:

1. As a `<actor>`, I want a `<feature>`, so that `<benefit>`.

For example:

1. As a mobile bank customer, I want to see the balance on my accounts, so that I can make better informed decisions about my spending.

## Implementation decisions

The decisions made, each with its source. This can include:

- The modules that will be built or changed.
- **The code home of every module that will be built (required):** the repository and folder.
- The interfaces of the modules that will change.
- Technical clarifications, architectural decisions, schema changes, API contracts, and specific interactions.

Leave out file paths and code snippets here, which go stale fast. Record actual input locations in **Who and what**. A code home names a repository and folder, not a file path, and is always stated. One exception: when a prototype produced a snippet that encodes a decision more precisely than prose can, such as a state machine, a reducer, a schema or a type shape, include it in that decision. Trim it to the decision-rich part, and say it came from a prototype.

## Rules

The rules of the project and the repository that this design touches, and how it meets each one. Write "None." when there are none.

## Testing decisions

- What makes a good test here: test external behavior, not implementation details.
- Which modules will be tested, and at which seams.
- Prior art: similar tests already in the codebase.
- For stateful, identity-sensitive or recovery-sensitive work, the scenario table. Optional for other work.

## Open questions

Each decision the spec still needs from the user, with what it blocks. Write "None." when there are none.

## Out of scope

What this spec does not cover.

## Further notes

Anything else a ticket writer or builder needs. Optional.
