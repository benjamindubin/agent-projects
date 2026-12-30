# File a handoff and close its tickets

The commands reach the vaults directly, or over SSH when they are on another computer. In that second case, save files the way the project's `AGENTS.md` or the user describes. If you cannot reach the vault, keep the text where you are and report that it is not filed. Do not start a second project folder.

## Save the record

1. Confirm the project. `project show <id> --json` gives its `slug`, `vault`, `dir` and `sealed`. A sealed project takes no changes: report that and stop.
2. Ask for the path. The name is lowercase, with the date first:

   ```sh
   project path <id> --class handoff --name <yyyy-mm-dd>-<topic>.md --json
   ```

   The command checks the name and prints the path. It writes nothing. Add `--vault <vault>` when two vaults have a project with this name.
3. Give the record the front matter that the newest handoffs in that folder have. Put no secret in it.
4. Write a new file at that path. If one is there already, read it first and keep what another session wrote.
5. Read the file back and open its links. Point to nothing in a folder that will be deleted.

Other documents go the same way, with the class that fits: `plan`, `spec`, `design`, `map`, `evidence` or `artifact`. If none of these fits, run `project path <id> --class help`: the error it prints lists every class. Runs, reviews and decisions that a program files are left to that program.

## Close finished tickets

Read the whole ticket. Close it only when every acceptance criterion is met and the proof is saved. A finished step does not close a larger ticket.

```sh
project ticket close <ticket> --status done --resolution "<one line that names the proof>" --op-id <new lowercase UUIDv4> --json
```

If the command is interrupted, run it again with the same `--op-id` and the same words, so that it finishes the first try. Read the ticket back at the `path` it prints, then write the result into the handoff. Do not change a ticket's status by hand.

## Update the pointer and check

When the project's `AGENTS.md` names the newest handoff, change that line to the new one. Then run `project check`. It reads only, and prints `Check PASS` when all is well. Read its warnings too.
