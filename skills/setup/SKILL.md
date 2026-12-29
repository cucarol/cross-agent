---
name: setup
description: Configure Cross-Agent on this computer. Show installed agents and models, ask for model preferences, remember or clear them per host and Claude profile, or install and update the plugin (本机 Agent 清单、模型偏好、配置 CA、安装或更新 cross-agent).
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The steps below abbreviate that path as `cross-agent`.

## Inspect this computer

Run `cross-agent setup --json`. Show one compact row per host and Claude profile with plugin version, current preference, available models and any action needed. Summarize long menus. A profile name alone says nothing about login status. Stop here if the person only wanted to look.

## Remember model preferences

On first setup, show the available choices and ask once which models the person prefers for new tasks. One sentence can cover all agents. They may leave any blank and omit effort. Use choices they already gave. A catalog default or another chat's current model gives no evidence of a preference.

On later runs show the saved choices first and change only the rows named. Flag `preferenceState: unlisted` for a model or effort missing from today's menu. `unknown` means the menu was unavailable. Keep the saved choice in both cases until the person changes it.

- Save a choice with `cross-agent setup <host> [--profile <name>] --prefer <model-id> [--effort <level>] --json`. Use an id from the menu. Each save replaces that one preference.
- To forget a choice use `cross-agent setup <host> [--profile <name>] --clear-preference --json`.
- Name the exact profile for Claude Code, including `default`. Keep unmentioned rows unchanged.

Show what was saved. These are suggestions for `cross` when choosing a new task's model. They never change a chat or the host's settings.

## Install or update

1. Use the requested rows. If the scope is unclear, ask which agents to set up. If `next.action` is `choose-source`, ask which source to use. Leave disabled copies and missing host programs alone.
2. Show the planned commands. If Antigravity is running, ask the person to quit it. Do not close it for them.
3. For each approved row with a change, run `cross-agent setup <host> [--profile <name>] --install --json` with the row's `--from` when given. Use the selected source for `choose-source`.
4. Report `result` and `detail`. Keep failures visible and do not try another installation route.

Only the user can trust Codex hooks. Never approve them, turn a disabled plugin on or edit a host's settings.
