import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Receipt } from "./answers.ts";
import type { Host } from "./types.ts";

export const storeRoot = join(homedir(), ".cross-agent", "messages");
const keepMs = 48 * 3600 * 1000;
const outcomeRoot = join(homedir(), ".cross-agent", "outcomes");
const outcomeKeepMs = 7 * 24 * 3600 * 1000;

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

export type OutcomeState = "pending" | "waiting" | "started" | "queued" | "delivered" | "done" | "held" | "failed";
// pid is the process still working on the message: send itself until it hands the message off, then the runner.
// queue names the Codex queue item a `queued` message waits as, so `status` can tell when its turn ended.
export type Queued = { item: string; rollout: string; at: number };
export type Step = { state: OutcomeState; detail?: string; error?: string; reason?: string; pid?: number; sender?: boolean; queue?: Queued; receipt?: Receipt; answer?: string };
export type Outcome = Step & { messageId: string; to: string; host?: Host; at: string };

const outcomeFile = (msgId: string) => join(outcomeRoot, `${msgId}.json`);

function outcomeText(msgId: string, step: Step & { to?: string; host?: Host }): string {
  const prev = readOutcome(msgId);
  const next: Outcome = { messageId: msgId, to: step.to ?? prev?.to ?? "", host: step.host ?? prev?.host, state: step.state, at: new Date().toISOString() };
  if (step.detail) next.detail = step.detail;
  if (step.error) next.error = step.error;
  if (step.queue) next.queue = step.queue;
  if (step.answer) next.answer = step.answer;
  else if (step.receipt ?? prev?.receipt) next.receipt = step.receipt ?? prev?.receipt;
  if (step.pid) next.pid = step.pid;
  if (step.pid && step.sender) next.sender = true;
  return JSON.stringify(next, null, 2) + "\n";
}

// An id is taken once it names a record or a message folder; the first record is created only if none exists.
export function claimOutcome(msgId: string, step: Step & { to?: string }): boolean {
  if (existsSync(join(storeRoot, msgId))) return false;
  mkdirSync(outcomeRoot, { recursive: true });
  try {
    writeFileSync(outcomeFile(msgId), outcomeText(msgId, step), { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

// Each step replaces the last one's state, detail, error and pid; the message's target stays.
export function recordOutcome(msgId: string, step: Step & { to?: string; host?: Host }): void {
  const text = outcomeText(msgId, step);
  mkdirSync(outcomeRoot, { recursive: true });
  // A reader polls this file while a runner writes it, so the new copy replaces it whole.
  const tmp = `${outcomeFile(msgId)}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  try {
    replaceFile(tmp, outcomeFile(msgId));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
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

// A process that died while it held the message wrote no last step. Once a turn has started on the
// message, or the message waits in a queue, the session has it whatever became of the runner.
export function readOutcome(msgId: string): Outcome | undefined {
  let o: Outcome;
  try {
    o = JSON.parse(readFileSync(outcomeFile(msgId), "utf8"));
  } catch {
    return undefined;
  }
  if (!o.pid || alive(o.pid)) return o;
  const { pid, sender, ...rest } = o;
  if (o.state === "started" || o.state === "queued") return { ...rest, detail: `${o.detail ?? o.state}; the runner stopped before it learned more` };
  return { ...rest, state: "failed", error: o.sender ? "the sender stopped before the message was handed off" : `the runner stopped while the message was ${o.state}` };
}

// A watcher that died leaves its copies behind; they go two days later. Outcomes stay a week.
export function sweep(): void {
  const now = Date.now();
  for (const [root, keep] of [[storeRoot, keepMs], [outcomeRoot, outcomeKeepMs]] as const) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root)) {
      const p = join(root, d);
      try {
        if (now - statSync(p).mtimeMs > keep) rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  }
}
