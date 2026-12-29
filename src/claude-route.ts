import { readSync } from "node:fs";
import { Refused, type Session } from "./types.ts";

export type Foreground = { entrypoint: string; at: number };

// `claude -p` and the Agent SDK: a run with no window or terminal of its own.
export const background = (entrypoint: unknown) => typeof entrypoint === "string" && entrypoint.startsWith("sdk-");

const foregroundRow = /"entrypoint":"(?!sdk-)/;
const blockBytes = 1024 * 1024;

// The last row a person's own client wrote. Background runs can add any amount after it, so the search goes
// back as far as it must. Most files end with such a row, and only a purely background one is read whole.
export function lastForeground(fd: number, size: number): Foreground | null {
  let rest: Buffer[] = [];
  for (let end = size; end > 0; ) {
    const start = Math.max(0, end - blockBytes);
    const block = Buffer.allocUnsafe(end - start);
    readSync(fd, block, 0, block.length, start);
    end = start;
    // The block's first line can begin in the block before it.
    const whole = start === 0 ? 0 : block.indexOf(10) + 1;
    if (start > 0 && whole === 0) {
      rest.unshift(block);
      continue;
    }
    const text = Buffer.concat([block.subarray(whole), ...rest]).toString("utf8");
    rest = [block.subarray(0, whole)];
    if (!foregroundRow.test(text)) continue;
    for (const line of text.split("\n").reverse()) {
      if (!foregroundRow.test(line)) continue;
      try {
        const { entrypoint, isSidechain, timestamp } = JSON.parse(line);
        if (typeof entrypoint === "string" && !background(entrypoint) && !isSidechain) return { entrypoint, at: Date.parse(timestamp) || 0 };
      } catch { /* A row can be half written. */ }
    }
  }
  return null;
}

// The interface a conversation's user last worked in, which a background run never changes. Desktop's own file
// counts from the time they last looked at the conversation there, as after a handback.
export function claudeInterface(info: { foreground?: Foreground | null; lastEntrypoint?: string | null }, desktopFocus?: number): string | undefined {
  const last = info.foreground;
  if (desktopFocus !== undefined && (!last || desktopFocus > last.at)) return "claude-desktop";
  return last?.entrypoint ?? info.lastEntrypoint ?? undefined;
}

// The one answer to how a message reaches a Claude conversation, for the list, a send and a runner whose turn
// has come. Only a conversation its user left in a terminal or the background may run without them.
export function claudeReach({ id, state, native }: Session): "inbox" | "resume" | Refused {
  const home = native.interface;
  const stopped = state === "stopped";
  if (home === "cli" || background(home) || !(stopped || background(native.entrypoint))) return stopped ? "resume" : "inbox";
  const place = home === "claude-desktop" ? "Claude Desktop" : home ? `another client (${home})` : "an unknown client";
  if (!stopped)
    return new Refused(`Claude Code session ${id} belongs to ${place}, and a background run has it open. Nothing was sent or started. Wait for that run to end, ask the user to open the session where they use it, then send again.`, "claude-background");
  return new Refused(
    `Claude Code session ${id} belongs to ${place} and is not running there. Nothing was sent or started. Ask the user to open it ${home === "claude-desktop" ? "in Claude Desktop" : "where they use it"}, then send again.`,
    home === "claude-desktop" ? "desktop-app" : "interface-unknown",
  );
}
