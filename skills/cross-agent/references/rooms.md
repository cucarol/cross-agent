# Group discussion

Only the user starts a round. A discussion alone does not authorize edits. For a private question use the [one-session guide](messages.md).

## Ask once or keep talking

```text
cross-agent room start --to <id> --to <id> [--follow] --own "<your view>" --wait 0 --json "<user's words>"
cross-agent room ask <room-id> --following [--to <member-id>] --own "<your view>" --wait 0 --json "<user's words>"
```

- Pick the sessions the user named. Use `--follow` for an ongoing discussion. Omit it for one question. Each speaker receives the user's words in their own chat. The current session stays here.
- Copy the intended words exactly. Use `-` and stdin for several lines. Attach only the files the user chose with `--file`. Put your own short public view in `--own`, separate from the question. Others answer before seeing this view.
- `--to` chooses who should answer. Every member can still read all the words and replies. If the user wants to narrow who can see them, choose a separate conversation with those people.
- When following a room, pass on only what is clearly meant for that group. Keep asides and uncertain sentences here. If the audience is unclear, tell the user the message stayed here.
- Use `room current --json` if unsure which group is active. If the user wants to stop or talk privately, run `room pause`. Return only on request with `room list --json` and `room follow <room-id>`. If `--following` fails, check the intended room before sending anything. Omit it only for a one-off message to an explicitly chosen room.

## Choose what helps on this question

First read an existing answer with `room read` if that is all the user needs. Reading wakes nobody. For a new question, choose the context for this turn.

- Use `--opinions none` on `room ask` for a fresh topic or independent views. This leaves earlier replies out of the prompt. User messages and corrections still travel.
- Use `--opinions <round>` to compare views on one round. Combine it with `--to` to invite only one speaker to reconsider.
- For an open continuation, omit the option to include unread views from the discussion. A later reply never starts a new round on its own.

## Correct

When the user replaces previous words, include their complete new wording and identify the old round. Use ordinary follow-ups for additions.

```text
cross-agent room ask <room-id> --following --supersedes <round> --json "<new words>"
cross-agent room note <room-id> --following --supersedes <round> --json "<new words>"
```

`ask` invites new answers. `note` records the words without waking anyone. Members see them with their next question. Use `note` without `--supersedes` to record a decision. If the round has already changed, read its replacement and check with the user before correcting that one.

## Collect replies

```text
cross-agent room read <room-id> --round <number> [--wait <seconds>] --json
```

Keep the room id and round number from the first result. Share available answers and disagreements. Name speakers who are still busy or waiting for approval when their status confirms it. If replies are missing, read the same round again with up to 90 seconds of shared waiting while the discussion is active. Check for late replies before continuing that discussion. Stop collecting when the user moves on.

A round with `supersededBy` is history, including late answers to it. Follow the link to the current words.
