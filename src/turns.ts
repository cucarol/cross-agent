import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { alive, change } from "./store.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tickets = (sessionId: string) => join(homedir(), ".cross-agent", "turns", sessionId);
const ticketName = /^\d{15}-\d+$/;

export function hasTurn(sessionId: string): boolean {
  try {
    return readdirSync(tickets(sessionId)).some((f) => ticketName.test(f) && alive(+f.split("-")[1]));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

export function tryTakeTurn(sessionId: string): (() => void) | undefined {
  return joinLine(sessionId, false)?.release;
}

function joinLine(sessionId: string, wait: boolean) {
  const dir = tickets(sessionId);
  mkdirSync(dir, { recursive: true });
  const mine = change(() => {
    let order = Date.now();
    for (const name of readdirSync(dir)) {
      if (!ticketName.test(name)) continue;
      if (!wait && alive(+name.split("-")[1])) return;
      order = Math.max(order, Number(name.slice(0, 15)) + 1);
    }
    const ticket = `${order.toString().padStart(15, "0")}-${process.pid}`;
    writeFileSync(join(dir, ticket), "", { flag: "wx" });
    return ticket;
  });
  if (mine) return { dir, mine, release: () => rmSync(join(dir, mine), { force: true }) };
}

// Headless runs share one writer. A handback must take the same turn or return immediately.
export async function takeTurn(sessionId: string, onWait: () => void): Promise<() => void> {
  const { dir, mine, release } = joinLine(sessionId, true)!;
  let waited = false;
  for (;;) {
    let ahead = false;
    for (const f of readdirSync(dir)) {
      if (f >= mine || !ticketName.test(f)) continue;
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
