import { background, claudeReach } from "./claude-route.ts";
import { Refused, type Session } from "./types.ts";

export function deliveryHint(s: Session): string {
  if (s.archived || s.deleted || s.state === "gone" || s.claude) return "blocked";
  if (s.host === "claude-code") {
    const reach = claudeReach(s);
    if (reach instanceof Refused) return "blocked";
    if (reach === "resume") return reach;
    if (s.native.entrypoint === "sdk-cli") return "check";
    return s.native.messagingSocketPath ? "inbox" : "blocked";
  }
  if (s.host === "codex" && (s.state === "busy" || s.state === "waiting")) return "queue";
  if (s.host === "agy" && s.native.store === "cli" && s.state === "idle") return "resume";
  return "check";
}

// Where this session's user works in it, as far as the host's records show. Never use this as a lease on its live receiver.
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

// Hosts enumerate newest first. Asking for history must keep the same current
// sessions in the same order, even when all the newest entries are archived.
export function sessionList(limit: number, includeArchived: boolean, via?: string) {
  const sessions: Session[] = [];
  let current = limit, history = includeArchived ? limit : 0;
  const spaceFor = (archived?: boolean) => (archived ? history : current) > 0;
  return {
    sessions,
    spaceFor,
    get full() { return !current && !history; },
    add(s: Session) {
      if (!spaceFor(s.archived) || (via && surface(s) !== via)) return;
      if (s.archived) history--;
      else current--;
      sessions.push(s);
    },
  };
}
