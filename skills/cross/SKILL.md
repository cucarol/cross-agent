---
name: cross
description: Collaborate through Cross-Agent with Claude Code, Codex and Antigravity (Gemini). Find, contact, reopen or start sessions. Check models, quota and who needs input. Use for handoffs, replies, corrections and Mesh groups (本机模型、额度、谁在等我、新开会话、联系其他会话、一起聊).
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The guides below abbreviate that path as `cross-agent`.

An ordinary text message to another open session of your own host goes by the host's own tool, if you have it and it reaches that session:

| Your host | Tool | Recipient |
| --- | --- | --- |
| Claude Code | `SendMessage` | the session's name in `ListAgents`, with the `[ref]` if two share it |
| Codex | `send_message_to_thread` | the thread id |
| Antigravity CLI | `send_message` | the conversation id |

Follow that tool's own description. Cross-Agent's `list` shows the ids. If the tool needs a permission you lack, ask the person once for what you need, and do not send by Cross-Agent instead. Do not send a message again another way after it was held or refused, or when its outcome is unclear.

Use Cross-Agent for everything else: another host or account, a session that is closed or that the tool cannot find, a group, a correction with `--supersedes`, `--work`, `--wait` and `--file`.

Give a file by its path in the text, so that the other session reads the original. Use `--file` only when you mean to hand over a temporary copy that stays the same while the original changes.

Use the return path in the request. A question or Mesh round collects your final answer automatically. When the request asks for `ack --result`, send one with evidence. Neither needs a separate message.

Use `list --folder <project> --json` to find existing sessions in that folder and its subfolders. Add `--all` for older sessions. Use `--include-archived` only to inspect history. A stopped session can be open, archived or unknown. Check the host, title and folder. For untitled Antigravity sessions, check `native.Preview`. Check a parent folder separately if needed. If more than one match is plausible, ask before sending.

Read only the guide for the task at hand.

- [Models and sessions](references/start.md) covers limits and resets, waits for input, returning to a desktop chat, profiles and starting work.
- [One session](references/messages.md) covers handoffs, private questions, replies, queue reminders, corrections, receipts and acknowledgements.
- [Group discussion](references/rooms.md) covers Mesh, switching groups, questions in the selected chats, follow-ups, comparing answers, late replies and pausing. Check the audience before sharing a reply.

Keep the message or round id. A missing answer is not permission to send again.
