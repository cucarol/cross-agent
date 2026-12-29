import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { codexCommand, queueCall, UnsupportedQueue, askCodex } from "./codex-server.ts";
import { agentEnv } from "./agent-env.ts";
import { activityAt, busyAt, digest } from "./turn-result.ts";
import { CodexQueue, codexHome, plainPath, queuedText } from "./codex-queue.ts";
import { takeTurn } from "./turns.ts";
import { locked } from "./file-lock.ts";
import { Refused, type Session, UnconfirmedDelivery } from "./types.ts";
import { readOutcome, type Queued, type Step } from "./store.ts";
import { notOpen, surface } from "./route.ts";
import { sessionList, type Observe } from "./session-list.ts";

const listedSources = ["vscode", "cli", "exec", "appServer"];

type Row = {
  id: string;
  archived: number;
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

function displayName(r: Row): string | null {
  if (r.name) return r.name;
  const first = r.title.split("\n").find((l) => l.trim()) ?? "";
  const t = first.replace(/^#+\s*/, "").trim();
  return t.length > 70 ? t.slice(0, 70) + "…" : t || null;
}

// Busy means the rollout's last turn event is a start with no end after it.
export function rolloutState(rolloutPath: string): "busy" | "idle" | "waiting" | "gone" {
  const file = plainPath(rolloutPath);
  if (!existsSync(file)) return "gone";
  return activityAt(file, statSync(file).size) ?? "idle";
}

const columns = "*";
const notNative = new Set(["title", "first_user_message", "preview"]);

function toSession(r: Row): Session {
  const state = rolloutState(r.rollout_path);
  return {
    id: r.id,
    host: "codex",
    name: displayName(r),
    folder: plainPath(r.cwd),
    state,
    ...(state === "waiting" && { attention: "input" }),
    archived: !!r.archived,
    lastActive: new Date(r.updated_at_ms ?? r.updated_at * 1000).toISOString(),
    native: Object.fromEntries(Object.entries(r).filter(([k]) => !notNative.has(k))),
  };
}

export function listCodex(limit: number, inFolder: (folder: string) => boolean, includeArchived = false, via?: string, observe?: Observe): Session[] {
  observe?.(codexHome, /^state_\d+\.sqlite(-wal)?$/);
  if (!existsSync(stateDb)) return [];
  const d = db();
  const rows = d
    .prepare(
      `select ${columns} from threads
       where (? or archived = 0) and source in (${listedSources.map(() => "?").join(",")})
       order by updated_at desc`,
    )
    .all(Number(includeArchived), ...listedSources) as Row[];
  d.close();
  const list = sessionList(limit, includeArchived, via);
  for (const r of rows) {
    if (list.full) break;
    if (!list.spaceFor(!!r.archived) || !inFolder(plainPath(r.cwd))) continue;
    observe?.(plainPath(r.rollout_path));
    list.add(toSession(r));
  }
  return list.sessions;
}

export function findThreads(idPrefix: string, includeArchived = false): (Row & { session: Session })[] {
  if (!existsSync(stateDb)) return [];
  const d = db();
  const rows = d.prepare(`select ${columns} from threads where id like ? and (? or archived = 0) limit 5`)
    .all(`${idPrefix}%`, Number(includeArchived)) as Row[];
  d.close();
  return rows.map((r) => ({ ...r, session: toSession(r) }));
}

export function findThread(id: string): (Row & { session: Session }) | undefined {
  const rows = findThreads(id);
  return rows.length === 1 ? rows[0] : undefined;
}

// Codex asks nobody only when it has no sandbox and never requests approval.
export function codexBypasses(r: Row): boolean {
  let sandbox: unknown;
  try {
    sandbox = JSON.parse(r.sandbox_policy).type;
  } catch {}
  return r.approval_mode === "never" && (sandbox === "disabled" || sandbox === "danger-full-access");
}

export type CodexJob = {
  msgId: string;
  threadId: string;
  text: string;
  images: string[];
  program?: string;
  check?: string;
  question?: "project" | "history" | "visible";
  openUntil?: number;
};

// Codex's own queue (`codex queue`): whichever app-server has the thread loaded runs the item as the thread's next turn.
function legacyQueue(threadId: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const [cmd, args] = codexCommand(["queue", "--thread", threadId, "--message", text]);
    // An open stdin pipe can keep `codex queue` waiting, so it gets none.
    const child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: agentEnv("codex") });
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

export async function removeQueued(threadId: string, queuedSubmissionId: string, unchanged: () => boolean): Promise<boolean> {
  const result = await queueCall("delete", { threadId, queuedSubmissionId }, unchanged);
  if (!result) return false;
  if (typeof result.deleted !== "boolean") throw new Error("Codex did not confirm removal from its queue.");
  return result.deleted;
}

async function addQueued(
  job: CodexJob,
  position: { rollout: string; offset: number },
  permit: (queue: Queued) => boolean,
) {
  const text = queuedText(job);
  const trace = { ...position, digest: digest(text) };
  const intent = { ...trace, clientId: job.msgId };
  const params = { threadId: job.threadId, clientUserMessageId: job.msgId, input: [{ type: "text", text, text_elements: [] }] };
  try {
    const result = await queueCall("add", params, () => permit(intent));
    if (!result) return;
    const added = result.queuedSubmission;
    if (!added?.id || added.clientUserMessageId !== job.msgId) throw new UnconfirmedDelivery("Codex did not return the submitted message id.");
    return { ...intent, item: String(added.id) };
  } catch (e) {
    if (e instanceof UnconfirmedDelivery) {
      // A lost reply is recoverable only if the exact submission exists.
      // Reuse it so a confirmed correction takes effect without a second send.
      try {
        const match = new CodexQueue(job.threadId).match(intent);
        if (match.state === "queued") return { ...intent, item: match.row.item };
      } catch { /* No evidence. Preserve the original uncertainty. */ }
    }
    if (!(e instanceof UnsupportedQueue)) throw e;
    if (job.question) throw new Error("This Codex version cannot match a queued question to its reply. Nothing was sent.");
    if (permit(trace)) return { ...trace, item: await legacyQueue(job.threadId, text) };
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
    const child = spawn(cmd, args, { cwd: plainPath(t.cwd), windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: agentEnv("codex") });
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

export function desktopAppRunning(): boolean {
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
  if (process.platform === "win32") spawnSync("cmd.exe", ["/d", "/c", "start", '""', url], { windowsHide: true, windowsVerbatimArguments: true, env: agentEnv("codex") });
  else spawnSync("open", ["-g", url], { env: agentEnv("codex") });
}

// Runs detached from the sender. A thread from a terminal or a background run gets a headless
// `codex exec resume`, and one from the Codex desktop app goes through `codex queue` for the app to run.
// Whichever program holds a thread gets its messages through the queue. A thread that neither its origin
// nor a holder places is refused, because the app being open or closed says nothing about it.
// Never both, and never twice: a headless run would also drain a queued copy.
export async function deliverCodex(job: CodexJob, status: (s: Step) => void, log: (s: string) => void, permit: (queue?: Queued) => boolean, open: (s: Session) => Promise<void>): Promise<"done" | "queued" | "skipped" | { answer?: string }> {
  const t = findThread(job.threadId);
  if (!t) throw new Error(`Codex thread ${job.threadId} not found`);
  if (job.question && job.question !== "visible") {
    const useSol = t.model_provider === "openai" && (!t.model || t.model.endsWith("-astra"));
    const model = process.env.CROSS_AGENT_CODEX_MODEL || (useSol ? "gpt-6.2-sol" : t.model);
    return askCodex(job, { cwd: plainPath(t.cwd), model, modelProvider: t.model_provider }, status, permit);
  }
  const from = surface(t.session);
  let app = false, offset = 0;
  const reachable = () => (app = from === "gui" && desktopAppRunning()) || locked(join(codexHome, "thread-writer-locks", `${t.id}.lock`));
  let release: (() => void) | undefined;
  let queue: Awaited<ReturnType<typeof addQueued>>;
  try {
    if (from === "cli") {
      const result = await runHeadless(t, job, status, log, permit);
      if (result !== "held") return result;
    } else if (!reachable()) {
      if (!job.openUntil) throw notOpen(t.session);
      release = await takeTurn(t.id, () => status({ state: "waiting", detail: "An earlier message is opening the thread. This one follows it." }));
      if (!reachable()) {
        await open(t.session);
        app = true;
      }
    }
    offset = statSync(plainPath(t.rollout_path), { throwIfNoEntry: false })?.size ?? 0;
    queue = await addQueued(job, { rollout: t.rollout_path, offset }, permit);
  } finally {
    release?.();
  }
  if (!queue) return "skipped";
  const queuedAt = new Date().toISOString();
  log(`queued as item ${queue.item}`);
  let earlier: string[] | undefined;
  try {
    const origin = readOutcome(job.msgId)?.origin;
    if (origin) {
      earlier = [...new CodexQueue(t.id).messages(queue.item)]
        .filter(({ o }) => o.origin === origin && !o.handledAt).map(({ o }) => o.messageId);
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
      if (!readOutcome(job.msgId)?.handledAt && new CodexQueue(t.id).match(queue).state === "queued") wakeDesktopApp(t.id);
    } catch (e) {
      log(`could not check the desktop wake: ${(e as Error).message}`);
    }
  }
  return "queued";
}
