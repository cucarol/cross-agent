# cross-agent

cross-agent connects existing agent conversations on the same computer. Send a message to a specific Claude Code, Codex, DeepSeek Harness (DSH) or Antigravity session. Or ask Claude Code, Codex and Antigravity a question together, then continue in any of those chats.

- [Commands](docs/commands.md) lists every command, option, and output field.
- [How a message reaches each host](docs/delivery.md) explains what each host does with a message.

## Install cross-agent

cross-agent installs as a plugin. The plugin gives the agent two skills: `cross-agent` for messages to one session, and `together` for a discussion with several. Both use the command-line tool that comes with the plugin.

A Claude Code session, a Codex thread, and a conversation in the Antigravity app can receive messages with nothing installed. Install the plugin in the hosts whose agents send, and in Antigravity if you work in the agy terminal.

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

### Install in DeepSeek Harness

A DSH session receives and sends messages through cross-agent's DSH plugin. DSH loads the plugin from a copy of this repository.

1. Clone the repository:

   ```shell
   git clone https://github.com/cucarol/cross-agent
   ```

2. Add this row to `~/.dsh/profiles/desktop/cordis.patch.yml`. Replace `<clone>` with the path of your clone.

   ```yaml
   - insert:
       - id: cross-agent
         name: '<clone>/dsh/index.js'
   ```

3. Restart DeepSeek Harness.

To load the plugin for one `dsh web` run instead, put the row in a file of its own and pass the file with `--patch <file>`.

### Install in Antigravity

The plugin gives Antigravity agents both skills. It also gives a conversation that an agy terminal has open the hooks that read its messages.

1. Quit the Antigravity app. Closing its window leaves it running in the notification area, so quit it there too.
2. Install the plugin:

   ```shell
   agy plugin install https://github.com/cucarol/cross-agent
   ```

3. Start the Antigravity app.

### Put cross-agent on your PATH

To run `cross-agent` from a terminal, clone the repository and run `npm link` in the clone.

## Talk together

Ask in the desktop app or terminal where you already work. For example, in Claude Code:

> Ask the Codex and Gemini sessions on this project together. How should the opening shot reveal the tower?

Then keep typing as usual. The agent passes on what you say to the group and keeps asides in this chat. Say when you want to pause or come back.

> Actually the tower is red, not blue. No need to answer again.

The new words replace the old ones for everyone. A late answer to the old question stays readable but no longer counts as a current view.

Later, in the Codex conversation you invited:

> What did Claude suggest? Ask just Gemini which image to start with.

The selected conversations share a local [room](docs/commands.md#room). The original chat stays available in each app. Each question wakes only the other speakers you ask for. Their answers stay with that question even if they arrive out of order. Read the discussion from any member without waking anyone.

A room shares its questions and public replies. Choosing a speaker still lets everyone in the room read the exchange. The plugin does not copy whole private chats into the room. It keeps each round locally for seven days. The apps keep their own conversations as usual.

## Send a message

1. List the sessions:

   ```shell
   cross-agent list
   ```

2. Send the message to one session by its id. A unique prefix of the id is enough.

   ```shell
   cross-agent send 3fa9c1 "The build passes on main."
   ```

For a direct answer from Claude Code, Codex or Antigravity, run `cross-agent send <id> --wait 120 "How does this project run its tests?"`. To collect it later, use `--wait 0 --json` and keep the message id for `cross-agent status <message-id> --json`. The answer stays with the local message record for seven days. [Direct answers](docs/commands.md#direct-answers) explains how busy sessions and timeouts work.

Codex answers an agent's direct question in a temporary read-only session in the selected project. Add `--with-history` if it needs the original chat, for example `cross-agent send <id> --wait 120 --with-history "Why was the second design rejected?"`. Both leave the conversation unchanged. Program messages such as a user's question from cue (`--as cue`) stay visible.

Ordinary `send` prints one line describing delivery. Agents can run these commands through the skills.

## Requirements

cross-agent has these requirements:

- Windows, macOS, or Linux.
- Node 24 or later on your PATH. cross-agent runs its TypeScript source files directly, so it needs no `npm install`.
- The Codex CLI on your PATH, to send to Codex threads.
- The Claude CLI, logged in to the session's account, to send to a Claude Code session whose process has stopped.
- The agy CLI on your PATH, to send to an agy terminal conversation that no terminal has open.

CI runs the tests on Windows, macOS, and Linux, with Node 24 and Node 25. cross-agent was checked with the real hosts on Windows 11, with these versions:

- Claude Code 2.1.336, in Claude desktop 18.35363.2.0.
- Codex CLI 0.172.0 and Codex desktop 26.1201.5006.0.
- DeepSeek Harness CLI 0.2.1-rc.2 and DeepSeek Harness Desktop 0.2.1-rc.3.
- Antigravity CLI 1.5.20 and the Antigravity app 2.36.0.
- Node 24.21 and Node 25.2.

The route through the Codex desktop app was checked on Windows only.

cross-agent reads files that the hosts don't document, so a host update can break it.

## Development

`npm test` runs the tests. `npm run typecheck` installs TypeScript and Node's types into `node_modules` without adding them to `package.json`, then checks the source files. CI runs both on Windows, macOS, and Linux when you start it with `gh workflow run ci.yml`.

## License

cross-agent is under the [MIT License](LICENSE).
