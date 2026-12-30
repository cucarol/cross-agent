# How a message reaches each host

Each host lets a message in at a different place, so cross-agent takes a different route into each one. This page explains each route and the reasons behind it.

## A conversation stays where its user works in it

A message continues a conversation in the interface its user last chose. cross-agent reads that from the host's own records and never moves a conversation between a window and the background. If the records don't settle it, or the right interface isn't open, `send` says what to open and delivers nothing.

| Host | What shows the interface | Without that interface |
|---|---|---|
| Claude Code | A running process that isn't a background run. Otherwise the last transcript entry from a client other than `claude -p` or the Agent SDK, or a later look at the conversation in Claude Desktop. A conversation with background entries only belongs to the background. | A stopped terminal or background conversation runs with the Claude CLI. Any other is refused, unless it belongs to Desktop and the message may [open it](commands.md#opening-a-conversation-for-a-message). |
| Codex | The program that has the thread open, on Windows. Otherwise the thread's origin, which Codex records once. It doesn't show that a user moved on to another interface. | A terminal or `codex exec` thread runs headless. A desktop thread is refused while the app is closed, unless the message may open it. A thread of unknown origin is refused. |
| Antigravity | The store that holds the conversation. | The terminal and the app never take each other's conversations. |

The list, a send, a runner whose turn has come and a group question all use this rule. A background run is not a choice of interface, even when it wrote the latest entries.

## A notification belongs to one recipient

The local SQLite database at `~/.cross-agent/ledger.sqlite` keeps message outcomes for seven days. For program events a unique key combines host, full recipient id, program and event. A send or an acknowledgement can reserve that key first. Storage transactions finish before host calls. A sender checks for a receipt after any wait and again when a queue ticket arrives. A receiver can remove a matching queued copy without interrupting a running conversation.

If a host might have taken a message and the connection fails, cross-agent reports `unknown`. It tries another route only when it knows the first one did not take the message.

## Claude Code delivers to a running session's inbox

cross-agent sends the original name and message to the running session's inbox. Claude Code applies the receiver's own approval settings. A Claude Code session that bypasses permission prompts holds a message unless the sender says that it bypasses them too. cross-agent says so only when it can confirm it: a Codex thread with no sandbox and no approval requests, a Claude Code session that bypasses prompts as the command starts, an agy terminal started with `--dangerously-skip-permissions`, or an Antigravity app conversation under the Turbo preset with no ask or deny rules. A program or a room takes the mode of the session that runs it. For a Claude Code session, the plugin's hook gets the mode from Claude Code before each shell command. In a session that has not loaded the hook, cross-agent reads the mode of the latest turn from the transcript, which has none for a turn that a slash command opened. Any other sender makes no claim, so the user approves its message in the receiving session.

A peer entry with the matching message id confirms that Claude recorded the message. Busy sessions can record it as a queued command attachment. This receipt alone says nothing about whether Claude acted on it. A hold notice with that id gives `held`. A queue entry or preview with the same words could belong to another send. If the session gives no matching evidence within three seconds, `send` reports `unknown`. Check the same id with `status` to pick up a later receipt or answer. Sending again risks a duplicate.

The Claude desktop app stops an idle session's process after a while. A stopped session has no inbox. For a session of the app, `send` delivers nothing unless the message carries `--open`. A window takes the screen from whoever is using it, so only a message its user asked for may open one. With `--open`, the runner takes the session's turn, asks Desktop for the session and waits until its process runs there. Then it delivers the message to that inbox. A background turn would not show in the app, and the app could then continue without knowing about it.

For a stopped session from a terminal or the background, cross-agent runs the message as its next turn with `claude -p --resume`. The turn runs in the session's folder, with the permission mode recorded for its latest turn, and under the account whose folder holds the session. This route needs the Claude CLI, logged in to that account. If the CLI is missing or isn't logged in, `send` says so in one line and delivers nothing.

A background run can have a session of the app open, for example one that an earlier version started. `send` refuses that session until the run ends.

## How Claude resumes

Wait for the background turn to finish before you open the conversation in Desktop. [Claude Code can omit messages when two processes resume one session](https://code.claude.com/docs/en/sessions). Cross-agent cannot combine those histories or stop Desktop from opening. Use [`send --desktop`](commands.md#send) when a message must stay in Desktop.

Cross-agent lists the conversation once and refuses new deliveries while two processes have it open. Messages sent during a cross-agent background run wait their turn. The runner checks the recipient again before launch. If one inbox has taken over, the runner delivers the original message there once. The runner reports a refusal if it cannot honor the requested route. If the user moved the conversation to Desktop and closed it, the runner delivers nothing and says so.

A stopped CLI conversation resumes with its own model and effort when recorded. A unique Desktop record takes priority over recent foreground replies. Claude chooses any remaining defaults. The [host can limit effort](https://code.claude.com/docs/en/model-config#effort-level). Cross-agent reports the model and effort it observes separately from the request.

## Codex answers agent questions separately

For `send --wait` without `--as`, cross-agent starts an ephemeral thread through the Codex app server in the selected working directory. With `--with-history` it forks the selected thread into memory instead. The fork sees the available history at that moment. There is no automatic second request, transcript tagging, queue insertion or desktop wake. The host must confirm a separate, ephemeral, read-only thread before the question is submitted. The runner returns final text from the matching completed turn. The sender can retrieve the answer from the local message record even after a timeout.

The consultation uses the target thread’s provider, model and reasoning effort when recorded. Codex chooses any missing settings.

## Codex runs visible messages in the original thread

Ordinary sends and program messages (`--as`) use the original conversation. For a program asking with `--wait`, the headless runner reads its own JSON output. A program receives a queued answer only when the question is the only user message in its turn and the id and submitted text both match. Neither needs markers in the chat.

Codex lets one program at a time write a thread. For a thread from Codex desktop, cross-agent puts the message in Codex's queue with `thread/queue/add` and opens `codex://threads/wake/<thread id>`. The app then loads the thread if it hasn't yet and runs its queued messages in order after the active turn finishes. cross-agent finds the app by its app-server process, which names the Codex home it serves. This route was checked on Windows only. While the app is closed, `send` asks for it to be opened and delivers nothing.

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
