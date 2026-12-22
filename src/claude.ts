import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { agentEnv } from "./agent-env.ts";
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

type Transcript = { sessionId: string; file: string; mtime: number; configDir: string };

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
  const seen = new Set<string>();
  return out.sort((x, y) => y.mtime - x.mtime).filter((t) => !seen.has(t.sessionId) && !!seen.add(t.sessionId));
}

function runningSession(r: Record, title: () => string | undefined): Session {
  const t = r.statusUpdatedAt ?? r.updatedAt ?? r.startedAt;
  return {
    id: r.sessionId,
    host: "claude-code",
    name: r.name || title() || null,
    folder: r.cwd,
    state: !r.messagingSocketPath ? "alive" : r.status === "idle" || r.status === "busy" ? r.status : "alive",
    lastActive: t ? new Date(t).toISOString() : null,
    native: r,
  };
}

// A session whose process has stopped has no inbox, but `claude -p --resume` can run its next turn.
function stoppedSession(t: Transcript, info: ReturnType<typeof transcriptInfo>): Session {
  return {
    id: t.sessionId,
    host: "claude-code",
    name: info.title || null,
    folder: info.cwd ?? "",
    state: "stopped",
    lastActive: new Date(t.mtime).toISOString(),
    native: { transcript: t.file, configDir: t.configDir, ...info },
  };
}

const titleOf = (all: Transcript[], id: string) => () => {
  const t = all.find((x) => x.sessionId === id);
  return t && transcriptInfo(t.file).title;
};

// Running sessions, then the `limit` most recently active stopped ones.
export function listClaude(limit: number, inFolder: (f: string) => boolean): Session[] {
  const running = liveRecords();
  const all = transcripts();
  const out = running.filter((r) => inFolder(r.cwd)).map((r) => runningSession(r, titleOf(all, r.sessionId)));
  const ids = new Set(running.map((r) => r.sessionId));
  let stopped = 0;
  for (const t of all) {
    if (stopped >= limit) break;
    if (ids.has(t.sessionId)) continue;
    const info = transcriptInfo(t.file);
    if (!inFolder(info.cwd ?? "")) continue;
    out.push(stoppedSession(t, info));
    stopped++;
  }
  return out;
}

export function findClaude(prefix: string): Session[] {
  const running = liveRecords();
  const all = transcripts();
  const out = running.filter((r) => r.sessionId.startsWith(prefix)).map((r) => runningSession(r, titleOf(all, r.sessionId)));
  const ids = new Set(running.map((r) => r.sessionId));
  for (const t of all) if (t.sessionId.startsWith(prefix) && !ids.has(t.sessionId)) out.push(stoppedSession(t, transcriptInfo(t.file)));
  return out;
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
  const start = fileSize(transcript);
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
  const busy = r.status === "busy";
  const held = await watchInbox(transcript, start, line, o, Date.now() + 3000).catch((e) => {
    throw new UnconfirmedDelivery(`Claude took the write but its inbox status is unknown: ${(e as Error).message}`);
  });
  if (held === "held") return { state: "held", note: "the session holds the message until the user approves it there; a session started in bypass mode takes messages unasked" };
  if (held === "starting") return { note: "the session is still starting: it takes the message once it is up" };
  return {
    note: busy
      ? "the session is busy: it reads the message between tool calls or after its turn"
      : "the session was idle: it starts a turn on the message",
  };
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

// A session writes a message it accepts into its transcript's queue within milliseconds, and one it holds for
// the user's approval as a warning line within about a second. Seeing neither by the deadline leaves the
// message delivered, since the session took it on its inbox.
async function watchInbox(file: string, start: number, line: string, o: Outgoing, deadline: number): Promise<"taken" | "held" | "starting" | undefined> {
  const content = JSON.parse(line).message.content as string;
  const name = senderName(o);
  const first = o.body.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l) ?? "";
  let pos = start;
  let rest = "";
  for (;;) {
    const size = fileSize(file);
    if (size > pos) {
      const fd = openSync(file, "r");
      const buf = Buffer.alloc(size - pos);
      readSync(fd, buf, 0, buf.length, pos);
      closeSync(fd);
      pos = size;
      const lines = (rest + buf.toString("utf8")).split("\n");
      rest = lines.pop()!;
      for (const l of lines) {
        let e: any;
        try {
          e = JSON.parse(l);
        } catch {
          continue;
        }
        if (e.type === "queue-operation" && e.operation === "enqueue" && e.content === content) return "taken";
        if (e.type === "user" && typeof e.message?.content === "string" && e.message.content.includes(content)) return "taken";
        if (e.type === "system" && typeof e.content === "string" && e.content.startsWith("Held peer message") && heldOurs(e.content, name, first))
          return /finishes starting up/.test(e.content) ? "starting" : "held";
      }
    }
    if (Date.now() >= deadline) return undefined;
    await new Promise((r) => setTimeout(r, 100));
  }
}

// The warning names the sender as it claimed itself and previews the body's first line, shortened.
function heldOurs(text: string, name: string, first: string): boolean {
  const claim = /\(peer claims name: (.*?)\)[;\s]/.exec(text)?.[1] ?? "";
  if (claim !== name) return false;
  const preview = /preview: \u00ab(.*?)\u00bb/.exec(text)?.[1].replace(/\u2026$/, "").slice(0, 24) ?? "";
  return first.startsWith(preview);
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
