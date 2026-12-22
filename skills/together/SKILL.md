---
name: together
description: Talk with several existing Claude Code, Codex and Antigravity (Gemini) sessions as one group, each answering in its own original chat. Use when the user wants to discuss something together or bring other sessions in (一起聊、群聊、拉上 Claude 和 Gemini、问问大家), says something meant for a group this chat already talks with, corrects or pauses such a discussion, or asks what the others said (接着上次大家说的).
---

In this skill, `cross-agent` is the command-line tool bundled with the plugin. Run it as:

```text
node "<this skill's directory>/../../bin/cross-agent.mjs" <command> <arguments>
```

A room is a shared discussion between this session and the sessions the user picked. Every member can read all of it. For a handoff or a private question to one session, use the `cross-agent` skill.

## Start

Find the sessions with `list --folder <project> --json`. If it is unclear which ones the user means, ask before inviting anyone.

```text
cross-agent room start --to <id> --to <id> --follow --own "<your own view>" --wait 30 --json "<the user's words>"
```

`--follow` makes this the room the user is talking with in this chat. Leave it out for a single question. To continue an earlier room, find it with `room list --json`, then run `room follow <room-id>`.

## Keep talking

While this chat follows a room, the user does not need to name it again. Send a message that is clearly meant for the group:

```text
cross-agent room ask <room-id> --following [--to <member-id>] --own "<your own view>" --wait 30 --json "<the user's words>"
```

Answer everything else only here: an aside, a new topic, something private, or a message you are unsure about. When unsure, say that it stayed in this chat. A message in a room cannot be taken back.

If a message mixes an aside with something for the group, send only the sentences meant for the group, word for word, and answer the rest here.

If you no longer know which room this chat follows, run `room current --json`. When the user wants to stop or talk privately, run `room pause`, and resume with `room follow <room-id>` only when they ask. If a command is refused with `room-not-followed` or `room-not-found`, nothing was sent. Ask the user. Leave out `--following` only when the user names a room for a single message.

- Pass the words you send unchanged. Use `-` and stdin for several lines. Attach only files the user chose, with `--file`.
- Put your own short view in `--own`. The others answer without seeing it first. Keep private chat history out of both.
- `--to` picks who answers. Everyone can still read the exchange.
- Only the user starts a round. A discussion alone does not authorize edits.

## Correct

When the user changes something they told the group, name the round that held the old words and give the complete new wording. An addition or a new question is not a correction.

```text
cross-agent room ask <room-id> --following --supersedes <round> --json "<new words>"
cross-agent room note <room-id> --following --supersedes <round> --json "<new words>"
```

`ask` gets new answers. `note` records the words without waking anyone, and the others see them with the next question. Without `--supersedes`, `note` also records a decision that needs no answer. If the round was already replaced, read the round that replaced it and check with the user before correcting that one.

## Read

```text
cross-agent room read <room-id> [--round <number>] [--wait 30] --json
```

Name who said what and point out disagreements. A round with `supersededBy` is history, including late answers to it. The round it names holds the current words. For answers still missing after exit 1 or 3, read that round again later. Do not ask again. Stop collecting when the user moves on.
