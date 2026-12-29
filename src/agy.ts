import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { instruction } from "./answers.ts";
import { agentEnv } from "./agent-env.ts";
import { locked } from "./file-lock.ts";
import { takeTurn } from "./turns.ts";
import { type Outgoing, type SendResult, type Session, UnconfirmedDelivery } from "./types.ts";
import { alive, replaceFile, type Step } from "./store.ts";
import { sessionList, type Observe } from "./session-list.ts";

// agy keeps the conversations of its terminal (the CLI) and of the Antigravity app in two stores.
const gemini = join(homedir(), ".gemini");
const stores = { cli: join(gemini, "antigravity-cli"), app: join(gemini, "antigravity") } as const;
type Store = keyof typeof stores;
const inboxRoot = join(homedir(), ".cross-agent", "agy", "inbox");
const shellsDir = join(homedir(), ".cross-agent", "agy", "shells");

// annotations/<id>.pbtxt is protobuf text: `title:"..."  archived:true ...`.
function annotations(store: Store, id: string): { title: string | null; archived?: boolean } {
  let text: string;
  try {
    text = readFileSync(join(stores[store], "annotations", `${id}.pbtxt`), "utf8");
  } catch {
    return { title: null };
  }
  const m = /(?:^|\s)title:"((?:[^"\\]|\\.)*)"/.exec(text);
  const title = m ? m[1].replace(/\\(["\\'])/g, "$1").replace(/\\n/g, " ").trim() || null : null;
  // Quoted fields can contain the literal text "archived:true".
  const fields = text.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  return { title, archived: /(?:^|\s)archived\s*:\s*true\b/.test(fields) };
}

type Meta = { Title?: string; WorkspaceURIs?: string[] | null };

function metadata(): Record<string, Meta> {
  try {
    const j = JSON.parse(readFileSync(join(stores.cli, "cache", "conversation_metadata.json"), "utf8"));
    const out: Record<string, Meta> = {};
    for (const [id, v] of Object.entries<any>(j.conversations ?? {})) if (v?.summary) out[id] = v.summary;
    return out;
  } catch {
    return {};
  }
}

// The terminal remembers its last conversation in each folder it ran in.
function lastFolders(): Record<string, string> {
  try {
    const j = JSON.parse(readFileSync(join(stores.cli, "cache", "last_conversations.json"), "utf8")) as Record<string, string>;
    return Object.fromEntries(Object.entries(j).map(([folder, id]) => [id, folder]));
  } catch {
    return {};
  }
}

function foldersOf(id: string, meta: Meta | undefined, last: Record<string, string>): string[] {
  const folders: string[] = [];
  for (const uri of meta?.WorkspaceURIs ?? []) {
    if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
    try {
      folders.push(fileURLToPath(uri));
    } catch {}
  }
  return folders.length ? folders : [last[id] ?? ""];
}

// While an agy terminal has a conversation open it locks presence/<id>.lock.
const held = (id: string) => locked(join(stores.cli, "presence", `${id}.lock`));

type Hub = { address: string; csrf: string };

// Old hub files outlive the server and the OS reuses its pid.
function listening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: "localhost", port, timeout: 1000 });
    const finish = (connected: boolean) => { socket.destroy(); resolve(connected); };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function hub(): Promise<Hub | undefined> {
  const dir = join(stores.app, "daemon");
  if (!existsSync(dir)) return undefined;
  let best: { hub: Hub; mtime: number } | undefined;
  for (const f of readdirSync(dir)) {
    if (!/^hub_\d+\.json$/.test(f)) continue;
    try {
      const j = JSON.parse(readFileSync(join(dir, f), "utf8"));
      const mtime = statSync(join(dir, f)).mtimeMs;
      if ((best && best.mtime > mtime) || !Number.isSafeInteger(j.pid) || j.pid < 1 || !alive(j.pid)) continue;
      if (!Number.isInteger(j.httpPort) || j.httpPort < 1 || j.httpPort > 65535 || !await listening(j.httpPort)) continue;
      best = { hub: { address: `localhost:${j.httpPort}`, csrf: j.csrfToken }, mtime };
    } catch {}
  }
  return best?.hub;
}

export const agyAppRunning = async () => (await hub()) !== undefined;

async function call(h: Hub, method: string, body: object, signal?: AbortSignal): Promise<{ status: number; json: any }> {
  const timeout = AbortSignal.timeout(15_000);
  const r = await fetch(`http://${h.address}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": h.csrf, "x-codeium-csrf-token": h.csrf },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await r.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = { message: text.slice(0, 200) };
  }
  return { status: r.status, json };
}

const getConversation = (h: Hub, id: string, signal?: AbortSignal) =>
  call(h, "product.v1.ConversationService/GetConversation", { conversationId: id }, signal);

function conversations(store: Store): { id: string; mtime: number }[] {
  const dir = join(stores[store], "conversations");
  if (!existsSync(dir)) return [];
  const byId = new Map<string, number>();
  for (const f of readdirSync(dir)) {
    const m = /^([0-9a-f-]{36})\.db(-wal)?$/.exec(f);
    if (!m) continue;
    const t = statSync(join(dir, f)).mtimeMs;
    byId.set(m[1], Math.max(byId.get(m[1]) ?? 0, t));
  }
  return [...byId].map(([id, mtime]) => ({ id, mtime }));
}

function toSession(store: Store, id: string, mtime: number, meta: Record<string, Meta>, last: Record<string, string>, inFolder: (f: string) => boolean = () => true): Session | undefined {
  const folder = foldersOf(id, meta[id], last).find(inFolder);
  if (folder === undefined) return undefined;
  const a = annotations(store, id);
  return {
    id,
    host: "agy",
    name: a.title || meta[id]?.Title || null,
    archived: a.archived,
    folder,
    state: store === "cli" && held(id) ? "alive" : "idle",
    lastActive: new Date(mtime).toISOString(),
    native: { store, ...meta[id] },
  };
}

// Merge both stores by last activity. A running app reports which conversations are busy.
export async function listAgy(limit: number, inFolder: (f: string) => boolean, includeArchived = false, via?: string, observe?: Observe, signal?: AbortSignal): Promise<Session[]> {
  if (observe) {
    for (const dir of Object.values(stores)) {
      observe(join(dir, "conversations"), /\.db(-wal)?$/);
      observe(join(dir, "annotations"), /\.pbtxt$/);
    }
    observe(join(stores.cli, "cache"), /^(last_conversations|conversation_metadata)\.json$/);
    observe(join(stores.cli, "presence"), /\.lock$/);
    observe(join(stores.app, "daemon"), /^hub_\d+\.json$/);
  }
  const meta = metadata();
  const last = lastFolders();
  const all = (["cli", "app"] as const).flatMap((store) => conversations(store).map((c) => ({ store, ...c }))).sort((a, b) => b.mtime - a.mtime);
  const list = sessionList(limit, includeArchived, via);
  for (const c of all) {
    if (list.full) break;
    const s = toSession(c.store, c.id, c.mtime, meta, last, inFolder);
    if (s) list.add(s);
  }
  const out = list.sessions;
  const h = out.some((s) => s.native.store === "app") ? await hub() : undefined;
  if (h)
    await Promise.all(
      out
        .filter((s) => s.native.store === "app" && !s.archived)
        .map(async (s) => {
          const r = await getConversation(h, s.id, signal).catch(() => undefined);
          if (r?.json?.state?.runState === "RUN_STATE_RUNNING") s.state = "busy";
        }),
    );
  return out;
}

export function findAgy(prefix: string, includeArchived = false): Session[] {
  const meta = metadata();
  const last = lastFolders();
  const out: Session[] = [];
  for (const store of ["cli", "app"] as const)
    for (const c of conversations(store)) {
      if (!c.id.startsWith(prefix)) continue;
      const s = toSession(store, c.id, c.mtime, meta, last);
      if (s && (includeArchived || !s.archived)) out.push(s);
    }
  return out;
}

export function agyTitle(id: string): string | null {
  return annotations("cli", id).title ?? annotations("app", id).title;
}

// The cross-agent plugin for agy reads the inbox from its hooks (bin/agy-hook.mjs); without it a
// message left there is never read.
function pluginInstalled(): boolean {
  const dir = join(gemini, "config", "plugins");
  if (!existsSync(dir)) return false;
  for (const p of readdirSync(dir)) {
    try {
      if (readFileSync(join(dir, p, "hooks.json"), "utf8").includes("agy-hook.mjs")) return true;
    } catch {}
  }
  return false;
}

// A message waits in inbox/<conversation>/ until a hook of that conversation takes it. It is
// written under another name first, so a hook never reads half of it.
function leaveInInbox(id: string, msgId: string, body: string): void {
  const dir = join(inboxRoot, id);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${msgId}.tmp`);
  writeFileSync(tmp, body);
  replaceFile(tmp, join(dir, `${msgId}.txt`));
}

// The app's language server holds every app conversation while the app runs, whether a window
// shows it or not, and takes a message into it directly: an idle conversation starts a turn on it,
// a busy one reads it at its next step.
async function sendMessage(h: Hub, o: Outgoing) {
  try {
    const r = await call(h, "exa.language_server_pb.LanguageServerService/SendAgentMessage", { recipient: o.to.id, content: o.body });
    if (r.status >= 500 || r.status === 408) throw new Error(r.json.message ?? String(r.status));
    return r;
  } catch (e) {
    throw new UnconfirmedDelivery(`Antigravity did not confirm delivery: ${(e as Error).message}`);
  }
}

async function sendApp(o: Outgoing, permit: () => boolean): Promise<SendResult | "skipped"> {
  const h = await hub();
  if (!h) {
    if (!pluginInstalled())
      throw new Error("The Antigravity app is not running, so the conversation cannot be reached. Start the app, then send again.");
    if (!permit()) return "skipped";
    leaveInInbox(o.to.id, o.msgId, o.body);
    return { state: "queued", note: "the Antigravity app is not running: the conversation reads the message when it next starts a turn" };
  }
  const got = await getConversation(h, o.to.id);
  if (got.status !== 200) throw new Error(`The Antigravity app does not know conversation ${o.to.id}: ${got.json.message ?? got.status}`);
  // The app drops, without an error, a message into a conversation that has never run a turn.
  if (!existsSync(agyTranscript(o.to)))
    throw new Error(`Conversation ${o.to.id} has not started yet, and the Antigravity app takes messages only into a conversation that has run a turn.`);
  if (!permit()) return "skipped";
  const r = await sendMessage(h, o);
  if (r.status !== 200) throw new Error(`The Antigravity app refused the message: ${r.json.message ?? r.status}`);
  return delivered(got.json);
}

function delivered(conversation: any): SendResult {
  return conversation.state?.runState === "RUN_STATE_RUNNING"
    ? { note: "the conversation is busy: it reads the message at its next step" }
    : { note: "the conversation was idle: it starts a turn on the message" };
}

// Whether this shell's Antigravity conversation runs without asking. `terminal` is the command line
// of the agy terminal that started the shell, which asks unless it was started with the flag. The
// app asks unless its preset is Turbo and no rule makes an exception.
export function agyBypasses(terminal: string | undefined): boolean {
  if (terminal !== undefined) return /\s--?dangerously-skip-permissions(?!\S)(?!=false)/.test(terminal);
  const project = process.env.ANTIGRAVITY_PROJECT_ID;
  try {
    const settings = JSON.parse(readFileSync(join(gemini, "config", "config.json"), "utf8")).userSettings;
    const file = join(gemini, "config", "projects", `${project}.json`);
    const own = project && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    return settings.permissionPreset === "AGENT_PERMISSION_PRESET_TURBO" && !asks(settings) && !asks(own);
  } catch {
    return false;
  }
}

// Any preset other than Turbo, and any ask or deny rule, at any depth.
function asks(o: unknown): boolean {
  if (!o || typeof o !== "object") return false;
  return Object.entries(o).some(([k, v]) =>
    k === "permissionPreset" ? v !== "AGENT_PERMISSION_PRESET_TURBO"
    : k === "ask" || k === "deny" ? Array.isArray(v) && v.length > 0
    : asks(v));
}

// An agy terminal tells only the shells it starts where its language server listens. When
// cross-agent runs in one of them, it keeps that address and token under the conversation's id,
// so a message to the conversation can later reach it the way a message to the app does.
export function noteAgyShell(): void {
  const id = process.env.ANTIGRAVITY_CONVERSATION_ID;
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!id || !address || !csrf || !/^[0-9a-f-]{36}$/.test(id)) return;
  const file = join(shellsDir, `${id}.json`);
  const record = JSON.stringify({ address, csrf });
  try {
    if (readFileSync(file, "utf8") === record) return;
  } catch {}
  try {
    mkdirSync(shellsDir, { recursive: true });
    writeFileSync(file, record, { mode: 0o600 });
  } catch {}
}

// The terminal's language server, if the conversation once ran cross-agent and that terminal still
// has it. A record whose terminal has gone is removed.
async function terminalServer(id: string): Promise<{ hub: Hub; conversation: any } | undefined> {
  const file = join(shellsDir, `${id}.json`);
  let h: Hub;
  try {
    h = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const got = await getConversation(h, id).catch(() => undefined);
  if (got?.status === 200) return { hub: h, conversation: got.json };
  rmSync(file, { force: true });
  return undefined;
}

// A conversation open in an agy terminal can only be reached from inside that process: through
// its language server when the conversation has told cross-agent where that is, or else through
// the conversation's own hooks, at its next step if it is busy or when it next starts a turn.
async function sendHeldCli(o: Outgoing, permit: () => boolean): Promise<SendResult | "skipped"> {
  const t = await terminalServer(o.to.id);
  if (!permit()) return "skipped";
  if (t) {
    const r = await sendMessage(t.hub, o);
    if (r.status === 200) return delivered(t.conversation);
    if (!permit()) return "skipped";
  }
  if (!pluginInstalled())
    throw new Error(`Conversation ${o.to.id} is open in an agy terminal, which takes messages only through the cross-agent plugin for Antigravity. Install it, then send again.`);
  leaveInInbox(o.to.id, o.msgId, o.body);
  return { state: "queued", note: "the conversation is open in an agy terminal: it reads the message at its next step, or when it next starts a turn" };
}

export function waitingForAgy(id: string, msgId: string): boolean {
  return existsSync(join(inboxRoot, id, msgId + ".txt"));
}

// Use the hook's exclusive claim. An in-flight injection belongs to the host.
export function withdrawAgy(id: string, msgId: string): boolean {
  const file = join(inboxRoot, id, msgId + ".txt");
  const claim = file + ".claim";
  if (!existsSync(file)) return false;
  try {
    closeSync(openSync(claim, "wx"));
  } catch (e) {
    if (["EEXIST", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")) return false;
    throw e;
  }
  try {
    if (!existsSync(file)) return false;
    rmSync(file);
    return true;
  } finally {
    rmSync(claim, { force: true });
  }
}

export function agyTranscript(s: Session): string {
  return join(stores[s.native.store as Store], "brain", s.id, ".system_generated", "logs", "transcript_full.jsonl");
}

export function agyExe(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const exe = join(dir, process.platform === "win32" ? "agy.exe" : "agy");
    if (dir && existsSync(exe)) return exe;
  }
  return undefined;
}

export type AgyJob = { conversationId: string; text: string; cwd: string; msgId: string; inboxReply?: string };

export function agyAnswer(stdout: string, id: string): string {
  const result = JSON.parse(stdout);
  if (result.conversation_id !== id) throw new Error("agy returned a different conversation id");
  if (result.status !== "SUCCESS" || typeof result.response !== "string" || !result.response.trim())
    throw new Error("agy finished without a successful text answer");
  return result.response.trim();
}

// Runs detached from the sender. A second agy process that opens a conversation another one holds
// makes its own copy of it, so the headless run goes ahead only while nobody holds it, and
// cross-agent's own runs into one conversation go one at a time.
export async function deliverAgyHeadless(job: AgyJob, status: (s: Step) => void, log: (s: string) => void, permit: () => boolean): Promise<"done" | "queued" | "skipped" | { answer: string }> {
  const release = await takeTurn(job.conversationId, () =>
    status({ state: "waiting", detail: "an earlier message to this conversation is still running; this one runs right after it" }),
  );
  try {
    if (!permit()) return "skipped";
    if (held(job.conversationId)) {
      leaveInInbox(job.conversationId, job.msgId, job.inboxReply ? job.text + "\n\n" + job.inboxReply : job.text);
      status({ state: "queued", detail: "the conversation was opened in an agy terminal meanwhile: it reads the message at its next step, or when it next starts a turn" });
      return "queued";
    }
    const cwd = job.cwd && existsSync(job.cwd) ? job.cwd : homedir();
    const exe = agyExe();
    if (!exe) throw new Error("the agy CLI is not installed");
    const prompt = job.inboxReply ? job.text + "\n\n" + instruction() : job.text;
    const args = ["-p", prompt, "--conversation", job.conversationId, "--output-format", "json"];
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: agentEnv("agy") });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const exited = new Promise<number>((r) => {
      child.on("error", (e) => {
        err += e.message;
        r(1);
      });
      child.on("close", (c) => r(c ?? 1));
    });
    // agy has no event for the turn's start in this mode; a run still going after a few seconds has
    // got past the arguments and the login.
    const early = await Promise.race([exited, new Promise<null>((r) => setTimeout(() => r(null), 5000).unref())]);
    if (early === null) status({ state: "started", detail: "nobody had the conversation open; agy runs the message headless now" });
    const code = early ?? (await exited);
    log(`agy -p exited ${code}`);
    if (code !== 0) throw new Error((err || out).trim().split("\n").pop() || `agy exited ${code}`);
    if (early !== null) status({ state: "started", detail: "nobody had the conversation open; agy ran the message headless" });
    return job.inboxReply ? { answer: agyAnswer(out, job.conversationId) } : "done";
  } finally {
    release();
  }
}

export async function sendAgy(o: Outgoing, permit: () => boolean): Promise<SendResult | "headless" | "skipped"> {
  if (o.to.native.store === "app") return sendApp(o, permit);
  if (held(o.to.id)) return sendHeldCli(o, permit);
  rmSync(join(shellsDir, `${o.to.id}.json`), { force: true });
  if (!agyExe()) throw new Error(`Conversation ${o.to.id} is not open in any agy terminal and the agy CLI is not installed, so the message was not delivered.`);
  return "headless";
}
