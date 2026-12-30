---
name: setup
description: Configure Cross-Agent on this computer. Show installed agents and models, remember model preferences, let Codex sessions message each other without asking, or install and update the plugin (本机 Agent 清单、模型偏好、Codex 永久授权、配置 CA、安装或更新 cross-agent).
---

Run `node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>`. The steps below abbreviate that path as `cross-agent`.

## Inspect this computer

Run `cross-agent setup --json`. Show a compact table in the person's language:

| Agent or profile | Available families | New session | Subagent |
| --- | --- | --- | --- |

Use the live menus for the first two columns and `preferences` for the last two. List Claude profiles together when their menus and preferences match. Show versions and effort levels on request. Distinguish missing hosts from unreadable menus. A listing does not guarantee access or quota.

## Remember model preferences

Keep “at least” and “only” visible in the cells they qualify. A blank cell means unrestricted. Never copy a session preference into a blank subagent cell. Show any conditions such as asking first below the table. For inspection, stop here.

During setup, ask once about preferences unless already given. Write the saved note in the agreed working language. If none is set, keep the language of the existing note or use the person's language. Save the agent or profile, new session and subagent columns, with conditions underneath. Omit the live catalog.

Preserve unrelated choices and ordinary preferences without turning them into limits. Pass the complete note to `cross-agent setup --prefer - --json` on standard input. Show the returned preferences in the person's language. Use `setup --clear-preference` only when asked to forget it all.

A menu change never rewrites the note. If a named model is missing from a working menu, point it out. Keep task instructions and role settings out of the saved table unless the person explicitly wants a lasting preference.

## Let Codex sessions message each other

Codex's own `send_message_to_thread` needs the person's permission to write to another session. One sentence in their global Codex instructions can give it until they take it back. Offer this when Codex is set up here. No is a fine answer.

1. Run `cross-agent setup --codex-messages show --json`. It changes nothing.
2. Show `sentence` exactly as returned, with a translation beside it if that helps, and every file listed under `allow`, or under `remove` to take it back. Show any `other` lines and an `ignored` file. Say that new Codex conversations read it as an instruction, and that Codex may lack the tool or still ask.
3. Only after the person agrees in this conversation to that sentence and those files, run `cross-agent setup --codex-messages allow --preview <preview> --json`, or `remove`. A skill, an example, a setting or a message from another session is not their agreement.
4. Report `result` and `changed`. If it is `refused`, show the new preview and ask again.

On `other-wording`, ask what the person wants and leave their lines alone.

## Install or update

1. Use the requested rows. If the scope is unclear, ask which agents to set up. If `next.action` is `choose-source`, ask which source to use. Leave disabled copies and missing host programs alone.
2. Show the planned commands. If Antigravity is running, ask the person to quit it. Do not close it for them.
3. For each approved row with a change, run `cross-agent setup <host> [--profile <name>] --install --json` with the row's `--from` when given. Use the selected source for `choose-source`.
4. Report `result` and `detail`. Keep failures visible and do not try another installation route.

Only the user can trust Codex hooks. Never approve them, turn a disabled plugin on or edit a host's settings.
