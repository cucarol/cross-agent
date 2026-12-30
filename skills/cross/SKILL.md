---
name: cross
description: Collaborate through Cross-Agent with Claude Code, Codex and Antigravity (Gemini). Find, contact, reopen or start sessions. Check models, quota and who needs input. Use for handoffs, replies, corrections and Mesh groups (本机模型、额度、谁在等我、新开会话、联系其他会话、一起聊).
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The guides below abbreviate that path as `cross-agent`.

A message from one running Claude Code session to another in the same account goes by Claude Code's own SendMessage, and `send` refuses it. Cross-Agent still carries it with `--work` or `--wait`, in a group, or to a stopped session.

Use the return path in the request. A question or Mesh round collects your final answer automatically. When the request asks for `ack --result`, send one with evidence. Neither needs a separate message.

Use `list --folder <project> --json` to find existing sessions in that folder and its subfolders. Add `--all` for older sessions. Use `--include-archived` only to inspect history. A stopped session can be open, archived or unknown. Check the host, title and folder. For untitled Antigravity sessions, check `native.Preview`. Check a parent folder separately if needed. If more than one match is plausible, ask before sending.

Read only the guide for the task at hand.

- [Models and sessions](references/start.md) covers limits and resets, waits for input, returning to a desktop chat, profiles and starting work.
- [One session](references/messages.md) covers handoffs, private questions, replies, queue reminders, corrections, receipts and acknowledgements.
- [Group discussion](references/rooms.md) covers Mesh, switching groups, questions in the selected chats, follow-ups, comparing answers, late replies and pausing. Check the audience before sharing a reply.

Keep the message or round id. A missing answer is not permission to send again.
