import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import type { Session } from "./types.ts";

const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

// The npm shim is a .cmd; running its JS entry with this node avoids a shell, so message text reaches Codex unchanged.
function codexCommand(args: string[]): [string, string[]] {
  const entry = process.env.APPDATA && join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  return entry && existsSync(entry) ? [process.execPath, [entry, ...args]] : ["codex", args];
}
const listedSources = ["vscode", "cli", "exec", "appServer"];

type Row = {
  id: string;
  name: string | null;
  title: string;
  cwd: string;
  rollout_path: string;
  updated_at_ms: number | null;
  updated_at: number;
  sandbox_policy: string;
  approval_mode: string;
};

const stateDb = join(codexHome, "state_5.sqlite");

function db(): DatabaseSync {
  return new DatabaseSync(stateDb, { readOnly: true });
}

const plainPath = (p: string) => p.replace(/^\\\\\?\\/, "");

function displayName(r: Row): string {
  if (r.name) return r.name;
  const first = r.title.split("\n").find((l) => l.trim()) ?? "";
  const t = first.replace(/^#+\s*/, "").trim();
  return t.length > 70 ? t.slice(0, 70) + "…" : t || "(untitled)";
}

// Busy means the rollout's last turn event is a start with no end after it.
export function rolloutState(rolloutPath: string): "busy" | "idle" | "gone" {
  const file = plainPath(rolloutPath);
  if (!existsSync(file)) return "gone";
  const size = statSync(file).size;
  const len = Math.min(size, 512 * 1024);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  readSync(fd, buf, 0, len, size - len);
  closeSync(fd);
  const lines = buf.toString("utf8").split("\n").reverse();
  for (const l of lines) {
    const m = l.match(/"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/);
    if (m) return m[1] === "task_started" ? "busy" : "idle";
  }
  return "idle";
}

const columns = "*";
const notNative = new Set(["title", "first_user_message", "preview"]);

function toSession(r: Row): Session {
  return {
    id: r.id,
    host: "codex",
    name: displayName(r),
    folder: plainPath(r.cwd),
    state: rolloutState(r.rollout_path),
    lastActive: new Date(r.updated_at_ms ?? r.updated_at * 1000).toISOString(),
    native: Object.fromEntries(Object.entries(r).filter(([k]) => !notNative.has(k))),
  };
}

export function listCodex(limit: number, inFolder: (folder: string) => boolean): Session[] {
  if (!existsSync(stateDb)) return [];
  const d = db();
  const rows = d
    .prepare(
      `select ${columns} from threads
       where archived = 0 and source in (${listedSources.map(() => "?").join(",")})
       order by updated_at desc`,
    )
    .all(...listedSources) as Row[];
  d.close();
  return rows.filter((r) => inFolder(plainPath(r.cwd))).slice(0, limit).map(toSession);
}

export function findThreads(idPrefix: string): (Row & { session: Session })[] {
  if (!existsSync(stateDb)) return [];
  const d = db();
  const rows = d.prepare(`select ${columns} from threads where id like ? and archived = 0 limit 5`).all(`${idPrefix}%`) as Row[];
  d.close();
  return rows.map((r) => ({ ...r, session: toSession(r) }));
}

export function findThread(id: string): (Row & { session: Session }) | undefined {
  const rows = findThreads(id);
  return rows.length === 1 ? rows[0] : undefined;
}

export type CodexJob = {
  threadId: string;
  text: string;
  images: string[];
  statusFile: string;
};

// Codex's own queue (`codex queue`): whichever app-server has the thread loaded runs the item as the thread's next turn.
export function queueMessage(threadId: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const [cmd, args] = codexCommand(["queue", "--thread", threadId, "--message", text]);
    // An open stdin pipe can keep `codex queue` waiting, so it gets none.
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += d;
      const m = /Queued message (\S+) for thread/.exec(out);
      if (!m) return;
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve(m[1]);
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", () => reject(new Error(`codex queue failed: ${(err || out).trim().split("\n").pop()}`)));
  });
}

export function stillQueued(itemId: string): boolean {
  const d = new DatabaseSync(join(codexHome, "queue_1.sqlite"), { readOnly: true });
  const row = d.prepare("select 1 from queued_items where id = ?").get(itemId);
  d.close();
  return row !== undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function untilIdleAfter(rolloutPath: string, since: number): Promise<void> {
  for (;;) {
    await sleep(3000);
    if (rolloutState(rolloutPath) === "idle" && statSync(plainPath(rolloutPath)).mtimeMs > since) return;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// A headless run takes whatever is queued for its thread when its turn ends, records it, then
// exits and aborts that turn. So cross-agent's own runs on one thread go one at a time, in the
// order they were sent, and a message sent during a run waits for it instead of being queued.
async function takeTurn(threadId: string, onWait: () => void): Promise<() => void> {
  const dir = join(homedir(), ".cross-agent", "codex", threadId);
  mkdirSync(dir, { recursive: true });
  const mine = `${Date.now().toString().padStart(15, "0")}-${process.pid}`;
  writeFileSync(join(dir, mine), "");
  const release = () => rmSync(join(dir, mine), { force: true });
  let waited = false;
  for (;;) {
    let ahead = false;
    for (const f of readdirSync(dir)) {
      if (f >= mine) continue;
      // A run that died leaves its ticket behind.
      if (alive(+f.split("-")[1])) ahead = true;
      else rmSync(join(dir, f), { force: true });
    }
    if (!ahead) return release;
    if (!waited) onWait();
    waited = true;
    await sleep(1000);
  }
}

// Lines of the rollout written at or after `since`, from its last 4 MB.
function rolloutSince(rolloutPath: string, since: number): any[] {
  const file = plainPath(rolloutPath);
  const size = statSync(file).size;
  const len = Math.min(size, 4 * 1024 * 1024);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  readSync(fd, buf, 0, len, size - len);
  closeSync(fd);
  const out: any[] = [];
  for (const l of buf.toString("utf8").split("\n")) {
    try {
      const j = JSON.parse(l);
      if (Date.parse(j.timestamp) >= since) out.push(j);
    } catch {}
  }
  return out;
}

// How the queued turn that carried `text` ended: "aborted" when it ended before any output, which
// is what a headless `codex exec` holder does to an item it takes while exiting.
function queuedTurnEnd(rolloutPath: string, since: number, text: string): "answered" | "aborted" {
  const lines = rolloutSince(rolloutPath, since);
  for (let i = 0; i < lines.length; i++) {
    const p = lines[i].payload;
    if (lines[i].type !== "event_msg" || p?.type !== "task_started" || p.turn_attribution?.turn_trigger !== "queue") continue;
    let ours = false;
    let output = false;
    for (let k = i + 1; k < lines.length; k++) {
      const q = lines[k].payload;
      if (lines[k].type === "event_msg" && (q?.type === "task_complete" || q?.type === "turn_aborted" || q?.type === "task_started")) {
        if (ours) return q.type === "turn_aborted" && !output ? "aborted" : "answered";
        break;
      }
      if (lines[k].type !== "response_item") continue;
      if (q?.type === "message" && q.role === "user" && q.content?.some((c: any) => c.text === text)) ours = true;
      else if (q?.type !== "message" || q.role === "assistant") output = true;
    }
  }
  return "answered";
}

// Takes a queued item back. Deleting the row succeeds only while nobody has taken it.
function unqueue(itemId: string): boolean {
  const d = new DatabaseSync(join(codexHome, "queue_1.sqlite"));
  try {
    d.exec("PRAGMA busy_timeout = 5000");
    return d.prepare("delete from queued_items where id = ?").run(itemId).changes === 1;
  } finally {
    d.close();
  }
}

// "answered" once a holder ran the item; "unread" when nobody will: the item sat while the thread
// stayed idle (a live holder takes one within a fraction of a second of going idle), or the holder
// took it and aborted the turn as it exited.
async function watchQueued(rolloutPath: string, itemId: string, queuedAt: number, text: string): Promise<"answered" | "unread"> {
  for (;;) {
    await sleep(1000);
    if (stillQueued(itemId)) {
      const quiet = Date.now() - statSync(plainPath(rolloutPath)).mtimeMs > 3000;
      if (Date.now() - queuedAt > 3000 && quiet && rolloutState(rolloutPath) === "idle" && unqueue(itemId)) return "unread";
      continue;
    }
    await untilIdleAfter(rolloutPath, queuedAt);
    return queuedTurnEnd(rolloutPath, queuedAt, text) === "aborted" ? "unread" : "answered";
  }
}

async function runHeadless(t: Row, job: CodexJob, status: (s: object) => void, log: (s: string) => void): Promise<"done" | "held"> {
  const [cmd, args] = codexCommand([
    "exec", "resume", "--json", "--skip-git-repo-check",
    ...job.images.flatMap((f) => ["-i", f]),
    t.id, "-",
  ]);
  const release = await takeTurn(t.id, () =>
    status({ state: "waiting", detail: "an earlier message to this thread is still running; this one runs right after it" }),
  );
  const child = spawn(cmd, args, { cwd: plainPath(t.cwd), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(job.text);
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.includes('"type":"turn.started"')) status({ state: "started", detail: "nobody had the thread open; it runs the message now" });
  });
  const code: number = await new Promise((r) => child.on("exit", (c) => r(c ?? 1)));
  release();
  log(`codex exec resume exited ${code}`);
  if (code === 0) return "done";
  if (/active writer|live local writer/i.test(err)) return "held";
  throw new Error(err.trim().split("\n").pop() ?? `codex exec resume exited ${code}`);
}

// Runs detached from the sender. A headless `codex exec resume` runs the turn as the thread itself;
// when another program (Codex desktop) holds the thread, that program gets the message through `codex queue`.
// Never both at once: a headless run would also drain a queued copy and the message would be handled twice.
// A queued message nobody will read is taken back and run headless.
export async function deliverCodex(job: CodexJob, status: (s: object) => void, log: (s: string) => void): Promise<void> {
  const t = findThread(job.threadId);
  if (!t) throw new Error(`Codex thread ${job.threadId} not found`);
  for (;;) {
    if ((await runHeadless(t, job, status, log)) === "done") return;
    const itemId = await queueMessage(t.id, job.text);
    const queuedAt = Date.now();
    status({ state: "queued", itemId, detail: "another app has the thread open; it runs the message as its next turn" });
    if ((await watchQueued(t.rollout_path, itemId, queuedAt, job.text)) === "answered") return;
    log(`queued item ${itemId} had no reader; running it headless`);
  }
}
