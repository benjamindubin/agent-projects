# Ticket template

The Projects tool writes each ticket's frontmatter and its `# <id>: <title>` heading. Write the body below as the file you pass to `--body-file`, and set the same blocking edges with `--blocked-by`.

```md
**What to build:** the end-to-end behavior this ticket makes work, from the user's point of view, not a layer-by-layer implementation list.

**Spec:** a link to the source spec.

**Code home:** the repository and folder where this ticket's code is built, taken from the spec.

**Blocked by:** the IDs and titles of the tickets that gate this one, or "None".

**Shared with:** the other tickets that change the same files or the same live state, and what they share, such as a settings file or a production database. A builder reads this before running tickets in parallel. Leave this line out when the ticket shares nothing.

**Scenarios:** the spec's scenario rows this ticket covers, and their tests. Leave this line out when the spec has no scenario table.

**Rules:**

<the spec's rules that this slice touches, and how it meets them>

**Acceptance criteria:**

- [ ] Criterion 1
- [ ] Criterion 2
```

Leave out file paths and code snippets elsewhere, which go stale fast. A code home names a repository and folder, not a file path, and is always stated. The "Shared with" line may name the shared files, because a builder needs them exactly. One more exception: when a prototype produced a snippet that encodes a decision more precisely than prose can, such as a state machine, a reducer, a schema or a type shape, include it, trimmed to the decision-rich part, and say it came from a prototype.

On an outside tracker, use the same parts as headings, and use the platform's native blocking links where it has them.
