import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { agentEnv } from "./agent-env.ts";
import { advanceThroughCompleteLines, type TranscriptCursor } from "./answers.ts";
import { desktopSessions, type DesktopSessions } from "./claude-desktop.ts";
import { sessionList } from "./session-list.ts";
import type { TurnTimes } from "./turn-result.ts";
import { takeTurn } from "./turns.ts";
import { type Outgoing, Refused, type SendResult, type Session, UnconfirmedDelivery } from "./types.ts";
import { replaceFile, type Step } from "./store.ts";

const defaultHome = join(homedir(), ".claude");
const samePath = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

// Each Claude account keeps its sessions in its own config folder: ~/.claude, or another one set with
// CLAUDE_CONFIG_DIR, conventionally ~/.claude-<name>. Every such folder is read, so a session started
// under another account can be listed and reached too.
function claudeHomes(): string[] {
  const homes = [process.env.CLAUDE_CONFIG_DIR ?? defaultHome, defaultHome];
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
  configDir: string;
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
function liveRecords(): Record[] {
  const out: Record[] = [];
  for (const configDir of claudeHomes()) {
    const dir = join(configDir, "sessions");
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

export function readRecord(sessionId: string): Record | undefined {
  return readRecords().find((r) => r.sessionId === sessionId);
}

type TranscriptInfo = { title?: string; cwd?: string; permissionMode?: string };

// Listing reads every recent transcript, so what each one holds is kept until the file changes.
const cacheFile = join(homedir(), ".cross-agent", "transcripts.json");
let cache: { [file: string]: { size: number; mtime: number; info: TranscriptInfo } } | undefined;
let cacheChanged = false;

function transcriptInfo(file: string): TranscriptInfo {
  if (!cache) {
    try {
      cache = JSON.parse(readFileSync(cacheFile, "utf8"));
    } catch {}
    cache ??= {};
    process.once("exit", saveCache);
  }
  const { size, mtimeMs } = statSync(file);
  const hit = cache[file];
  if (hit && hit.size === size && hit.mtime === mtimeMs) return hit.info;
  const info = readTranscriptInfo(file, size);
  cache[file] = { size, mtime: mtimeMs, info };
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

// Transcripts grow to gigabytes, so only their first 256 KB and last 1 MB are read.
function readTranscriptInfo(file: string, size: number): TranscriptInfo {
  const fd = openSync(file, "r");
  const read = (start: number, len: number) => {
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    return buf.toString("utf8").split("\n");
  };
  const headLen = Math.min(size, 256 * 1024);
  const tailLen = Math.min(size - headLen, 1024 * 1024);
  const lines = [...read(0, headLen), ...(tailLen > 0 ? read(size - tailLen, tailLen) : [])];
  closeSync(fd);
  const info: TranscriptInfo = {};
  // Parsing every line took a second and a half over a hundred transcripts, so lines are parsed from the end, and only while a field is still missing.
  for (let i = lines.length - 1; i >= 0 && !(info.title && info.cwd && info.permissionMode); i--) {
    const line = lines[i];
    if (!line.startsWith("{")) continue;
    const wants =
      (!info.title && line.includes('"custom-title"')) ||
      (!info.cwd && line.includes('"cwd"')) ||
      (!info.permissionMode && line.includes('"permissionMode"'));
    if (!wants) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (!info.title && j.type === "custom-title" && j.customTitle) info.title = j.customTitle;
    if (!info.cwd && typeof j.cwd === "string") info.cwd = j.cwd;
    if (!info.permissionMode && j.type === "user" && typeof j.permissionMode === "string") info.permissionMode = j.permissionMode;
  }
  return info;
}

// copied: another account's config folder has a session with the same id.
type Transcript = { sessionId: string; file: string; mtime: number; configDir: string; copied?: true };

function transcripts(): Transcript[] {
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
        if (!m) continue;
        const file = join(projects, p, n);
        out.push({ sessionId: m[1], file, mtime: statSync(file).mtimeMs, configDir });
      }
    }
  }
  // One session can have a transcript in two project folders (a folder reached by two paths); the newest one counts.
  const seen = new Map<string, Transcript>();
  for (const t of out.sort((x, y) => y.mtime - x.mtime)) {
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

function runningSession(r: Record, all: Transcript[], desktop: DesktopSessions): Session {
  const t = all.find(x => x.sessionId === r.sessionId && samePath(x.configDir) === samePath(r.configDir));
  const archived = archiveFlag(t, desktop, true);
  const time = r.statusUpdatedAt ?? r.updatedAt ?? r.startedAt;
  return {
    id: r.sessionId,
    host: "claude-code",
    name: r.name || (t && transcriptInfo(t.file).title) || null,
    folder: r.cwd,
    state: !r.messagingSocketPath ? "alive" : r.status === "idle" || r.status === "busy" ? r.status : "alive",
    ...(archived !== undefined && { archived }),
    lastActive: time ? new Date(time).toISOString() : null,
    native: r,
  };
}

// A session whose process has stopped has no inbox, but `claude -p --resume` can run its next turn.
// The app's record does not name a config folder, so it says nothing about an id that two of them have.
function stoppedSession(t: Transcript, desktop: DesktopSessions, archived: boolean | undefined): Session {
  const deleted = !t.copied && t.mtime < (desktop.deletedAt.get(t.sessionId) ?? 0);
  const info = deleted ? {} : transcriptInfo(t.file);
  return {
    id: t.sessionId,
    host: "claude-code",
    name: info.title || null,
    folder: info.cwd ?? "",
    state: "stopped",
    ...(archived !== undefined && { archived }),
    ...(deleted && { deleted: true }),
    lastActive: new Date(t.mtime).toISOString(),
    native: { transcript: t.file, configDir: t.configDir, ...info },
  };
}

// Running sessions, then the `limit` most recently active stopped ones.
export function listClaude(limit: number, inFolder: (f: string) => boolean, includeArchived = false): Session[] {
  const running = liveRecords();
  const all = transcripts();
  const desktop = desktopSessions();
  const out = running.filter((r) => inFolder(r.cwd)).map((r) => runningSession(r, all, desktop))
    .filter((s) => includeArchived || !s.archived);
  const ids = new Set(running.map((r) => r.sessionId));
  const stopped = sessionList(limit, includeArchived);
  for (const t of all) {
    if (stopped.full) break;
    if (ids.has(t.sessionId)) continue;
    const archived = archiveFlag(t, desktop);
    if (!stopped.spaceFor(archived)) continue;
    const session = stoppedSession(t, desktop, archived);
    if (session.deleted || !inFolder(session.folder)) continue;
    stopped.add(session);
  }
  return out.concat(stopped.sessions);
}

// Every match, archived ones too, so a prefix never comes to mean another session once one is archived.
export function findClaude(prefix: string): Session[] {
  const all = transcripts();
  const running = liveRecords();
  const ids = new Set(running.map((r) => r.sessionId));
  const live = running.filter((r) => r.sessionId.startsWith(prefix));
  const stopped = all.filter((t) => t.sessionId.startsWith(prefix) && !ids.has(t.sessionId));
  if (!live.length && !stopped.length) return [];
  const desktop = desktopSessions();
  return [
    ...live.map((r) => runningSession(r, all, desktop)),
    ...stopped.map((t) => stoppedSession(t, desktop, archiveFlag(t, desktop))),
  ];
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

export async function sendClaude(o: Outgoing): Promise<SendResult> {
  const r = readRecord(o.to.id);
  if (!r) throw new Refused(`Claude Code session ${o.to.id} has no inbox right now, so the message was not delivered. Run: cross-agent list`, "no-inbox");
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
  if (!token && process.platform === "win32") throw new Error(`Claude Code session ${o.to.id} has no inbox key, so the message was not delivered.`);
  const payload = (token ? JSON.stringify({ type: "auth", token }) + "\n" : "") + line + "\n";
  const transcript = transcriptFile(r);
  const inbox = { file: transcript, offset: fileSize(transcript) };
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

// The mode of the session's latest turn.
export function claudeBypasses(r: Record): boolean {
  const file = transcriptFile(r);
  return existsSync(file) && transcriptInfo(file).permissionMode === "bypassPermissions";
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

// Busy sessions record a peer input as a queued_command attachment when Claude takes it.
// The earlier enqueue preview has no peer id and cannot confirm delivery.
// The cursor stops right after the entry found, where claudeTurn goes on reading.
export function claudeReceipt(cursor: TranscriptCursor, id: string, preview?: { name: string; first: string }): Seen | undefined {
  try {
    return advanceThroughCompleteLines<Seen>(cursor, (line) => {
      if (!line.includes(id) && !(preview && line.includes("Held peer message"))) return;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return;
      }
      if (entry?.isSidechain) return;
      const queued = entry?.type === "attachment" && entry.attachment?.type === "queued_command";
      const origin = queued ? entry.attachment.origin : entry?.origin;
      const matches = origin?.kind === "peer" && origin.msg_id === id;
      if ((entry?.type === "user" || queued) && matches) {
        const at = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
        // A message that opens a turn is its first entry. One taken on the way joins a turn already running.
        return { state: "delivered", turn: { ...(entry.promptId && { id: entry.promptId }), ...(at && { ...(!queued && { startedAt: at }), enteredAt: at }) } };
      }
      if (entry?.type === "system" && typeof entry.content === "string" && entry.content.startsWith("Held peer message")) {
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

// What became of the turn that took a message, read from the entry after the message on. A closing reply
// ends a turn unless a Stop hook sends Claude on, so the end counts once a later entry or an idle session
// confirms it. A turn that stopped with no such record is lost, never finished.
export function claudeTurn(entered: TranscriptCursor, sessionId: string, turn: TurnTimes): TurnTimes {
  let last: TurnTimes | undefined;
  let worked = false;
  const closed = advanceThroughCompleteLines<TurnTimes>({ ...entered }, (line) => {
    if (!turnEntry.test(line)) return;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e?.isSidechain) return;
    const at = typeof e?.timestamp === "string" ? { endedAt: e.timestamp } : { endedAt: new Date().toISOString() };
    if (e?.type === "assistant") {
      const stop = e.message?.stop_reason;
      worked = true;
      last = e.isApiErrorMessage ? { ...at, aborted: true } : stop && stop !== "tool_use" && stop !== "pause_turn" ? at : undefined;
    } else if (e?.type === "user") {
      // Prompts taken together share one turn. After any work, a new prompt means the turn is over.
      if (e.origin?.kind) return last ?? (worked ? { lost: true } : undefined);
      const content = e.message?.content;
      const text = typeof content === "string" ? content : content?.length === 1 ? content[0]?.text : undefined;
      if (typeof text === "string" && interrupted.test(text)) return { ...at, aborted: true };
    } else if (e?.type === "system" && last) {
      if (e.subtype === "turn_duration" || (e.subtype === "stop_hook_summary" && (e.preventedContinuation || !e.hookErrors?.length))) return last;
    }
  });
  if (closed) return { ...turn, ...closed };
  const live = liveRecords().find((r) => r.sessionId === sessionId);
  if (last && live?.status !== "busy") return { ...turn, ...last };
  // The host marks a session idle again when its turn is over.
  const over = !live || (live.status === "idle" && !!turn.enteredAt && (live.statusUpdatedAt ?? 0) > Date.parse(turn.enteredAt));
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

// The headless run starts from a session's process, which marks itself as running in Claude Code.
// It runs under the account whose folder holds the session; the default folder is left unset, as Claude Code expects.
function headlessEnv(configDir: string): NodeJS.ProcessEnv {
  const env = agentEnv();
  for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CONFIG_DIR"]) delete env[k];
  if (samePath(configDir) !== samePath(defaultHome)) env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

// `claude auth status` prints JSON and exits 1 when not logged in.
export function claudeLogin(exe: string, configDir: string, timeoutMs: number): Promise<"in" | "out" | "no answer"> {
  return new Promise((resolve) => {
    const options = { windowsHide: true, timeout: timeoutMs, env: headlessEnv(configDir) };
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

// The program that ran a session, as its transcript records it: "claude-desktop" for the Claude desktop app.
export function claudeEntrypoint(transcript: string): string | undefined {
  try {
    const fd = openSync(transcript, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    return /"entrypoint":"([^"]+)"/.exec(buf.toString("utf8", 0, n))?.[1];
  } catch {
    return undefined;
  }
}

export type ClaudeJob = { sessionId: string; text: string; cwd: string; configDir: string; permissionMode?: string; returnAnswer?: boolean };

// Runs detached from the sender: the message becomes the session's next turn, in its own folder
// and with its last permission mode, as `codex exec resume` does for a Codex thread.
export async function deliverClaudeHeadless(job: ClaudeJob, status: (s: Step) => void, log: (s: string) => void, permit: () => boolean): Promise<string | undefined> {
  const exe = claudeExe();
  if (!exe) throw new Error("the Claude CLI is not installed");
  const mode =
    job.permissionMode === "bypassPermissions" ? ["--dangerously-skip-permissions"] : job.permissionMode ? ["--permission-mode", job.permissionMode] : [];
  const release = await takeTurn(job.sessionId, () =>
    status({ state: "waiting", detail: "an earlier message to this session is still running; this one runs right after it" }),
  );
  try {
    if (!permit()) return;
    const child = spawn(exe, ["-p", "--resume", job.sessionId, "--output-format", "stream-json", "--verbose", ...mode], {
      cwd: job.cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: headlessEnv(job.configDir),
    });
    child.stdin.on("error", () => {}); // The host may close input as it refuses the run.
    child.stdin.end(job.text);
    let err = "";
    let result: { result?: string; is_error?: boolean } | undefined;
    child.stderr.on("data", (d) => (err += d));
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line.includes('"type":"system"')) status({ state: "started", detail: "the session was not running; it runs the message now, headless" });
      if (!line.includes('"result"')) return;
      try {
        const event = JSON.parse(line);
        if (event.type === "result") result = event;
      } catch {
        /* Non-JSON diagnostics are not answers. */
      }
    });
    // close follows the last line of stdout, even for a large final answer.
    const code: number = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    log(`claude -p --resume exited ${code}`);
    if (code === 0 && !result?.is_error) return job.returnAnswer && typeof result?.result === "string" ? result.result.trim() || undefined : undefined;
    const why = result?.result || err.trim().split("\n").pop();
    throw new Error(why || `claude -p --resume exited ${code}`);
  } finally {
    release();
  }
}
