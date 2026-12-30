# Changelog

## [1.1.0] - 2026-12-30

- `script/setup` writes an entry that lets agent-toolshed find `project`, updates it on later runs, and removes it on `--uninstall`. A changed file stays as it is.
- The `project` skill says how to find an earlier decision with `project decision search`.
- The `project` skill tells agents to record a decision made in chat before they act on it, when later work will rely on it.
- `project-file-decision` files a new decision that names no project to the project its session opened, before the one its working folder names. Without an opened project, routing is unchanged.

## [1.0.0] - 2026-12-30

This is the first public release of agent-projects. See the [README](README.md) for what it does and how to use it.
