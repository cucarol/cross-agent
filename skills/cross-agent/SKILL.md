---
name: cross-agent
description: Sends a message, with files if needed, into another agent session on this computer, in Claude Code, Codex, DeepSeek Harness, or Antigravity. The message appears in that session's conversation and names this session as the sender. Use it whenever work, a question, or an answer has to reach a specific other session. For example, use it when the user says to tell, ask, or hand something to "the Codex session" or "the other Claude", even if they don't name cross-agent. Also use it when a message says to reply with cross-agent.
---

In this skill, `cross-agent` is the command-line tool bundled with the skill. Run it as:

```text
node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>
```

List the sessions, then send to one session by its id:

```text
cross-agent list [--folder <path>]
cross-agent send <id> [--file <path>]... "<text>"
```

To read the text from standard input, give `-` as the text.

`send` prints one line that says how the session takes the message. The session starts a turn on it, reads it during or after its current turn, or gets it from the program that has the session open. If `send` refuses the message, the line says why, and nothing was sent.

Exit code 3 means that the session is still starting. The message is accepted and will run, so don't send it again.

A reply arrives as a new message in this session. Some hosts deliver it only after your current turn ends. So after you send a message that needs an answer, end your turn. Don't wait, sleep, or poll for the reply.
