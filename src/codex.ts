import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { codexCommand, queueCall, UnsupportedQueue, askCodex } from "./codex-server.ts";
import { agentEnv } from "./agent-env.ts";
import { digest, messageText, queuedResult, type TurnResult } from "./turn-result.ts";
import { takeTurn } from "./turns.ts";
import { type Session, UnconfirmedDelivery } from "./types.ts";
import { matchesTicket, queuedOutcomes, readOutcome, type Queued, type QueueItem, type Step } from "./store.ts";

const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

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
  model_provider?: string;
  model?: string | null;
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
  return busyAt(file, statSync(file).size) ? "busy" : "idle";
}

// Tool output can be much larger than a block. Scan backwards to a lifecycle
// event, overlapping the blocks by one marker. Never load the whole transcript.
const openTurn = Buffer.from('"type":"event_msg","payload":{"type":"task_started"');
const closeTurn = Buffer.from('"type":"event_msg","payload":{"type":"task_complete"');
const abortTurn = Buffer.from('"type":"event_msg","payload":{"type":"turn_aborted"');

export function busyAt(file: string, end: number): boolean {
  const fd = openSync(file, "r");
  try {
    const block = Buffer.allocUnsafe(Math.min(end, 256 * 1024));
    while (end > 0) {
      const start = Math.max(0, end - block.length);
      const buffer = block.subarray(0, readSync(fd, block, 0, end - start, start));
      const lastStart = buffer.lastIndexOf(openTurn);
      const lastEnd = Math.max(buffer.lastIndexOf(closeTurn), buffer.lastIndexOf(abortTurn));
      if (lastStart !== lastEnd) return lastStart > lastEnd;
      if (!start) break;
      end = start + closeTurn.length - 1;
    }
    return false;
  } finally {
    closeSync(fd);
  }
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
  check?: string;
  question?: "project" | "history" | "visible";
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

export function queuedText(job: Pick<CodexJob, "text" | "check">): string {
  return job.check ? job.check + "\n" + job.text : job.text;
}

export function queuedItems(threadId: string, withText = false): QueueItem[] {
  const queue = join(codexHome, "queue_1.sqlite");
  if (!existsSync(queue)) return [];
  const d = new DatabaseSync(queue, { readOnly: true, timeout: 500 });
  try {
    return d
      .prepare(
        `SELECT id, CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.UserInput.client_id') END AS client
      ${withText ? ", CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.UserInput.content') END AS content" : ""}
      FROM queued_items WHERE thread_id = ? ORDER BY queue_order`,
      )
      .all(threadId)
      .map((r) => {
        const row: QueueItem = { item: String(r.id), clientId: typeof r.client === "string" ? r.client : undefined };
        if (withText) {
          const content = typeof r.content === "string" ? JSON.parse(r.content) : null;
          row.text = messageText(content);
        }
        return row;
      });
  } finally {
    d.close();
  }
}

// The host may commit the insert and then lose its reply. Find that one entry by
// the client id saved before insertion. Never match on text or queue position.
export function queueTicket(threadId: string, q: Pick<Queued, "item" | "clientId">): string | undefined {
  const matches = queuedItems(threadId).filter((row) => matchesTicket(q, row));
  return matches.length === 1 ? matches[0].item : undefined;
}

export async function removeQueued(threadId: string, queuedSubmissionId: string, unchanged: () => boolean): Promise<boolean> {
  const result = await queueCall("delete", { threadId, queuedSubmissionId }, unchanged);
  if (!result) return false;
  if (typeof result.deleted !== "boolean") throw new Error("Codex did not confirm removal from its queue.");
  return result.deleted;
}

async function addQueued(job: CodexJob, permit: () => boolean) {
  const text = queuedText(job);
  const params = { threadId: job.threadId, clientUserMessageId: job.msgId, input: [{ type: "text", text, text_elements: [] }] };
  try {
    const result = await queueCall("add", params, permit);
    if (!result) return;
    const added = result.queuedSubmission;
    if (!added?.id || added.clientUserMessageId !== job.msgId) throw new UnconfirmedDelivery("Codex did not return the submitted message id.");
    return { item: String(added.id), clientId: job.msgId };
  } catch (e) {
    if (e instanceof UnconfirmedDelivery) {
      // A lost reply is recoverable only if the exact submission exists.
      // Reuse it so a confirmed correction takes effect without a second send.
      try {
        const item = queueTicket(job.threadId, { clientId: job.msgId });
        if (item) return { item, clientId: job.msgId };
      } catch { /* No evidence. Preserve the original uncertainty. */ }
    }
    if (!(e instanceof UnsupportedQueue)) throw e;
    if (job.question) throw new Error("This Codex version cannot match a queued question to its reply. Nothing was sent.");
    if (permit()) return { item: await legacyQueue(job.threadId, text) };
  }
}

export function queueResult(threadId: string, q: Queued): TurnResult | { state: "queued"; answer?: never; turn?: never } {
  try {
    if (q.digest) {
      const rows = queuedItems(threadId, true).filter((r) => matchesTicket(q, r));
      if (rows.length) return { state: rows.length === 1 && digest(rows[0].text) === q.digest ? "queued" : "unknown" };
    } else if (queueTicket(threadId, q)) return { state: "queued" };
    return q.clientId && q.offset !== undefined ? queuedResult(plainPath(q.rollout), q.offset, q.clientId, q.digest) : { state: "unknown" };
  } catch (e) {
    return { state: !q.digest && q.item && (e as { errcode?: number }).errcode === 5 ? "queued" : "unknown" };
  }
}

async function runHeadless(
  t: Row,
  job: CodexJob,
  status: (s: Step) => void,
  log: (s: string) => void,
  permit: () => boolean,
): Promise<"done" | "held" | "skipped" | { answer?: string }> {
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
    let answer: string | undefined;
    child.stderr.on("data", (d) => (err += d));
    createInterface({ input: child.stdout }).on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch { return; }
      if (event?.type === "turn.started") {
        started = true;
        status({ state: "started", detail: "nobody had the thread open; it runs the message now" });
      }
      if (job.question && event?.type === "item.completed" && event.item?.type === "agent_message" && (event.item.phase === "final_answer" || event.item.phase == null))
        answer = event.item.text?.trim() || undefined;
    });
    const code: number = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    log(`codex exec resume exited ${code}`);
    if (code === 0) return answer ? { answer } : "done";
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
export async function deliverCodex(job: CodexJob, status: (s: Step) => void, log: (s: string) => void, permit: (queue?: Queued) => boolean): Promise<"done" | "queued" | "skipped" | { answer?: string }> {
  const t = findThread(job.threadId);
  if (!t) throw new Error(`Codex thread ${job.threadId} not found`);
  if (job.question && job.question !== "visible") {
    const useSol = t.model_provider === "openai" && (!t.model || t.model.endsWith("-astra"));
    const model = process.env.CROSS_AGENT_CODEX_MODEL || (useSol ? "gpt-6.2-sol" : t.model);
    return askCodex(job, { cwd: plainPath(t.cwd), model, modelProvider: t.model_provider }, status, permit);
  }
  const app = desktopAppRunning();
  if (!app) {
    const result = await runHeadless(t, job, status, log, permit);
    if (result !== "held") return result;
  }
  const offset = statSync(plainPath(t.rollout_path), { throwIfNoEntry: false })?.size ?? 0;
  const trace = { rollout: t.rollout_path, offset, digest: job.check ? digest(queuedText(job)) : undefined };
  const intent = { clientId: job.msgId, ...trace };
  const submitted = await addQueued(job, () => permit(intent));
  if (!submitted) return "skipped";
  const queuedAt = new Date().toISOString();
  log(`queued as item ${submitted.item}`);
  const queue = { ...submitted, ...trace };
  let earlier: string[] | undefined;
  try {
    const origin = readOutcome(job.msgId)?.origin;
    if (origin) {
      const items = queuedItems(t.id);
      const pos = items.findIndex((r) => r.item === submitted.item);
      if (pos >= 0) earlier = [...queuedOutcomes(items.slice(0, pos)).values()]
        .filter((o) => o.to === t.id && o.origin === origin && !o.handledAt).map((o) => o.messageId);
    }
  } catch { /* The queue acceptance stands even if the snapshot is unavailable. */ }
  let busy: boolean | undefined;
  try {
    busy = busyAt(plainPath(t.rollout_path), offset);
  } catch { /* The host can rotate a log after accepting the message. */ }
  status({
    state: "queued",
    detail: `Codex accepted the message into its queue${busy ? " while the thread was busy" : ""}. Queue acceptance alone does not confirm reading or action.` +
      (earlier?.length ? ` ${earlier.length} earlier message(s) from you still queued: ${earlier.join(", ")}.` : ""),
    progress: { queuedAt, busyAtQueue: busy, earlier },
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
