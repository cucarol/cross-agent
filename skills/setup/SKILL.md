---
name: setup
description: Inspect this computer's Cross-Agent setup across Codex, Claude Code profiles and Antigravity. Show which agents, models and effort levels are available, or install and update the plugin (本机 Agent 清单、配置 CA、安装或更新 cross-agent).
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The steps below abbreviate that path as `cross-agent`.

## Inspect this computer

Run `cross-agent setup --json`. Show one compact row per host and Claude profile with plugin version, reported models and any action needed. Summarize long menus. Keep profile names separate from login status. Report a missing or unreadable host in its own row. An inspection ends here.

The menu comes from that host now. A menu default describes the catalog. It cannot tell you what is running in an open conversation. Leave model selection for a new task to `cross`. This plugin keeps no second model configuration.

## Install or update

1. Use the requested rows. If the scope is unclear, ask which agents to set up. If `next.action` is `choose-source`, ask which source to use. Leave disabled copies and missing host programs alone.
2. Show the planned commands. If Antigravity is running, ask the person to quit it. Do not close it for them.
3. For each approved row with a change, run `cross-agent setup <host> [--profile <name>] --install --json` with the row's `--from` when given. Use the selected source for `choose-source`.
4. Report `result` and `detail`. Keep failures visible and do not try another installation route.

Only the user can trust Codex hooks. Never approve them, turn a disabled plugin on or edit a host's settings.
