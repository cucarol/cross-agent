import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { agentEnv, callerSignsInToClaude } from "./agent-env.ts";
import { advanceThroughCompleteLines, answerFromEntry, blocksFromEnd, type ClaudeOwner, type Receipt, type TranscriptCursor } from "./answers.ts";
import { desktopSessions, type DesktopSessions } from "./claude-desktop.ts";
import { background, claudeInterface, lastUse, surface, type Use } from "./route.ts";
import { sessionList, type Observe } from "./session-list.ts";
import type { TurnTimes } from "./turn-result.ts";
import { claudeRunArgs, claudeRunObserver, readClaudeForegroundOptions, resolveClaudeRunOptions, type ClaudeRunOptions } from "./claude-settings.ts";
import { type Outgoing, Refused, type Sender, type SendResult, type Session, UnconfirmedDelivery } from "./types.ts";
import { replaceFile, type Step } from "./store.ts";

const defaultHome = join(homedir(), ".claude");
const callerHome = () => process.env.CLAUDE_CONFIG_DIR || defaultHome;
const samePath = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

// Each Claude account keeps its sessions in its own config folder: ~/.claude, or another one set with
// CLAUDE_CONFIG_DIR, conventionally ~/.claude-<name>. Every such folder is read, so a session started
// under another account can be listed and reached too.
function claudeHomes(): string[] {
  const homes = [callerHome(), defaultHome];
  try {
    for (const n of readdirSync(homedir())) if (n.startsWith(".claude-")) homes.push(join(homedir(), n));
  } catch {}
  const seen = new Set<string>();
  return homes.filter((h) => {
    const key = samePath(h);
    if (seen.has(key) || !(existsSync(join(h, "projects")) || existsSync(join(h, "sessions")))) return false;
    seen.add(key);
    return true;
  });
}

export function localProfiles() {
  return claudeHomes().flatMap(dir => {
    const name = basename(dir);
    if (samePath(dir) === samePath(defaultHome)) return [{ name: "default", dir }];
    if (name.startsWith(".claude-") && name !== ".claude-default") return [{ name: name.slice(8), dir }];
    return [];
  });
}

export function profileHome(profile?: string): string {
  if (profile === undefined) return callerHome();
  if (profile === "default") return defaultHome;
  const matches = localProfiles().filter(p => p.name === profile);
  if (!profile || matches.length !== 1) throw new Refused("Choose an existing Claude profile, or default.", "unknown-profile");
  return matches[0].dir;
}

// The profile of a run that names none. Absent when the caller's environment signs in as somebody else, or when
// the caller's folder has no profile name.
export function callerProfile(): string | undefined {
  if (callerSignsInToClaude()) return;
  const home = samePath(callerHome());
  return home === samePath(defaultHome) ? "default" : localProfiles().find((p) => samePath(p.dir) === home)?.name;
}

type Record = ClaudeOwner & {
  sessionId: string;
  cwd: string;
  name?: string;
  status?: string;
  waitingFor?: string;
  statusUpdatedAt?: number;
  updatedAt?: number;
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

// Records of sessions whose process is still running.
function liveRecords(observe?: Observe): Record[] {
  const out: Record[] = [];
  for (const configDir of claudeHomes()) {
    const dir = join(configDir, "sessions");
    observe?.(dir, /^\d+\.json$/);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!/^\d+\.json$/.test(f)) continue;
      try {
        const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record;
        if (r.sessionId && alive(r.pid)) out.push({ ...r, configDir });
      } catch {}
    }
  }
  return out;
}

// Running sessions that have an inbox.
export function readRecords(): Record[] {
  return liveRecords().filter((r) => r.messagingSocketPath);
}

function sameOwner(r: Record, owner: ClaudeOwner) {
  return r.pid === owner.pid && samePath(r.configDir) === samePath(owner.configDir) &&
    (owner.procStart === undefined || r.procStart === owner.procStart) &&
    (owner.startedAt === undefined || r.startedAt === owner.startedAt);
}

export function readRecord(sessionId: string, owner?: ClaudeOwner): Record | undefined {
  const records = liveRecords().filter((r) => r.sessionId === sessionId && (!owner || sameOwner(r, owner)));
  const [only] = records;
  return records.length === 1 && only.messagingSocketPath ? only : undefined;
}

type TranscriptInfo = { title?: string; cwd?: string; permissionMode?: string; lastUse?: Use | null };

// Listing reads every recent transcript, so what each one holds is kept until the file changes.
const cacheFile = join(homedir(), ".cross-agent", "transcripts.json");
// Raised when a field is read differently, so that files which have not changed are read again.
const reading = 2;
let cache: { [file: string]: { size: number; mtime: number; reading?: number; info: TranscriptInfo } } | undefined;
let cacheChanged = false;

function transcriptInfo(file: string, { size, mtimeMs }: { size: number; mtimeMs: number } = statSync(file)): TranscriptInfo {
  if (!cache) {
    try {
      cache = JSON.parse(readFileSync(cacheFile, "utf8"));
    } catch {}
    cache ??= {};
    process.once("exit", saveCache);
  }
  const hit = cache[file];
  if (hit && hit.size === size && hit.mtime === mtimeMs && hit.reading === reading) return hit.info;
  const info = readTranscriptInfo(file, size);
  cache[file] = { size, mtime: mtimeMs, reading, info };
  cacheChanged = true;
  return info;
}

function saveCache() {
  if (!cacheChanged || !cache) return;
  const live = Object.fromEntries(Object.entries(cache).filter(([f]) => existsSync(f)));
  try {
    mkdirSync(join(homedir(), ".cross-agent"), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(live));
    replaceFile(tmp, cacheFile);
  } catch {}
}

const openingRow = /"permissionMode":"|"origin":\{/;

// Transcripts grow to gigabytes, so one is read from its end, back to the row that opened the latest turn. That row
// alone has the turn's permission mode. A slash command's row has none, and an older turn's mode is no answer for it.
// A title or folder not met on the way comes from the first 256 KB.
function readTranscriptInfo(file: string, size: number): TranscriptInfo {
  const fd = openSync(file, "r");
  try {
    const info: TranscriptInfo = { lastUse: lastUse(fd, size) };
    let opened = false;
    // Parsing every line took a second and a half over a hundred transcripts, so only a line that can have a missing field is parsed.
    const take = (text: string) => {
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0 && !(info.title && info.cwd && opened); i--) {
        const line = lines[i];
        if (!line.startsWith("{")) continue;
        const wants =
          (!info.title && line.includes('"custom-title"')) ||
          (!info.cwd && line.includes('"cwd"')) ||
          (!opened && openingRow.test(line));
        if (!wants) continue;
        let j: any;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (!info.title && j.type === "custom-title" && j.customTitle) info.title = j.customTitle;
        if (!info.cwd && typeof j.cwd === "string") info.cwd = j.cwd;
        if (!opened && j.type === "user" && !j.isSidechain && (j.origin || j.permissionMode)) {
          opened = true;
          info.permissionMode = j.permissionMode;
        }
      }
    };
    for (const text of blocksFromEnd(fd, size)) {
      take(text);
      if (opened) break;
    }
    if (opened && !(info.title && info.cwd)) {
      const head = Buffer.alloc(Math.min(size, 256 * 1024));
      readSync(fd, head, 0, head.length, 0);
      take(head.toString("utf8"));
    }
    return info;
  } finally {
    closeSync(fd);
  }
}

// copied: another account's config folder has a session with the same id.
type Transcript = { sessionId: string; file: string; size: number; mtimeMs: number; configDir: string; copied?: true };

export function newClaudeObserver(configDir: string, id: string) {
  const projects = join(configDir, "projects");
  try {
    const files = readdirSync(projects).map(folder => join(projects, folder, id + ".jsonl")).filter(file => existsSync(file));
    if (files.length === 1) return claudeRunObserver(files[0], 0, id);
  } catch { /* The new conversation may not be on disk yet. */ }
}

function transcripts(prefix = ""): Transcript[] {
  const out: Transcript[] = [];
  for (const configDir of claudeHomes()) {
    const projects = join(configDir, "projects");
    if (!existsSync(projects)) continue;
    for (const p of readdirSync(projects)) {
      let names: string[];
      try {
        names = readdirSync(join(projects, p));
      } catch {
        continue;
      }
      for (const n of names) {
        const m = /^([0-9a-f-]{36})\.jsonl$/.exec(n);
        if (!m || !m[1].startsWith(prefix)) continue;
        const file = join(projects, p, n);
        const { size, mtimeMs } = statSync(file);
        out.push({ sessionId: m[1], file, size, mtimeMs, configDir });
      }
    }
  }
  // One session can have a transcript in two project folders (a folder reached by two paths); the newest one counts.
  const seen = new Map<string, Transcript>();
  for (const t of out.sort((x, y) => y.mtimeMs - x.mtimeMs)) {
    const newest = seen.get(t.sessionId);
    if (!newest) seen.set(t.sessionId, t);
    else if (newest.configDir !== t.configDir) newest.copied = true;
  }
  return [...seen.values()];
}

// Desktop stops the process on archive. The CLI/SDK can mark a live session,
// and sending a prompt would clear that mark. Each archive is independent.
function archiveFlag(t: Transcript | undefined, desktop: DesktopSessions, live = false): boolean | undefined {
  if (!t) return;
  const app = t.copied ? undefined : desktop.archived.get(t.sessionId);
  if (app && !live) return true;
  const file = join(dirname(t.file), t.sessionId, "archived.json");
  if (existsSync(file)) {
    try {
      const mark = JSON.parse(readFileSync(file, "utf8"))?.archived;
      if (typeof mark === "boolean") return mark;
    } catch { /* Only a complete record establishes the CLI state. */ }
  }
  return app === false ? false : undefined;
}

function waitingFor(reason: unknown): Session["attention"] {
  switch (reason) {
    case "permission prompt": return "approval";
    case "input needed": return "input";
    case "sandbox request": return "sandbox";
    case "dialog open": return "dialog";
    case "worker request": return "worker";
    default: return "unspecified";
  }
}

function userInterface(t: Transcript, desktop: DesktopSessions, info: TranscriptInfo): string | undefined {
  return claudeInterface(info.lastUse, t.copied ? undefined : desktop.focusedAt.get(t.sessionId));
}

function runningSession(r: Record, all: Transcript[], desktop: DesktopSessions): Session {
  const t = all.find(x => x.sessionId === r.sessionId && samePath(x.configDir) === samePath(r.configDir));
  const archived = archiveFlag(t, desktop, true);
  const time = r.statusUpdatedAt ?? r.updatedAt ?? r.startedAt;
  const info = t && (!r.name || background(r.entrypoint)) ? transcriptInfo(t.file, t) : undefined;
  return {
    id: r.sessionId,
    host: "claude-code",
    name: r.name || info?.title || null,
    folder: r.cwd,
    state: r.status === "waiting" ? "waiting" : r.status === "idle" || r.status === "busy" ? r.status : "alive",
    ...(r.status === "waiting" && { attention: waitingFor(r.waitingFor) }),
    ...(archived !== undefined && { archived }),
    lastActive: time ? new Date(time).toISOString() : null,
    // A process its user works in says where that is. A background one leaves it as it was.
    native: { ...r, interface: background(r.entrypoint) && t && info ? userInterface(t, desktop, info) : r.entrypoint },
  };
}

// The app's record does not name a config folder, so it says nothing about an id that two of them have.
function stoppedInfo(t: Transcript, desktop: DesktopSessions): TranscriptInfo | undefined {
  if (!t.copied && t.mtimeMs < (desktop.deletedAt.get(t.sessionId) ?? 0)) return;
  return transcriptInfo(t.file, t);
}

function stoppedSession(t: Transcript, desktop: DesktopSessions, info: TranscriptInfo | undefined): Session {
  const archived = archiveFlag(t, desktop);
  return {
    id: t.sessionId,
    host: "claude-code",
    name: info?.title || null,
    folder: info?.cwd ?? "",
    state: "stopped",
    ...(archived !== undefined && { archived }),
    ...(!info && { deleted: true }),
    lastActive: new Date(t.mtimeMs).toISOString(),
    native: { transcript: t.file, configDir: t.configDir, ...info, interface: info && userInterface(t, desktop, info), desktop: !t.copied ? desktop.settings.get(t.sessionId) : undefined },
    ...(t.copied && { claude: { route: "ambiguous" as const, writers: [] } }),
  };
}

function runningSessions(all: Transcript[], desktop: DesktopSessions, running: Record[]): Session[] {
  const groups = Map.groupBy(running, (r) => r.sessionId);
  return Array.from(groups.values(), (records) => {
    const [first] = records;
    const t = all.find((t) => t.sessionId === first.sessionId);
    const ambiguous = t?.copied || (t && samePath(t.configDir) !== samePath(first.configDir)) ||
      records.some((r) => samePath(r.configDir) !== samePath(first.configDir));
    if (records.length === 1 && !ambiguous) return runningSession(first, all, desktop);
    const writers = records.map(({ pid, entrypoint, status }) => ({ pid, entrypoint, status }));
    const latest = records.reduce((a, b) => (a.statusUpdatedAt ?? a.startedAt ?? 0) > (b.statusUpdatedAt ?? b.startedAt ?? 0) ? a : b);
    const session = runningSession(latest, all, desktop);
    session.claude = { route: ambiguous ? "ambiguous" : "overlap", writers };
    delete session.attention;
    session.native = {};
    session.state = records.some((r) => r.status === "busy") ? "busy" : "alive";
    return session;
  });
}

// Running sessions, then the `limit` most recently active stopped ones.
export function listClaude(limit: number, inFolder: (f: string) => boolean, includeArchived = false, via?: string, observe?: Observe): Session[] {
  const records = liveRecords(observe);
  const all = transcripts();
  const desktop = desktopSessions(observe);
  const running = runningSessions(all, desktop, records);
  const out = running.filter((s) => inFolder(s.folder) && (includeArchived || !s.archived) && (!via || surface(s) === via));
  const ids = new Set(running.map((s) => s.id));
  const stopped = sessionList(limit, includeArchived, via);
  for (const t of all) {
    if (stopped.full) break;
    if (ids.has(t.sessionId)) continue;
    if (!t.copied && desktop.archived.get(t.sessionId) && !stopped.spaceFor(true)) continue;
    const info = stoppedInfo(t, desktop);
    if (info && inFolder(info.cwd ?? "")) stopped.add(stoppedSession(t, desktop, info));
  }
  return out.concat(stopped.sessions);
}

// Every match, archived ones too, so a prefix never comes to mean another session once one is archived.
export function findClaude(prefix: string): Session[] {
  const all = transcripts(prefix);
  const running = liveRecords().filter((r) => r.sessionId.startsWith(prefix));
  if (!all.length && !running.length) return [];
  const desktop = desktopSessions();
  const live = runningSessions(all, desktop, running);
  const ids = new Set(live.map(s => s.id));
  return live.concat(all.filter(t => !ids.has(t.sessionId)).map(t => stoppedSession(t, desktop, stoppedInfo(t, desktop))));
}

// The key file is named after the sha256 of the inbox path as Claude Code canonicalises it, which
// lower-cases a Windows pipe name. Elsewhere either spelling may be the one, so both are tried.
function peerToken(r: Record): string | undefined {
  const path = r.messagingSocketPath!;
  for (const p of new Set([path.toLowerCase(), path])) {
    const file = join(r.configDir, "sessions", `${r.pid}.${createHash("sha256").update(p).digest("hex")}.key`);
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")).peerToken;
  }
  return undefined;
}

// Claude Code's own sender writes the same three things: auth line, one JSON line, newline.
// It escapes the closing tag inside the body the same way, so the envelope parses back.
const senderName = (o: Outgoing) => o.from.name.replace(/["<>\r\n]/g, "").trim().slice(0, 64);

function envelope(o: Outgoing): string {
  const attrs: string[] = [];
  if (o.from.claudeSocket) attrs.push(`from="${udsAddress(o.from.claudeSocket)}"`);
  if (o.from.id && /^[A-Za-z0-9_-]{1,80}$/.test(o.from.id)) attrs.push(`from-session="${o.from.id}"`);
  const name = senderName(o);
  if (name) attrs.push(`from-name="${name}"`);
  if (o.from.bypass?.()) attrs.push(`from-mode="bypass"`);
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

function overlap(id: string) {
  return new Refused(`Multiple Claude processes have session ${id} open. Nothing was sent. Wait for one writer and check its context before continuing.`, "claude-overlap");
}

export function checkClaudeRoute(to: Session): void {
  if (to.claude?.route === "ambiguous")
    throw new Refused("This Claude session id belongs to multiple profiles. No profile was selected.", "ambiguous-session");
  if (to.claude?.route === "overlap") throw overlap(to.id);
}

function checkInbox(to: Session): Record {
  const records = liveRecords().filter((r) => r.sessionId === to.id);
  if (records.length > 1) throw overlap(to.id);
  const [r] = records;
  const expected = to.native as Record;
  if (!r?.messagingSocketPath || !sameOwner(r, expected) || r.messagingSocketPath !== expected.messagingSocketPath)
    throw new Refused(`Claude Code session ${to.id} has no matching inbox right now. Nothing was sent. Check cross-agent list.`, "no-inbox");
  return r;
}

export async function sendClaude(o: Outgoing, bind: (inbox: TranscriptCursor) => void): Promise<SendResult> {
  const r = checkInbox(o.to);
  const line = JSON.stringify({
    msgV: 1,
    msg_id: o.msgId,
    type: "user",
    message: { role: "user", content: envelope(o) },
    priority: "next",
    ...(o.from.claudeSocket && { from: udsAddress(o.from.claudeSocket) }),
  });
  // Windows closes a connection whose first line is not the auth line; macOS and Linux take one with or without it.
  const token = peerToken(r);
  if (!token && process.platform === "win32") throw new Refused(`Claude Code session ${o.to.id} has no inbox key, so the message was not delivered.`, "no-inbox");
  const payload = (token ? JSON.stringify({ type: "auth", token }) + "\n" : "") + line + "\n";
  const transcript = transcriptFile(r);
  const { pid, configDir, startedAt, procStart, entrypoint } = r;
  const inbox: TranscriptCursor = { file: transcript, offset: fileSize(transcript), owner: { pid, configDir, startedAt, procStart, entrypoint } };
  bind(inbox);
  await new Promise<void>((resolve, reject) => {
    const sock = connect({ path: r.messagingSocketPath! });
    let submitted = false;
    const fail = (e: Error) => reject(submitted ? new UnconfirmedDelivery(e.message) : e);
    const timer = setTimeout(() => {
      sock.destroy();
      fail(new Error(`Timed out writing to ${r.messagingSocketPath}`));
    }, 5000);
    sock.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    sock.on("connect", () => {
      try {
        checkInbox(o.to);
      } catch (e) {
        clearTimeout(timer);
        sock.destroy();
        reject(e);
        return;
      }
      submitted = true;
      sock.end(payload, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });
  const preview = {
    name: senderName(o),
    first: o.body.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "",
  };
  const until = Date.now() + 3000;
  let possibleHold = false;
  for (;;) {
    const seen = claudeReceipt(inbox, o.msgId, preview);
    if (seen?.state === "similar") possibleHold = true;
    if (seen?.state === "delivered")
      return { note: `the ${r.status === "busy" ? "busy" : "idle"} session recorded this message`, claudeInbox: inbox, turn: seen.turn };
    if (seen?.state === "held") return { state: "held", note: "the session holds the message until the user approves it there", claudeInbox: inbox };
    if (Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return {
    state: "unknown",
    note: possibleHold
      ? "Claude reports a similar message awaiting approval in the receiving session"
      : "Claude has not yet confirmed this message",
    claudeInbox: inbox,
  };
}

// Claude Code's own word through hooks/mode.ts, or in a session without the plugin the mode its latest turn opened in.
export function claudeBypasses(r: Record): boolean {
  const [id, mode] = process.env.CROSS_AGENT_CLAUDE_MODE?.split(" ") ?? [];
  if (id === r.sessionId) return mode === "bypassPermissions";
  const file = transcriptFile(r);
  return existsSync(file) && transcriptInfo(file).permissionMode === "bypassPermissions";
}

// Claude Code carries a message itself between two sessions that one account has running, and states the sender's
// mode with it. Its list leaves other accounts out, and a run without a window takes its inbox along when it ends.
export function claudeCarries(from: Sender, to: Session): boolean {
  const own = readRecords().find((r) => r.pid === from.claudePid && r.sessionId === from.id);
  const peer = to.native as Partial<Record>;
  return !!own && !!peer.messagingSocketPath && samePath(own.configDir) === samePath(peer.configDir!) &&
    !background(own.entrypoint) && !background(peer.entrypoint);
}

// The name SendMessage finds a running session by. For a name that two sessions share there is none, because
// Claude Code's list does not say which row has which id.
export function claudeName(to: Session): string | undefined {
  const { name, configDir } = to.native as Record;
  const named = readRecords().filter((r) => r.name === name && samePath(r.configDir) === samePath(configDir));
  return named.length === 1 ? name : undefined;
}

export function claudeTranscript(session: Session): string {
  return transcriptFile(session.native as Record);
}

// Claude Code names a project folder after the session's folder, every character but letters and digits turned into "-".
function transcriptFile(r: Record): string {
  const projects = join(r.configDir, "projects");
  const own = join(projects, r.cwd.replace(/[^A-Za-z0-9]/g, "-"), `${r.sessionId}.jsonl`);
  if (existsSync(own)) return own;
  for (const p of existsSync(projects) ? readdirSync(projects) : []) {
    const f = join(projects, p, `${r.sessionId}.jsonl`);
    if (existsSync(f)) return f;
  }
  return own;
}

const fileSize = (f: string) => (existsSync(f) ? statSync(f).size : 0);

type Seen = { state: "delivered"; turn: TurnTimes } | { state: "held" | "similar" };

function claudeEntry(line: string) {
  try {
    const entry = JSON.parse(line);
    if (entry && !entry.isSidechain) return entry;
  } catch {
    // Older and partially written transcripts may contain unreadable lines.
  }
}

function peerEntry(entry: any, id: string) {
  const queued = entry.type === "attachment" && entry.attachment?.type === "queued_command";
  const origin = queued ? entry.attachment.origin : entry.origin;
  return { queued, matches: origin?.kind === "peer" && origin.msg_id === id };
}

function receiptAnchor(entry: any): TranscriptCursor["anchor"] {
  if (typeof entry.uuid !== "string" || !entry.uuid) return;
  const entrypoint = typeof entry.entrypoint === "string" ? entry.entrypoint : undefined;
  return { uuid: entry.uuid, entrypoint };
}

// Busy sessions record a peer input as a queued_command attachment when Claude takes it.
// The earlier enqueue preview has no peer id and cannot confirm delivery.
// The cursor stops right after the entry found and remembers its place in the turn's UUID chain.
export function claudeReceipt(cursor: TranscriptCursor, id: string, preview?: { name: string; first: string }): Seen | undefined {
  try {
    return advanceThroughCompleteLines<Seen>(cursor, (line) => {
      if (!line.includes(id) && !(preview && line.includes("Held peer message"))) return;
      const entry = claudeEntry(line);
      if (!entry || otherEntrypoint(entry, cursor.owner?.entrypoint)) return;
      const { queued, matches } = peerEntry(entry, id);
      if ((entry.type === "user" || queued) && matches) {
        cursor.anchor = receiptAnchor(entry);
        const at = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
        // A message that opens a turn is its first entry. One taken on the way joins a turn already running.
        return { state: "delivered", turn: { ...(entry.promptId && { id: entry.promptId }), ...(at && { ...(!queued && { startedAt: at }), enteredAt: at }) } };
      }
      if (entry.type === "system" && typeof entry.content === "string" && entry.content.startsWith("Held peer message")) {
        if (matches && !entry.content.includes("finishes starting up")) return { state: "held" };
        if (preview && !entry.origin?.msg_id && similarPreview(entry.content, preview.name, preview.first)) return { state: "similar" };
      }
    });
  } catch (e) {
    if (!(e as NodeJS.ErrnoException).syscall) throw new UnconfirmedDelivery((e as Error).message);
    return;
  }
}

const interrupted = /^\[Request interrupted by user(?: for tool use)?\]$/;
const turnEntry = /"stop_reason"|"origin"|"stop_hook_summary"|"turn_duration"|\[Request interrupted by user/;

function otherEntrypoint(entry: { entrypoint?: string }, expected: string | undefined): boolean {
  return !!(expected && entry.entrypoint && entry.entrypoint !== expected);
}

// Some inboxes log only the answer. Its key can identify a reply, but cannot settle a turn.
export function answerWithoutInput(sessionId: string, owner: ClaudeOwner | undefined, receipt: Receipt): string | undefined {
  const writers = liveRecords().filter((r) => r.sessionId === sessionId);
  if (!owner || writers.length !== 1 || !sameOwner(writers[0], owner)) return;
  return advanceThroughCompleteLines({ ...receipt }, (line) => {
    if (!line.includes(receipt.key)) return;
    const entry = claudeEntry(line);
    if (entry?.type !== "assistant" || entry.parentUuid || entry.logicalParentUuid || entry.isApiErrorMessage ||
        entry.message?.model === "<synthetic>" || otherEntrypoint(entry, owner.entrypoint) ||
        (entry.sessionId && entry.sessionId !== sessionId)) return;
    return answerFromEntry(entry, receipt.key);
  });
}

function anchorBeforeCursor(cursor: TranscriptCursor, id: string): TranscriptCursor["anchor"] {
  if (cursor.offset < 2) return;
  let fd: number;
  try {
    fd = openSync(cursor.file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    let end = cursor.offset;
    const chunks: Buffer[] = [];
    while (end > 0) {
      const start = Math.max(0, end - 65536);
      const data = Buffer.allocUnsafe(end - start);
      if (readSync(fd, data, 0, data.length, start) !== data.length) return;
      const first = end === cursor.offset;
      if (first && data.at(-1) !== 10) return;
      const newline = data.lastIndexOf(10, data.length - (first ? 2 : 1));
      chunks.push(data.subarray(newline + 1, first ? data.length - 1 : data.length));
      if (newline >= 0 || start === 0) {
        const entry = claudeEntry(Buffer.concat(chunks.reverse()).toString("utf8"));
        if (!entry) return;
        const { matches, queued } = peerEntry(entry, id);
        if (matches && (queued || entry.type === "user")) return receiptAnchor(entry);
        return;
      }
      end = start;
    }
  } finally {
    closeSync(fd);
  }
}

// What became of the turn that took a message, read from the entry after the message on. A closing reply
// ends a turn unless a Stop hook sends Claude on, so the end counts once a later entry or an idle session
// confirms it. A turn that stopped with no such record is lost, never finished.
export function claudeTurn(
  entered: TranscriptCursor, sessionId: string, turn: TurnTimes, messageId?: string, observe?: (record: unknown) => void,
): TurnTimes {
  const anchor = entered.anchor ?? (messageId ? anchorBeforeCursor(entered, messageId) : undefined);
  const entrypoint = anchor?.entrypoint ?? entered.owner?.entrypoint;
  const enteredAt = Date.parse(turn.enteredAt ?? "");
  const records = liveRecords().filter((record) => record.sessionId === sessionId);
  const owner = entered.owner;
  const loneRecord = records.length === 1 ? records[0] : undefined;
  const soleMatchingWriter = loneRecord && !otherEntrypoint(loneRecord, entrypoint) &&
    !(loneRecord.startedAt !== undefined && loneRecord.startedAt > enteredAt) ? loneRecord : undefined;
  const live = owner
    ? records.find((r) => sameOwner(r, owner))
    : soleMatchingWriter;
  const canUseStatus = !!owner || !!live || records.length === 0;
  const sameEntrypoint = entrypoint ? records.filter((r) => r.entrypoint === entrypoint) : [];
  const ambiguousWriter = (!anchor && records.some((r) => r !== live)) ||
    (owner ? sameEntrypoint.some((r) => r !== live) : sameEntrypoint.length > 1);

  let last: TurnTimes | undefined;
  let worked = false;
  const branch = anchor?.uuid ? new Set([anchor.uuid]) : undefined;
  const closed = ambiguousWriter ? undefined : advanceThroughCompleteLines<TurnTimes>({ ...entered }, (line) => {
    if (branch && !line.includes('"parentUuid"') && !line.includes('"logicalParentUuid"')) return;
    const relevant = turnEntry.test(line);
    if (!branch && !relevant && !(observe && line.includes('"assistant"'))) return;
    const e = claudeEntry(line);
    if (!e || (e.sessionId && e.sessionId !== sessionId) || otherEntrypoint(e, entrypoint)) return;
    if (branch) {
      if (!branch.has(e.parentUuid ?? e.logicalParentUuid) || typeof e.uuid !== "string" || branch.has(e.uuid)) return;
      branch.add(e.uuid);
    }
    // A compact summary can predate the question and still be the parent of its reply.
    if (typeof e.timestamp === "string" && Date.parse(e.timestamp) < enteredAt) return;
    if (e.type === "assistant" && e.message?.model === "<synthetic>" && !e.isApiErrorMessage) return;
    if (e.type === "assistant" && !e.isApiErrorMessage) observe?.(e);
    if (!relevant) return;
    const at = typeof e.timestamp === "string" ? { endedAt: e.timestamp } : { endedAt: new Date().toISOString() };
    if (e.type === "assistant") {
      const stop = e.message?.stop_reason;
      worked = true;
      last = e.isApiErrorMessage ? { ...at, aborted: true } : stop && stop !== "tool_use" && stop !== "pause_turn" ? at : undefined;
    } else if (e.type === "user") {
      // Prompts taken together share one turn. After any work, a new prompt means the turn is over.
      if (e.origin?.kind) return last ?? (worked ? { lost: true } : undefined);
      const content = e.message?.content;
      const text = typeof content === "string" ? content : content?.length === 1 ? content[0]?.text : undefined;
      if (typeof text === "string" && interrupted.test(text)) return { ...at, aborted: true };
    } else if (e.type === "system" && last) {
      if (e.subtype === "turn_duration" || (e.subtype === "stop_hook_summary" && (e.preventedContinuation || !e.hookErrors?.length))) return last;
    }
  });
  if (closed) return { ...turn, ...closed };
  if (!canUseStatus) return turn;
  if (last && live?.status !== "busy") return { ...turn, ...last };
  // The host marks a session idle again when its turn is over.
  const over = !live || (live.status === "idle" && (live.statusUpdatedAt ?? 0) > enteredAt);
  return over ? { ...turn, lost: true } : turn;
}

// The warning names the sender as it claimed itself and previews the body's first line, shortened.
function similarPreview(text: string, name: string, first: string): boolean {
  const claim = /\(peer claims name: (.*?)\)[;\s]/.exec(text)?.[1] ?? "";
  if (claim !== name) return false;
  const preview = /preview: \u00ab(.*?)\u00bb/.exec(text)?.[1].replace(/\u2026$/, "").slice(0, 24) ?? "";
  return preview.length > 0 && first.startsWith(preview);
}

// On Windows the npm package's `claude` is a .cmd shim around a bundled claude.exe, and running
// the exe needs no shell. Elsewhere `claude` on PATH runs as it is.
export function claudeExe(): string | undefined {
  const win = process.platform === "win32";
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const exe = join(dir, win ? "claude.exe" : "claude");
    if (dir && existsSync(exe)) return exe;
  }
  if (!win) return undefined;
  const bundled = process.env.APPDATA && join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  return bundled && existsSync(bundled) ? bundled : undefined;
}

// The environment for Claude in one profile's folder. The caller's own sign-in counts only in the folder the caller
// works in, when nobody named a profile. Anywhere else that folder's login answers alone, so no account stands in
// for another. The default folder is left unset, as Claude Code expects.
export function claudeEnv(configDir: string, named = false): NodeJS.ProcessEnv {
  const env = agentEnv("claude-code", !named && samePath(configDir) === samePath(callerHome()));
  delete env.CLAUDE_CONFIG_DIR;
  if (samePath(configDir) !== samePath(defaultHome)) env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

// `claude auth status` prints JSON and exits 1 when not logged in.
export function claudeLogin(exe: string, configDir: string, timeoutMs: number): Promise<"in" | "out" | "no answer"> {
  return new Promise((resolve) => {
    const options = { windowsHide: true, timeout: timeoutMs, env: claudeEnv(configDir) };
    const child = execFile(exe, ["auth", "status"], options, (error, stdout) => {
      if (error?.killed) return resolve("no answer");
      try {
        resolve(JSON.parse(stdout).loggedIn === true ? "in" : "out");
      } catch {
        resolve("out");
      }
    });
    child.stdin?.end();
  });
}

export async function deliverClaudeHeadless(
  to: Session, text: string, status: (s: Step) => void, log: (s: string) => void,
): Promise<string | undefined> {
  const exe = claudeExe();
  if (!exe) throw new Error("the Claude CLI is not installed");
  const native = to.native as { configDir: string; permissionMode?: string; transcript: string; desktop?: ClaudeRunOptions };
  const mode = native.permissionMode === "bypassPermissions" ? ["--dangerously-skip-permissions"]
    : native.permissionMode ? ["--permission-mode", native.permissionMode] : [];
  const foreground = readClaudeForegroundOptions(native.transcript, to.id);
  const requested = resolveClaudeRunOptions(foreground, native.desktop);
  const observer = claudeRunObserver(native.transcript, fileSize(native.transcript), to.id);
  const env = claudeEnv(native.configDir);
  delete env.CLAUDE_CODE_EFFORT_LEVEL;
  delete env.ANTHROPIC_MODEL;
  if (liveRecords().some(r => r.sessionId === to.id))
    throw new Refused("Claude opened during the handoff. No background process was started.", "claude-opened");
  const child = spawn(exe, ["-p", "--resume", to.id, "--output-format", "stream-json", "--verbose", ...mode, ...claudeRunArgs(requested)], {
    cwd: to.folder, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env,
  });
  const run = { route: "resume" as const, entrypoint: "sdk-cli", pid: child.pid, requested };
  status({ state: "pending", detail: "Waiting for Claude to begin the requested turn outside Desktop.", claude: run });
  child.stdin.on("error", () => {});
  child.stdin.end(text);
  let err = "";
  let result: { result?: string; is_error?: boolean } | undefined;
  let started = false;
  let effective: ClaudeRunOptions | undefined;
  function report(observed?: ClaudeRunOptions) {
    if (started && (!observed || (observed.model === effective?.model && observed.effort === effective?.effort))) return;
    started = true;
    effective = observed;
    status({
      state: "started", detail: "Claude is running outside Desktop. Wait for this turn to finish before opening the session there.",
      claude: { ...run, effective },
    });
  }
  child.stderr.on("data", (d) => (err += d));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!event || (event.session_id && event.session_id !== to.id)) return;
    if (event.type === "assistant") {
      const observed = observer.observe(event);
      if (observed) report(observed);
    }
    if (event.type === "result") result = event;
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
  log(`claude -p --resume exited ${code}`);
  const final = observer.flush();
  if (final) report(final);
  if (!result)
    throw new UnconfirmedDelivery("The Claude process closed without a result for this session. Do not resend.");
  if (code === 0 && !result.is_error) return typeof result.result === "string" ? result.result.trim() || undefined : undefined;
  throw new Error(result.result || err.trim().split("\n").pop() || `claude -p --resume exited ${code}`);
}
