# Work with local agents

To contact an existing conversation, [send a message](messages.md). Use the host's own delegation tool for a subagent. A new independent conversation starts with your brief and the host's project context.

## Check who needs input

Run `cross-agent list --needs-you --all --json`. Report the session and the input it needs. Some hosts expose only a subset of prompts. An empty result means Cross-Agent found no confirmed wait. Never approve a request on the user's behalf from this list.

## Check quota

On request, run `cross-agent quota [host] --json`. For multiple Claude profiles, run `cross-agent quota claude-code --profile <name> --json` for each, including `default`.

Give the remaining percentage and local reset time for each relevant window. Name the CLI profile and flag missing or stale figures. If `credential` appears, identify it as the source of the login. The desktop app may use another account. A percentage alone cannot establish that access has stopped.

## Open a conversation without sending

Use `cross-agent list --via gui --folder <folder> --json` to find a desktop conversation. An interface record alone cannot confirm an open window.

1. Check `cross-agent handback <full-session-id> --json`. For a terminal command, add `--via cli` and stop after showing the command. Keep the original project and profile.
2. If the user asked to open the conversation and the check returns `ready`, run `cross-agent handback <full-session-id> --open --json`. This can bring Desktop to the front.
3. Report the result. Never retry, send a prompt or create a substitute to force the window open.

| State | Meaning |
| --- | --- |
| `attached` | Claude Desktop has the conversation open. |
| `requested` | The app received the request. Visibility remains unconfirmed. |
| `manual` | Give the suggested route. |
| `blocked` or `unknown` | Explain the reason. |

## Pick settings for a new conversation

Run `cross-agent models <host> --json`. Check approval conditions first. Use the user's choice for this task, then role requirements, then saved `preferences` for remaining choices.

Use the new session column for an independent conversation, even when another agent starts it. Only a native subagent uses the subagent column.

- A blank cell leaves the choice open. Keep settings that already fit.
- "At least" permits higher effort within the named model family. Never rank different families by effort.
- "Only" allows just the named choices. A model alone leaves effort open.

If the host cannot meet a requirement, ask before changing it. Use `setup` only for preferences the user wants to keep.

Claude calls Extra `--effort xhigh`. Claude's `profiles` list names local configuration folders. It cannot identify the signed-in accounts. Use the same `--profile <name>` for lookup and launch. Omit it to inherit the current profile. Use `default` for the normal profile.

## Start a visible chat

Use the app's own action. If you cannot create the requested chat, explain the available options. Never substitute a background conversation.

- In Codex Desktop, use the create-thread tool only if available and the user explicitly asks for a new sidebar chat.
- To open a project in Claude Desktop on request, run `claude --desktop` in that folder. This opens the project without delivering a prompt or confirming a new conversation.
- In Antigravity, use the app's new-chat action. The agy terminal uses a separate conversation store.

## Start a background task

```text
cross-agent start <host> --folder <folder> --via cli [--model <id>] [--effort <level>] [--id <uuid>] --wait 0 --json -
cross-agent status <messageId> --json
```

Pass one brief on standard input. Include the desired result, scope and verification. For a long wait or an unreliable connection, choose a fresh lowercase UUID before starting. Keep it with the task. The same ID and request retrieve the original receipt for seven days.

Exit 3 can mean work continues. Check `status` with `messageId`. If the start remains uncertain, check the host. Never retry an uncertain start with a new ID.

Use `to` for future messages. Read the first answer and verify the result before reporting success. Distinguish the requested settings from `launch.effective` when the host reports them.
