import { readSync } from "node:fs";
import { Refused, type Session } from "./types.ts";

// Where a conversation belongs is where its user works in it. That does not change when its process ends, when a
// background run continues it, or when an app opens or closes. The list, a send, a runner whose turn has come
// and a group question all ask here.

export type Use = { entrypoint: string; at: number };

// `claude -p` and the Agent SDK: a run with no window or terminal of its own.
export const background = (entrypoint: unknown) => typeof entrypoint === "string" && entrypoint.startsWith("sdk-");

const anyRow = /"entrypoint":"/, foregroundRow = /"entrypoint":"(?!sdk-)/;
const blockBytes = 1024 * 1024;

// The client whose user wrote last in a Claude transcript. Background runs can add any amount after that, so the
// search goes back as far as it must. Without such a client it is the background one, which nobody chose, so any
// look at the conversation in Desktop comes after it.
export function lastUse(fd: number, size: number): Use | null {
  let run: Use | null = null;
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
    if (!(run ? foregroundRow : anyRow).test(text)) continue;
    for (const line of text.split("\n").reverse()) {
      if (!(run ? foregroundRow : anyRow).test(line)) continue;
      try {
        const { entrypoint, isSidechain, timestamp } = JSON.parse(line);
        if (typeof entrypoint !== "string" || isSidechain) continue;
        if (!background(entrypoint)) return { entrypoint, at: Date.parse(timestamp) || 0 };
        run ??= { entrypoint, at: -1 };
      } catch { /* A row can be half written. */ }
    }
  }
  return run;
}

// Desktop's own file counts from the time its user last looked at the conversation there, as after a handback.
export function claudeInterface(last: Use | null | undefined, desktopFocus?: number): string | undefined {
  return desktopFocus !== undefined && (!last || desktopFocus > last.at) ? "claude-desktop" : last?.entrypoint;
}

export function surface(s: Session): "gui" | "cli" | "unknown" {
  const n = s.native;
  switch (s.host) {
    case "agy": return n.store === "app" ? "gui" : n.store === "cli" ? "cli" : "unknown";
    case "claude-code": {
      if (s.claude) return "unknown";
      if (n.interface === "claude-desktop") return "gui";
      if (n.interface === "cli" || background(n.interface)) return "cli";
      return "unknown";
    }
    case "codex":
      if (n.source === "exec" || n.source === "cli") return "cli";
      if (n.originator === "Codex Desktop" || n.originator === "codex_work_desktop") return "gui";
      if (n.originator === "codex_exec" || n.originator === "codex-tui") return "cli";
      return "unknown";
  }
}

// The answer when nothing has a conversation open and it may not run on its own. Only its user's own message may open one.
export function notOpen(s: Session): Refused {
  const [what, app] = s.host === "codex" ? ["Codex thread", "Codex Desktop"] : ["Claude Code session", "Claude Desktop"];
  return surface(s) === "gui"
    ? new Refused(`${what} ${s.id} belongs to ${app}, which does not have it open. Nothing was sent or started. If the user asked for this message, send it again with --open, which opens the conversation there first.`, "desktop-app")
    : new Refused(`${what} ${s.id} is not known to belong to a desktop app or a terminal, and none is seen to have it open. Nothing was sent or started. Open it where it is used, then send again.`, "interface-unknown");
}

// A message goes to the process that has the conversation open, if that is the interface it belongs to. Only a
// conversation from a terminal or the background may run without one. A sender can accept Desktop's inbox alone.
// That changes no other answer, so a Desktop conversation gets the same one either way.
export function claudeReach(s: Session, desktopOnly = false): "inbox" | "open" | "resume" | Refused {
  const via = surface(s), cli = via === "cli", stopped = s.state === "stopped";
  if (stopped && via === "gui" && !desktopOnly) return "open";
  if (stopped && !cli) return notOpen(s);
  if (cli || !background(s.native.entrypoint)) {
    if (desktopOnly && (stopped || s.native.entrypoint !== "claude-desktop"))
      return new Refused(`Claude Code session ${s.id} is not a Claude Desktop conversation. Nothing was sent or started.`, "claude-desktop-required");
    return stopped ? "resume" : "inbox";
  }
  return new Refused(`Claude Code session ${s.id} is occupied: a background run has it open, and its user works in it elsewhere. Nothing was sent or started. Do not open it now, because two programs would write to it. Wait for that run to end, then send again.`, "claude-background");
}

export function deliveryHint(s: Session): string {
  if (s.archived || s.deleted || s.state === "gone" || s.claude) return "blocked";
  if (s.host === "claude-code") {
    const reach = claudeReach(s);
    if (reach instanceof Refused) return "blocked";
    if (reach !== "inbox") return reach;
    if (s.native.entrypoint === "sdk-cli") return "check";
    return s.native.messagingSocketPath ? "inbox" : "blocked";
  }
  if (s.host === "codex" && (s.state === "busy" || s.state === "waiting")) return "queue";
  if (s.host === "agy" && s.native.store === "cli" && s.state === "idle") return "resume";
  return "check";
}
