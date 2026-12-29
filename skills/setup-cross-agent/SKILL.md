---
name: setup-cross-agent
description: Install or update the cross-agent plugin in this computer's Claude Code profiles, Codex and Antigravity, or choose the default model and effort for conversations cross-agent starts (给其他 agent 装上或更新 cross-agent、设置默认模型). Not for picking a model for one task.
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The steps below abbreviate that path as `cross-agent`.

Do both parts, or only the one the user asked for. Ask with the host's question tool when it has one. If a list is too long for the tool, print the list and let the user type a choice.

## Install the plugin

1. Run `cross-agent setup --json`. Show one row for each host and Claude profile, with its version, its source and what `next` offers. `not-installed` means that the host's command line is missing. Leave installing it to the user.
2. Ask which rows to install or update. Show the `commands` of those rows. If `next.action` is `choose-source`, ask which source too.
3. For Antigravity, ask the user to quit the app. Do not close it yourself.
4. Run `cross-agent setup <host> [--profile <name>] --install --json` once for each row the user agreed to. Add `--from` with the `next.from` you showed, or with the source the user chose.
5. Pass on `result` and `detail`. If a command failed, show the host's message and stop. Do not try another way to install.

Only the user can trust the Codex hooks. Never approve them, turn a plugin back on or edit a host's settings.

## Choose the defaults

1. Run `cross-agent defaults --json` and `cross-agent models --json`. If the user has several Claude profiles, also run `cross-agent models claude-code --profile <name> --json` for each one they start work in. One saved choice covers every profile, so say when a profile does not list a model.
2. For each installed host, ask for a model. Offer the host's own settings first, then the current choice, then the listed ids. Claude's `default` row means the host's own settings, so leave it out.
3. Ask for an effort from the `efforts` of that model. If the host states none, do not offer any.
4. Show the old and new choice for every host. Ask the user to confirm them.
5. Save each host that changed with `cross-agent defaults <host> [--model <id>] [--effort <level>]`. A setting you omit stays with the host. Use `cross-agent defaults <host> --clear` for the host's own settings.

Offer only ids that the host listed or the user gave. If the command refuses an id because the host does not list it, say so. Add `--unlisted` only if the user gave that exact id and still wants it.

End with the saved table. New conversations that cross-agent starts use it. A model named for one start wins. Existing conversations keep their settings.
