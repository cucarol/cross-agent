import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ClaudeRunOptions, ClaudeRunPlan } from "./claude-settings.ts";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Receipt, TranscriptCursor } from "./answers.ts";
import type { Host } from "./types.ts";
import type { TurnTimes } from "./turn-result.ts";
import type { Work } from "./receipt-facts.ts";

export const storeRoot = join(homedir(), ".cross-agent", "messages");
export const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const keepMs = 48 * 3600 * 1000;
const outcomeRoot = join(homedir(), ".cross-agent", "outcomes");
const claudeWork = join(homedir(), ".cross-agent", "claude-work");
export const outcomeKeepMs = 7 * 24 * 3600 * 1000;

export function messageDir(msgId: string): string {
  const d = join(storeRoot, msgId);
  mkdirSync(d, { recursive: true });
  return d;
}

export function copyAttachments(dir: string, files: string[]): string[] {
  const out: string[] = [];
  files.forEach((f, i) => {
    const src = resolve(f);
    if (!existsSync(src) || !statSync(src).isFile()) throw new Error(`No such file: ${src}`);
    const dst = join(dir, `${i + 1}-${basename(src)}`);
    copyFileSync(src, dst);
    out.push(dst);
  });
  return out;
}

export function writeJson(file: string, value: object): void {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

export function removeMessage(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export type OutcomeState = "pending" | "waiting" | "started" | "queued" | "delivered" | "done" | "held" | "failed" | "aborted" | "unknown";
export type Queued = { item?: string; rollout: string; offset?: number; clientId?: string; digest?: string };
export type Progress = {
  sentAt?: string;
  queuedAt?: string;
  busyAtQueue?: boolean;
  earlier?: string[];
  fetchedAt?: string;
  turn?: TurnTimes;
  supersedes?: string;
  supersededBy?: string;
};
export type Step = {
  startDigest?: string;
  launch?: {
    via: "cli" | "gui";
    folder: string;
    model?: string;
    effort?: string;
    profile?: string;
    name?: string;
    // What the host recorded for the first turn, never what was asked.
    effective?: { model?: string; effort?: string };
  };
  claude?: {
    route: "resume" | "inbox";
    pid?: number;
    entrypoint?: string;
    requested?: ClaudeRunPlan;
    effective?: ClaudeRunOptions;
  };
  progress?: Progress;
  state: OutcomeState;
  detail?: string;
  error?: string;
  reason?: string;
  pid?: number;
  sender?: boolean;
  queue?: Queued;
  receipt?: Receipt;
  claudeInbox?: TranscriptCursor;
  answer?: string;
  withdrawn?: true;
};
export type Outcome = Step & {
  messageId: string;
  to: string;
  host?: Host;
  origin?: string;
  noticeTurn?: string;
  program?: string;
  event?: string;
  handledAt?: string;
  work?: Work;
  direct?: boolean;
  dispatching?: boolean;
  at: string;
};
export type Address = { host: Host; to: string; program: string; event: string };
type Initial = Step & { to?: string; host?: Host; direct?: boolean; origin?: string };

const file = join(homedir(), ".cross-agent", "ledger.sqlite");
let ledger: DatabaseSync | undefined;
let passiveLedger = false;

export function usePassiveLedger(): void {
  passiveLedger = true;
}

// Concurrent first opens can both need an exclusive lock to switch journal mode.
// SQLite can return BUSY immediately during a lock upgrade. Only retry this setup,
// before starting a transaction or attempting any delivery.
function enableWal(db: DatabaseSync, retryMs: number): void {
  const until = Date.now() + retryMs;
  for (;;) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      return;
    } catch (e) {
      if ((e as { errcode?: number }).errcode !== 5 || Date.now() >= until) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

export function database(): DatabaseSync {
  if (ledger) return ledger;
  if (!passiveLedger) mkdirSync(join(homedir(), ".cross-agent"), { recursive: true, mode: 0o700 });
  const path = passiveLedger ? `${pathToFileURL(file).href}?mode=rw` : file;
  const timeout = passiveLedger ? 250 : 10_000;
  const db = new DatabaseSync(path, { timeout });
  try {
    enableWal(db, Math.min(timeout, 2500));
    db.exec("PRAGMA synchronous=FULL");
    if (Number(db.prepare("PRAGMA user_version").get()?.user_version) < 6) {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY, address TEXT UNIQUE, updated INTEGER NOT NULL, data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS messages_age ON messages(updated);
        CREATE INDEX IF NOT EXISTS messages_ticket ON messages(json_extract(data, '$.queue.item'))
          WHERE json_extract(data, '$.queue.item') IS NOT NULL;
        CREATE TABLE IF NOT EXISTS room_rounds (
          id TEXT PRIMARY KEY, room TEXT NOT NULL, number INTEGER NOT NULL, created INTEGER NOT NULL,
          data TEXT NOT NULL, UNIQUE(room, number)
        );
        CREATE INDEX IF NOT EXISTS room_rounds_age ON room_rounds(created);
        CREATE TABLE IF NOT EXISTS room_focus (
          host TEXT NOT NULL, session TEXT NOT NULL, room TEXT NOT NULL, paused INTEGER NOT NULL,
          expires INTEGER NOT NULL, PRIMARY KEY(host, session)
        );
        CREATE TABLE IF NOT EXISTS room_read (
          room TEXT NOT NULL, session TEXT NOT NULL, line TEXT NOT NULL, at INTEGER NOT NULL,
          PRIMARY KEY(room, session, line)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS mesh_windows (
          host TEXT NOT NULL, session TEXT NOT NULL, active INTEGER NOT NULL, lease INTEGER NOT NULL, updated INTEGER NOT NULL,
          PRIMARY KEY(host,session)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS room_names (
          room TEXT PRIMARY KEY, name TEXT NOT NULL, members TEXT NOT NULL, created INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS room_names_name ON room_names(name);
        CREATE VIEW IF NOT EXISTS room_catalog AS
          SELECT n.room, n.name, n.members, max(n.created, coalesce(r.created, n.created)) AS activity,
            coalesce(r.number, 0) AS number
          FROM room_names n LEFT JOIN room_rounds r ON r.room=n.room
            AND r.number=(SELECT max(last.number) FROM room_rounds last WHERE last.room=n.room)
          UNION ALL
          SELECT r.room, NULL, r.data -> '$.members', r.created, r.number
          FROM room_rounds r WHERE r.number=(SELECT max(last.number) FROM room_rounds last WHERE last.room=r.room)
            AND NOT EXISTS (SELECT 1 FROM room_names n WHERE n.room=r.room);
        CREATE TABLE IF NOT EXISTS room_channels (
          host TEXT NOT NULL, session TEXT NOT NULL, room TEXT NOT NULL, revision INTEGER NOT NULL, closed TEXT NOT NULL,
          PRIMARY KEY(host, session, room)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS work_requests (
          message TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          sender TEXT NOT NULL, announced TEXT
        );
        CREATE INDEX IF NOT EXISTS work_sender ON work_requests(sender);
        PRAGMA user_version=6;
        COMMIT;
      `);
    }
  } catch (e) {
    db.close();
    throw e;
  }
  ledger = db;
  return db;
}

// Only the local decision is transactional. Host calls never hold a database lock.
export function change<T>(body: (db: DatabaseSync) => T): T {
  const db = database();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = body(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function address(o: Partial<Address>): string | null {
  return o.event ? JSON.stringify([o.host, o.to, o.program, o.event]) : null;
}

function save(o: Outcome): Outcome {
  const refused = o.state === "failed" && o.reason && !o.progress?.turn && !o.handledAt;
  database()
    .prepare(
      `INSERT INTO messages (id, address, updated, data) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET address=excluded.address, updated=excluded.updated, data=excluded.data`,
    )
    .run(o.messageId, refused ? null : address(o), Date.now(), JSON.stringify(o));
  return o;
}

function stored(id: string): Outcome | undefined {
  const row = database().prepare("SELECT data FROM messages WHERE id=?").get(id);
  if (row) return JSON.parse(String(row.data));
  // A previous plugin may still own a runner. Its record remains readable until expiry.
  const legacy = join(outcomeRoot, id + ".json");
  if (existsSync(legacy)) return JSON.parse(readFileSync(legacy, "utf8"));
  return undefined;
}

export type QueueItem = { item: string; clientId?: string; text: string | null };

export function queueCandidates(items: QueueItem[]): Map<string, Outcome> {
  const result = new Map<string, Outcome>();
  if (!items.length) return result;
  const db = database();
  const byId = db.prepare("SELECT data FROM messages WHERE id = ?");
  const byTicket = db.prepare("SELECT data FROM messages WHERE json_extract(data, '$.queue.item') = ?");
  const legacy = new Set<string>();
  for (const ticket of items) {
    const row = byTicket.get(ticket.item) ?? (ticket.clientId ? byId.get(ticket.clientId) : undefined);
    if (row) {
      result.set(ticket.item, JSON.parse(String(row.data)));
    } else legacy.add(ticket.item);
  }
  if (legacy.size && existsSync(outcomeRoot)) {
    for (const file of readdirSync(outcomeRoot)) {
      if (!file.endsWith(".json")) continue;
      try {
        const o: Outcome = JSON.parse(readFileSync(join(outcomeRoot, file), "utf8"));
        if (o.queue?.item && legacy.has(o.queue.item)) result.set(o.queue.item, o);
      } catch {
        /* An older runner can replace its record during this read. */
      }
    }
  }
  return result;
}

// Within change(), reserve the full set of recipients before contacting any host.
export function reserveMessage(id: string, initial: Initial): boolean {
  if (existsSync(join(storeRoot, id)) || stored(id)) return false;
  save({ ...initial, messageId: id, to: initial.to ?? "", at: new Date().toISOString() });
  return true;
}

export function claimOutcome(id: string, initial: Initial, requester?: string): boolean {
  const claimed = change((db) => {
    if (!reserveMessage(id, initial)) return false;
    if (requester) db.prepare("INSERT INTO work_requests(message,sender) VALUES (?,?)").run(id, requester);
    return true;
  });
  // The Claude plugin can check an empty file without launching Node on every
  // prompt. All work state stays in SQLite.
  if (claimed && requester?.startsWith("claude-code:")) {
    const session = requester.slice("claude-code:".length);
    if (messageIdPattern.test(session)) {
      try {
        mkdirSync(claudeWork, { recursive: true });
        writeFileSync(join(claudeWork, session), "");
      } catch { /* The sender can still use work --wait. */ }
    }
  }
  return claimed;
}

const handledEarly = { state: "done", detail: "the recipient handled the event before delivery", withdrawn: true } as const;
export const roundReplaced = {
  state: "aborted", reason: "round-replaced", detail: "the user replaced this question before it was delivered", withdrawn: true,
} as const;

// The user moved this question's round out of the discussion.
export function wasReplaced(id: string): boolean {
  return !!database().prepare("SELECT 1 FROM room_rounds, json_each(data, '$.was.requests') WHERE value ->> '$.messageId' = ?").get(id);
}

// Either side can arrive first. A receipt and a send use the same recipient-scoped address.
export function reserveEvent(a: Address, handled: boolean, claudePid?: number): { created: boolean; outcome: Outcome } {
  return change((db) => {
    const row = db.prepare("SELECT data FROM messages WHERE address=?").get(address(a));
    const now = new Date().toISOString();
    if (row) {
      let o: Outcome = JSON.parse(String(row.data));
      if (handled) checkWriter(o, claudePid);
      if (handled && !o.handledAt) o = save({ ...o, handledAt: now, at: now });
      return { created: false, outcome: o };
    }
    const outcome = save({
      ...a,
      messageId: randomUUID(),
      at: now,
      ...(handled ? { ...handledEarly, handledAt: now } : { state: "pending", pid: process.pid, sender: true }),
    });
    return { created: true, outcome };
  });
}

function checkWriter(o: Outcome, claudePid?: number): void {
  const owner = o.claude?.pid;
  if (owner && owner !== claudePid && alive(owner))
    throw new Error("Another Claude process received this message and is still running.");
}

// The first acknowledgement keeps its time. A later report replaces the earlier one, as work moves on.
export function markHandled(id: string, host: Host, to: string, work?: Omit<Work, "at">, claudePid?: number): Outcome {
  return change(() => {
    const o = stored(id);
    if (!o || o.host !== host || o.to !== to) throw new Error("Only the receiving session can acknowledge this message.");
    checkWriter(o, claudePid);
    if (o.direct || o.receipt) throw new Error("This message needs a direct answer. Follow its reply instructions.");
    if (o.state === "failed" || o.state === "held") throw new Error("This message has not reached the recipient.");
    if (o.handledAt && (!work || (work.result === o.work?.result && work.note === o.work.note))) return o;
    const now = new Date().toISOString();
    return save({ ...o, at: now, handledAt: o.handledAt ?? now, ...(work && { work: { ...work, at: now } }) });
  });
}

// Check after any wait for the host. A crash after this point has an uncertain delivery.
export function beginHandoff(id: string, queue?: Queued): boolean {
  return change(() => {
    const o = stored(id);
    if (!o) throw new Error("No record for the pending message.");
    if (o.handledAt) {
      const { pid, sender, dispatching, queue, ...rest } = o;
      save({ ...rest, ...handledEarly, at: new Date().toISOString() });
      return false;
    }
    if (wasReplaced(id)) {
      const { pid, sender, dispatching, queue, ...rest } = o;
      save({ ...rest, ...roundReplaced, at: new Date().toISOString() });
      return false;
    }
    save({ ...o, queue, dispatching: true, at: new Date().toISOString() });
    return true;
  });
}

export function accepted(state?: OutcomeState): boolean {
  return state === "queued" || state === "started" || state === "done";
}

export function recordOutcome(id: string, step: Initial): Outcome {
  return change(() => {
    const prev = stored(id);
    if (prev && (prev.state === "done" || prev.state === "aborted")) {
      return !prev.answer && step.answer ? save({ ...prev, receipt: undefined, answer: step.answer }) : prev;
    }
    const progress = prev?.progress || step.progress ? { ...prev?.progress, ...step.progress } : undefined;
    const next: Outcome = {
      ...step,
      launch: step.launch ?? prev?.launch,
      startDigest: step.startDigest ?? prev?.startDigest,
      claude: step.claude ?? prev?.claude,
      dispatching: step.state === "pending" ? prev?.dispatching : undefined,
      progress,
      origin: prev?.origin ?? step.origin,
      noticeTurn: prev?.noticeTurn,
      messageId: id,
      to: step.to ?? prev?.to ?? "",
      host: step.host ?? prev?.host,
      program: prev?.program,
      event: prev?.event,
      direct: prev?.direct ?? step.direct,
      handledAt: prev?.handledAt,
      work: prev?.work,
      at: new Date().toISOString(),
    };
    if (!step.answer && prev?.receipt && !step.receipt) next.receipt = prev.receipt;
    if (step.state === "unknown" && prev?.queue) next.queue = prev.queue;
    if (step.state === "unknown") next.claudeInbox ??= prev?.claudeInbox;
    // A correction only takes effect after the host has accepted this exact
    // message. It never removes, rewrites or acknowledges the earlier ticket.
    if (progress?.supersedes && accepted(next.state) && !accepted(prev?.state)) {
      const earlier = stored(progress.supersedes);
      if (earlier && next.origin && next.origin === earlier.origin && earlier.to === next.to) {
        save({ ...earlier, progress: { ...earlier.progress, supersededBy: id }, at: next.at });
      }
    }
    return save(next);
  });
}

// From here the message lives and dies with its runner, so the record names it, unless the runner has already
// written a step of its own. While it named the sender, a sender that was gone read as a message that failed.
export function handToRunner(id: string, pid: number): void {
  change(() => {
    const o = stored(id);
    if (!o?.sender || o.pid !== process.pid) return;
    const { sender, ...rest } = o;
    save({ ...rest, pid });
  });
}

// What the host shows about the turn that took this message. It changes neither the state nor a receipt,
// so it can still be added once an answer has settled both. The cursor stays until the turn is over.
export function recordTurn(id: string, turn: TurnTimes, claudeInbox?: TranscriptCursor, effective?: ClaudeRunOptions): Outcome {
  return change(() => {
    const o = stored(id);
    if (!o) throw new Error("No record for this message.");
    if (o.progress?.turn?.endedAt) return o;
    const claude = effective && o.claude ? { ...o.claude, effective } : o.claude;
    return save({ ...o, claude, claudeInbox, progress: { ...o.progress, turn }, at: new Date().toISOString() });
  });
}

// Noticing an id, fetching its body and handling it are three different
// actions. Parallel tool completions emit at most one reminder per turn.
export function observe(ids: string[], to: string, action: "fetch" | { noticeTurn: string }): number {
  if (!ids.length) return 0;
  return change(() => {
    let count = 0;
    for (const id of ids) {
      const o = stored(id);
      if (!o || o.to !== to || o.host !== "codex" || !o.origin || o.handledAt || o.direct || o.receipt) continue;
      if (o.state !== "queued" && o.state !== "unknown" && !o.dispatching) continue;
      if (action !== "fetch") {
        if (o.noticeTurn === action.noticeTurn) continue;
        save({ ...o, noticeTurn: action.noticeTurn });
      } else {
        if (o.progress?.fetchedAt) continue;
        const at = new Date().toISOString();
        save({ ...o, progress: { ...o.progress, fetchedAt: at }, at });
      }
      count++;
    }
    return count;
  });
}

// Windows refuses to replace a file that another process has open, as a reader polling a record
// does for a moment every few hundred milliseconds. graceful-fs retries its async rename the same way.
export function replaceFile(from: string, to: string): void {
  const until = Date.now() + 2000;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      return renameSync(from, to);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (!["EPERM", "EACCES", "EBUSY"].includes(code) || Date.now() >= until) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readOutcome(id: string): Outcome | undefined {
  let o = stored(id), stopped: number | undefined;
  // A runner can save its result and exit after the read above. Only a record that still names it lost the result.
  while (o?.pid && o.pid !== stopped && !alive(o.pid)) {
    stopped = o.pid;
    o = stored(id);
  }
  if (!o?.pid || o.pid !== stopped) return o;
  const { pid, sender, dispatching, ...rest } = o;
  if (dispatching || o.state === "started" || (o.launch && !sender)) return { ...rest, state: "unknown", detail: "the runner stopped during delivery, so the result is unknown" };
  return { ...rest, state: "failed", error: sender ? "the sender stopped before the message was handed off" : `the runner stopped while the message was ${o.state}` };
}

// A watcher that died leaves its copies behind; they go two days later. Outcomes stay a week.
export function sweep(): void {
  const now = Date.now();
  if (existsSync(file)) {
    try {
      const db = database();
      if (db.prepare("SELECT 1 FROM messages WHERE updated < ? LIMIT 1").get(now - outcomeKeepMs))
        db.prepare("DELETE FROM messages WHERE updated < ?").run(now - outcomeKeepMs);
      if (db.prepare("SELECT 1 FROM room_rounds WHERE created < ? LIMIT 1").get(now - outcomeKeepMs))
        db.prepare("DELETE FROM room_rounds WHERE created < ?").run(now - outcomeKeepMs);
      if (db.prepare("SELECT 1 FROM mesh_windows WHERE updated < ? LIMIT 1").get(now - outcomeKeepMs))
        db.prepare("DELETE FROM mesh_windows WHERE updated < ?").run(now - outcomeKeepMs);
      const expiredNames = "SELECT room FROM room_catalog WHERE name IS NOT NULL AND activity <= ?";
      if (db.prepare(`${expiredNames} LIMIT 1`).get(now - outcomeKeepMs))
        db.prepare(`DELETE FROM room_names WHERE room IN (${expiredNames})`).run(now - outcomeKeepMs);
      const orphaned = "FROM room_channels WHERE room NOT IN (SELECT room FROM room_names)";
      if (db.prepare(`SELECT 1 ${orphaned} LIMIT 1`).get()) db.prepare(`DELETE ${orphaned}`).run();
      // A line is read after it was written, so its round is gone by then.
      if (db.prepare("SELECT 1 FROM room_read WHERE at < ? LIMIT 1").get(now - outcomeKeepMs))
        db.prepare("DELETE FROM room_read WHERE at < ?").run(now - outcomeKeepMs);
      const lapsed = "FROM room_focus WHERE expires <= ? OR room NOT IN (SELECT room FROM room_catalog)";
      if (db.prepare(`SELECT 1 ${lapsed} LIMIT 1`).get(now)) db.prepare(`DELETE ${lapsed}`).run(now);
    } catch { /* The next command also sweeps. */ }
  }
  for (const [root, keep] of [[storeRoot, keepMs], [outcomeRoot, outcomeKeepMs], [claudeWork, outcomeKeepMs]] as const) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root)) {
      if (root === claudeWork && !messageIdPattern.test(d)) continue;
      const p = join(root, d);
      try {
        if (now - statSync(p).mtimeMs > keep) rmSync(p, { recursive: root !== claudeWork, force: true });
      } catch {}
    }
  }
}
