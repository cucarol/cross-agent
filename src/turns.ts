import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// cross-agent's headless runs into one session go one at a time, in the order they were sent:
// two runs at once would write one conversation together, and a Codex run takes whatever is
// queued for its thread as it ends, then exits without answering it.
export async function takeTurn(sessionId: string, onWait: () => void): Promise<() => void> {
  const dir = join(homedir(), ".cross-agent", "turns", sessionId);
  mkdirSync(dir, { recursive: true });
  const mine = `${Date.now().toString().padStart(15, "0")}-${process.pid}`;
  writeFileSync(join(dir, mine), "");
  const release = () => rmSync(join(dir, mine), { force: true });
  let waited = false;
  for (;;) {
    let ahead = false;
    for (const f of readdirSync(dir)) {
      if (f >= mine) continue;
      // A run that died leaves its ticket behind.
      if (alive(+f.split("-")[1])) ahead = true;
      else rmSync(join(dir, f), { force: true });
    }
    if (!ahead) return release;
    if (!waited) onWait();
    waited = true;
    await sleep(1000);
  }
}
