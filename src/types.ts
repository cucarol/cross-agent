import type { TranscriptCursor } from "./answers.ts";
import type { TurnTimes } from "./turn-result.ts";

export type Host = "claude-code" | "codex" | "agy";

export type ClaudeRoute = {
  route: "overlap" | "ambiguous";
  writers: { pid: number; entrypoint?: string; status?: string }[];
};

export type Session = {
  id: string;
  host: Host;
  name: string | null;
  folder: string;
  state: "busy" | "idle" | "stopped" | "alive" | "gone" | "waiting";
  attention?: "approval" | "input" | "sandbox" | "dialog" | "worker" | "unspecified";
  archived?: boolean;
  deleted?: true;
  lastActive: string | null;
  claude?: ClaudeRoute;
  native: { [field: string]: unknown };
};

export type Sender = {
  id?: string;
  host?: Host;
  name: string;
  claudeSocket?: string;
  claudePid?: number;
  // Whether the session is known to run without permission prompts. Only a message to Claude Code asks.
  bypass?: () => boolean;
};

export type Outgoing = {
  to: Session;
  from: Sender;
  body: string;
  files: string[];
  msgId: string;
};

// A message refused before anything was sent. The reason is a fixed code a program can act on.
export class Refused extends Error {
  reason: string;
  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

// A write may have reached its host. A second route could deliver it twice.
export class UnconfirmedDelivery extends Error {}

// held: the session took the message but keeps it from its agent until the user approves it there.
export type SendResult = { note: string; state?: "held" | "queued" | "unknown"; claudeInbox?: TranscriptCursor; turn?: TurnTimes };
