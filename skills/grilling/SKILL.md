---
name: grilling
description: "Load when the user wants a plan, decision or idea stress-tested, or asks to be grilled. Interviews them through the plan's design tree, looks up every fact itself, reads their filed decisions first, and asks only real decisions, grouped by topic with a recommendation, until nothing is left assumed."
---

# Grilling

Interview the user until you share one understanding of the plan. Map the plan as a **design tree**: every decision branches into the decisions that hang off it.

When a `design-rules` skill is installed, load it, and check each option against those rules before you put it to the user.

## Work the frontier

The **frontier** is every decision whose prerequisites are settled: the questions you can ask now without guessing at answers you have not heard. Work the tree in rounds. Each round asks the open decisions on the frontier, and each answer moves the frontier outward. A question that depends on one still open waits for it.

## Find the facts yourself

- Look up every fact yourself, in the code, files, tools and records, and ask the user for nothing you could find. When a lookup takes time, keep asking the rest of the frontier while it runs. Only the questions downstream of that lookup wait for it.
- Before you ask anything, find the decisions already made with `project decision search`, and read the design records that bear on the plan. Raise a settled decision only when the plan genuinely conflicts with it, and name it when you do.
- Ask only real decisions: choices with real alternatives, where the user's preference decides. A question with one sensible answer is a fact to state, not a question.

## Ask in grouped rounds

- Group each round's questions by topic, and keep a round small enough to answer at once. Make each question self-contained: the facts it needs, the choices and what each one changes in practice, and your recommended answer with its reason.
- When a structured question form is available, ask through it. Otherwise ask in chat in the same shape. Unless the form files the answers itself, record each one word for word in the project's decisions folder, as a quote (`>`) under the heading `## Answer (verbatim)`. `project decision list` shows the user's words from there.
- Wait for the answers before the next round, and act on an answer only after it arrives.

## Shape each question

- When a choice rests on existing behavior, quote the one or two lines of code or prompt that decide it, with file and line, instead of describing them from memory.
- Open a grill about layout or structure by asking what it will be used for in the future, then map today's contents into the design as a migration.
- When the plan builds or changes code, settle the repository and folder for each piece. Put a new repository's name to the user as its own question. The grill is not done while any code home is unstated.
- For a "how would it work" question, give the direct answer (who decides, and why), one example from the conversation, the risk that remains, and each backstop.

## Finish

The grill is done when the frontier is empty: every branch visited, and nothing silently assumed. Summarize the settled decisions and the risks that remain, ask the user to confirm that summary, and end your turn there.

Their yes counts only after they have read the summary. Accepting your recommendations in advance, or saying beforehand that they will confirm, answers the questions and is not that yes. Until it arrives, change no code and write no spec.
