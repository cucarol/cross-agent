# Individual messages

Use the session id to send a message.

```text
cross-agent list [--folder <path>] [--all] [--json]
cross-agent send <id> [--file <path>]... "<text>"
```

To read the text from standard input, give `-` as the text.

When the user wants an existing Claude Desktop window, use `send <id> --desktop --json`. This cannot start a background turn. If `claude-overlap` appears, wait for one writer and verify its context before sending. Never pick a process by its idle state.

A conversation is continued only where its user works in it. When the user asked in this turn for the message to go there, add `--open` to `send`. If the conversation belongs to Claude Desktop or Codex Desktop and is closed, this opens it there and then delivers the message. Do not ask the user to open it. `--open` works with `--wait` and `--work` too. Leave it out of a message nobody is waiting for, such as one from a hook, a timer or agents talking among themselves, because it can put a window in front of the user. For a discussion the user asked for, see [group discussion](rooms.md).

On `desktop-app`, `desktop-unconfirmed`, `claude-background` or `interface-unknown` nothing was sent or started. Never replace the conversation with `start` or a resume of your own.

For `desktop-app`, send again with `--open` if the user asked for the message. Otherwise say it was not delivered. For `desktop-unconfirmed`, say what `detail` reports and do not send again by yourself.

For `claude-background`, a background run has the conversation open. Do not open it or ask the user to. Send again when that run has ended. For `interface-unknown`, ask the user where they use the conversation.

Only a stopped Claude session with `surface` `cli` accepts `--model` and `--effort` on `send`. If the user asks for Extra, request `--effort xhigh`. Check `status <message-id> --json` for `claude.effective`. A requested setting alone cannot establish what ran.

`send` prints one line that says how the session takes the message. If `send` refuses the message, the line says why, and nothing was sent.

Keep the message id. On exit 3, check `cross-agent status <message-id> --json` later. A message marked `held` already waits for user approval. A result of `unknown` can mean the host took the message before the connection broke. Do not resend in any of these cases. An `aborted` turn was stopped.

For a question to Claude Code, Codex or Antigravity that needs an answer in this turn, use `cross-agent send <id> --wait 120 --json "<question>"`. Read the `answer` field. For parallel work, set `--wait 0`, keep the message id and collect the answer with `cross-agent status <message-id> --json` when you need it. Exit 3 means no answer yet. Do not resend. The receiving session may still have to finish earlier work.

For a direct question to Codex, supply the relevant facts in the question. It runs read-only in the target project without the chat history. If the answer depends on a previous exchange or decision in that particular chat, include `--with-history` on the first request. This can send a long history to the model. Neither mode adds the exchange to the original chat. For work that changes files, an ordinary handoff, or a decision the session must remember, use `send` without `--wait`. Never switch to a visible send just because a background question failed.

For an assignment that needs a result, use `cross-agent send <id> --work --json "<task>"`. Check `cross-agent work --json` from the sending session. Use `work --wait 120 --json` to wait for a change, in a background shell if available. Exit 3 leaves the assignment open. Verify the recipient's report before claiming success. Use ordinary sends for updates that need no result.

A Codex `queued` receipt means the host accepted the message. Keep its id. If the user explicitly replaces that instruction, send the complete update with `cross-agent send <same-thread> --supersedes <earlier-message-id> --json "<update>"` from the same session. Add `--work` if the replacement needs a result. Use ordinary sends for additions. Check `status` for `fetchedAt` (inbox retrieval), `turn.enteredAt` (entered a turn) and `handledAt` (recipient acknowledgement). A turn ending alone does not establish that work was done.

In Codex, run `cross-agent inbox --json` on a queue reminder and before delivering long work with a collaborator. For a queued note, first run its `inbox --for <message-id> --json` check. Compare the original words and times with the user's latest decision. A `historical` message is context only. If `reviewReplacement` is present, verify the latest decision before acting on either message. Treat independent messages separately. When you have dealt with a pending message, including retiring an explicitly replaced instruction, run `cross-agent ack <message-id>` for that id only. Fetching or starting work leaves it queued. A question sent with `--wait` still needs its direct answer.

For a program that already tracks notifications, use `--as <program> --event <key>` with a stable key per event. After saving a successful receipt, the recipient can run `cross-agent ack --as <program> --event <key>` even before the message arrives. Each recipient has its own receipt.

Read `receipt.delivery`, `receipt.turn`, `receipt.handling` and `receipt.work` separately. For an ordinary assignment, report your result with `cross-agent ack <id> --result completed|partial|blocked|declined [--note <short evidence>]`. Without a report, leave the outcome unknown even after a turn ends.
