export type Host = "claude-code" | "codex" | "dsh" | "agy";

export type Session = {
  id: string;
  host: Host;
  name: string | null;
  folder: string;
  state: "busy" | "idle" | "alive" | "gone";
  lastActive: string | null;
  native: { [field: string]: unknown };
};

export type Sender = {
  id?: string;
  host?: Host;
  name: string;
  claudeSocket?: string;
};

export type Outgoing = {
  to: Session;
  from: Sender;
  body: string;
  files: string[];
  msgId: string;
};

// held: the session took the message but keeps it from its agent until the user approves it there.
export type SendResult = { note: string; held?: boolean };
