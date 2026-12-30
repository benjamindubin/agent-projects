# Design records

A design record says how something is built and why: an engineering choice made inside the user's decisions. Each record is one file in the project's design records folder, named `<YYYY-MM-DD>-<slug>.md`, short enough to read in a minute.

## Format

```md
---
id: {record ID}
date: {YYYY-MM-DD}
project: {project slug}
type: design
status: proposed
supersedes: {earlier record's file, or none}
decisions: [{IDs of the user's decisions it rests on}]
tickets: [{IDs of the tickets it concerns}]
---

# {Short title of the choice}

**Problem:** what had to be decided, in one or two sentences.

**Choice:** what was chosen.

**Alternatives:** each option it beat, and why it lost.
```

The front matter fields are the ones every project record shares, so search and indexing can filter on them. `status` is `proposed`, `accepted`, or `superseded by {file}`.

## Records are never rewritten

A later choice supersedes an earlier record instead of editing it. The new record names the old one in `supersedes`, and the old record's status changes to `superseded by {file}`. Nothing else in an accepted record changes.

## When a record is worth writing

The skill's three-part test decides, and each part rules out one kind of choice. A choice that is easy to reverse gets reversed instead of recorded. One that surprises nobody prompts no question. One with no real alternative has nothing to record beyond "we did the obvious thing".

## What qualifies

- **Architectural shape.** "We're using a monorepo." "The write model is event-sourced, and the read model is projected into Postgres."
- **Integration patterns between contexts.** "Ordering and Billing communicate through domain events, not synchronous HTTP."
- **Technology choices that carry lock-in.** The database, the message bus, the auth provider, the deployment target. Not every library: only the ones that would take months to swap out.
- **Boundary and scope decisions.** "The Customer context owns customer data, and other contexts reference it by ID only." The explicit no's are as valuable as the yeses.
- **Deliberate departures from the obvious path.** "We use manual SQL instead of an ORM because of X." Anything where a reasonable reader would assume the opposite. These stop the next engineer from "fixing" something deliberate.
- **Constraints the code doesn't show.** "We can't use this cloud provider because of compliance requirements." "Responses must take under 200 ms because of the partner API contract."
- **Rejected alternatives, when the rejection isn't obvious.** If GraphQL was considered and REST picked for subtle reasons, record it, or someone will suggest GraphQL again in six months.
