# cross-agent

Sends a message from one Agent session into another on the same Windows machine, across Claude Code, Codex and DeepSeek Harness (DSH). The message lands in the receiving session's conversation and names its sender, and a receiver with nothing to do starts a turn on it. Every message goes to one session, picked by its id.

## Install

The plugin gives an Agent the `cross-agent` Skill, with the CLI bundled in it, and one SessionStart hook that records where the CLI is (see [For programs](#for-programs)). Codex asks you to review the hook.

Claude Code:

```powershell
claude plugin marketplace add cucarol/cucai
```

```powershell
claude plugin install cross-agent@cucai
```

Codex:

```powershell
codex plugin marketplace add cucarol/cucai
```

```powershell
codex plugin add cross-agent@cucai
```

A Claude Code session or a Codex thread receives messages with nothing installed. A DSH session receives them through cross-agent's DSH plugin, which also lets it send:

1. Clone this repository: `git clone https://github.com/cucarol/cucai`.
2. Add this row to `~/.dsh/profiles/desktop/cordis.patch.yml`, with the path to your clone, and restart DeepSeek Harness:

   ```yaml
   - insert:
       - id: cross-agent
         name: '<clone>/cross-agent/dsh/index.js'
   ```

   For a single `dsh web` run, put the same row in a file of its own and pass it with `--patch <file>`.

To run the CLI from a terminal, run `npm link` in `<clone>/cross-agent`, which puts `cross-agent` on PATH.

### Requirements

- Windows.
- Node 24 or later on PATH. cross-agent runs its TypeScript sources directly and needs no `npm install`.
- To reach Codex threads, the Codex CLI on PATH.

Checked with Claude Code 2.1.331 (in Claude desktop 7.37095.0), Codex CLI 0.172.0 and Codex desktop 26.1120.6357.0, DeepSeek Harness CLI 0.2.1-rc.2 and Desktop 0.2.1-rc.3, and Node 24.21 and 25.2. cross-agent depends on how these hosts keep their sessions, so a host update can change what works.

## The two commands

### list

`cross-agent list [--folder <path>] [--all] [--json]`

Shows the running Claude Code sessions and the 15 most recently active Codex threads and DSH sessions (`--all`: 500 each), with id, host, state, last activity, name and working folder. `--folder` keeps the sessions working in that folder or below it. Subagent sessions and archived threads are left out.

`--json` prints an array of objects:

| Field | Meaning |
|---|---|
| `id` | The session id; `send` takes it. |
| `host` | `claude-code`, `codex` or `dsh`. |
| `name` | The host's own title for the session. |
| `folder` | The session's working folder. |
| `state` | `busy`, `idle`, `alive` (running, state unknown) or `gone`. A Codex thread or DSH session that no program has open is `idle`, and `send` wakes it. |
| `lastActive` | Last activity, ISO 8601. |
| `native` | The host's own fields for the session, unchanged. |

### send

`cross-agent send <session id> [--file <path>]... [--from-name <name> | --as <name>] [--reply <line> | --no-reply] <text>`

A unique prefix of the id is enough. `-` as the text reads it from stdin. `--file` attaches a file: the receiver gets a copy, listed by its path in the message, and the copy is removed once the turn that reads it has ended.

The sender is the session the command runs in, named in the message with its session id. Run outside any session, the sender is `cross-agent`. `--from-name` changes the name shown.

A message from a session ends with the line that answers it through cross-agent. `--reply <line>` puts another line there, and `--no-reply` leaves it out.

### For programs

A long-running program that a session starts inherits that session's environment, so cross-agent would take the program for that session.

- `cross-agent self [--json]` prints the session the command runs in (id, host and name), or nothing with exit code 1 outside any session. Run it once from the session to learn where to send back to.
- `send --as <name>` sends as a program of that name with no session, whatever session the command runs in.
- `~/.cross-agent/entry.json` holds `{"script": "<path to bin/cross-agent.mjs>"}`, the copy of cross-agent that last ran, from a plugin's hook, the DSH plugin or the CLI. A program runs that script with Node to reach cross-agent wherever it is installed.

## How each host takes a message

### Claude Code

The message arrives in the session as a message from the sender's name. An idle session starts a turn on it; a busy one reads it between tool calls.

- cross-agent sends every message as from a session in bypass mode, so a receiver in bypass mode delivers it instead of holding it for approval. The hold would guard nothing here: only a process that can read the receiver's key file, one of the user's own files, can send at all.
- Only a running session can receive. The Claude desktop app stops an idle session's process after a while; such a session drops out of `list` until it runs again.

### Codex

When no program has the thread open, cross-agent runs the message as the thread's next turn with `codex exec resume`, with pictures attached as images. The turn runs with the thread's own sandbox and approval settings.

When another program holds the thread, typically Codex desktop with the thread open, cross-agent puts the message in Codex's queue (`codex queue`). The program holding the thread runs it as the thread's next turn: at once when the thread is idle, after the current turn when it is busy. It shows there as a user message headed "Message from …". A queued message carries pictures as file paths.

- Messages to one thread run one at a time, in the order they were sent.
- When the program holding the thread exits without answering a queued message, cross-agent runs that message itself.

### DeepSeek Harness

The DSH plugin gives every running DSH host an inbox. The host gives the message to the session as a user message: an idle session starts a turn on it, a busy one reads it at the next step of its running turn, and a session open nowhere is resumed and starts a turn. With several hosts running, the one that has the session open takes it.

- The message shows in the session headed "Message from …".
- A DSH agent's shell sandbox does not let it run cross-agent, so the plugin gives each session the tools `cross_agent_list` and `cross_agent_send`, which run the same commands from the host.
- With no DSH host running, `send` says so; start DeepSeek Harness and send again.

## Development

`npm test` runs the tests. `npm run typecheck` installs TypeScript and Node's types into `node_modules` without adding them to `package.json`, then checks the sources.

## License

MIT
