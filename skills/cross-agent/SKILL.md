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

For a question to Claude Code, Codex or Antigravity that needs an answer in this turn, use `cross-agent send <id> --wait 120 --json "<question>"`. Read the `answer` field. For parallel work, set `--wait 0`, keep the message id and collect the answer with `cross-agent status <message-id> --json` when you need it. Exit 3 means no answer yet. Do not resend. The receiving session may still have to finish earlier work.

When the user asks several agents to discuss a topic, host one round here. Send the shared question and any material the user chose to the requested sessions in parallel with `--wait`. Keep each message id with its speaker and topic. Give your own view, attribute the replies and point out disagreements. A discussion alone does not authorize edits. If the user stops or changes the topic, stop collecting the old round. A late answer belongs to its original question. Do not start another round unless asked.

If the incoming message says cross-agent returns your answer directly, follow its reply instructions in your final text and do not send a second message.

With ordinary `send`, a reply arrives as a new message. In a busy Codex thread, `cross-agent inbox --json` lists its queued ordinary messages. If you finish handling one in this turn, run `cross-agent ack <messageId>` for that message only. Reading it or starting the work leaves it queued. A question sent with `--wait` still needs its direct answer.
