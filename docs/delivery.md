# How a message reaches each host

An agent can use its host's own messaging tool for ordinary messages between sessions it can reach. When Cross-Agent delivers a message, it uses the recipient's existing interface. The same rule covers individual sends and group questions.

## How Cross-Agent finds the original conversation

Cross-Agent checks the host's records before delivery. A stopped process does not change a conversation's identity. If the records leave the interface uncertain and no client holds the conversation, delivery stops.

| Host | Evidence of the interface | When the conversation stops |
| --- | --- | --- |
| Claude Code | A running foreground client, the latest foreground transcript entry, or a later visit in Desktop. A background entry counts only when no foreground record exists. | Cross-Agent asks Desktop to reopen its conversation. Terminal and background sessions resume through the CLI. |
| Codex | On Windows, the program that holds the thread. Otherwise, the origin Codex recorded at creation. That record can miss a later change of interface. | Cross-Agent requests Desktop for desktop threads. Terminal and `codex exec` threads resume through the CLI. |
| Antigravity | The conversation store. | The app and terminal each keep their own conversations. |

[Opening a conversation for delivery](commands.md#opening-a-conversation-for-a-message) can bring a window to the front. A request to open the app and a receipt for the message are separate events.

## A notification belongs to one recipient

The local SQLite database at `~/.cross-agent/ledger.sqlite` keeps message outcomes for seven days. For program events a unique key combines host, full recipient id, program and event. A send or an acknowledgement can reserve that key first. Storage transactions finish before host calls. A sender checks for a receipt after any wait and again when a queue ticket arrives. A receiver can remove a matching queued copy without interrupting a running conversation.

If a host might have taken a message and the connection fails, cross-agent reports `unknown`. It tries another route only when it knows the first one did not take the message.

## Claude Code delivers to a running session's inbox

cross-agent sends the original name and message to the running session's inbox. Claude Code applies the receiver's own approval settings. A Claude Code session that bypasses permission prompts holds a message unless the sender says that it bypasses them too. cross-agent says so only when it can confirm it: a Codex thread with no sandbox and no approval requests, a Claude Code session that bypasses prompts as the command starts, an agy terminal started with `--dangerously-skip-permissions`, or an Antigravity app conversation under the Turbo preset with no ask or deny rules. A program or a room takes the mode of the session that runs it. For a Claude Code session, the plugin's hook gets the mode from Claude Code before each shell command. In a session that has not loaded the hook, cross-agent reads the mode of the latest turn from the transcript, which has none for a turn that a slash command opened. Any other sender makes no claim, so the user approves its message in the receiving session.

A peer entry with the matching message id confirms that Claude recorded the message. Busy sessions can record it as a queued command attachment. This receipt alone says nothing about whether Claude acted on it. A hold notice with that id gives `held`. A queue entry or preview with the same words could belong to another send. If the session gives no matching evidence within three seconds, `send` reports `unknown`. Check the same id with `status` to pick up a later receipt or answer. Sending again risks a duplicate.

Claude Desktop can stop an idle session's process. That removes its inbox. Cross-Agent asks Desktop to reopen the same session and waits for the matching process under the original profile. It then checks the inbox and delivers once. Running a background turn instead could leave Desktop unaware of that turn.

For a stopped session from a terminal or the background, cross-agent runs the message as its next turn with `claude -p --resume`. The turn runs in the session's folder, with the permission mode recorded for its latest turn, and under the account whose folder holds the session. This route needs the Claude CLI, logged in to that account. If the CLI is missing or isn't logged in, `send` says so in one line and delivers nothing.

A background run can have a session of the app open, for example one that an earlier version started. `send` refuses that session until the run ends.

## How Claude resumes

[Claude Code can omit messages when two processes resume one session](https://code.claude.com/docs/en/sessions). Cross-Agent cannot combine those histories or prevent Desktop from opening. [`send --desktop`](commands.md#send) restricts delivery to a Claude Desktop inbox that is already open.

Cross-Agent lists the conversation once and refuses delivery while two processes have it open. Messages that wait behind a background run check the session and profile again when their turn comes. If a single inbox took over, the runner delivers there. If the user moved the conversation to Desktop, the runner follows that choice.

A stopped CLI conversation resumes with its own model and effort when recorded. A unique Desktop record takes priority over recent foreground replies. Claude chooses any remaining defaults. The [host can limit effort](https://code.claude.com/docs/en/model-config#effort-level). Cross-agent reports the model and effort it observes separately from the request.

## Codex answers agent questions separately

For `send --wait` without `--as`, cross-agent starts an ephemeral thread through the Codex app server in the selected working directory. With `--with-history` it forks the selected thread into memory instead. The fork sees the available history at that moment. There is no automatic second request, transcript tagging, queue insertion or desktop wake. The host must confirm a separate, ephemeral, read-only thread before the question is submitted. The runner returns final text from the matching completed turn. The sender can retrieve the answer from the local message record even after a timeout.

The consultation uses the target thread’s provider, model and reasoning effort when recorded. Codex chooses any missing settings.

## Codex runs visible messages in the original thread

Ordinary sends and program messages (`--as`) use the original conversation. For a program asking with `--wait`, the headless runner reads its own JSON output. A program receives a queued answer only when the question is the only user message in its turn and the id and submitted text both match. Neither needs markers in the chat.

Codex lets one program at a time write a thread. Cross-Agent identifies Codex Desktop by the app server for the matching Codex home. If a desktop thread has no writer and that server is down, Cross-Agent requests the app and waits for its server. It then queues the original message with `thread/queue/add`. For a pending item, `codex://threads/wake/<thread id>` asks the app to load the thread. Codex runs the queue in order after the active turn. We verified this desktop route only on Windows.

For a thread from a terminal or `codex exec`, cross-agent runs the message as the thread's next turn with `codex exec resume`, whether the app is open or not. Pictures go along as images. The turn uses the thread's own sandbox and approval settings. If another program holds the thread, Codex refuses the headless run, and cross-agent puts the message in the queue instead. It doesn't ask the app to load the thread.

A program that has a thread open locks `thread-writer-locks/<thread id>.lock` in the Codex home. On Windows cross-agent can see that lock, so a desktop thread that a terminal has open, or an open thread of unknown origin, also gets its message through the queue. On other systems the lock doesn't show, and those threads are refused. The program that holds the thread runs the message as the thread's next turn. It runs the message at once if the thread is idle, or after the current turn if the thread is busy. Ordinary queued notes from agent sessions include the send time and an inbox check for this specific id. Queued pictures travel as file paths.

The queue request carries the cross-agent message id as `clientUserMessageId`. Codex can keep this id when a person edits a queued message. Cross-agent records a digest of the text it sends. It checks both the id and text when recovering a lost queue response and when matching a turn in the transcript. For an older ticket without a digest, it uses the saved original if available. If it cannot verify the question, it reports `unknown` and withholds the answer. Older hosts that reject the queue method can use `codex queue`. Without a client id, a departed queue entry alone leaves the outcome unknown.

A queued message waits until a program takes it or the receiving thread acknowledges it early. The recipient can use [inbox and ack](commands.md#inbox-and-ack) to finish an ordinary message in the current turn. The Codex app-server removes the exact submission through `thread/queue/delete`. An unsupported host or a lost reply cannot confirm removal. Cross-agent never resends the message.

The optional [Codex hooks](https://learn.chatgpt.com/docs/hooks#plugin-bundled-hooks) need review in Codex. After a tool finishes, a trusted hook checks for new ordinary session messages and can prompt the recipient to check its inbox once per new message per turn. It supplies no message text or sender names to hook context. When Codex submits a matching queued note, the prompt hook can flag an explicit replacement or earlier acknowledgement. Without a tool boundary or trusted hooks there is no live reminder. The queue and the printed inbox check still work. A separate process cannot interrupt or steer the app's running turn.

A correction takes effect when the new submission is confirmed. It cannot stop work already running or change another sender's messages. Only the receiving session can withdraw a handled copy. The queue id and original contents are checked before requesting removal, because a user edit can keep the same id.

If the program that held the thread closes it first, the message runs when a program next opens the thread. A `codex exec` run that holds the thread can take the queued message as its turn ends and exit without answering it. The message then waits in the thread's history until the thread's next turn.

cross-agent's own headless runs into one thread go one at a time, in the order you sent them.

## A runner takes a headless run to its end

A headless run with `claude -p --resume`, `codex exec resume`, or `agy -p --conversation` can take a while to start. cross-agent hands each one to a runner, a process that runs apart from `send`. Ordinary `send` waits for the runner's first step, up to 90 seconds after `send` started. If the turn hasn't started by then, `send` exits with code 3 and the runner goes on. `send` starts the record under the message id before it checks the session. The runner then records each step and how the run ended, and `cross-agent status` reads that record for 7 days.

## Tools and permissions on resume

Claude and Codex load tools and permissions from the project's `.mcp.json` and Claude settings, or from Codex's `config.toml`. Cross-agent does not replay startup flags such as `--mcp-config`, `-c mcp_servers…`, or `--allowedTools`. Put settings that must survive a resume in those files.

## Antigravity takes the message where the conversation runs

Antigravity keeps the conversations of the agy terminal apart from the conversations of the Antigravity app, and cross-agent takes a different route into each kind.

### The app's language server takes the message

While the Antigravity app runs, its language server holds every app conversation, whether a window shows the conversation or not. The app writes the server's port and token to a file in `~/.gemini/antigravity/daemon`. cross-agent reads that file and gives the message to the server. The message appears in the conversation as a system message that contains "Message from". An idle conversation starts a turn on it. A busy conversation reads it at its next step.

The app ignores a message to a conversation that has never run a turn. cross-agent therefore refuses to send to such a conversation and says why.

If the app doesn't run, cross-agent leaves the message in the conversation's inbox, which the next section describes. The conversation reads the message when it next starts a turn. Without the plugin there is no inbox, and `send` says that the app isn't running.

### An agy terminal conversation runs the message or reads it from its inbox

If no agy terminal has the conversation open, cross-agent runs the message as the conversation's next turn with `agy -p --conversation`. cross-agent's own headless runs into one conversation go one at a time. The conversation keeps its own model.

A second agy process that opens a conversation that a terminal holds makes its own copy of the conversation. The two copies then grow apart. So cross-agent never runs a conversation that a terminal holds. While a terminal has a conversation open, the terminal locks `~/.gemini/antigravity-cli/presence/<id>.lock`, and cross-agent checks that lock.

A terminal gives its language server's address and token only to the shells that it starts. When cross-agent runs in one of those shells, it keeps the address and token for that conversation. A conversation that has run cross-agent once, for example to send a message, then gets each later message through its terminal's language server, the way an app conversation does. An idle conversation starts a turn on it. Once the terminal exits, cross-agent drops the address and takes one of the other routes.

A terminal conversation without a known server address gets messages through the plugin's hooks. cross-agent leaves each message in `~/.cross-agent/agy/inbox/<id>` and reports `queued`. The `Stop` hook keeps a turn going if a message waits. Before a model call, one copy of the `PreInvocation` hook takes the batch in reservation order. File times place older messages whose records have expired. The hook claims each file separately so an acknowledgement can still withdraw a waiting message.

A busy conversation can take the batch at its next step. An idle conversation needs a new turn. Pickup alone cannot confirm that the model saw the message. See [status](commands.md#status) before sending anything again.

Without the plugin, `send` says that the terminal takes messages only through the plugin.
