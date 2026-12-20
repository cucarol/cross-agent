#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

async function run() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  if (input.hook_event_name === "UserPromptSubmit" && !input.prompt?.startsWith("Queued note.")) return;
  if (!existsSync(join(homedir(), ".cross-agent", "ledger.sqlite"))) return;
  const cli = fileURLToPath(new URL("./cross-agent.mjs", import.meta.url)).replaceAll("\\", "/");
  const { usePassiveLedger } = await import("../src/store.ts");
  usePassiveLedger();
  const { reminder } = await import("../src/codex-inbox.ts");
  const additionalContext = reminder(input, `node "${cli}"`);
  if (additionalContext) return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext } };
}

// A missing or busy local database must never block the tool or the user's turn.
run().then((reply) => process.stdout.write(JSON.stringify(reply ?? {})), () => process.stdout.write("{}"));
