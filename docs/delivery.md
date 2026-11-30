# How a message reaches each host

Each host lets a message in at a different place, so cross-agent takes a different route into each one. This page explains each route and the reasons behind it.

## Claude Code delivers to a running session's inbox

A running Claude Code session has an inbox. cross-agent writes the message there, the way Claude Code delivers its own messages between sessions. The session shows the message as coming from the sender's name. An idle session starts a turn on it. A busy session reads it between tool calls.

cross-agent sends every message as from a session in bypass mode, so a receiver in bypass mode delivers it instead of holding it for approval. The hold would guard nothing here. Only a process that can read the receiver's key file, which is one of the user's own files, can send at all.

The Claude desktop app stops an idle session's process after a while. A stopped session has no inbox, so cross-agent runs the message as the session's next turn with `claude -p --resume`. The turn runs in the session's folder, with its last permission mode, and under the account whose folder holds the session. This route needs the Claude CLI, logged in to that account. If the CLI is missing or isn't logged in, `send` says so in one line and delivers nothing.

## Codex runs the message as the thread's next turn

If no program has the thread open, cross-agent runs the message as the thread's next turn with `codex exec resume`. Pictures go along as images. The turn uses the thread's own sandbox and approval settings.

Codex lets one program at a time write a thread. If another program holds the thread, Codex refuses the headless run. That program is usually Codex desktop with the thread open. cross-agent then puts the message in Codex's queue with `codex queue`. The program that holds the thread runs the message as the thread's next turn. It runs the message at once if the thread is idle, or after the current turn if the thread is busy. The message shows as a user message that starts with "Message from". A queued message carries pictures as file paths, because `codex queue` takes only text.

cross-agent never takes both routes for one message. A headless run takes whatever is queued for its thread, so the thread would get the message twice.

A queued message can still go unanswered in two cases, and cross-agent runs the message headless in both:

- A `codex exec` run that holds the thread takes the queued message when its turn ends, then exits without answering it.
- The program that held the thread lets go of it before it takes the message. cross-agent takes the message back out of the queue first.

For the first reason, cross-agent's own headless runs into one thread go one at a time, in the order you sent them.

## DeepSeek Harness hands the message to the host

DSH runs each session inside a host process, either DeepSeek Harness Desktop or `dsh web`. Only the host that has a session open can write to it. So the DSH plugin gives every running host an inbox, and cross-agent hands the message to the host.

The host adds the message to the session as a user message that starts with "Message from". An idle session starts a turn on it. A busy session reads it at the next step of its current turn, as a busy Claude Code session reads a message between tool calls. If no host has the session open, a host resumes the session, and the session starts a turn. If several hosts run, the host that has the session open takes the message.

In DSH's default permission mode, a DSH agent's shell runs in a sandbox that blocks the connections that cross-agent uses. A host started with `DSH_PERMISSION_MODE=danger-full-access` runs shells without it. The plugin therefore gives each session the tools `cross_agent_list` and `cross_agent_send`, which run cross-agent from the host, outside the sandbox.

If no DSH host runs, `send` says so. Start DeepSeek Harness and send again.
