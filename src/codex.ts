import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { agentEnv } from "./agent-env.ts";
import { queuedResult, type TurnResult } from "./turn-result.ts";
import { takeTurn } from "./turns.ts";
import { type Session, UnconfirmedDelivery } from "./types.ts";
import { matchesTicket, readOutcome, type Queued, type QueueItem, type Step } from "./store.ts";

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
  msgId: string;
  threadId: string;
  text: string;
  images: string[];
  program?: string;
};

// Codex's own queue (`codex queue`): whichever app-server has the thread loaded runs the item as the thread's next turn.
function legacyQueue(threadId: string, text: string): Promise<string> {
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
    child.on("error", reject);
    child.on("exit", () => reject(new UnconfirmedDelivery(`codex queue failed: ${(err || out).trim().split("\n").pop()}`)));
  });
}

export function queuedItems(threadId: string): QueueItem[] {
  const queue = join(codexHome, "queue_1.sqlite");
  if (!existsSync(queue)) return [];
  const d = new DatabaseSync(queue, { readOnly: true, timeout: 500 });
  try {
    return d
      .prepare(
        `SELECT id, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.UserInput.client_id') END AS client
      FROM queued_items WHERE thread_id = ? ORDER BY queue_order`,
      )
      .all(threadId)
      .map((r) => ({ item: String(r.id), clientId: typeof r.client === "string" ? r.client : undefined }));
  } finally {
    d.close();
  }
}

// The host may commit the insert and then lose its reply. Find that one entry by
// the client id saved before insertion. Never match on text or queue position.
export function queueTicket(threadId: string, q: Queued): string | undefined {
  const matches = queuedItems(threadId).filter((row) => matchesTicket(q, row));
  return matches.length === 1 ? matches[0].item : undefined;
}

// Only an explicit rejection permits another route. Losing the reply after submission
// leaves delivery unknown: the host can already be running the message.
class UnsupportedQueue extends Error {}

async function queueCall(method: "add" | "delete", params: object, permit?: () => boolean) {
  const [cmd, args] = codexCommand(["app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "apps"]);
  const child = spawn(cmd, args, { windowsHide: true, env: agentEnv(), stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  const timer = setTimeout(() => lines.close(), 10_000);
  let failure: Error | undefined;
  let submitted = false;
  const stop = (error: Error) => {
    failure = error;
    lines.close();
  };
  child.on("error", stop);
  child.stdin.on("error", stop);
  try {
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "cross_agent", version: "1" }, capabilities: { experimentalApi: true } },
    });
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.method || reply.id !== (submitted ? 2 : 1)) continue;
      if (reply.error) {
        if (submitted && reply.error.code === -32601) throw new UnsupportedQueue(reply.error.message);
        submitted = false;
        throw new Error(reply.error.message);
      }
      if (submitted) {
        if (reply.result) return reply.result;
        break;
      }
      send({ method: "initialized" });
      if (permit && !permit()) return null;
      submitted = true;
      send({ id: 2, method: "thread/queue/" + method, params });
    }
    throw failure ?? new Error("Codex did not confirm the queue operation.");
  } catch (error) {
    if (submitted && !(error instanceof UnsupportedQueue)) throw new UnconfirmedDelivery((error as Error).message);
    throw error;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.stdout.destroy();
    child.unref();
  }
}

export async function removeQueued(threadId: string, queuedSubmissionId: string): Promise<boolean> {
  const result = await queueCall("delete", { threadId, queuedSubmissionId });
  if (typeof result.deleted !== "boolean") throw new Error("Codex did not confirm removal from its queue.");
  return result.deleted;
}

async function addQueued(job: CodexJob, permit: () => boolean) {
  const params = { threadId: job.threadId, clientUserMessageId: job.msgId, input: [{ type: "text", text: job.text, text_elements: [] }] };
  try {
    const result = await queueCall("add", params, permit);
    if (!result) return;
    const added = result.queuedSubmission;
    if (!added?.id || added.clientUserMessageId !== job.msgId) throw new UnconfirmedDelivery("Codex did not return the submitted message id.");
    return { item: String(added.id), clientId: job.msgId };
  } catch (e) {
    if (!(e instanceof UnsupportedQueue)) throw e;
    if (permit()) return { item: await legacyQueue(job.threadId, job.text) };
  }
}

export function queueResult(threadId: string, q: Queued): TurnResult | "queued" {
  try {
    if (queueTicket(threadId, q)) return "queued";
    return q.clientId && q.offset !== undefined ? queuedResult(plainPath(q.rollout), q.offset, q.clientId) : "unknown";
  } catch (e) {
    return q.item && (e as { errcode?: number }).errcode === 5 ? "queued" : "unknown";
  }
}

async function runHeadless(
  t: Row,
  job: CodexJob,
  status: (s: Step) => void,
  log: (s: string) => void,
  permit: () => boolean,
): Promise<"done" | "held" | "skipped"> {
  const [cmd, args] = codexCommand(["exec", "resume", "--json", "--skip-git-repo-check", ...job.images.flatMap((f) => ["-i", f]), t.id, "-"]);
  const release = await takeTurn(t.id, () =>
    status({ state: "waiting", detail: "an earlier message to this thread is still running; this one runs right after it" }),
  );
  try {
    if (!permit()) return "skipped";
    const child = spawn(cmd, args, { cwd: plainPath(t.cwd), windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: agentEnv() });
    child.stdin.on("error", () => {}); // The host may close input as it refuses the run.
    child.stdin.end(job.text);
    let err = "";
    let started = false;
    child.stderr.on("data", (d) => (err += d));
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.includes('"type":"turn.started"')) return;
      started = true;
      status({ state: "started", detail: "nobody had the thread open; it runs the message now" });
    });
    const code: number = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    log(`codex exec resume exited ${code}`);
    if (code === 0) return "done";
    if (!started && /active writer|live local writer/i.test(err)) return "held";
    throw new Error(err.trim().split("\n").pop() ?? `codex exec resume exited ${code}`);
  } finally {
    release();
  }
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
export async function deliverCodex(job: CodexJob, status: (s: Step) => void, log: (s: string) => void, permit: (queue?: Queued) => boolean): Promise<"done" | "queued" | "skipped"> {
  const t = findThread(job.threadId);
  if (!t) throw new Error(`Codex thread ${job.threadId} not found`);
  const app = desktopAppRunning();
  if (!app) {
    const result = await runHeadless(t, job, status, log, permit);
    if (result !== "held") return result;
  }
  const offset = statSync(plainPath(t.rollout_path), { throwIfNoEntry: false })?.size ?? 0;
  const intent = { clientId: job.msgId, rollout: t.rollout_path, offset };
  const submitted = await addQueued(job, () => permit(intent));
  if (!submitted) return "skipped";
  log(`queued as item ${submitted.item}`);
  const queue = { ...submitted, rollout: t.rollout_path, offset };
  status({
    state: "queued",
    detail: app ? "the Codex app runs the message as the thread's next turn" : "another app has the thread open; it runs the message as its next turn",
    queue,
  });
  // Delivery is confirmed. An optional wake must not turn that into a failure.
  if (app) {
    try {
      if (!readOutcome(job.msgId)?.handledAt && queueTicket(t.id, queue)) wakeDesktopApp(t.id);
    } catch (e) {
      log(`could not check the desktop wake: ${(e as Error).message}`);
    }
  }
  return "queued";
}
