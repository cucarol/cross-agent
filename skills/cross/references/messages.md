# Send one message

Use the [routing rule](../SKILL.md) to choose the tool. For an existing conversation, keep its ID, model and effort.

```text
cross-agent send <id> --json "<message>"
```

Use `-` for text from standard input. Share a path when the recipient can open the original. Add `--file <path>` only for a temporary copy that stays unchanged.

Send directly even when `list` shows `deliveryHint: "open"`. If the user requires an already running Claude Desktop inbox, add `--desktop`.

If the Antigravity app is closed, its plugin can queue a message until the conversation's next turn. Report it as queued.

## Choose the reply you need

| Goal | Command |
| --- | --- |
| Leave a message in the conversation | `cross-agent send <id> --json "<message>"` |
| Ask one question | `cross-agent send <id> --wait 120 --json "<question>"` |
| Request work and a report | `cross-agent send <id> --work --json "<task>"` |

**For Codex, an agent's `--wait` question runs privately in a temporary read-only session.** Supply the relevant facts. If the answer depends on the original chat, add `--with-history` on the first request. This can include a long history. Neither mode writes to that chat. For a decision the session should remember, use an ordinary message. Never switch to a visible message to recover a failed private question.

For a question, read `answer`. To work in parallel, use `--wait 0` and collect the answer later. For an assignment, run `cross-agent work --json` in the sending session. Use `work --wait 120 --json` to wait for a change. Verify the report before claiming success.

## Check the receipt

Keep the message ID. Run `cross-agent status <message-id> --json` to check the same message.

| Result | Next step |
| --- | --- |
| Exit 3 or `queued` | Check the same ID later. The recipient may still have earlier work. |
| `held` | Wait for the recipient's approval. |
| `unknown` | Check the receipt again. The host may already have the message. |
| `aborted` | Report that the turn stopped. |
| `desktop-unconfirmed` | Report that the app did not confirm readiness. Include `error` or `detail` when available. |
| `claude-overlap` or `claude-background` | Wait for a single writer in the original interface. Never choose by idle state. |
| `interface-unknown` | Ask where the user normally opens that conversation. |

On failure, report the reason. Do not resend automatically, resume the conversation yourself or start a substitute.

Read `receipt.delivery`, `receipt.turn`, `receipt.handling` and `receipt.work` separately. A turn can end without an acknowledgement or a work report. For Claude, report only the model and effort in `claude.effective`. Leave missing values unknown.

## Correct a queued Codex instruction

Only replace an instruction when the user explicitly changes it. From the original sending session, send the complete replacement to the same thread.

```text
cross-agent send <same-thread> --supersedes <earlier-message-id> --json "<update>"
```

Add `--work` if the replacement needs a report. Send additions separately. In `status`, check `fetchedAt` for inbox retrieval, `turn.enteredAt` for entry into a turn and `handledAt` for acknowledgement.

## Handle incoming work

In Codex, run `cross-agent inbox --json` on a queue reminder and before delivering long work with a collaborator.

1. For a queued note, run `cross-agent inbox --for <message-id> --json` before acting. Compare the words and times with the user's latest instruction.
2. Treat `historical` as context only. If `reviewReplacement` appears, verify which instruction applies. Keep independent requests separate.
3. Acknowledge an ordinary note only after handling it or confirming that the user replaced it. Run `cross-agent ack <message-id>` for that ID alone. A direct question still needs its answer.

For a work request, send one report with the result and short evidence.

```text
cross-agent ack <message-id> --result completed|partial|blocked|declined --note "<evidence>"
```

## Track a program notification

For a program that tracks events, add `--as <program> --event <key>`. Keep one stable key per event. Each recipient has a separate receipt. After recording success, the recipient can run `cross-agent ack --as <program> --event <key>` even before the notification arrives.
