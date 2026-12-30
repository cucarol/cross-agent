# cross-agent

Use Claude Code, Codex and Antigravity together from the chat you already have open. Ask which models are available locally, start a background conversation in a project, or reach a specific session. You can also bring several sessions into a discussion and continue from any of them.

- [Commands](docs/commands.md) lists every command, option, and output field.
- [How a message reaches each host](docs/delivery.md) explains what each host does with a message.

## Install cross-agent

The plugin provides two skills. `cross` finds and contacts sessions, starts new ones and runs discussions. `setup` lists local agents, remembers model preferences and manages plugin installation. The plugin bundles the command-line tool and the hosts’ inbox hooks. You can ask in ordinary language.

A Claude Code session, a Codex thread, and a conversation in the Antigravity app can receive messages with nothing installed. Install the plugin in the hosts whose agents send, and in Antigravity if you work in the agy terminal.

Install it in one host by hand. Then ask the agent there to [set up the others](#set-up-the-other-agents).

### Install in Claude Code

Add the cucai marketplace, then install the plugin:

```shell
claude plugin marketplace add cucarol/cucai
claude plugin install cross-agent@cucai
```

### Install in Codex

Add the cucai marketplace, then install the plugin:

```shell
codex plugin marketplace add cucarol/cucai
codex plugin add cross-agent@cucai
```

To hear about new messages during a long Codex turn, open **Settings > Hooks** in Codex or use `/hooks` in the CLI. Review the two cross-agent hooks. Once trusted, they can remind the agent to check its inbox after a tool finishes and flag an outdated queued note. They never type a message for you or stop a turn. Without them, ordinary messages still wait in the host queue.

### Install in Antigravity

The plugin gives Antigravity both skills and lets an open agy terminal conversation receive messages through hooks.

1. Quit the Antigravity app. Closing its window leaves it running in the notification area, so quit it there too.
2. Install the plugin:

   ```shell
   agy plugin install https://github.com/cucarol/cross-agent
   ```

3. Start the Antigravity app.

### Set up the other agents

Ask “Which agents and models can I use here?” [Setup](docs/commands.md#setup) shows one row per host and Claude profile, with the installed plugin version and the models that host lists. It checks the machine each time. You can ask to install or update the plugin in the hosts you choose.

The setup skill shows the available model families alongside your preferences for new sessions and subagents. Leave a cell blank for no restriction. “Astra at least Medium” allows High too. “Only Astra Medium for this review” fixes both choices for that review alone. You can also name several models or simply say what you prefer. Setup saves your preferences locally in your working language and checks the model list again next time. Task and role settings stay with their task or role. Existing conversations keep their settings.

Codex asks before one of its sessions writes to another. You can ask setup to let them message each other without asking. It shows you the exact sentence and file first, and takes it out again when you say so.

### Put cross-agent on your PATH

To run `cross-agent` from a terminal, clone the repository and run `npm link` in the clone.

## Start a conversation

Try “Which models does Claude Code list on this machine?” or “Start a new background Codex session in this project, ask it to review the diff and bring me its answer.”

The plugin asks the installed tools for their model menus on demand. A listing does not guarantee access or remaining quota. A background start uses the chosen host's CLI and returns a receipt you can check while the task runs. It does not open a window. For a visible new chat, use the desktop app's own action. [Models and sessions](docs/commands.md#models) covers the differences.

Ask “Which chats are waiting for me?” or “How much quota do my two Claude profiles have left?” Cross-agent checks on demand. To pick up finished work, ask to open the same conversation in Desktop. It [checks the handback](docs/commands.md#handback) before requesting a window.

## Share what you type with Mesh

In a local Claude Code window with the plugin loaded, ask Claude to set up a named group. For example, “Make a Mesh group called Studio with the Codex and Gemini sessions on this project.” This chooses the conversations without sending a question.

| In the Claude Code message box | What happens |
| --- | --- |
| `/mesh` | With one named group, join it. With several, pick a name. With none, tell Claude who to invite. |
| `/mesh Studio` | Select Studio directly. An unknown name leaves sharing off. |
| `/mesh leave` | Stop sharing from this window. |

The group name and **Leave** appear above the input. Press the name to see the channels, turn individual recipients on or off, or switch groups. With Gemini off in a group of three, **Studio · 2/3** includes you and the remaining recipient. Your choice survives leaving and rejoining. Other members keep their own settings. A group expires after seven days without a new round.

**Check the recipients before typing private text.** When you say “I want to talk just with Codex”, the current recipients hear that sentence. Wait for Claude to change the channels. You can also use the controls first. The window you type in always receives your words.

To narrow **one question** in Studio, start with direct sharing off. Tell the agent “Ask this in Studio with just Codex and me this time.” The other members cannot read the question or answers through cross-agent. Your next group question uses your saved channels. Asking only Codex to *answer* a group question still lets the group read it.

A closed channel stays closed for those messages. Turning it back on shares future text only. Mesh sends text typed by you. It leaves other agents’ messages, the local assistant’s replies, tool output and inputs with attachments in their original chat. When a desktop tool takes in text ahead of queued commands, the plugin keeps the text here and shows a notice.

Restarting or reloading starts with sharing off. Codex and Antigravity can participate and use the regular discussion skill. Direct sharing starts in Claude Code.

## Talk together

Ask in the desktop app or terminal where you already work. For example, in Claude Code:

> Ask the Codex and Gemini sessions on this project together. How should the opening shot reveal the tower?

Keep typing in the original chat. The agent passes your group questions to the selected sessions and keeps asides here. You can ask for independent views, ask a single member to compare replies from a particular round, or continue the whole discussion. Say when you want to pause or come back.

> Actually the tower is red, not blue. No need to answer again.

The new words replace the old ones for the original audience. A late answer to the old question stays readable but no longer counts as a current view.

Later, in the Codex conversation you invited:

> What did Claude suggest? Ask just Gemini which image to start with.

The selected conversations share a local [room](docs/commands.md#room). The original chat stays available in each app. Each question wakes only the other speakers you ask for. Their answers stay with that question even if they arrive out of order. Read the discussion from any member without waking anyone.

Ask “Who has answered, and who is still checking?” The [progress view](docs/commands.md#progress-without-a-transcript) includes the person who asked, outstanding questions, current notes and each member's own progress reports. It works without sending another message.

When you return, ask “What changed in Studio while I was away?” The agent can [catch up](docs/commands.md#catch-up) on corrections, notes, new answers and progress reports. A reply to an older question can show up here even after the group has moved on. Replies to replaced questions stay in the history.

A room keeps each round locally for seven days. Only that round's audience can read the question and public replies through cross-agent. Choosing a speaker alone keeps the same audience. Each app retains its own chat history.

## Send a message

For ordinary messages within one app, your agent uses the app's own tool when it can reach the recipient. Cross-Agent handles other conversations and requests that need a group, a direct answer, or a work report.

**Sending can bring a window to the front.** If Claude Desktop or Codex Desktop has put the conversation to sleep, Cross-Agent tries to reopen it in the same app. You can use the same command either way.

1. List the sessions.

   ```shell
   cross-agent list
   ```

2. Send the message to one session by its id. A unique prefix of the id is enough.

   ```shell
   cross-agent send 3fa9c1 "The build passes on main."
   ```

3. Check the result. If the app fails to confirm readiness, delivery stops. If delivery is uncertain, check the same message ID with `cross-agent status <message-id>`. Sending again risks a duplicate.

For a direct answer from Claude Code, Codex or Antigravity, run `cross-agent send <id> --wait 120 "How does this project run its tests?"`. To collect it later, use `--wait 0 --json` and keep the message id for `cross-agent status <message-id> --json`. The answer stays with the local message record for seven days. [Direct answers](docs/commands.md#direct-answers) explains how busy sessions and timeouts work.

Codex answers an agent's direct question in a temporary read-only session in the selected project. Add `--with-history` if it needs the original chat, for example `cross-agent send <id> --wait 120 --with-history "Why was the second design rejected?"`. Both leave the conversation unchanged. Program messages such as a user's question from cue (`--as cue`) stay visible.

For an assignment, ask your agent to send the work and track its result. For example, “Ask the Claude session on this project to run the tests and tell me what passed.” The agent can use these commands in its current session.

```shell
cross-agent send 3fa9c1 --work "Run the tests and report any failures."
cross-agent work --wait 120
```

[Work requests](docs/commands.md#work) keep the recipient's report separate from delivery and the end of a turn. Ordinary messages and discussion rounds stay out of this list.

The session picker skips known archives. Use `cross-agent list --include-archived` to check history. Restore an archived conversation in its own app before sending to it.

## Requirements

cross-agent has these requirements:

- Windows, macOS, or Linux.
- Node 24 or later on your PATH. cross-agent runs its TypeScript source files directly, so it needs no `npm install`.
- The Codex CLI on your PATH, to send to Codex threads.
- The Claude CLI to reopen a sleeping Claude Desktop conversation. To resume a terminal or background session, the CLI needs a login for that account.
- The agy CLI on your PATH, to send to an agy terminal conversation that no terminal has open.

CI runs the tests on Windows, macOS, and Linux, with Node 24 and Node 25. cross-agent was checked with the real hosts on Windows 11, with these versions:

- Claude Code 2.1.336, in Claude desktop 18.35363.2.0.
- Codex CLI 0.172.0 and Codex desktop 26.1201.5006.0.
- Antigravity CLI 1.5.20 and the Antigravity app 2.36.0.
- Node 24.21 and Node 25.2.

The route through the Codex desktop app was checked on Windows only.

cross-agent reads files that the hosts don't document, so a host update can break it.

## Development

Start with the behavior you changed. Run one file locally with `node --test test/routing.test.mjs`. To narrow the run to one case, put `--test-name-pattern` before the file name.

```shell
node --test --test-name-pattern="a group question reaches" test/routing.test.mjs
```

For a different platform or Node version, run the same check on GitHub. CI runs only on request. Choose the file, runner, and Node version. Omit `pattern` for the whole file.

```shell
gh workflow run ci.yml -f suite=routing -f os=ubuntu-latest -f node=24 -f pattern="a group question reaches"
```

Use `npm run typecheck` to check TypeScript. It installs the compiler and Node types locally without changing `package.json`. Use `claude plugin test .` for Claude Code controls and input handling.

For a full local run, use `npm test`. On GitHub, `suite=all` runs the type check and all tests on the chosen runner and Node version.

## License

cross-agent is under the [MIT License](LICENSE).
