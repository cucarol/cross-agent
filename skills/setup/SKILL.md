---
name: setup
description: Configure Cross-Agent on this computer. Show installed agents and models, remember the person's own words about preferred models, or install and update the plugin (本机 Agent 清单、模型偏好、配置 CA、安装或更新 cross-agent).
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The steps below abbreviate that path as `cross-agent`.

## Inspect this computer

Run `cross-agent setup --json`. Summarize the models each agent offers on this computer. Group identical menus and name the Claude profiles. A listed model does not guarantee access or quota. Keep missing hosts and unreadable menus distinct.

## Remember model preferences

Show the current `preferences` if present. Stop for an inspection. During setup, ask once what the person likes to use, unless they already told you. They can name several models, distinguish profiles, leave effort open or skip preferences.

Keep their words in the original language. Save only what they want remembered about choosing models. Preserve unrelated preferences when editing. Give the complete note to `cross-agent setup --prefer - --json` on standard input, then show the saved text. Use `setup --clear-preference` only when asked to forget it all.

A menu change never rewrites the note. If a named model is missing from a working menu, point it out. A one-time request applies to that task alone.

## Install or update

1. Use the requested rows. If the scope is unclear, ask which agents to set up. If `next.action` is `choose-source`, ask which source to use. Leave disabled copies and missing host programs alone.
2. Show the planned commands. If Antigravity is running, ask the person to quit it. Do not close it for them.
3. For each approved row with a change, run `cross-agent setup <host> [--profile <name>] --install --json` with the row's `--from` when given. Use the selected source for `choose-source`.
4. Report `result` and `detail`. Keep failures visible and do not try another installation route.

Only the user can trust Codex hooks. Never approve them, turn a disabled plugin on or edit a host's settings.
