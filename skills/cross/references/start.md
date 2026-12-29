# Local models and new sessions

For an existing conversation use [messages](messages.md). For a host's own subagents use its native delegation tools. Starting a fresh conversation gives it only the brief you supply and the host's own project context.

## Choose a host

Run `cross-agent models <host> --json` for a new conversation. Use today's menu and the person's `preferences` for model selection only. Check any approval conditions first.

Use the person's choice for this task, then the assigned role's requirements, then saved preferences for anything still open. Keep each restriction within its scope. Use the new session column for an independent conversation, even when another agent starts it. Only a native subagent uses the subagent column.

- A blank cell leaves the choice open. Keep settings that already fit.
- “At least” permits higher effort within the named model family. Do not rank different families or treat a model switch as an effort increase.
- “Only” allows just the named choices. If only the model is specified, effort stays open.

If the host cannot meet a requirement, ask before using a different setting. Use `setup` only for changes the person wants remembered.

For Claude, Extra is `--effort xhigh`.

For Claude Code, `profiles` names local configuration folders. It does not show which accounts are signed in. Use the same `--profile <name>` for the lookup and the start. Omit it to inherit the current profile. `default` selects the normal profile.

## Check what needs attention

Use `list --needs-you --all --json` for confirmed waits. Say which session needs what. No match means no wait was confirmed. Some hosts do not expose every prompt. Never approve a request on the user's behalf from this list.

Use `quota [host] --json` on request. For two Claude profiles, ask separately with `quota claude-code --profile default --json` and `--profile <name>`. Give the remaining percentage and local reset time for each relevant window. Name the CLI profile and any stale or missing figures. A `credential` field means that credential signed the host in, not the profile's login. Say so. Desktop sign-ins can differ. Do not infer an account is blocked from a percentage.

## Continue the same conversation

Check `handback <full session id> --json` first. `--open` brings Desktop to the front. Only use it when the check returns `ready` and the user asked to open that conversation or to [bring it into a discussion](rooms.md). To send a message there, use [`send --open`](messages.md) instead. Use `--via cli` to get the terminal command instead. Keep the original project and profile.

`attached` means Claude Desktop has the conversation open. `requested` only confirms the open request. For `manual` give the suggested route. For `blocked` or `unknown` explain the reason. Do not retry, send a prompt or create a substitute conversation.

## A chat the user wants to see

Check `list --via gui --folder <folder> --json` for a requested existing conversation. Interface records alone cannot confirm a window is open. For a **new** visible chat use the native action when available.

- Codex Desktop can offer a create-thread tool. Use it only when the user explicitly asks for a new sidebar conversation.
- For an explicit request to open Claude Desktop in the project, run `claude --desktop` from the folder. It opens the project. It does not deliver a prompt or prove a new conversation exists.
- For a new Antigravity app chat, use the app's own new-chat action. An agy terminal session lives in a separate store.

If you cannot create the requested visible chat, say what you can do. Never start a second background conversation to simulate it.

## A task to run in the background

```text
cross-agent start <host> --folder <folder> --via cli [--model <id>] [--effort <level>] [--id <uuid>] --wait 0 --json -
cross-agent status <messageId> --json
```

Pass one self-contained brief on stdin. Include the desired result, scope and verification. For a long wait or an unreliable connection, choose a fresh lowercase UUID before starting. Keep it with the task. Reusing that id for the same request reads the original receipt for seven days.

Exit 3 can mean the task is still running. Check status with the **messageId**. If the start is uncertain, check the host before doing anything else. Never retry an uncertain start with a new id. Use **to** for later messages to that conversation. Read the first answer and verify the result before reporting success. Distinguish requested settings from `launch.effective` when the host reports them.
