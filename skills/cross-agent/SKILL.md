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

`send` prints one line that says how the session takes the message. If `send` refuses the message, the line says why, and nothing was sent.

Two results are not failures. Exit code 3 means that a runner runs the message when the session starts or when an earlier message ends. Exit code 1 with a line that says the session holds the message means that the message waits there for the user's approval. In both cases the message is on its way. Don't send it again, because a second send delivers it twice.

A reply arrives as a new message in this session. Some hosts deliver it only after your current turn ends. So after you send a message that needs an answer, end your turn. Don't wait, sleep, or poll for the reply.
