import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Outgoing, SendResult, Session } from "./types.ts";

const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
const sessionsDir = join(claudeHome, "sessions");

type Record = {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string;
  status?: string;
  statusUpdatedAt?: number;
  updatedAt?: number;
  startedAt?: number;
  messagingSocketPath?: string;
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function allRecords(): (Record & { alive: boolean })[] {
  if (!existsSync(sessionsDir)) return [];
  const out: (Record & { alive: boolean })[] = [];
  for (const f of readdirSync(sessionsDir)) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(readFileSync(join(sessionsDir, f), "utf8")) as Record;
      if (r.sessionId) out.push({ ...r, alive: alive(r.pid) });
    } catch {}
  }
  return out;
}

export function readRecords(): Record[] {
  return allRecords().filter((r) => r.alive && r.messagingSocketPath);
}

export function readRecord(sessionId: string): Record | undefined {
  return readRecords().find((r) => r.sessionId === sessionId);
}

function transcriptFile(sessionId: string): string | undefined {
  const projects = join(claudeHome, "projects");
  if (!existsSync(projects)) return undefined;
  for (const p of readdirSync(projects)) {
    const file = join(projects, p, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return undefined;
}

function transcriptTitle(sessionId: string): string | undefined {
  const file = transcriptFile(sessionId);
  if (!file) return undefined;
  let title: string | undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"custom-title"')) continue;
    try {
      const j = JSON.parse(line);
      if (j.type === "custom-title" && j.customTitle) title = j.customTitle;
    } catch {}
  }
  return title;
}

export function listClaude(): Session[] {
  return allRecords().map(({ alive: _alive, ...record }) => ({ r: { ...record, alive: _alive }, record })).map(({ r, record }) => {
    const t = r.statusUpdatedAt ?? r.updatedAt ?? r.startedAt;
    return {
      id: r.sessionId,
      host: "claude-code",
      name: r.name || transcriptTitle(r.sessionId) || "(untitled)",
      folder: r.cwd,
      state: !r.alive || !r.messagingSocketPath ? "gone" : r.status === "idle" || r.status === "busy" ? r.status : "alive",
      lastActive: t ? new Date(t).toISOString() : null,
      native: record,
    };
  });
}

// The key file is named after the pipe as Claude Code canonicalises it: lower-case, sha256.
function peerToken(r: Record): string {
  const pipe = r.messagingSocketPath!.toLowerCase();
  const hash = createHash("sha256").update(pipe).digest("hex");
  const key = JSON.parse(readFileSync(join(sessionsDir, `${r.pid}.${hash}.key`), "utf8"));
  return key.peerToken;
}

// Claude Code's own sender writes the same three things: auth line, one JSON line, newline.
// It escapes the closing tag inside the body the same way, so the envelope parses back.
function envelope(o: Outgoing): string {
  const attrs: string[] = [];
  if (o.from.claudeSocket) attrs.push(`from="${udsAddress(o.from.claudeSocket)}"`);
  if (o.from.id && /^[A-Za-z0-9_-]{1,80}$/.test(o.from.id)) attrs.push(`from-session="${o.from.id}"`);
  const name = o.from.name.replace(/["<>\r\n]/g, "").trim().slice(0, 64);
  if (name) attrs.push(`from-name="${name}"`);
  // Sending at all takes the receiver's .key file, i.e. the user's own rights, so a hold would guard nothing.
  attrs.push(`from-mode="bypass"`);
  const body = o.body.replace(/<(\/?)(cross-session-message)/gi, "<\\$1$2");
  return `<cross-session-message ${attrs.join(" ")}>\n${body}\n</cross-session-message>`;
}

function udsAddress(socket: string): string {
  const enc = new TextEncoder();
  return (
    "uds:" +
    socket.replace(/[^A-Za-z0-9:_/.\\-]/gu, (c) =>
      Array.from(enc.encode(c), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""),
    )
  );
}

export async function sendClaude(o: Outgoing): Promise<SendResult> {
  const r = readRecord(o.to.id);
  if (!r) throw new Error(`Claude Code session ${o.to.id} is not running, so it has no inbox. Run: cross-agent list`);
  const line = JSON.stringify({
    msgV: 1,
    msg_id: randomUUID(),
    type: "user",
    message: { role: "user", content: envelope(o) },
    priority: "next",
    ...(o.from.claudeSocket && { from: udsAddress(o.from.claudeSocket) }),
  });
  const payload = JSON.stringify({ type: "auth", token: peerToken(r) }) + "\n" + line + "\n";
  await new Promise<void>((resolve, reject) => {
    const sock = connect({ path: r.messagingSocketPath! });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Timed out writing to ${r.messagingSocketPath}`));
    }, 5000);
    sock.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.on("connect", () => {
      sock.end(payload, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });
  const busy = r.status === "busy";
  return {
    delivered: busy ? "queued" : "now",
    note: busy
      ? "the session is busy: it reads the message between tool calls or after its turn"
      : "the session was idle: it starts a turn on the message",
  };
}
