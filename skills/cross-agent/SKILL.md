---
name: cross-agent
description: Sends a message, with files if needed, into another agent session on this computer, in Claude Code, Codex, DeepSeek Harness, or Antigravity. Ordinary messages appear in the receiving session. Codex answers direct agent questions separately. Use it whenever work, a question, or an answer has to reach a specific other session. For example, use it when the user says to tell, ask, or hand something to "the Codex session" or "the other Claude", even if they don't name cross-agent. Also use it when a message says to reply with cross-agent.
---

In this skill, `cross-agent` is the command-line tool bundled with the skill. Run it as:

```text
node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>
```

To continue work in an existing session, start with `list --folder <project> --json`. This includes subfolders. Add `--all` for older sessions. Check the host, title and folder before sending. For an untitled Antigravity session, `native.Preview` may identify the earlier task. A session started in a parent folder needs a separate lookup there.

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

When the user asks several agents to discuss a topic, host one round here. Send the shared question and any material the user chose to the requested sessions in parallel with `--wait`. Keep each message id with its speaker and topic. Give your own view, attribute the replies and point out disagreements. A discussion alone does not authorize edits. If the user stops or changes the topic, stop collecting the old round. A late answer belongs to its original question. Do not start another round unless asked.

If the incoming message says cross-agent returns your answer directly, follow its reply instructions in your final text and do not send a second message.

With ordinary `send`, a reply arrives as a new message. In a busy Codex thread, `cross-agent inbox --json` lists its queued ordinary messages. If you finish handling one in this turn, run `cross-agent ack <messageId>` for that message only. Reading it or starting the work leaves it queued. A question sent with `--wait` still needs its direct answer.

For a program that already tracks notifications, use `--as <program> --event <key>` with a stable key per event. After saving a successful receipt, the recipient can run `cross-agent ack --as <program> --event <key>` even before the message arrives. Each recipient has its own receipt.
