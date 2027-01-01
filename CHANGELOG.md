# Changelog

## [Unreleased]

- The decision commands are fast on a vault mounted over a network. To see what changed, they check the folders' entries and your read access without opening the decision files. They check or read up to 32 files at the same time, and `decisionReadConcurrency` in the settings changes that number. On a mount with 18 ms to the server and 4,692 decisions, the first command took 16 seconds instead of 357, and looking for changes takes 4 to 10 seconds instead of about 100.
- `project decision search` with `passageSearch` is faster. Without a filter, it asks the search program while it opens its own index. Before, it asked only afterward.
- When a decision lands in the unassigned inbox, the receipt of `project-file-decision` says so in the new field `notice`, with the reason and the command that files it into a project. Before, only standard error said it, and the program that asked for the decision might not read that.
- When a decision or a run names a project, a vault name that is not in `vaults` is ignored. The record goes to the project if exactly one active, unsealed project matches. Before, it always went to the inbox. With no match, more than one, or a sealed one, it still does.
- When a decision record quotes your whole message and also the words that decide, under `This decision's words`, those come first in the excerpts of `project decision search` and `list`. A heading with a curly apostrophe counts the same as one with a straight one.
- `project decision review` looks for older decisions that a newer one replaced or changed. `run` compares each new decision with older ones on its subject, through model programs that you choose, and checks their quotations. `list` shows both decisions in your own words. It changes no decision. Turn it on with the new setting `decisionReview`.
- `project decision review confirm`, `decline` and `undo` record what you say about these findings, in `decision-changes.jsonl` at the top of the vault. The searches read it: a replaced decision becomes one line that names the newer one, and a decision changed in part says what is no longer valid. The new setting `replacedDecisions` hides replaced ones, or shows them in full.
- `project decision review run` labels a decision as changed in part when models of two makers both say so. The label says that you have not confirmed it, and your own answer always wins. A whole replacement still waits for you. The new setting `decisionReview.labelParts` turns the labels off.
- `confirm`, `decline` and `undo` take a `--reason`. `list --done` shows it for what you confirmed or declined, and the reason of an `undo` is only in the file.
- `project decision review run --report` makes a report of what was labelled and what waits for you. `project decision review report` shows it, and what you leave open moves into the next one. It also shows a few pairs that were left out, and how often each kind of finding was right.
- `decisionReview.schedule` lets `script/setup` install a job that looks every day and makes a report once a week. None is installed as shipped.
- `project decision search`, `list` and `show`, and the Pi tool `decision_search`, go by the day a decision was for you. A form may write the date in world time (UTC), so an answer given in the evening in America counted for the next day, and looked newer than one written later that evening. The records stay as they are.
- The descriptions of six skills are shorter: `domain-modeling`, `grilling`, `handoff`, `project`, `to-spec` and `to-tickets`. Every session carries them, and they now say only when to open the skill.
- `project decision search` looks in every vault when `--vault` names none, and ranks their decisions together. It used to look only in the default vault. Over RPC, a request asks for that with `allVaults`. Without the field, the default vault is searched as before.
- Pi sessions have a tool, `decision_search`, that finds a decision you already made. The agent sees it from the first message, also when [agent-toolshed](https://github.com/benjamindubin/agent-toolshed) hides other tools. `script/setup` adds it to Pi, and `--skills off` leaves it out together with the skills. A call can name a vault, a project and a period, and can ask for the newest first.
- `project decision search` can ask another program that searches your vaults by meaning. Name it in the new setting `passageSearch`. The results keep the program's order, say that they come from the vault search, and still show what amends a decision. When the best score is below `passageSearch.weakScore`, they begin with a note that perhaps no decision fits. If the program cannot answer, the command says why and searches with the classifier or keywords as before. Without the setting, nothing changes.
- When `project decision search` works with the classifier, it reads the token file again before every request, so a replaced token takes effect during a search. A token file that turns unusable during a search stops it with `invalid_token_file`.
- When the classifier's answer is cut off halfway over HTTP, the search warns and shows keyword matches. It used to report an invalid answer.
- A classifier answer that picks an option that the search did not offer is now an invalid answer.
- `project archive` first finishes an interrupted `project move` into or out of the project. Before, that move could no longer finish.
- `project move` checks before it moves anything that it can write every file whose links it will change. Before, it could stop halfway.
- A command that looks up an existing project by its name, with an unknown `--vault`, names the vault and exits with code `2`. It used to say "Project not found" with code `1`.
- `project ticket claim --status` warns when the status does not hold the ticket for you. Only `in-progress`, `in_progress`, or `claimed` do.

## [1.1.0] - 2026-12-30

- `script/setup` writes an entry that lets agent-toolshed find `project`, updates it on later runs, and removes it on `--uninstall`. A changed file stays as it is.
- The `project` skill says how to find an earlier decision with `project decision search`.
- The `project` skill tells agents to record a decision made in chat before they act on it, when later work will rely on it.
- `project-file-decision` files a new decision that names no project to the project its session opened, before the one its working folder names. Without an opened project, routing is unchanged.

## [1.0.0] - 2026-12-30

This is the first public release of agent-projects. See the [README](README.md) for what it does and how to use it.
