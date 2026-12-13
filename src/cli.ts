import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgyJob, agyTranscript, deliverAgyHeadless, findAgy, listAgy, noteAgyShell, sendAgy } from "./agy.ts";
import { instruction, readAnswer, receipt, type Receipt } from "./answers.ts";
import { type ClaudeJob, claudeTranscript, claudeEntrypoint, claudeExe, claudeLogin, deliverClaudeHeadless, findClaude, listClaude, readRecord, sendClaude } from "./claude.ts";
import { type CodexJob, deliverCodex, findThreads, listCodex, queuedItems, queuedTurnEnded, removeQueued } from "./codex.ts";
import { dshTurnEnded, findDsh, listDsh, sendDsh } from "./dsh.ts";
import { detectSender } from "./sender.ts";
import { claimOutcome, copyAttachments, messageDir, readOutcome, recordOutcome, removeMessage, type Step, storeRoot, sweep, writeJson } from "./store.ts";
import { type Outgoing, Refused, type SendResult, type Sender, type Session } from "./types.ts";

const usage = `cross-agent: send a message into another Agent session on this machine.

  cross-agent list [--folder <path>] [--all] [--json]
      Running Claude Code sessions, then recent stopped ones, Codex threads, DeepSeek Harness sessions
      and Antigravity conversations:
      id, host, state, last active, name, folder.
      --folder keeps the sessions working in that folder or below it.

  cross-agent send <session id> [--file <path>]... [--from-name <name> | --as <name>] [--reply <line> | --no-reply | --wait <seconds>] [--id <uuid>] [--json] <text>
      Delivers <text> into that one session's conversation; an idle session starts a turn on it.
      Use - as <text> to read it from stdin. A unique id prefix is enough.
      The sender is the session that runs the command; --from-name renames it, --as <name> sends as
      a program of that name instead, with no session.
      The message ends with a line saying how to answer through cross-agent; --reply replaces it, --no-reply leaves it out.
      --wait asks Claude Code, Codex or Antigravity for a direct answer. Wait up to that many seconds (0 to collect later).
      With --wait, exit 0 includes the answer, 3 means no answer yet. Use status with the same id; do not resend.
      Ordinary delivery waits up to 90 seconds. Exits 0 when delivered, 1 when not delivered or held for the user's
      approval, 3 when a runner still starts the session to run it. --json prints {messageId, state, detail}, and a reason code when the message is refused.
      --id gives the message an id of your own, a lowercase UUID, so you can follow it with status
      even before send ends.

  cross-agent status <message id> [--json]
      What became of a message sent in the last 7 days: pending, waiting, started, queued,
      delivered, done, held or failed.

  cross-agent inbox [--json]
      List ordinary cross-agent messages still queued for this Codex thread. Reading keeps them queued.

  cross-agent ack <message id> [--json]
      In the receiving Codex thread, remove one still-queued message after handling it early.
      This leaves an existing turn alone. Direct questions require their answer instead.

  cross-agent self [--json]
      The session this command runs in: id, host, name. Exits 1 outside any session.`;

const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hostLabel = { "claude-code": "Claude Code", codex: "Codex", dsh: "DeepSeek Harness", agy: "Antigravity" } as const;
const binPath = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));

function parse(args: string[]) {
  const flags: Record<string, string[]> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--all" || a === "--json" || a === "--no-reply") flags[a] = ["1"];
    else if (a === "--file" || a === "--from-name" || a === "--as" || a === "--folder" || a === "--reply" || a === "--id" || a === "--wait") (flags[a] ??= []).push(args[++i] ?? "");
    else rest.push(a);
  }
  return { flags, rest };
}

function resolveTarget(id: string): Session {
  const all = [...findClaude(id), ...findThreads(id).map((t) => t.session), ...findDsh(id), ...findAgy(id)];
  if (all.length === 1) return all[0];
  if (all.length === 0) throw new Refused(`No session ${id}. Run: cross-agent list --all`, "no-session");
  throw new Error(`${id} matches ${all.length} sessions; give more of the id.`);
}

// A message that reaches a session as a plain user prompt names its sender in a first line.
function composeBody(text: string, from: Sender, header: boolean, files: string[], reply: string | null): string {
  const parts: string[] = [];
  if (header) {
    const who = from.id ? `${from.name} (${hostLabel[from.host!]} session ${from.id})` : from.name;
    parts.push(`Message from ${who}, sent with cross-agent:`, "");
  }
  parts.push(text.trim());
  if (files.length) {
    parts.push("", "Attached files (open them by path; they are removed once this turn ends):");
    for (const f of files) parts.push(`- ${f}`);
  }
  if (reply) parts.push("", reply);
  return parts.join("\n");
}

// Bound the handoff even if the sender allows more time for the answer.
const sendTimeoutMs = 90_000;
const exitCode = { delivered: 0, started: 0, queued: 0, done: 0, pending: 3, waiting: 3, held: 1, failed: 1 } as const;

async function waitForRunner(msgId: string, deadline: number): Promise<Step> {
  for (;;) {
    const o = readOutcome(msgId);
    if (o && o.state !== "pending") return o;
    if (Date.now() >= deadline) return o ?? { state: "pending" };
    await new Promise((r) => setTimeout(r, 300));
  }
}

function detach(args: string[], log: string): void {
  const child = spawn(process.execPath, [binPath, ...args], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, CROSS_AGENT_LOG: log },
  });
  child.unref();
}

// A sandboxed sender may be unable to write the store; the message goes all the same.
let recording = true;
function claim(msgId: string, to: string): boolean {
  try {
    return claimOutcome(msgId, { state: "pending", detail: "send is checking the session", to, pid: process.pid, sender: true });
  } catch {
    recording = false;
    return true;
  }
}

// What send prints follows the message; a record it fails to write only leaves status behind.
function note(msgId: string, step: Parameters<typeof recordOutcome>[1]): void {
  try {
    recordOutcome(msgId, step);
  } catch (e) {
    if (recording) console.error(`Warning: the record of message ${msgId} was not written (${(e as Error).message}); status may not know how it went.`);
    recording = false;
  }
}

async function send(args: string[]): Promise<number> {
  const { flags, rest } = parse(args);
  const [id, ...words] = rest;
  if (!id || words.length === 0) {
    console.error(usage);
    return 2;
  }
  const json = !!flags["--json"];
  const wait = flags["--wait"];
  if (wait && (wait.length !== 1 || !/^\d+$/.test(wait[0]) || !Number.isSafeInteger(Number(wait[0]) * 1000 + Date.now()) || flags["--no-reply"] || flags["--reply"])) {
    const detail = "--wait takes one non-negative integer in seconds and cannot be combined with --reply or --no-reply.";
    if (json) console.log(JSON.stringify({ state: "failed", detail }));
    else console.error(detail);
    return 2;
  }
  const until = wait ? Date.now() + Number(wait[0]) * 1000 : undefined;
  const deadline = Date.now() + sendTimeoutMs;
  const msgId = flags["--id"]?.[0] ?? randomUUID();
  // The record exists before anything else happens, so a caller that chose the id can always follow it.
  const why = !messageIdPattern.test(msgId)
    ? "--id takes a lowercase UUID."
    : !claim(msgId, id)
      ? `Message id ${msgId} is already taken; send with another one.`
      : "";
  if (why) {
    if (json) console.log(JSON.stringify({ messageId: msgId, state: "failed", detail: why }));
    else console.error(why);
    return 1;
  }
  let to: Session | undefined;
  let step: Step;
  let refused = false;
  try {
    if (wait && !recording) throw new Error("--wait needs a writable cross-agent message store.");
    step = await deliver(flags, id, words, msgId, deadline, (t) => (to = t));
  } catch (e) {
    refused = true;
    step = { state: "failed", error: (e as Error).message, ...(e instanceof Refused && { reason: e.reason }) };
    note(msgId, { ...step, to: to?.id ?? id, host: to?.host });
  }
  if (until !== undefined && !refused && step.state !== "held" && step.state !== "failed") step = await waitForAnswer(msgId, step, until);
  const unanswered = !!wait && !step.answer && exitCode[step.state] !== 1;
  const code = unanswered ? 3 : exitCode[step.state];
  const detail = step.error ?? step.detail ?? "";
  if (json) {
    console.log(JSON.stringify({ messageId: msgId, state: step.state, detail, ...(step.answer && { answer: step.answer }), ...(step.reason && { reason: step.reason }) }));
    return code;
  }
  const who = to && `${to.name ?? "(untitled)"} (${hostLabel[to.host]} ${to.id})`;
  if (refused) console.error(detail);
  else if (exitCode[step.state] === 1) console.error(`Not delivered to ${who}: ${detail}. Message ${msgId}.`);
  else if (step.answer) console.log(step.answer);
  else if (unanswered) console.log(`No direct answer yet (${step.state}). Do not resend. Run: cross-agent status ${msgId}`);
  else if (exitCode[step.state] === 3)
    console.log(`Accepted for ${who}: ${detail}. Message ${msgId}; its outcome: cross-agent status ${msgId}`);
  else console.log(`Sent to ${who}: ${detail}. Message ${msgId}.`);
  return code;
}
// Delivers the message, or hands it to a detached runner and waits for the runner's first step.
// Throws when the message is refused before anything was sent.
async function deliver(flags: Record<string, string[]>, id: string, words: string[], msgId: string, deadline: number, target: (to: Session) => void): Promise<Step> {
  if (flags["--as"] && flags["--from-name"]) throw new Error("--as and --from-name both name the sender; give one.");
  let text = words.join(" ");
  if (text === "-") text = readFileSync(0, "utf8");
  const to = resolveTarget(id);
  target(to);
  note(msgId, { state: "pending", detail: "send is checking the session", to: to.id, host: to.host, pid: process.pid, sender: true });
  const from: Sender = flags["--as"] ? { name: flags["--as"][0] || "cross-agent" } : detectSender(flags["--from-name"]?.[0]);
  if (from.id === to.id) throw new Error("That is this session; pick another one.");
  // A stopped session is listed from its transcript; one whose process runs is reached through its inbox.
  const headless = to.host === "claude-code" && "transcript" in to.native;
  if (flags["--wait"] && to.host === "dsh")
    throw new Refused("--wait supports Claude Code, Codex and Antigravity. Nothing was sent.", "wait-unsupported");
  const configDir = headless ? (to.native as { configDir: string }).configDir : "";
  if (headless) {
    const exe = claudeExe();
    const timeout = Math.min(30_000, Math.max(1000, deadline - Date.now()));
    const login = exe ? claudeLogin(exe, configDir, timeout) : "";
    const stopped = `Claude Code session ${to.id} is not running`;
    if (!exe) throw new Refused(`${stopped} and the Claude CLI is not installed, so the message was not delivered.`, "claude-missing");
    if (login === "no answer")
      throw new Refused(`${stopped} and \`claude auth status\` did not answer within ${Math.round(timeout / 1000)} seconds, so the message was not delivered.`, "claude-no-answer");
    if (login === "out" && claudeEntrypoint((to.native as { transcript: string }).transcript) === "claude-desktop")
      throw new Refused(
        `${stopped}, so the message was not delivered. The session belongs to the Claude desktop app, and the Claude CLI is not logged in to its account (${configDir}). Open the session in the app, then send again.`,
        "desktop-app",
      );
    if (login === "out") throw new Refused(`${stopped}, and the Claude CLI is not logged in to its account (${configDir}), so the message was not delivered.`, "claude-signed-out");
  }
  const attach = flags["--file"] ?? [];
  // Only attachments and headless runs need the store; a sandboxed sender may not be able to write it.
  const dir = attach.length || to.host === "codex" || to.host === "agy" || headless ? messageDir(msgId) : "";
  const files = copyAttachments(dir, attach);
  let source: Receipt | undefined;
  if (flags["--wait"] && !headless) {
    source = receipt(to.host === "codex" ? String(to.native.rollout_path) : to.host === "agy" ? agyTranscript(to) : claudeTranscript(to));
    recordOutcome(msgId, { state: "pending", receipt: source, pid: process.pid, sender: true });
  }
  // A DSH session's shell cannot reach the inboxes, so it answers with the plugin's tool.
  const reply = flags["--wait"] ? instruction(source) : flags["--no-reply"]
    ? null
    : flags["--reply"]?.[0] ??
      (!from.id ? null : to.host === "dsh" ? `To reply: call cross_agent_send with to "${from.id}".` : `To reply: node "${binPath.replaceAll("\\", "/")}" send ${from.id} "<text>"`);
  const o: Outgoing = { to, from, body: composeBody(text, from, to.host !== "claude-code" || headless, files, reply), files, msgId };
  const log = join(dir, "log.txt");
  const sent = (r: SendResult): Step => {
    const step: Step = { state: r.held ? "held" : "delivered", detail: r.note };
    note(msgId, { ...step, to: to.id, host: to.host });
    return step;
  };
  const run = async (kind: string, job: object): Promise<Step> => {
    writeJson(join(dir, "job.json"), job);
    // send keeps the message until the runner writes its own first step.
    note(msgId, { state: "pending", detail: "the runner is starting the session; it runs the message once the session is up", pid: process.pid, sender: true });
    detach([kind, dir], log);
    return flags["--wait"] ? { state: "pending" } : waitForRunner(msgId, deadline);
  };

  if (headless) {
    const n = to.native as { permissionMode?: string };
    return run("_claude-run", { sessionId: to.id, text: o.body, cwd: to.folder, configDir, permissionMode: n.permissionMode, returnAnswer: !!flags["--wait"] } satisfies ClaudeJob);
  }

  if (to.host === "claude-code" || to.host === "dsh") {
    const sentAt = Date.now();
    const r = await (to.host === "dsh" ? sendDsh(o) : sendClaude(o)).catch((e) => {
      if (dir) removeMessage(dir);
      throw e;
    });
    if (files.length) {
      writeJson(join(dir, "watch.json"), { sessionId: to.id, sentAt });
      detach([to.host === "dsh" ? "_dsh-watch" : "_claude-watch", dir], log);
    }
    return sent(r);
  }

  if (to.host === "agy") {
    const r = await sendAgy(o).catch((e) => {
      removeMessage(dir);
      throw e;
    });
    if (r !== "headless") {
      if (!files.length) removeMessage(dir);
      return sent(r);
    }
    // An agy terminal may take the conversation before the runner starts. Only
    // that shared inbox needs tagged text; a dedicated process returns its own JSON.
    return run("_agy-run", {
      conversationId: to.id,
      text: source ? composeBody(text, from, true, files, null) : o.body,
      cwd: to.folder,
      msgId,
      inboxReply: source ? instruction(source) : undefined,
    } satisfies AgyJob);
  }

  return run("_codex-run", { threadId: to.id, text: o.body, images: files.filter(isImage), program: flags["--as"]?.[0] } satisfies CodexJob);
}

const isImage = (f: string) => /\.(png|jpe?g|gif|webp)$/i.test(f);

function logger(): (s: string) => void {
  const file = process.env.CROSS_AGENT_LOG;
  return (s) => {
    if (file) appendFileSync(file, `${new Date().toISOString()} ${s}\n`);
  };
}

// A runner keeps the message's outcome record: each step with its own pid while it works, then
// how it ended. The message folder goes once the turn that read the message has ended.
async function runJob<J>(dir: string, work: (job: J, status: (s: Step) => void, log: (s: string) => void) => Promise<"done" | "queued" | { answer?: string }>): Promise<number> {
  const log = logger();
  const msgId = basename(dir);
  // A record the runner fails to write must not end the run: the message's fate is the session's.
  const keep = (s: Step) => {
    try {
      recordOutcome(msgId, s);
    } catch (e) {
      log(`the record of the ${s.state} step was not written: ${(e as Error).message}`);
    }
  };
  const status = (s: Step) => {
    // Publish the queue handoff just once. A status reader may already have stored its answer by the time work returns.
    keep(s.state === "queued" ? s : { ...s, pid: process.pid });
    log(JSON.stringify(s));
  };
  status({ state: "pending", detail: "the runner is starting the session; it runs the message once the session is up" });
  try {
    const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as J;
    const completed = await work(job, status, log);
    if (completed === "queued") {
      // A message left in an inbox may name attachments in this folder; the sweep takes them later.
      return 0;
    }
    keep({ state: "done", detail: "the turn that read the message ended", ...(typeof completed === "object" ? completed : {}) });
    removeMessage(dir);
    return 0;
  } catch (e) {
    keep({ state: "failed", error: (e as Error).message });
    log(`failed: ${(e as Error).message}`);
    return 1;
  }
}

const claudeRun = (dir: string) =>
  runJob<ClaudeJob>(dir, async (job, status, log) => {
    return { answer: await deliverClaudeHeadless(job, status, log) };
  });

const codexRun = (dir: string) =>
  runJob<CodexJob>(dir, (job, status, log) => deliverCodex(job, status, log));

const agyRun = (dir: string) => runJob<AgyJob>(dir, deliverAgyHeadless);

// The sender alone waits. The receiver's runner exits on delivery as usual.
async function waitForAnswer(id: string, first: Step, until: number): Promise<Step> {
  let step = first;
  let cursor: Receipt | undefined;
  for (;;) {
    step = outcome(id, cursor) ?? step;
    cursor ??= step.receipt;
    if (step.answer || step.state === "done" || step.state === "failed" || step.state === "held" || Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(350, until - Date.now())));
  }
  return step;
}

function outcome(id: string, cursor?: Receipt) {
  let o = readOutcome(id);
  if (!o || o.state === "failed") return o;
  // The final text precedes the turn-end event in the rollout. Checking for the end
  // after reading the text could declare a turn done with no answer between the two reads.
  const finished = o.state === "queued" && o.queue && queuedTurnEnded(o.queue);
  if (o.receipt && ["held", "delivered", "done", "queued"].includes(o.state)) {
    try {
      const answer = readAnswer(cursor ?? { ...o.receipt });
      if (answer) o = { ...o, answer };
    } catch {
      /* A busy or unavailable transcript can be retried with status. */
    }
  }
  if (finished) {
    recordOutcome(id, { state: "done", detail: "the turn that read the message ended", answer: o.answer });
    removeMessage(join(storeRoot, id));
    return readOutcome(id) ?? o;
  }
  if (o.answer && o.receipt && !o.queue) {
    recordOutcome(id, { state: "done", detail: "the requested answer arrived", answer: o.answer });
    return readOutcome(id) ?? o;
  }
  return o;
}

function inbox(args: string[]): number {
  const { flags, rest } = parse(args);
  if (rest.length || Object.keys(flags).some((k) => k !== "--json")) {
    console.error("Usage: cross-agent inbox [--json]");
    return 2;
  }
  const thread = process.env.CODEX_THREAD_ID;
  if (!thread) throw new Error("Run inbox in the receiving Codex thread.");
  // Only look up cross-agent jobs that are still waiting in this thread. Native user inputs
  // and questions that need a direct answer stay with the host.
  const order = queuedItems(thread);
  const messages = new Map<string, { messageId: string; text: string; program?: string }>();
  if (order.length && existsSync(storeRoot)) {
    for (const id of readdirSync(storeRoot)) {
      if (!messageIdPattern.test(id)) continue;
      const o = readOutcome(id);
      if (o?.host !== "codex" || o.to !== thread || o.state !== "queued" || o.receipt || !o.queue || !order.includes(o.queue.item)) continue;
      let job: CodexJob;
      try {
        job = JSON.parse(readFileSync(join(storeRoot, id, "job.json"), "utf8"));
      } catch {
        continue; // a turn or a simultaneous ack may already have collected the job
      }
      if (job.threadId === thread)
        messages.set(o.queue.item, { messageId: id, text: job.text, program: job.program });
    }
  }
  const items = order.flatMap((item) => messages.get(item) ?? []);
  if (flags["--json"]) console.log(JSON.stringify(items));
  else for (const m of items) console.log(`Message ${m.messageId}\n${m.text}\n`);
  return 0;
}

async function acknowledge(args: string[]): Promise<number> {
  const { flags, rest } = parse(args);
  const [id] = rest;
  if (rest.length !== 1 || !messageIdPattern.test(id) || Object.keys(flags).some((k) => k !== "--json")) {
    console.error("Usage: cross-agent ack <message id> [--json]");
    return 2;
  }
  const o = readOutcome(id);
  if (!o || o.host !== "codex" || !process.env.CODEX_THREAD_ID || o.to !== process.env.CODEX_THREAD_ID)
    throw new Error("Only the receiving Codex thread can acknowledge this message.");
  if (o.receipt) throw new Error("This message needs a direct answer. Follow its reply instructions.");
  if (o.state !== "done" && !(o.state === "queued" && o.queue))
    throw new Error("This message has not reached the Codex queue.");
  const removed = o.state === "queued" && !!o.queue && queuedItems(o.to).includes(o.queue.item) && await removeQueued(o.to, o.queue.item);
  if (removed) {
    recordOutcome(id, { state: "done", detail: "the recipient handled the message before its queued turn" });
    removeMessage(join(storeRoot, id));
  }
  const detail = removed ? "Removed the handled message from the queue." : "No queued copy to remove. Any turn already running continues.";
  console.log(flags["--json"] ? JSON.stringify({ messageId: id, removed, detail }) : detail);
  return 0;
}

function status(args: string[]): number {
  const { flags, rest } = parse(args);
  if (rest.length !== 1) {
    console.error(usage);
    return 2;
  }
  const o = messageIdPattern.test(rest[0]) ? outcome(rest[0]) : undefined;
  if (!o) {
    console.error(`No message ${rest[0]} in the last 7 days. send prints the id of each message it takes.`);
    return 1;
  }
  const { pid, sender, queue, receipt, ...out } = o;
  console.log(flags["--json"] ? JSON.stringify(out) : o.answer ?? `${o.state}: ${o.error ?? o.detail ?? ""}`);
  return 0;
}

// The receiver reads attachments during the turn the message starts; once it is idle again they can go.
async function claudeWatch(dir: string): Promise<number> {
  const { sessionId, sentAt } = JSON.parse(readFileSync(join(dir, "watch.json"), "utf8"));
  const deadline = sentAt + 24 * 3600 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const r = readRecord(sessionId);
    if (!r) break;
    if (r.status === "idle" && (r.statusUpdatedAt ?? 0) > sentAt + 1000) break;
  }
  removeMessage(dir);
  return 0;
}

async function dshWatch(dir: string): Promise<number> {
  const { sessionId, sentAt } = JSON.parse(readFileSync(join(dir, "watch.json"), "utf8"));
  const deadline = sentAt + 24 * 3600 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    if (dshTurnEnded(sessionId, sentAt)) break;
  }
  removeMessage(dir);
  return 0;
}

async function list(args: string[]): Promise<number> {
  const { flags } = parse(args);
  const root = flags["--folder"]?.[0];
  // Windows paths compare without case; macOS and Linux paths compare as written.
  const norm = (p: string) => {
    const r = resolve(p).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const inFolder = root === undefined ? () => true : (f: string) => {
    const a = norm(f), b = norm(root);
    return a === b || a.startsWith(b + sep);
  };
  const limit = flags["--all"] ? 500 : 15;
  const sessions = [...listClaude(limit, inFolder), ...listCodex(limit, inFolder), ...listDsh(limit, inFolder), ...(await listAgy(limit, inFolder))];
  if (flags["--json"]) {
    console.log(JSON.stringify(sessions, null, 2));
    return 0;
  }
  for (const s of sessions)
    console.log(`${s.id}  ${s.host.padEnd(11)}  ${s.state.padEnd(5)}  ${(s.lastActive ?? "-").slice(0, 16)}  ${s.name ?? "(untitled)"}  [${s.folder}]`);
  return 0;
}

function self(args: string[]): number {
  const s = detectSender();
  if (!s.id) return 1;
  const out = { id: s.id, host: s.host, name: s.name };
  console.log(parse(args).flags["--json"] ? JSON.stringify(out) : `${out.id}  ${out.host}  ${out.name}`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  try {
    if (cmd === "_codex-run") return await codexRun(args[0]);
    if (cmd === "_claude-run") return await claudeRun(args[0]);
    if (cmd === "_claude-watch") return await claudeWatch(args[0]);
    if (cmd === "_dsh-watch") return await dshWatch(args[0]);
    if (cmd === "_agy-run") return await agyRun(args[0]);
    sweep();
    noteAgyShell();
    if (cmd === "list") return await list(args);
    if (cmd === "self") return self(args);
    if (cmd === "status") return status(args);
    if (cmd === "inbox") return inbox(args);
    if (cmd === "ack") return await acknowledge(args);
    if (cmd === "send") return await send(args);
    console.log(usage);
    return cmd ? 2 : 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}
