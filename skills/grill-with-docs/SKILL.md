---
name: grill-with-docs
description: "Grill a plan or design while recording its terms and engineering choices as you go."
disable-model-invocation: true
---

# Grill with docs

Load the `grilling` skill and the `domain-modeling` skill, and follow both in this session: interview the user through the plan's design tree while sharpening its terms.

Record as you go, in the project's own folder:

- Each settled term goes to the project's `CONTEXT.md` glossary.
- Each engineering choice that earns a record goes to the project's design records. `project path <id> --class design --name <file>` prints the place.
- Each question only the user can answer goes to them as a decision, or becomes a decision ticket when it has to wait. Their answers land in the project's decisions folder.

The session is done when the grill's frontier is empty and every settled term and choice is written down.
