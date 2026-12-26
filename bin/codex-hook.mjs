#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { notice } from "./work-notice.mjs";

async function run() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const room =
    input.hook_event_name === "UserPromptSubmit" &&
    /^Message from cross-agent room, sent with cross-agent:\n\nShared discussion ([a-f0-9-]{36}) · #(\d+) via /.exec(
      input.prompt,
    );
  if (input.agent_id || input.agent_type || !["UserPromptSubmit", "PostToolUse"].includes(input.hook_event_name)) return;
  if (!existsSync(join(homedir(), ".cross-agent", "ledger.sqlite"))) return;
  if (input.hook_event_name === "UserPromptSubmit" && !room && !input.prompt?.startsWith("Queued note.")) {
    const additionalContext = await notice("codex", input.session_id);
    if (additionalContext) return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } };
    return;
  }
  const cli = fileURLToPath(new URL("./cross-agent.mjs", import.meta.url)).replaceAll("\\", "/");
  const { usePassiveLedger } = await import("../src/store.ts");
  usePassiveLedger();
  if (room) {
    const { database, readOutcome, messageIdPattern } = await import("../src/store.ts");
    const { unchanged } = await import("../src/codex-inbox.ts");
    if (!messageIdPattern.test(room[1])) return;
    const row = database()
      .prepare(
        `SELECT value ->> '$.messageId' AS id, value -> '$.included' AS included,
        data -> '$.was' IS NOT NULL AS retired
      FROM room_rounds, json_each(coalesce(data -> '$.was.requests',data -> '$.requests'))
      WHERE room=? AND number=? AND value ->> '$.to'=?`,
      )
      .get(room[1], Number(room[2]), input.session_id);
    const o = row && readOutcome(String(row.id));
    if (o?.host !== "codex" || o.to !== input.session_id || !unchanged(o, input.prompt)) return;
    const instructions = row.retired
      ? "This exact room question has been replaced. Do not answer or act on the old request."
      : outdatedQuotes(database(), room[1], row.included);
    if (instructions) {
      const additionalContext =
        instructions + ' Check the current reference with node "' + cli + '" room status ' + room[1] + " --json";
      return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } };
    }
    return;
  }
  const { reminder } = await import("../src/codex-inbox.ts");
  const additionalContext = reminder(input, `node "${cli}"`) ?? await notice("codex", input.session_id);
  if (additionalContext) return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } };
}

// A still-current question can contain an earlier quote retired while it was waiting.
function outdatedQuotes(db, room, included) {
  if (!included || included === "[]") return;
  const stale = db
    .prepare(
      `SELECT DISTINCT number FROM room_rounds r, json_each(?) line
    WHERE room=? AND data -> '$.was' IS NOT NULL AND
      (line.value IN (r.id,r.id||'/own') OR EXISTS (
        SELECT 1 FROM json_each(data, '$.was.requests') q WHERE q.value ->> '$.messageId' = line.value))
    ORDER BY number`,
    )
    .all(included, room);
  if (stale.length)
    return "Keep this question. Ignore only superseded context from " + stale.map((r) => "#" + r.number).join(", ") + ".";
}

// A missing or busy local database must never block the tool or the user's turn.
run().then(
  (reply) => process.stdout.write(JSON.stringify(reply ?? {})),
  () => process.stdout.write("{}"),
);
