# cross-agent commands

This page lists the commands and options of `cross-agent`. If cross-agent is on your PATH, run a command as `cross-agent <command>`. Otherwise run it as `node <cross-agent folder>/bin/cross-agent.mjs <command>`.

## models

`cross-agent models [codex|claude-code|agy] [--profile <Claude profile>] [--json]`

Read the installed hosts' model menus without sending a prompt. Omit the host to ask all three. With `claude-code`, `--profile default` selects `~/.claude`, and `--profile <name>` selects an existing `~/.claude-<name>` profile. Otherwise Claude uses the caller's configuration.

Every command starts a host without the credentials that belong to another host. A Claude profile that you name, or that holds the conversation you continue, answers with its own login: credentials, provider switches, base URLs and model settings in the caller's environment are left out. They count only in the profile the caller works in when you name none, as they do when you run `claude -p`. Then `credential` in `models` and `quota` names what signed the host in, such as `ANTHROPIC_API_KEY`, and `profile` is absent. For Codex, `credential` appears when `CODEX_ACCESS_TOKEN` is set. Cloud credentials such as `AWS_*` still reach every host.

JSON includes the query time and a result per host. Each result names its source and state. The top-level `preferences` field holds the [local note](#setup) or `null`. Claude's `profiles` lists local profile names, including profiles whose sign-in status is unknown. A listed model has an `id`, with a display name, alias target, effort levels and defaults when reported. An omitted field means unknown. The host can list models it will refuse to run. Exit 0 means all installed hosts answered and at least one was installed. Exit 1 means no host was found or an installed host could not list models. Invalid arguments exit 2.

## quota

`cross-agent quota [codex|claude-code|agy] [--profile <Claude profile>] [--json]`

Queries the installed CLIs once without sending a prompt. With no host it queries all three and uses the current Claude profile. Use `quota claude-code --profile default` or a named profile for a separate check. The desktop app may use another account. Extra usage, credits and spending limits are outside this reading.

JSON gives the query time `at` and one entry per host in `hosts`. Each entry names its source and state. For `read`, look at `windows`, their optional `appliesTo`, `remainingPercent` and `resetsAt`, and the host's `limits`. Times in JSON are UTC. The plain view uses local time. A past reset suppresses the old percentage. `asOf` dates the host's figures when available. Claude can return cached figures. Only an explicit signal from the host sets `blocked`.

Exit 0 means at least one CLI is installed and each installed CLI returned `read` or `no-limits`. Exit 1 means one did not answer, was signed out or failed, or none was installed. Check the other hosts' results too. Invalid arguments exit 2.

## handback

`cross-agent handback <full session id> [--via gui|cli] [--open] [--json]`

Checks the original conversation without sending a prompt. The default is a desktop preview. Add `--open` to request the existing Codex thread or resume the finished Claude session in Desktop. Use `--via cli` without `--open` for a command to run in the original project and profile. Antigravity's terminal and app histories are separate.

For Claude, `--open` runs `claude --desktop --resume` with the profile's own login, in a terminal that is not shown because the command requires one. It then waits up to 30 seconds for the session to run in Desktop. For Codex it waits for the app to start. A request that takes longer is left alone and reported as `unknown`. Desktop comes to the front. Apart from [`send --open`](#send), no other command opens it.

An open request takes the same exclusive turn as background work or returns immediately. It never schedules a delayed window or removes queued messages. A running writer, an ambiguous session, a pending Codex queue or a missing end record can prevent handback. A conversation that already belongs to Claude Desktop or Codex Desktop needs no end record, because it returns to its own app.

| State | Meaning | Exit |
|---|---|---|
| `ready` | The check passed. No window opened. | 0 |
| `requested` | The open request was accepted, and for Codex the app is running. The visible chat is unverified. | 0 |
| `attached` | A live Claude Desktop record matches the session and profile. | 0 |
| `blocked` | The check failed. See `detail` and `reason`. | 1 |
| `manual` | Use the original app or the supplied terminal command. | 3 |
| `unknown` | Check the original client before taking another action. | 3 |

Invalid arguments exit 2. A handback says nothing about the quality or success of the work.

## start

```text
cross-agent start <claude-code|codex|agy> --folder <path> --via cli [--model <id>] [--effort <level>]
    [--profile <Claude profile>] [--name <Claude name>] [--id <uuid>] [--wait <seconds>] [--json] <brief|->
```

Start a new CLI session in an existing folder. Use `-` to read the brief from stdin. The host receives the brief on stdin and applies its own permissions. The optional model and effort apply to this start. The host chooses any setting you omit. Only Claude takes a profile or a session name. Without `--profile`, Claude starts in the profile the caller works in. Use the same profile for discovery and launch.

The **messageId** tracks the start in `status`. The **to** field names the new session once its host identifies it. Use that id in `send` or a room. The `launch` object gives the request. Only settings observed during the turn appear in `launch.effective`. Codex reports them after the first turn completes. The first answer appears in `answer` when available. A finished turn alone does not prove work completed.

By default, wait up to 20 seconds for the session id. With `--wait`, wait for the first turn to finish instead. Zero returns after handing off the request. Exit 0 means the requested wait condition was met, 1 a failed or aborted start, 2 invalid input or a conflicting id, and 3 still pending or uncertain. Check `status` before doing anything else. For automation, supply a fresh lowercase UUID ahead of time. Repeating the same request with that id during the seven-day receipt window reads the original result. Changing the host, folder, options or brief with the same id is refused.

The CLI never substitutes a background task for a desktop chat. Use a native new-chat action for a new GUI conversation. The [skill guide](../skills/cross/references/start.md) covers each host.

## setup

```text
cross-agent setup [codex|claude-code|agy] [--profile <Claude profile>] [--json]
cross-agent setup --prefer <text|-> [--json]
cross-agent setup --clear-preference [--json]
cross-agent setup --codex-messages show [--json]
cross-agent setup --codex-messages <allow|remove> --preview <id from show> [--json]
cross-agent setup <host> [--profile <Claude profile>] --install [--from <published|folder>] [--json]
```

The first form asks each host for its installed plugin and [model menu](#models) without starting a conversation. Each entry has a separate `menu` with its own `state`, so a missing menu leaves the install result intact. A catalog default tells you what the host advertises. See `launch.effective` on the receipt to check what actually ran. Each Claude profile has its own entry. A profile appears after its first session. A `CLAUDE_CONFIG_DIR` folder with a name other than `.claude-<name>` does not appear. In JSON, `installs` gives the version, the scope, and the `source`, which is `published` or a local folder. A copy without a `source` came from another marketplace, or its host does not say. `next` gives one of these actions:

| `next.action` | Meaning |
|---|---|
| `install`, `update` | `commands` lists the host's own commands that `--install` runs. For a published copy only the host can tell whether a newer version exists. |
| `none` | The copy matches its folder, is turned off, or came from another marketplace. |
| `choose-source` | cross-agent cannot tell which source to use. Choose one with `--from`. |

`--prefer` saves the complete text in `~/.cross-agent/model-preferences.md`. Use `-` to read it from standard input. `--clear-preference` removes the note. Both `setup` and `models` return it once as `preferences`, or `null` when absent. The agent considers those words when choosing a model for new work. Only options chosen for that start are passed to the host.

`--codex-messages` handles one sentence in the instructions that Codex reads for every project. It gives the person's standing permission to use Codex's own `send_message_to_thread` between their Codex sessions. Codex reads it as an instruction when a conversation starts. It does not add the tool to a Codex that lacks it, and a client can still ask. It stands apart from models and installation.

| Action | Effect |
|---|---|
| `show` | Changes nothing. Returns the `file` that Codex reads, the exact `sentence`, the `state`, the files that `allow` and `remove` would each change, and a `preview` id. |
| `allow` | Adds the sentence at the end of `file`. Run it only after the person approved that sentence in that file. |
| `remove` | Takes out that exact sentence and leaves everything else as it was. |

`allow` and `remove` need the `preview` id. If either instruction file changed since, they change nothing and return `refused`.

| `state` | Meaning |
|---|---|
| `absent` | The file does not mention `send_message_to_thread`. |
| `allowed` | The file has the sentence. |
| `other-wording` | The file mentions the tool in other words, listed in `other`. `allow` then changes nothing and returns `refused`. |

[Codex reads](https://learn.chatgpt.com/docs/agent-configuration/agents-md) `AGENTS.override.md` in its folder if that has any text, and `AGENTS.md` otherwise. `ignored` names an `AGENTS.md` that an override hides. `remove` takes the sentence out of both, so that it does not come back when the override goes. The folder is `CODEX_HOME`, which must be an absolute path, or `~/.codex`. A file that is a link, has a second hard link or is not UTF-8 is an error, and nothing changes. `result` is `done`, `unchanged` or `refused`, and `changed` lists the files written.

`--install` runs the listed commands for one host, then reads the host's list again. `result` is `done`, `unchanged` or `failed`. The host's messages go to stderr.

A host keeps the source that it has, and `--from` cannot switch it. A host without the plugin takes the source that the other hosts use, or the published release when no host has the plugin. Antigravity does not record a source, so an older copy there always needs `--from`. In Claude Code, setup installs and updates the copy for all projects. It shows a copy that was installed for one project and leaves it alone. It also leaves a copy alone if it is turned off. It never trusts a hook, closes an app, or removes a plugin. While the Antigravity app runs, it installs nothing there.

Exit 0 means that every installed host listed its plugins, or that the install is `done` or `unchanged`. Exit 1 means that a plugin list was unavailable or the install failed. An inspection reports model menu availability under `menu.state`. Invalid arguments exit 2.

## list

`cross-agent list [--folder <path>] [--via gui|cli|unknown] [--needs-you] [--all] [--include-archived] [--json [--watch]]`

`--via` filters before counting results. The `surface` field reports the recorded interface, not whether a window is open or a session can receive a message. Claude reports where its user last worked, whatever ran in the background since. Codex reports the thread's origin, and Antigravity its conversation store. Inconclusive records are `unknown`.

`list` prints the recent sessions of each host, one line each, with the id, host, interface, state, last activity, name, and working folder. It prints them in this order:

1. Every running Claude Code session.
2. The 15 most recently active Claude Code sessions whose process has stopped.
3. The 15 most recently active Codex threads.
4. The 15 most recently active Antigravity conversations, from the agy terminal and the Antigravity app together.

Claude Code sessions come from every Claude account on the computer: `~/.claude`, the folder in `CLAUDE_CONFIG_DIR`, and each `~/.claude-<name>` folder. A stopped session's `native.configDir` names its account's folder. `send` runs a message to a stopped terminal or background session with the Claude CLI, logged in to that account. A stopped session of the Claude desktop app takes a message only once it is open there again.

An Antigravity conversation's `native.store` is `cli` for a conversation of the agy terminal and `app` for a conversation of the Antigravity app.

`list` leaves out subagents and known archives. Use `--include-archived` to inspect archived conversations. A short id must still be unique among all matching conversations, including hidden ones.

Claude Desktop and the Claude Code CLI or Agent SDK keep separate archive marks. Cross-agent checks the local records without writing to them. A CLI archive can cover a running session. Desktop archives apply to stopped sessions matched by CLI session id. Cross-agent ignores conflicting Desktop records. These file formats are undocumented. A stopped process alone says nothing about archiving. A Desktop deletion marker matching an older, stopped transcript keeps it out of both lists.

| Option | Effect |
|---|---|
| `--folder <path>` | Matches the folder or a descendant. For an Antigravity session with multiple local roots, returns the session once with its first matching root. Sessions without a known folder appear only in unfiltered lists. |
| `--all` | Raises each limit of 15 to 500. |
| `--needs-you` | Keeps confirmed waits among the listed, unarchived sessions. Use `--all` to look further back. |
| `--include-archived` | Adds up to 15 archives per host, or 500 with `--all`, without displacing current sessions. The plain list marks them `[archived]`. |
| `--json` | Prints a JSON array with one object for each session. |
| `--watch` | With `--json`, writes the full array on one line at startup and again when it changes. Close standard input to stop listening. |

The watch follows local session records. It checks again once a minute for changes that leave no file event, such as a process exit. Each send checks the destination afresh.

Each object in the `--json` output has these fields:

| Field | Value |
|---|---|
| `id` | The session id. `send` takes it. |
| `host` | `claude-code`, `codex`, or `agy`. |
| `name` | The host's title for the session, or `null` when it has none. The plain listing prints `(untitled)` for it. |
| `folder` | The session's working folder. |
| `state` | See the state table below. |
| `attention` | `input`, `approval`, `sandbox`, `dialog`, `worker` or `unspecified`. A null means no confirmed wait. |
| `deliveryHint` | Likely route at listing time. `open` means a message the user asked for can use `send --open` to wake the original Desktop conversation. Other values are `inbox`, `queue`, `resume`, `blocked` and `check` for an inconclusive record. Only a send receipt reports actual delivery. |
| `archived` | `true` or `false` when known. An absent field means unknown. |
| `lastActive` | The time of the session's last activity, in ISO 8601. |
| `native` | Host details. No inbox is selected when more than one process has the same conversation open. |
| `claude` | On a conflict, `route` is `overlap` for concurrent writers or `ambiguous` for multiple profiles. `writers` lists the live processes. |

The `state` field has these values:

| State | Meaning |
|---|---|
| `busy` | The session is in a turn. An Antigravity app conversation shows `busy` only while the app runs. |
| `waiting` | A single live Claude process reports a wait, or the tail of a running Codex turn contains an unanswered blocking input call. Asynchronous questions, other Codex prompts and Antigravity prompts can be absent. |
| `idle` | The session is between turns. A Codex thread or an agy terminal conversation that no program has open is `idle` too. |
| `stopped` | The Claude Code session's process is not running. `send` runs the message headless with the Claude CLI, logged in to the session's account, if `surface` is `cli`. Otherwise open the session first. |
| `alive` | The session's process runs, but its state is unknown. An agy terminal conversation that a terminal has open is `alive`. |
| `gone` | The Codex thread's files are missing. |

## send

`cross-agent send <session id> [--file <path>]... [--from-name <name> | --as <name>] [--reply <line> | --no-reply | --work | --wait <seconds> [--with-history]] [--id <uuid> | --event <key>] [--supersedes <message id>] [--open | --desktop] [--json] <text>`

`send` addresses one session. Ordinary messages appear in the conversation.

An ordinary text message between two open sessions of one host belongs to that host's own tool: `SendMessage` in Claude Code, `send_message_to_thread` in Codex and `send_message` in the Antigravity CLI. The host shows the sender and applies its own permission rules. The last line of a message names that tool for the reply, and `send` for a session without it.

For Claude Code, `send` checks this itself. It refuses such a message with the reason `use-host-messaging` when both sessions run under one account and no other running session has the receiver's name. A `claude -p` run takes its inbox along when it ends, so `send` still carries messages from and to one. It also carries any message with `--as`, `--file`, `--work` or `--wait`. For Codex and Antigravity it refuses nothing, because it cannot see which tools the calling session has.

| Argument or option | Effect |
|---|---|
| `<session id>` | The receiving session. A unique prefix of the id is enough. |
| `<text>` | The message. `-` reads the message from standard input. An empty message with no `--file` is refused. |
| `--file <path>` | Attaches a temporary copy of the file, which stays the same if the original changes. For a file that the other session can read, its path in the text is enough. The message lists the path of the copy. cross-agent deletes the copy after the turn that reads it ends, or after two days. Repeat the option for more files. |
| `--from-name <name>` | Shows `<name>` as the sender's name. |
| `--as <name>` | Sends as a program called `<name>`, with no session. |
| `--reply <line>` | Ends the message with `<line>` in place of the default reply line. |
| `--no-reply` | Ends the message with no reply line. |
| `--open` | Let this message open its conversation first, if that belongs to Claude Desktop or Codex Desktop and is not open. See [Opening a conversation for a message](#opening-a-conversation-for-a-message). Incompatible with `--desktop` and `--event`. |
| `--desktop` | Send only to a single open Claude Desktop inbox. No background session starts and no window opens. A Desktop conversation gets the same answer as without the option. |
| `--work` | Ask for a [work report](#work) in a visible conversation. Requires a sending session. Incompatible with `--as`, `--event`, `--reply`, `--no-reply` and `--wait`. |
| `--wait <seconds>` | Ask Claude Code, Codex or Antigravity for a direct answer. Use a non-negative whole number, with 0 for later collection. |
| `--with-history` | Include the original Codex chat when an agent asks a question with `--wait`. Incompatible with `--as`. |
| `--supersedes <message id>` | Send a complete replacement for one earlier ordinary message from this session to the same Codex thread. Incompatible with `--as`, `--event` and `--wait`. Both originals stay intact. |
| `--id <uuid>` | Give the message a lowercase UUID. A second send with that id is refused. |
| `--event <key>` | With `--as <program>`, send an ordinary notification once to each recipient for a stable event key. Incompatible with `--id` and `--wait`. |
| `--json` | Prints the result as a JSON object. |

The message names its sender. The sender is the session that runs `send`, with its session id. Outside any session, the sender is `cross-agent`. An ordinary message from a session ends with a line that tells the receiver how to answer through cross-agent.

A program that a session starts inherits the session's environment. Without `--as`, the program's messages name that session as their sender.

Without `--wait`, `send` finishes within 90 seconds, its checks included. For a message it takes, it prints one line that says how the session takes it, with the message id. The exit code and the state give the result:

| Exit code | State | Meaning |
|---|---|---|
| 0 | `delivered` | The running session has the message. It reads it at its next step, or starts a turn on it. |
| 0 | `started` | The session was not running. A turn on the message has started. |
| 0 | `queued` | The message is in the Codex queue or waiting for an Antigravity hook. |
| 0 | `done` | The turn finished or the recipient already handled this event. |
| 3 | `pending` | A runner is starting the session to run the message. |
| 3 | `waiting` | A runner runs the message after an earlier message to the same session. |
| 1 | `held` | The running session holds the message until the user approves it there. Its agent has not read it. |
| 1 | `failed` | Delivery failed. `send` prints the reason. |
| 1 | `aborted` | The host stopped this message’s turn. |
| 3 | `unknown` | The host may have accepted the message. No second copy is sent. |

With code 3, check `cross-agent status` later. Avoid resending messages with an uncertain outcome.

Use `--desktop` to reach an open Claude Desktop conversation without waking a stopped session. Existing conversations keep their own model and effort.

```text
cross-agent send <id> --desktop --json "Review this build."
```

| Refusal reason | What to check |
|---|---|
| `claude-overlap` | Multiple processes have the same conversation open. Wait for one writer, then check which work that conversation can see. |
| `ambiguous-session` | The id matches different sessions or profiles. Verify the recipient before sending. |
| `claude-desktop-required` | `--desktop` was given for a conversation that is not in Claude Desktop. |
| `start-only` | Only a new conversation accepts `--model` and `--effort`. |
| `use-host-messaging` | Both sessions run in Claude Code under one account. Use its SendMessage tool. |
| `claude-opened` | A process opened the session during the final launch check. Check the current receiver. |

These refusals occur before delivery. A refused send retains the full `to` and `host` when cross-agent resolved a unique receiver. An unresolved id alone cannot establish the host. A confirmed refusal keeps its failed receipt and releases the program event key. Only a new explicit send can try that event again.

Claude Code applies the receiving session's settings. A busy session may initially give `unknown`. Check the same message id with `cross-agent status`. A matching receipt can arrive later. A notice that only previews similar words cannot identify the message.

A program that chooses a UUID with `--id` can follow it with `status` even before `send` ends. A program with its own notification identifiers can use `--event` instead.

```text
cross-agent send <session-id> --as build --event run-42 --json "Review this build."
```

Within the seven-day retention period, the first request or receipt for this program, key and receiving session owns the message id. A repeat returns the same id, the current result and `reused: true`, even if the wording changes. A second recipient gets a separate message. Use a new key for each new event. cross-agent gives different event keys separate ids even when the words match. The receiving host can still suppress repeated text.

A receiver that finished the work before delivery can [acknowledge that key](#inbox-and-ack). The pending send skips the handoff. Both the program and the recipient must use the same local cross-agent store.

`--json` prints one object with the fields `messageId`, `state`, and `detail`. `detail` is the line's explanation, or the reason for a failure. When `send` refuses a message for one of these reasons, the object also has `reason`:

| Reason | Meaning |
|---|---|
| `wait-unsupported` | The recipient cannot take direct questions. Nothing was sent. |
| `no-session` | No available session has that id. |
| `archived` | The host reports the session as archived. Restore it in the host first. |
| `no-inbox` | The Claude Code session runs but has no inbox right now. |
| `claude-missing` | The Claude Code session is stopped and the Claude CLI is not installed. |
| `claude-no-answer` | The Claude Code session is stopped and `claude auth status` did not answer in time. |
| `claude-signed-out` | The Claude Code session is stopped and the Claude CLI is not logged in to its account. |
| `desktop-app` | The conversation belongs to Claude Desktop or Codex Desktop, which does not have it open. If the user asked for the message, send it again with [`--open`](#opening-a-conversation-for-a-message). |
| `interface-unknown` | The host's records do not place the conversation in Desktop, a terminal or the background, and none is seen to have it open. Open it where you use it, then send again. |
| `claude-background` | A background run has a Claude session open that belongs to Desktop or another client. Opening it now would give it two writers. Wait for the run to end, then send again. |

| `desktop-unconfirmed` | `--open` asked for the conversation, and its app did not show it ready in time. Nothing was sent. Look at the app before you send again. |
| `missing-cli` | `--open` needs the Claude CLI to ask Claude Desktop for a conversation, and it is not installed. |

### Opening a conversation for a message

The desktop apps close conversations that nobody uses, and a closed one takes no messages. Add `--open` when the user asked for this message:

```text
cross-agent send <id> --open --json "Review this build."
```

If the conversation belongs to Claude Desktop or Codex Desktop and is not open, `send` makes the same request as [`handback --open`](#handback). It delivers the message, under the same message id, once Claude Desktop runs the conversation in its own profile or Codex Desktop is up. In every other case the message takes its usual route and nothing opens.

A window can take the screen from whoever is using it, so leave `--open` out of hooks, timers, notifications and discussions between agents. The permission ends just before the 90 seconds that a `send` has, so no window comes later. A message that comes while another one opens the conversation follows it and opens nothing itself. If the opening fails or another program takes the conversation first, the message is refused. It never runs in the background instead.

## work

`cross-agent work [--wait <seconds>] [--json]`

Run this in the session that sent `send --work`. It lists that session's current assignments from the seven-day ledger, newest first. Each row gives the recipient, message id, [receipt](#status) and any [work report](#inbox-and-ack). The report comes from the recipient. Acknowledging a message or finishing a turn can still leave work unreported.

Use `work --wait 120` for a bounded wait, including in a host's background shell. It returns the list on a new report, a turn ending without a result, a hold, a failure, an uncertain correction, or when nothing remains to wait for. Exit 3 returns the current list on timeout. No command resends the assignment. A later report can still arrive.

Only the sender receives update hints. With hooks enabled, Codex can check after a tool or at the next prompt, Claude Code at the next typed prompt outside Mesh, and the Antigravity CLI before the next model call. Hints contain no names, task text or report text. Reading an update with `work` or `status` in the requesting session suppresses its hint. No hook wakes an idle session for a work update.

An accepted correction hides its predecessor from `work`. Use `status <message-id>` to inspect the original. Include `--work` on the replacement if it also requires a result.

## Direct answers

`cross-agent send <id> --wait 120 --json "What test command does this project use?"` asks for one answer in this call. Choose at most one of `--wait`, `--work`, `--reply` and `--no-reply`. The timer starts at invocation. Session lookup and delivery checks still run to completion even with a zero or short wait.

- Exit 0 prints the answer. JSON includes `answer` and the message id.
- Exit 3 means no direct answer has been confirmed yet. Save the id and run `cross-agent status <message-id> --json` later. Never resend on timeout. No process stays alive just to collect a delayed answer.
- A held message returns immediately with exit 1. Check the same id after approval. A failure or an aborted turn also gives exit 1.

For Codex, `--wait` runs a temporary read-only consultation in the target project. It has the question, attachments and local project instructions. Use `--with-history` when the answer depends on the selected chat. This copies its available history into the model context and can cost more. Neither mode adds a message or a new entry to the user's chat list. The original conversation will not remember the answer. If separate delivery fails, the request stays out of that conversation. Use ordinary `send` for work, decisions and handoffs that belong in the original chat.

A program using `--as` keeps its Codex questions in the visible conversation. If you edit a queued question in Codex, the edited question stays in your chat. The original sender sees `unknown` and gets no answer. A turn shared with another user message also provides no answer to the program.

For a stopped Claude Code session or a headless agy conversation the runner keeps the result of its own invocation. For running Claude Code and open Antigravity conversations, cross-agent asks for a unique pair of tags around the reply. Only matching assistant text written after delivery began qualifies. A busy session may receive the question later or omit the tags. A finished turn without an `answer` does not establish what the recipient said. Direct answers are stored locally with the message status for seven days. They do not wake the sender when the sender has already left.

## room

Run these commands inside a Claude Code, Codex or Antigravity session. A room connects the specific sessions you select, including the one you are in. It has no permanent host.

```shell
cross-agent room create <name> --to <session-id> [--to <session-id>]... [--json]
cross-agent room start --to <session-id> [--to <session-id>]... [options] "<question>"
cross-agent room channels <room-id> [--off <id> | --on <id> | --only <id>... | --all | --none] [--json]
cross-agent room list [--json]
cross-agent room catchup [<room-id>] [--peek] [--json]
cross-agent room status <room-id> [--json]
cross-agent room report <room-id> --round <number> <working|verifying|blocked|partial|completed|declined> [--note <text>] [--json]
cross-agent room replace <old-room-id> --round <number> --with <new-room-id>:<number> [--json]
cross-agent room read <room-id> [--round <number> | --all] [--wait <seconds>] [--json]
cross-agent room ask <room-id> [--only <member-id>]... [--to <member-id>]... [options] "<follow-up>"
cross-agent room note <room-id> [--only <member-id>]... [--supersedes <round>] [--own <text>] [--following] [--id <uuid>] [--json] "<words>"
cross-agent room follow <room-id> [--json]
cross-agent room current [--json]
cross-agent room pause [--json]
```

Use `list` to find sessions and `room list` to find discussions that include this session. In JSON the topic is the group name or the first available question. Use the full room id. A unique session id prefix works with `--to` on start and ask.

Create chooses a named group, including this session, without sending anything. Use full session ids. Members are fixed. Reusing the name and members returns the same room. Two groups with a shared member need distinct names. The name `leave` is reserved. A new group starts with zero rounds. Only named groups appear in the [Mesh picker](../README.md#share-what-you-type-with-mesh).

Start asks the selected sessions in their original conversations. All members of this unnamed discussion can read its rounds. In a named Mesh group, the sender’s channel settings determine each new round’s audience.

Use `channels` with a group id to see or change outgoing channels for this session. Use full peer session ids. Repeat one of `--on`, `--off` or `--only` for several peers. Use `--none` for local conversation without leaving Mesh or `--all` to include everyone from now on. Changing groups or leaving keeps each group’s settings. With all channels off, the plugin records no new shared round from this session.

Ask invites everyone in the audience by default. Repeating `--to` chooses who should answer. This keeps the same audience. The current session gets no second turn. Each recipient gets at most one message per round. A correction keeps the original audience and is refused if a required channel is closed.

For one round in a named group, repeat `--only <full-session-id>` on `ask` or `note`. The audience is this session plus those peers. Every peer must have an open channel. The saved switches stay in place. If you also use `--to`, choose speakers from this audience. The command cannot recall text already sent by the Claude Code input.

Follow-ups can quote earlier text only if everyone in the new audience could read it. If you explicitly request opinions from a narrower round, the command refuses before sending. The original recipients can still get a reference to a correction by number. An excluded session gets neither the text nor that reference.

| Start and ask options | Effect |
| --- | --- |
| `-` in place of the question | Read the user's words from stdin. |
| `--own <text>` | Include the initiating speaker's public view in the record. Speakers receive the question independently and can read this view or see it in a follow-up. To contribute your view without waking anyone, ask with just your own id as `--to`. |
| `--opinions none` or `--opinions <round>` | Ask only. For this question, omit earlier replies or include unread replies from just that round. Without the option, include unread replies across the discussion. User messages and corrections still travel. Members can read the rounds addressed to them. |
| `--supersedes <round>` | Ask only. Replace the words of this round. See [Corrections](#corrections). |
| `--follow` | Start only. Make the new room this session's current one. |
| `--following` | Ask only. Refuse unless this session still follows that room. |
| `--file <path>` | Attach this file to each outgoing question this round only. Repeat for more files. |
| `--wait <seconds>` | Use one shared deadline for the replies. The default is zero. Delivery itself can take longer. |
| `--id <uuid>` | Use a lowercase UUID for this round. Repeating the same request with the same id returns the existing round. Different content or a different initiating session with that id is refused. |
| `--json` | Return the room id, members, rounds and whether a previous request was reused. |

Note records the user's words as a round without asking anyone. Members can read them immediately and receive them with a later question whose audience can read the note.

### The current room

Each session can follow one room, so an agent can look up which group its user is talking with. Use `create`, `start --follow`, `follow` or `pause` in that session. The Mesh controls in Claude Code also select or pause a group for that chat. Receiving a question, answering or reading does not.

`current` prints the room with `paused`, or `null` in JSON when there is none. `ask` and `note` always name their room. With `--following` they check the choice in the same transaction that records the round. After a pause, a switch or an expiry they exit 1 with the reason `room-not-followed`, or `room-not-found` once the room itself has expired, and nothing is sent. Without `--following` they work in any room of this session. The choice lasts seven days from the latest round at the time, or from the last question or note sent with `--following`.

`current` and `follow` show who could receive a question. In JSON, `audience.peers` lists each peer's switch (`enabled`), host lookup and state, when available. An open switch is no guarantee of delivery. `audience.ask` is `open`, `paused` or `all-off` for a question with `--following`. `audience.last` dates the latest visible round, or the creation of an empty group. `audience.typed.shared` is `false` when sharing is off. A saved window record alone cannot prove Claude Code is still sharing, so that case returns `"unconfirmed"` and `lastSeen`. Check the live window before typing private text.

### Catch up

Use `room catchup` when returning to the room you follow. With no selection or a paused selection, give a room id. This reads that room without switching, sending a message or waiting for replies.

- `changes` shows up to 12 previews per call. Corrections and moves come first. Each preview keeps the original round number, with `audience` listing session ids if the round was limited. Reports describe the latest state a peer gave for that round. Replaced rounds contribute no old words or replies.
- Each session tracks its own previews. A full read covers the corresponding preview. Answered prompts and their quoted context are skipped. Late replies and revised reports can still appear. Use `--peek` to leave the previews available. If `remaining` is positive, repeat without `--peek` to advance.
- `pending` lists up to 12 unanswered requests or open work reports, with this session's own items first (`mine`). The list persists between calls. A turn can end without a reply. If `morePending` is positive, use `room status` for the full list.
- Each text preview is at most 240 UTF-16 code units. Read `clipped` items with `room read <room-id> --round <number>`. Viewing a preview leaves the original available to later questions and never acknowledges a message.

### Progress without a transcript

`room status` shows one row per member, including the session that asked. For the latest active discussion it counts the audience, the initiator's public view (if supplied) and each answer. The JSON fields are `participation`, `peers`, `latest`, `updates` and `replaced`. Each peer's `open` list includes unanswered requests from earlier active rounds, including failed deliveries. A late reply closes only its own request. Check `receipt` for the evidence behind each state.

The view includes current notes and corrections, without guessing which opinions became decisions. It respects the audience of each round. Checking status neither wakes a session nor marks opinions as read.

On a shared task, each member can use `room report` for their own work. A report replaces that member's previous report on the same round. The optional note (up to 240 characters) goes to that round's audience only. Other members see it when they check. Reports carry a timestamp and are self-reported. Silence leaves work unreported. A reply alone says nothing about implementation or verification.

### Corrections

`--supersedes <round>` states that the user's new words replace those of an earlier round in the same room. Any member can correct any round. cross-agent never infers a correction from the wording.

The old round and its answers stay readable, including answers that arrive later. Read marks it with `supersededBy`, the round whose words count now. The new round has `supersedes`, the round it named, and `replaces`, every earlier wording in that chain. Later questions no longer quote anything from the old round. A member who was given the old words is told once which round replaced them.

A round can be replaced once. A second correction to it exits 1 with the reason `round-replaced` and names the current round, so that two sessions cannot overwrite each other unnoticed. Correct the current round instead. A confirmed withdrawal shows `aborted` with that reason.

When a user explicitly replaces a question in another room, a member of both audiences can link the old round to the newer one with `room replace`. Every original recipient must have access to the newer round. The old round points to `movedTo` (room ID and number). Other questions, membership, channel choices and follow settings stay unchanged. No history is copied. Creating a larger group alone leaves earlier discussions intact.

A replacement stops requests still awaiting handoff. Cross-agent tries to withdraw unchanged copies still in the Codex queue or Antigravity hook inbox. It cannot recall a running turn or Claude's private queue. A Codex hook can flag a matching original or a stale quote if the host still provides that prompt. Replaced answers remain in history.

### Results

Read returns the last three rounds in chronological order, a numbered round with `--round`, or all retained rounds with `--all`. A wait on read follows the newest selected round. Neither reading nor receiving an answer starts another turn.

The top-level `memberCount` includes the initiator. The JSON for each round has `id`, `number`, `at`, `from`, `question`, optional `audience` for a named group, `own`, `supersedes`, `replaces` and `supersededBy`, optional `movedTo`, `reports` and `replies`. Each reply identifies the member (`to`), its `messageId`, delivery `state`, and any `answer`, `detail` or refusal `reason`. Use the session ids in `members` to identify speakers. Each reply includes its `receipt` and any available turn times. A delivery state alone does not imply an answer.

Start and ask exit 0 when every requested answer is available, 1 if any delivery failed, was held or was interrupted, and 3 for other outstanding answers. Check each result even on exit 1. Use `room read` for the same round to pick up late replies. A successful list or read exits 0 regardless of delivery states.

The local record keeps seven days of questions and answers. Subsequent questions include a bounded selection of earlier public contributions that the recipient has not received in a turn or printed with these commands. A question still waiting in a queue does not count as received. Longer contributions may appear as excerpts. Open the numbered round to see the original. Shared questions use [visible delivery](delivery.md), including for Codex. Use [direct answers](#direct-answers) for an individual consultation.

## status

`cross-agent status <message id>... [--json]`

For a direct answer, `status` prints the answer as text or includes it in the JSON field `answer`. Otherwise `status` prints what became of a message that `send` took in the last 7 days. `--json` prints the record as a JSON object with the fields `messageId`, `to`, `host`, `state`, `detail`, `error`, and `at`. `at` is the time of the last change. For an id it doesn't know, `status` exits with code 1.

To check several messages, pass all their ids with `--json`. This takes about as long as one check, because most of a check is starting the program. The output is an array in the order of the ids. Each element is the object that `status` prints for that id alone, or `null` for an id it doesn't know. The exit code is 0.

| State | Meaning |
|---|---|
| `pending` | `send` is checking the session, or a runner is starting it. |
| `waiting` | The runner waits for an earlier message to the same session. |
| `started` | The turn on the message is running. |
| `queued` | The message is in the Codex queue or waiting for an Antigravity hook. |
| `delivered` | The running session has the message. |
| `done` | The turn finished, an answer arrived, or the recipient handled the message early. |
| `aborted` | The host stopped the exact turn that took this message. |
| `unknown` | The handoff or the outcome of this particular turn could not be confirmed. |
| `held` | The running session holds the message until the user approves it there. |
| `failed` | The message was not delivered. `error` gives the reason. |

Use the JSON `receipt` for the independent facts. The existing `state` remains for compatibility.

| Field | Values |
|---|---|
| `delivery` | pending, queued, held, confirmed, withdrawn, failed, unknown |
| `turn` | none, running, ended, aborted, unknown |
| `handling` | none, answered, acknowledged, unacknowledged |
| `work` | unreported, completed, partial, blocked, declined |

An ended turn can remain unacknowledged. A reply can arrive while the turn is running. A reported result is the recipient's own statement, with its timestamp and optional note in the top-level `work` object. Cross-agent cannot independently verify that work. Use the same message ID to check unknown outcomes later.

A `held` message already waits for approval. A direct answer may later appear. Sending again would create another held copy.

For a queued Codex message, `status` checks the host queue and the particular turn associated with the message id. If the item disappears with no matching turn, the result is `unknown`. A later check can resolve it. An answer can arrive before the turn ends.

For a running Claude Code session, `status` can confirm a late receipt by its message id. Claude receipts identify the route in `claude.route` as `inbox` or `resume`. For a resume, `claude.requested` shows each requested value and its source. `claude.effective` shows the latest model and effort observed on the receiving turn. Missing fields mean unknown. See [how Claude resumes](delivery.md#how-claude-resumes).

For an Antigravity hook, the message is `queued` while it waits in the inbox. After pickup, the hook has no read receipt, so `status` returns `unknown` unless it can confirm an answer or handling. These checks run on demand.

An interrupted sender or runner gives `failed` before handoff and `unknown` during an unconfirmed handoff. A confirmed queue entry remains trackable after the runner exits. A storage error can leave `status` behind. Sending with `--event`, `--id` or `--wait` requires a writable local record.

`status` exits with code 1 when it has no record of the id: the id was never sent, or its record is older than 7 days. Such a message is no longer known. The exit code doesn't mean that the message failed.

Ordinary Codex message records can also include the following evidence. A missing field means that milestone has not been confirmed. Times use UTC.

| Field | What it establishes |
|---|---|
| `sentAt`, `queuedAt` | The sender began delivery, then cross-agent confirmed the queue entry. |
| `busyAtQueue`, `earlier` | The thread had an open turn just before submission, and these earlier ids from the same sender were ahead at the time of the check. |
| `fetchedAt` | The recipient's inbox returned this queued note. A reminder alone never sets it. |
| `turn.id`, `turn.startedAt`, `turn.enteredAt`, `turn.endedAt` | Codex created this turn, recorded the matching user message id, then ended or aborted that turn. A turn can start before the message is recorded. |
| `handledAt` | The recipient explicitly acknowledged handling this id. Fetching and turn completion alone never set this. |
| `supersedes`, `supersededBy` | An explicit link to the earlier message or its confirmed replacement. No match is inferred from words or timing. |
| `reviewReplacement` | The replacement can no longer be confirmed, for example after an edit or removal. Check the latest decision before acting on either note. |

## inbox and ack

`cross-agent inbox [--for <message id>] [--json]`

In a Codex thread, `inbox` lists ordinary cross-agent messages still in that thread's queue in delivery order. Fetching records the first retrieval of a session note and leaves every item in place. The JSON array gives each message's `messageId`, `text` and, for a sender using `--as`, its `program` and optional `event`. Native user messages, edited queue entries and questions sent with `--wait` stay out of this list.

Use `--for` in the receiving thread before acting on an ordinary note from another session. The JSON result contains `current` with the specified id's status and `pending` with all waiting notes. A `historical` note has been handled or explicitly superseded, even if the newer note has already left the queue. Keep its original text as context. Check the user's latest decision before acting on any remaining requests.

`cross-agent ack <message id> [--result completed|partial|blocked|declined [--note <text>]] [--json]`

`cross-agent ack --as <program> --event <key> [--result completed|partial|blocked|declined [--note <text>]] [--json]`

Only the receiving session can acknowledge its own ordinary messages. After verifying a replacement, acknowledge the superseded id without carrying out its instructions. For an active message, complete the work and save any required receipts first. Use the exact message id, or use the program and key even if the sender has yet to hand off the event. For the build example the receiver runs `cross-agent ack --as build --event run-42 --json`. A direct question still needs its requested answer.

The JSON result contains `messageId`, `handledAt`, `removed` and `detail`. The first acknowledgement sets `handledAt`. A queued copy can be withdrawn from the Codex queue or an unclaimed Antigravity hook inbox. Only confirmed removal gives `removed: true`. Already running turns and messages in a host's private inbox stay with the host. Repeat acknowledgements keep the first handling timestamp. Supply another `--result` to update the reported outcome. Exit 1 means the request was refused or could not be confirmed. Do not resend the original message.

## self

`cross-agent self [--json]`

`self` prints the id, host, and name of the session that runs the command. `--json` prints them as a JSON object with the fields `id`, `host`, and `name`. Outside any session, `self` prints nothing and exits with code 1.

## Run cross-agent from a program

A program runs cross-agent as `node <cross-agent folder>/bin/cross-agent.mjs <command>`, with Node 24 or later. This starts without a shell, for example with Node's `execFile`. The `cross-agent` command that npm installs is a `.cmd` file on Windows, and only a shell can start it.

A program carries its own copy of cross-agent: the folders `src` and `bin`, and the files `package.json` and `LICENSE`. The copy runs as it is, with no install step. To update it, copy the folders again from a newer cross-agent.

A program learns the result from the exit code and from `--json`. `self` exits with code 0 in a session and with code 1 outside one. `send` exits with code 0, 1, or 3, as the table under [send](#send) shows. After code 3, the program asks `cross-agent status <message id>` later for the outcome. A program that must not lose track of a message stores an id first and passes it with `--id`. A program that may end before `send` does passes the text in a file opened as standard input, positioned at its start. If the program writes to a pipe and stops early, `send` cannot tell that the text is cut short. On Windows it also starts `send` detached, because a child that is not detached ends with its parent.
