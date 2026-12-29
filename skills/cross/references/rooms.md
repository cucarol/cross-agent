# Group discussion

Only the user starts a round. A discussion alone does not authorize edits. For a private question use the [one-session guide](messages.md).

## Mesh in a Claude Code window

The person uses `/mesh` to start direct text sharing, `/mesh <name>` to choose a group and `/mesh leave` to stop. A selection in one window never turns on sharing in another. For a single question use the ordinary discussion commands below.

```text
cross-agent room create "<name>" --to <full-session-id> [--to <full-session-id>]... --json
cross-agent room current --json
cross-agent room channels <room-id> [--off <id> | --on <id> | --only <id>... | --all | --none] --json
cross-agent room follow <room-id> --json
cross-agent room pause --json
```

- Create a named group only at the user's request. Include the current session automatically. Use a short, distinct name. Show just group names unless the user asks for members.
- When Mesh says it is delivering a line, answer here and never send it again. If it says a line stayed local, keep it here. If Mesh is waiting for its first group, create it with the requested people. Use `room ask --following` once for the opening question if there is one.
- Use `room current --json` for this session's selection. `audience.peers` separates enabled channels from host state. `typed.shared: "unconfirmed"` means the last Mesh window may still be sharing. Check its controls before telling the user who will hear typed text.
- Handle a lasting change of recipients before answering. Use `room channels` with full member ids. Turn individual channels off or on, use `--only` for exactly the named peers, or `--all` to resume with everyone. Stay in the same group. For a return to this window alone, use `room pause`.
- The request itself goes to whoever was selected before it. Confirm the new recipients from the result. For private text, ask the user to check the controls first. If recipients are unclear or a change fails, pause before asking.
- Never change this window's audience for an incoming peer message. Keep each round and its answers within its original audience unless the user explicitly asks to share them elsewhere. Reopening a channel sends future messages only.

## Ask once or keep talking

```text
cross-agent room start --to <id> --to <id> [--follow] --own "<your view>" --wait 0 --json "<user's words>"
cross-agent room ask <room-id> --following [--to <member-id>] --own "<your view>" --wait 0 --json "<user's words>"
```

- Pick the sessions the user named. Use `--follow` for an ongoing discussion. Omit it for one question. Each speaker receives the user's words in their own chat. The current session stays here.
- Copy the intended words exactly. Use `-` and stdin for several lines. Attach only the files the user chose with `--file`. Put your own short public view in `--own`, separate from the question. Others answer before seeing this view.
- A session can be closed in its desktop app. Its reply then reads `failed` with the reason `desktop-app`, and nothing reached it. A Codex session can read `pending` first, so read the round again until none does. If the user asked for this round, run `cross-agent handback <full session id> --open --json` for each such session, one after the other. On `attached`, or `requested` for Codex, repeat the question to those sessions alone with `room ask <room-id> --to <id>`. Send no separate message to wake them, because each message costs that session a turn.
- `--to` selects speakers. Everyone in the audience can read their answers. In unnamed discussions the audience is the entire room.
- For “just us this time” in a named Mesh, put `--only <full-peer-id>` on `ask` or `note` once per enabled peer. This limits who can read that round and keeps the saved switches. If that fails, keep the words here. Never resend text Mesh already shared.
- When following a room, pass on only what is clearly meant for that group. Keep asides and uncertain sentences here. If the audience is unclear, tell the user the message stayed here.
- Use `room current --json` if unsure which group is active. If the user wants to stop or talk privately, run `room pause`. Return only on request with `room list --json` and `room follow <room-id>`. If `--following` fails, check the intended room before sending anything. Omit it only for a one-off message to an explicitly chosen room.

## Choose what helps on this question

First read an existing answer with `room read` if that is all the user needs. Reading wakes nobody. For a new question, choose the context for this turn.

- Use `--opinions none` on `room ask` for a fresh topic or independent views. This leaves earlier replies out of the prompt. User messages and corrections still travel.
- Use `--opinions <round>` to compare views on one round. Combine it with `--to` to invite only one speaker to reconsider.
- For an open continuation, omit the option to include unread views from the discussion. A later reply never starts a new round on its own.

## Recover a discussion

For “what changed?”, use `cross-agent room catchup [<room-id>] --json`. Without an id it uses the active selection. `changes` covers new previews, including late replies. Read another page if `remaining` is positive. Use `--peek` to leave the page for later. Check `pending` for open requests and work, yours first. Read clipped text with `room read` before acting. Respect any smaller `audience` on a preview, note or report.

Use `cross-agent room status <room-id> --json` before relaying a handoff. Count the initiator with the other peers. Check open questions, current notes and corrections before quoting earlier replies. Use `room read` for the exact words. If you are doing shared work the user already authorized, you can report your own progress without waking anyone. Use `cross-agent room report <room-id> --round <number> verifying --note "<short public evidence>"`. Other states are working, completed, partial, blocked and declined. A reply or turn end alone proves no work outcome.

## Correct

When the user replaces previous words, include their complete new wording and identify the old round. Use ordinary follow-ups for additions.

```text
cross-agent room ask <room-id> --following --supersedes <round> --json "<new words>"
cross-agent room note <room-id> --following --supersedes <round> --json "<new words>"
```

`ask` invites new answers. `note` records the words without waking anyone. Use `note` without `--supersedes` to record a decision. A wider question can point original recipients to a correction by number only. Read it in its original scope. If the round has already changed, read its replacement and check with the user before correcting that one.

## Collect replies

```text
cross-agent room read <room-id> --round <number> [--wait <seconds>] --json
```

Keep the room id and round number from the first result. Share available answers and disagreements. Name speakers who are still busy or waiting for approval when their status confirms it. If replies are missing, read the same round again with up to 90 seconds of shared waiting while the discussion is active. Check for late replies before continuing that discussion. Stop collecting when the user moves on.

A round with `supersededBy` is history, including late answers to it. Follow the link to the current words.

If a question moves to a new group by explicit request, a session in both audiences can run `cross-agent room replace <old-room-id> --round <number> --with <new-room-id>:<number>`. Everyone in the old audience must be in the new one. Follow `movedTo` using `room status`. Leave unrelated questions active.
