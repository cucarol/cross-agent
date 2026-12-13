import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { agentEnv } from "./agent-env.ts";
import { takeTurn } from "./turns.ts";
import type { Session } from "./types.ts";
import type { Queued, Step } from "./store.ts";

const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

// On Windows the npm shim is a .cmd; running its JS entry with node avoids a shell, so message
// text reaches Codex unchanged. Elsewhere `codex` on PATH runs as it is. In an Electron host this
// process's executable is the host app, which runs JS only with ELECTRON_RUN_AS_NODE, a variable
// Codex would hand on to everything it runs; the node on PATH, which installed Codex, needs none.
function codexCommand(args: string[]): [string, string[]] {
  const entry = process.platform === "win32" && process.env.APPDATA && join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  return entry && existsSync(entry) ? [process.versions.electron ? "node" : process.execPath, [entry, ...args]] : ["codex", args];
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

function displayName(r: Row): string | null {
  if (r.name) return r.name;
  const first = r.title.split("\n").find((l) => l.trim()) ?? "";
  const t = first.replace(/^#+\s*/, "").trim();
  return t.length > 70 ? t.slice(0, 70) + "…" : t || null;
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
  program?: string;
};

// Codex's own queue (`codex queue`): whichever app-server has the thread loaded runs the item as the thread's next turn.
export function queueMessage(threadId: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const [cmd, args] = codexCommand(["queue", "--thread", threadId, "--message", text]);
    // An open stdin pipe can keep `codex queue` waiting, so it gets none.
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: agentEnv() });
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

export function queuedItems(threadId: string): string[] {
  const queue = join(codexHome, "queue_1.sqlite");
  if (!existsSync(queue)) return [];
  const d = new DatabaseSync(queue, { readOnly: true, timeout: 1000 });
  try {
    return d.prepare("select id from queued_items where thread_id = ? order by queue_order").all(threadId).map((r) => String(r.id));
  } finally {
    d.close();
  }
}

export function stillQueued(itemId: string): boolean {
  const d = new DatabaseSync(join(codexHome, "queue_1.sqlite"), { readOnly: true });
  try {
    return d.prepare("select 1 from queued_items where id = ?").get(itemId) !== undefined;
  } finally {
    d.close();
  }
}

// Codex may already be watching the queue in a different process. Let the host
// claim the exact submission for deletion or report that it has already left.
export async function removeQueued(threadId: string, queuedSubmissionId: string): Promise<boolean> {
  const [cmd, args] = codexCommand(["app-server", "--listen", "stdio://"]);
  const child = spawn(cmd, args, { windowsHide: true, env: agentEnv(), stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  const timer = setTimeout(() => lines.close(), 10_000);
  let failure: Error | undefined;
  const stop = (error: Error) => {
    failure = error;
    lines.close();
  };
  child.on("error", stop);
  child.stdin.on("error", stop);
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "cross_agent", version: "1" }, capabilities: { experimentalApi: true } } });
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.id !== 1 && reply.id !== 2) continue;
      if (reply.error) throw new Error(reply.error.message);
      if (reply.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "thread/queue/delete", params: { threadId, queuedSubmissionId } });
      } else if (typeof reply.result?.deleted === "boolean") {
        return reply.result.deleted;
      }
    }
    throw failure ?? new Error("Codex did not confirm removal from its queue.");
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.stdout.destroy();
    child.unref();
  }
}

// A queued message's turn has ended once the queue no longer holds its item and the thread's last
// turn event is an end, after a turn that started since the message was queued. A missing row alone
// cannot prove completion: the app may have already taken the message to start its turn.
export function queuedTurnEnded(q: Queued): boolean {
  try {
    if (stillQueued(q.item)) return false;
  } catch (e) {
    // SQLITE_BUSY while the app removes the item tells us nothing about completion.
    if ((e as { errcode?: number }).errcode === 5) return false;
    throw e;
  }
  const file = plainPath(q.rollout);
  if (!existsSync(file)) return false;
  const size = statSync(file).size;
  const len = Math.min(size, 512 * 1024);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  readSync(fd, buf, 0, len, size - len);
  closeSync(fd);
  let startedSince = false;
  let last = "";
  for (const l of buf.toString("utf8").split("\n")) {
    const m = l.match(/"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/);
    if (!m) continue;
    last = m[1];
    if (last === "task_started" && Date.parse(/"timestamp":"([^"]+)"/.exec(l)?.[1] ?? "") >= q.at) startedSince = true;
  }
  return startedSince && last !== "task_started";
}

async function runHeadless(t: Row, job: CodexJob, status: (s: Step) => void, log: (s: string) => void): Promise<"done" | "held"> {
  const [cmd, args] = codexCommand([
    "exec", "resume", "--json", "--skip-git-repo-check",
    ...job.images.flatMap((f) => ["-i", f]),
    t.id, "-",
  ]);
  const release = await takeTurn(t.id, () =>
    status({ state: "waiting", detail: "an earlier message to this thread is still running; this one runs right after it" }),
  );
  const child = spawn(cmd, args, { cwd: plainPath(t.cwd), windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: agentEnv() });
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

// The Codex desktop app's app-server names the Codex home it serves in its command line. The app
// loads a thread that has queued items, in its own app-server, when it opens codex://threads/wake/<id>.
export function servesHome(commandLine: string, home: string, platform = process.platform): boolean {
  const win = platform === "win32";
  const app = win ? /\\WindowsApps\\OpenAI\.Codex_/i.test(commandLine) : commandLine.includes("/Codex.app/");
  if (!app || !/\sapp-server(\s|$)/.test(commandLine)) return false;
  const line = win ? commandLine.toLowerCase() : commandLine;
  const want = win ? home.toLowerCase() : home;
  for (let i = line.indexOf(want); i !== -1; i = line.indexOf(want, i + 1)) {
    const next = line[i + want.length];
    if (next === undefined || next === " " || next === '"') return true;
  }
  return false;
}

function desktopAppRunning(): boolean {
  const r =
    process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='codex.exe'\" | ForEach-Object { $_.CommandLine }"], { encoding: "utf8", windowsHide: true, timeout: 15_000 })
      : process.platform === "darwin"
        ? spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf8", timeout: 15_000 })
        : undefined;
  return !!r?.stdout?.split(/\r?\n/).some((l) => servesHome(l, resolve(codexHome)));
}

function wakeDesktopApp(threadId: string): void {
  const url = `codex://threads/wake/${threadId}`;
  if (process.platform === "win32") spawnSync("cmd.exe", ["/d", "/c", "start", '""', url], { windowsHide: true, windowsVerbatimArguments: true, env: agentEnv() });
  else spawnSync("open", ["-g", url], { env: agentEnv() });
}

// Runs detached from the sender. With the Codex desktop app running, the message goes through
// `codex queue` and the app runs it, so a headless run never shuts the app out of the thread.
// Otherwise a headless `codex exec resume` runs the turn as the thread itself, unless another
// program holds the thread, which then gets the message through the queue.
// Never both, and never twice: a headless run would also drain a queued copy.
export async function deliverCodex(job: CodexJob, status: (s: Step) => void, log: (s: string) => void): Promise<"done" | "queued"> {
  const t = findThread(job.threadId);
  if (!t) throw new Error(`Codex thread ${job.threadId} not found`);
  const app = desktopAppRunning();
  if (!app && (await runHeadless(t, job, status, log)) === "done") return "done";
  const at = Date.now();
  const item = await queueMessage(t.id, job.text);
  log(`queued as item ${item}`);
  if (app) wakeDesktopApp(t.id);
  status({
    state: "queued",
    detail: app ? "the Codex app runs the message as the thread's next turn" : "another app has the thread open; it runs the message as its next turn",
    queue: { item, rollout: t.rollout_path, at },
  });
  return "queued";
}
