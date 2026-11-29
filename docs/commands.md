# cross-agent commands

This page lists the commands and options of `cross-agent`. If cross-agent is on your PATH, run a command as `cross-agent <command>`. Otherwise run it as `node <cross-agent folder>/bin/cross-agent.mjs <command>`.

## list

`cross-agent list [--folder <path>] [--all] [--json]`

`list` prints the sessions that `send` can reach, one line each, with the id, host, state, last activity, name, and working folder. It prints them in this order:

1. Every running Claude Code session.
2. The 15 most recently active Claude Code sessions whose process has stopped.
3. The 15 most recently active Codex threads.
4. The 15 most recently active DSH sessions.

Claude Code sessions come from every Claude account on the computer: `~/.claude`, the folder in `CLAUDE_CONFIG_DIR`, and each `~/.claude-<name>` folder. A stopped session's `native.configDir` names its account's folder.

`list` leaves out subagent sessions, forked DSH sessions, and archived Codex threads.

| Option | Effect |
|---|---|
| `--folder <path>` | Keeps the sessions whose working folder is `<path>` or a folder inside it. |
| `--all` | Raises each limit of 15 to 500. |
| `--json` | Prints a JSON array with one object for each session. |

Each object in the `--json` output has these fields:

| Field | Value |
|---|---|
| `id` | The session id. `send` takes it. |
| `host` | `claude-code`, `codex`, or `dsh`. |
| `name` | The host's title for the session, or `null` when it has none. The plain listing prints `(untitled)` for it. |
| `folder` | The session's working folder. |
| `state` | `busy`, `idle`, `alive`, or `gone`. The next table describes each value. |
| `lastActive` | The time of the session's last activity, in ISO 8601. |
| `native` | The host's own fields for the session, unchanged. |

The `state` field has these values:

| State | Meaning |
|---|---|
| `busy` | The session is in a turn. |
| `idle` | The session is between turns. A stopped Claude Code session is `idle`. So is a Codex thread or a DSH session that no program has open. |
| `alive` | The session's process runs, but its state is unknown. |
| `gone` | The Codex thread's files are missing. |

## send

`cross-agent send <session id> [--file <path>]... [--from-name <name> | --as <name>] [--reply <line> | --no-reply] <text>`

`send` delivers `<text>` into one session.

| Argument or option | Effect |
|---|---|
| `<session id>` | The receiving session. A unique prefix of the id is enough. |
| `<text>` | The message. `-` reads the message from standard input. |
| `--file <path>` | Attaches a copy of the file. The message lists the path of the copy. cross-agent deletes the copy after the turn that reads it ends, or after two days. Repeat the option for more files. |
| `--from-name <name>` | Shows `<name>` as the sender's name. |
| `--as <name>` | Sends as a program called `<name>`, with no session. |
| `--reply <line>` | Ends the message with `<line>` in place of the default reply line. |
| `--no-reply` | Ends the message with no reply line. |

The message names its sender. The sender is the session that runs `send`, with its session id. Outside any session, the sender is `cross-agent`. A message from a session ends with a line that tells the receiver how to answer through cross-agent.

A program that a session starts inherits the session's environment. Without `--as`, the program's messages name that session as their sender.

`send` prints one line that says how the session takes the message. If cross-agent can't deliver the message, `send` prints the reason and exits with code 1.

## self

`cross-agent self [--json]`

`self` prints the id, host, and name of the session that runs the command. `--json` prints them as a JSON object with the fields `id`, `host`, and `name`. Outside any session, `self` prints nothing and exits with code 1.

## The entry file

`~/.cross-agent/entry.json` holds the path of the cross-agent copy that ran last, unless that copy is older than the one recorded and the recorded one is still there:

```json
{"script": "<cross-agent folder>/bin/cross-agent.mjs"}
```

cross-agent writes the file on every run of the command-line tool. The DSH plugin writes it when it loads. The plugin's SessionStart hook writes it when a Claude Code or Codex session starts. A program that sends with cross-agent runs the script in `script` with Node, wherever the plugin is installed.

## DSH tools

A DSH agent's shell can't run cross-agent. The DSH plugin gives each DSH session two tools that run the same commands from the DSH host.

| Tool | Command | Parameters |
|---|---|---|
| `cross_agent_list` | `list` | `folder`, `all` |
| `cross_agent_send` | `send` | `to`, `text`, `files`, `reply`, `noReply` |
