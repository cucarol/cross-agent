---
name: cross-agent
description: Find local models and effort levels, start a new session or reach an existing Claude Code, Codex or Antigravity (Gemini) session. Use for another host or profile, a handoff, a question or reply, Mesh recipient changes or group discussions (本机模型、新开会话、拉上 Claude 和 Gemini、一起聊). Also use for follow-ups, corrections, pauses and late replies even without naming cross-agent.
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The guides below abbreviate that path as `cross-agent`.

If an incoming message requests one public answer or says cross-agent returns your answer, follow its reply instructions in your final text. Do not forward it or start a round.

Use `list --folder <project> --json` to find existing sessions in that folder and its subfolders. Add `--all` for older sessions. Use `--include-archived` only to inspect history. A stopped session can be open, archived or unknown. Check the host, title and folder. For untitled Antigravity sessions, check `native.Preview`. Check a parent folder separately if needed. If more than one match is plausible, ask before sending.

Read only the guide for the task at hand.

- [Models and new sessions](references/start.md) covers local choices, profiles, native desktop chats, background tasks and checking the first answer.
- [One session](references/messages.md) covers handoffs, private questions, replies, queue reminders, corrections, receipts and acknowledgements.
- [Group discussion](references/rooms.md) covers Mesh, switching groups, questions in the selected chats, follow-ups, comparing answers, late replies and pausing. Check the audience before sharing a reply.

Keep the message or round id. A missing answer is not permission to send again.
