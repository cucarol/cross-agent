---
name: cross-agent
description: Connect existing desktop and terminal sessions on this computer. Use for a handoff, question or reply to another Claude Code, Codex, DeepSeek Harness or Antigravity session, even when the user does not name cross-agent. Use rooms when the user wants to talk with several sessions together, ask once in their original chats, or continue a group discussion from a different window (一起聊、群聊、接着上次大家说的). Private Codex consultations stay separate.
---

In this skill, `cross-agent` is the command-line tool bundled with the skill. Run it as:

```text
node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>
```

To continue work in an existing session, start with `list --folder <project> --json`. This includes subfolders. Add `--all` for older sessions. Check the host, title and folder before sending. For an untitled Antigravity session, `native.Preview` may identify the earlier task. A session started in a parent folder needs a separate lookup there.

If a message asks for one public answer in a shared discussion or says cross-agent returns the answer directly, follow its reply instructions in your final text. Do not forward it or send another message.

## Shared discussion

Use a room when the user wants to talk with the selected sessions together in their original conversations. For private research or parallel work use individual sends below. Check which sessions the user means before inviting anyone. A room includes this session automatically.

```text
cross-agent room start --to <id> --to <id> --own "<my public view>" --wait 30 --json "<user's words>"
cross-agent room list --json
cross-agent room read <room-id> [--round <number>] [--wait 30] --json
cross-agent room ask <room-id> [--to <member-id>] --wait 30 --json "<follow-up>"
```

For a continuation, find the room by its topic and members with `room list` and read it before replying. If the user just wants to know what was said, reading is enough. On a new question, `room ask` invites all the other members unless you name speakers with `--to`. Everyone in the room can read the exchange. Use a separate send for a private aside.

Keep the user's words intact. Use `-` and stdin for multiline text. Only include files the user chose with `--file`. On start or ask, use `--own` for your own brief public contribution when taking part. The others get the question independently. Keep private chat history out of both fields.

Keep the room id and round number. Attribute each reply and surface disagreements. Read pending replies with `room read` for that round, including after exit 1 or 3. Do not resend. Stop collecting when the user moves on. Only the user starts a new round. Discussion alone does not authorize edits.

## Individual messages

Send to one session by its id:

```text
cross-agent list [--folder <path>] [--all] [--json]
cross-agent send <id> [--file <path>]... "<text>"
```

To read the text from standard input, give `-` as the text.

`send` prints one line that says how the session takes the message. If `send` refuses the message, the line says why, and nothing was sent.

Keep the message id. On exit 3, check `cross-agent status <message-id> --json` later. A message marked `held` already waits for user approval. A result of `unknown` can mean the host took the message before the connection broke. Do not resend in any of these cases. An `aborted` turn was stopped.

For a question to Claude Code, Codex or Antigravity that needs an answer in this turn, use `cross-agent send <id> --wait 120 --json "<question>"`. Read the `answer` field. For parallel work, set `--wait 0`, keep the message id and collect the answer with `cross-agent status <message-id> --json` when you need it. Exit 3 means no answer yet. Do not resend. The receiving session may still have to finish earlier work.

For a direct question to Codex, supply the relevant facts in the question. It runs read-only in the target project without the chat history. If the answer depends on a previous exchange or decision in that particular chat, include `--with-history` on the first request. This can send a long history to the model. Neither mode adds the exchange to the original chat. For work that changes files, an ordinary handoff, or a decision the session must remember, use `send` without `--wait`. Never switch to a visible send just because a background question failed.

A Codex `queued` receipt means the host accepted the message. Keep its id. If the user explicitly replaces that instruction, send the complete update with `cross-agent send <same-thread> --supersedes <earlier-message-id> --json "<update>"` from the same session. Use ordinary sends for additions. Check `status` for `fetchedAt` (inbox retrieval), `turn.enteredAt` (entered a turn) and `handledAt` (recipient acknowledgement). A turn ending alone does not establish that work was done.

In Codex, run `cross-agent inbox --json` on a queue reminder and before delivering long work with a collaborator. For a queued note, first run its `inbox --for <message-id> --json` check. Compare the original words and times with the user's latest decision. A `historical` message is context only. If `reviewReplacement` is present, verify the latest decision before acting on either message. Treat independent messages separately. When you have dealt with a pending message, including retiring an explicitly replaced instruction, run `cross-agent ack <message-id>` for that id only. Fetching or starting work leaves it queued. A question sent with `--wait` still needs its direct answer.

For a program that already tracks notifications, use `--as <program> --event <key>` with a stable key per event. After saving a successful receipt, the recipient can run `cross-agent ack --as <program> --event <key>` even before the message arrives. Each recipient has its own receipt.
