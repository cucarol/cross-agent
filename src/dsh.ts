import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { type Outgoing, Refused, type SendResult, type Session, UnconfirmedDelivery } from "./types.ts";

const dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");
const inboxDir = join(homedir(), ".cross-agent", "dsh");

type Header = { type: "session"; id: string; cwd?: string; createdAt?: number; origin?: string; parentSession?: string; [k: string]: unknown };
type Event = { type: string; time?: number; data?: any };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Each append is its own zstd frame, and Node's decoder stops after the first one.
function frames(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let p = 0;
  while (p + 4 <= buf.length) {
    const magic = buf.readUInt32LE(p);
    if ((magic & 0xfffffff0) === 0x184d2a50) {
      p += 8 + buf.readUInt32LE(p + 4);
      continue;
    }
    if (magic !== 0xfd2fb528) break;
    let i = p + 4;
    const fhd = buf[i++];
    const single = (fhd >> 5) & 1;
    if (!single) i++;
    i += [0, 1, 2, 4][fhd & 3];
    i += [single, 2, 4, 8][fhd >> 6];
    for (let last = 0; !last && i + 3 <= buf.length; ) {
      const h = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16);
      last = h & 1;
      i += 3 + (((h >> 1) & 3) === 1 ? 1 : h >> 3);
    }
    if ((fhd >> 2) & 1) i += 4;
    out.push(buf.subarray(p, i));
    p = i;
  }
  return out;
}

function decode(frame: Buffer): any[] {
  const out: any[] = [];
  for (const line of zstdDecompressSync(frame).toString("utf8").split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

type Log = { header: Header; tail: (want: (e: Event) => boolean) => Event | undefined; last: () => Event | undefined };

function openLog(file: string): Log | undefined {
  const fs = frames(readFileSync(file));
  if (!fs.length) return undefined;
  const header = decode(fs[0])[0] as Header;
  if (header?.type !== "session") return undefined;
  const tail = (want: (e: Event) => boolean) => {
    for (let k = fs.length - 1; k >= 0; k--) {
      const evs = decode(fs[k]);
      for (let j = evs.length - 1; j >= 0; j--) if (evs[j].type !== "session" && want(evs[j])) return evs[j];
    }
    return undefined;
  };
  return { header, tail, last: () => tail(() => true) };
}

function logFiles(): string[] {
  const root = join(dshHome, "sessions");
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const ws of readdirSync(root)) {
    let dirs: string[];
    try {
      dirs = readdirSync(join(root, ws));
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.startsWith("session-")) continue;
      let names: string[];
      try {
        names = readdirSync(join(root, ws, d));
      } catch {
        continue;
      }
      const log = names.filter((n) => /^session\.v\d+\.jsonl\.zstd$/.test(n)).sort().at(-1);
      if (log) out.push(join(root, ws, d, log));
    }
  }
  return out;
}

function cachedTitle(id: string): string | undefined {
  try {
    const j = JSON.parse(readFileSync(join(dshHome, "storages", "session_projcache", "sessions", `${id}.json`), "utf8"));
    const t = j?.record?.rows?.title?.val;
    return typeof t === "string" && t ? t : undefined;
  } catch {
    return undefined;
  }
}

function toSession(log: Log): Session {
  const h = log.header;
  const turn = log.tail((e) => e.type === "turn/start" || e.type === "turn/end");
  const last = log.last();
  const title = cachedTitle(h.id) ?? log.tail((e) => e.type === "session/title")?.data?.title;
  const t = last?.time ?? h.createdAt;
  const { type: _type, ...native } = h;
  return {
    id: h.id,
    host: "dsh",
    name: title || null,
    folder: h.cwd ?? "",
    state: turn?.type === "turn/start" ? "busy" : "idle",
    lastActive: t ? new Date(t).toISOString() : null,
    native,
  };
}

// Sessions sorted by last activity; subagent sessions are left out, as they are for Codex.
export function listDsh(limit: number, inFolder: (f: string) => boolean): Session[] {
  const logs = logFiles()
    .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  const out: Session[] = [];
  for (const { file } of logs) {
    if (out.length >= limit) break;
    let log: Log | undefined;
    try {
      log = openLog(file);
    } catch {
      continue;
    }
    if (!log || log.header.origin === "subagent" || log.header.parentSession) continue;
    if (!inFolder(log.header.cwd ?? "")) continue;
    out.push(toSession(log));
  }
  return out;
}

export function findDsh(prefix: string): Session[] {
  const id = prefix.startsWith("session-") ? prefix : `session-${prefix}`;
  return listDsh(Infinity, () => true).filter((s) => s.id.startsWith(id) || s.id.startsWith(prefix));
}

function sessionLog(id: string): Log | undefined {
  for (const file of logFiles()) if (file.includes(id)) return openLog(file);
  return undefined;
}

// True once a turn that started after `since` has ended, or the log is gone. A session busy
// when the message came ends its current turn first; the message's turn starts after that.
export function dshTurnEnded(id: string, since: number): boolean {
  const log = sessionLog(id);
  if (!log) return true;
  const latest = log.tail((e) => e.type === "turn/end" || e.type === "turn/start");
  const start = log.tail((e) => e.type === "turn/start");
  return latest?.type === "turn/end" && (start?.time ?? 0) > since;
}

type Inbox = { pid: number; pipe: string; token: string; startedAt: number };

function inboxes(): Inbox[] {
  if (!existsSync(inboxDir)) return [];
  const out: Inbox[] = [];
  for (const f of readdirSync(inboxDir)) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const r = JSON.parse(readFileSync(join(inboxDir, f), "utf8")) as Inbox;
      // A host that was killed leaves its record behind, and outside Windows its socket file too.
      if (alive(r.pid)) out.push(r);
      else {
        rmSync(join(inboxDir, f), { force: true });
        if (process.platform !== "win32" && r.pipe.startsWith(inboxDir)) rmSync(r.pipe, { force: true });
      }
    } catch {}
  }
  return out;
}

type Reply = { ok: boolean; how?: "live" | "resumed" | "busy"; code?: string; error?: string };

function ask(inbox: Inbox, session: string, text: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const sock = connect({ path: inbox.pipe });
    let buf = "";
    let submitted = false;
    const fail = (e: Error) => reject(submitted ? new UnconfirmedDelivery(e.message) : e);
    const timer = setTimeout(() => {
      sock.destroy();
      fail(new Error(`DSH host ${inbox.pid} did not answer`));
    }, 60_000);
    sock.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    sock.on("data", (c) => (buf += c));
    sock.on("end", () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(buf);
        if (typeof reply?.ok !== "boolean") throw new Error("Missing delivery result");
        resolve(reply);
      } catch {
        fail(new Error(`DSH host ${inbox.pid} answered: ${buf.slice(0, 200)}`));
      }
    });
    sock.on("connect", () => {
      submitted = true;
      sock.write(JSON.stringify({ token: inbox.token, session, text }) + "\n");
    });
  });
}

// One DSH process may write a session at a time, so only the host that has it open, or the
// first that can resume it, takes the message; the others answer "writer-held".
export async function sendDsh(o: Outgoing): Promise<SendResult> {
  const hosts = inboxes().sort((a, b) => a.startedAt - b.startedAt);
  if (!hosts.length)
    throw new Refused("No DeepSeek Harness host with the cross-agent plugin is running, so the session cannot be reached. Start DeepSeek Harness, then send again.", "no-dsh");
  const refusals: string[] = [];
  for (const h of hosts) {
    let r: Reply;
    try {
      r = await ask(h, o.to.id, o.body);
    } catch (e) {
      if (e instanceof UnconfirmedDelivery) throw e;
      refusals.push(`host ${h.pid}: ${(e as Error).message}`);
      continue;
    }
    if (r.ok) {
      return {
        note:
          r.how === "busy"
            ? "the session is busy: it reads the message at its next step"
            : r.how === "resumed"
            ? "the session was not open: the DSH host resumed it and it starts a turn on the message"
            : "the session was idle: it starts a turn on the message",
      };
    }
    refusals.push(`host ${h.pid}: ${r.code}: ${r.error}`);
  }
  throw new Error(`No DSH host took the message (${refusals.join("; ")}).`);
}
