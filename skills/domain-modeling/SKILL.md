---
name: domain-modeling
description: "Load when a project's terms are being defined or disputed: a word used two ways, a fuzzy or overloaded term, or a glossary to build or edit. Challenges each term against the project's glossary and code with concrete scenarios, settles its meaning from evidence instead of guessing, and records it in the project's glossary."
---

# Domain modeling

Build and sharpen the project's domain model while you design: challenge terms, invent edge-case scenarios, and write each term down the moment it settles. Reading a glossary for its vocabulary is a habit every skill shares. This skill is for changing the model.

## Settle meanings from evidence

Never guess what a term means. Settle it from the project's glossary, the code, and the user's filed decisions. When they disagree or say nothing, ask the user, and keep the term marked unresolved until they answer. A guessed meaning spreads into code, tickets and tests.

## During the session

### Challenge against the glossary

When someone uses a term that conflicts with the project's existing language, say so at once: "Your glossary defines 'cancellation' as X, but you seem to mean Y. Which is it?"

### Sharpen fuzzy language

When a term is vague or overloaded, propose a precise canonical term: "You're saying 'account'. Do you mean the Customer or the User? Those are different things."

### Test the model with concrete scenarios

When relationships between concepts are under discussion, stress-test them with specific scenarios. Invent cases that probe the edges and force a precise boundary between concepts.

### Cross-reference with the code

When someone states how something works, check whether the code agrees, and surface any contradiction: "Your code cancels entire Orders, but you just said partial cancellation is possible. Which is right?"

### Record each term as it settles

Write a term down when it is resolved, not in a batch at the end, in [the glossary format](references/glossary-format.md). The glossary is `CONTEXT.md` in the project's folder, which `project show <id> --json` names as `dir`. Create it when the first term settles.

The glossary holds vocabulary only. Implementation details, specs and decisions belong elsewhere. A code repository the project owns keeps the terms a stranger needs in its own public docs, and the glossary may link to them.

### Record design choices sparingly

Record an engineering choice as a design record only when all three hold:

1. **Hard to reverse.** Changing your mind later costs something real.
2. **Surprising without context.** A future reader will wonder why it was done this way.
3. **The result of a real trade-off.** There were genuine alternatives, and one was picked for specific reasons.

When any of the three is missing, skip the record. [The design-records page](references/design-records.md) gives the format and lists what qualifies. Write one file per choice, at the path the Projects tool gives: `project path <id> --class design --name <YYYY-MM-DD>-<slug>.md`.

The decisions folder holds only the user's decisions. A question only they can answer goes to them, or becomes a decision ticket (`project ticket new --kind decision`) when it has to wait. The answer lands in the decisions folder.
