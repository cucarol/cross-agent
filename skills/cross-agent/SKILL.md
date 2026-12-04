---
name: cross-agent
description: Sends a message, with files if needed, into one other Agent session on this machine (Claude Code, Codex, DeepSeek Harness or Antigravity), where it lands in that session's conversation and wakes it. Use when work, a question or an answer has to reach a specific other session, or when a message says to reply with cross-agent.
---

`cross-agent` stands for the CLI bundled with this Skill:

```text
node "<this Skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>
```

List the sessions, then send to one by its id:

```text
cross-agent list [--folder <path>]
cross-agent send <id> [--file <path>]... "<text>"
```

`-` as the text reads it from stdin. The output of `send` says how the session takes the message: it starts a turn on it, reads it during or after its current turn, or gets it from the program that has it open. A session missing from the list cannot be reached right now. `send` exits with code 3 when the message is accepted but the session is still starting: it will run the message, so don't send it again.

A reply arrives as a new message in this session, and some hosts hand it over only once the current turn ends. So after sending a message that needs an answer, end the turn instead of waiting, sleeping or polling for the reply.
