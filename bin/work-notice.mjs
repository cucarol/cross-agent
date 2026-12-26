import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Hooks never start a turn or put names, notes or message text into trusted context.
export async function notice(host, session) {
  try {
    if (!session || !existsSync(join(homedir(), ".cross-agent", "ledger.sqlite"))) return;
    const { messageIdPattern, database, usePassiveLedger } = await import("../src/store.ts");
    if (!messageIdPattern.test(session)) return;
    usePassiveLedger();
    const sender = host + ":" + session;
    if (!database().prepare("SELECT 1 FROM work_requests WHERE sender=? LIMIT 1").get(sender)) return;
    const { workNotice } = await import("../src/work.ts");
    const cli = fileURLToPath(new URL("./cross-agent.mjs", import.meta.url)).replaceAll("\\", "/");
    return workNotice(sender, `node "${cli}"`);
  } catch {
    // A busy ledger must not gate a tool or a prompt. The next check can collect the update.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write((await notice("claude-code", process.argv[2])) ?? "");
}
