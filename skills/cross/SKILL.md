---
name: cross
description: Find, contact or start sessions across Claude Code, Codex and Antigravity (Gemini). Check local models, quota and requests for input. Use for handoffs, replies, corrections and Mesh discussions (本机模型、额度、谁在等我、新开会话、联系其他会话、一起聊).
---

# Contact another session

Use the host's own tool for an ordinary message when it can reach the other session directly.

| Host | Tool | Recipient |
| --- | --- | --- |
| Claude Code | `SendMessage` | Name from `ListAgents`. Include the `[ref]` for a shared name. |
| Codex | `send_message_to_thread` | Thread ID |
| Antigravity CLI | `send_message` | Conversation ID |

Use Cross-Agent when the native tool is missing or cannot reach the recipient. This includes sleeping sessions and conversations in another host or account. Also use Cross-Agent for groups, work reports, direct answers, corrections, and file copies.

**Send once.** Cross-Agent can reopen a sleeping conversation in Claude Desktop or Codex Desktop. This can bring the app to the front.

Follow the native tool's permission rules. If you lack permission, ask the user. Never switch routes to bypass a refusal or repeat a message with an uncertain outcome.

## Find the recipient

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The guides call this command `cross-agent`.

1. Run `cross-agent list --folder <project> --json`. This includes subfolders. Check the parent separately if needed. Add `--all` for older sessions.
2. Match the host, title and folder. For an untitled Antigravity conversation, check `native.Preview`. If several sessions fit, ask which one to use.
3. Use `--include-archived` only for history. A stopped process tells you nothing about archive status.

## Choose a guide

- [One session](references/messages.md) covers messages, questions, assignments, corrections and receipts.
- [Group discussion](references/rooms.md) covers Mesh, audiences, follow-ups and late replies.
- [Models and sessions](references/start.md) covers quota, requests for input, opening a chat without sending, and starting a new one.

When you receive a request, use its return path. A direct question or a Mesh round collects your final answer. For an assignment, use `ack --result` with evidence. Neither needs a separate message.
