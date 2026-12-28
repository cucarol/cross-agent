# Local models and new sessions

For an existing conversation use [messages](messages.md). For a host's own subagents use its native delegation tools. Starting a fresh conversation gives it only the brief you supply and the host's own project context.

## Choose a host

Run `cross-agent models [codex|claude-code|agy] --json` when choosing a model or checking this machine. Use the model the user requested. Otherwise pick a listed id and an effort appropriate to the task, or leave the choice to the host. A host menu is evidence of what it lists, not access, remaining quota or the model that actually ran. If a requested model fails, report it before substituting another.

For Claude Code, `profiles` names local configuration folders. It does not show which accounts are signed in. Use the same `--profile <name>` for the lookup and the start. Omit it to inherit the current profile. `default` selects the normal profile.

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
