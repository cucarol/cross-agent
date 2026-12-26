---
name: cross-agent
description: Reach existing Claude Code, Codex and Antigravity (Gemini) sessions on this computer. Use for a handoff, a question or reply to another session, Mesh recipient changes, or group discussions (一起聊、群聊、拉上 Claude 和 Gemini、问问大家). Also use when the user continues, corrects, pauses or asks about a previous group discussion or a late reply, even without naming cross-agent.
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The guides below abbreviate that path as `cross-agent`.

If an incoming message requests one public answer or says cross-agent returns your answer, follow its reply instructions in your final text. Do not forward it or start a round.

Use `list --folder <project> --json` to find existing sessions in that folder and its subfolders. Add `--all` for older sessions. Use `--include-archived` only to inspect history. A stopped session can be open, archived or unknown. Check the host, title and folder. For untitled Antigravity sessions, check `native.Preview`. Check a parent folder separately if needed. If more than one match is plausible, ask before sending.

Read only the guide for the task at hand.

- [One session](references/messages.md) covers handoffs, private questions, replies, queue reminders, corrections, receipts and acknowledgements.
- [Group discussion](references/rooms.md) covers Mesh, switching groups, questions in the selected chats, follow-ups, comparing answers, late replies and pausing. Check the audience before sharing a reply.

Keep the message or round id. A missing answer is not permission to send again.
