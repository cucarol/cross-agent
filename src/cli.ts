import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgyJob, agyTranscript, deliverAgyHeadless, findAgy, listAgy, noteAgyShell, sendAgy } from "./agy.ts";
import { instruction, receipt, type Receipt } from "./answers.ts";
import { checkClaudeRoute, claudeTranscript, claudeExe, claudeLogin, deliverClaudeHeadless, findClaude, listClaude, readRecord, sendClaude } from "./claude.ts";
import { claudeReach, deliveryHint, notOpen, surface } from "./route.ts";
import { parseClaudeEffort, parseClaudeModel, type ClaudeRunOptions } from "./claude-settings.ts";
import { hasTurn, takeTurn } from "./turns.ts";
import { type CodexJob, deliverCodex, findThreads, listCodex } from "./codex.ts";
import { acknowledge, eventKey, inbox, messageIdPattern, outcome, withdraw } from "./receipts.ts";
import { hostAction } from "./mesh-host.ts";
import { claudeSummary, launchSummary, receiptFacts, workResults } from "./receipt-facts.ts";
import { roomCommand, roomUsage } from "./room-command.ts";
import type { Delivery } from "./rooms.ts";
import { detectSender } from "./sender.ts";
import { defaultsCommand, defaultsUsage } from "./defaults.ts";
import { modelsCommand, modelsUsage } from "./models.ts";
import { quotaCommand, quotaUsage } from "./quota.ts";
import { handbackCommand, handbackUsage, openForMessage } from "./handback.ts";
import { setupCommand, setupUsage } from "./setup.ts";
import { sessionLists } from "./session-list.ts";
import { startCommand, startRunner, startUsage } from "./start.ts";
import { collected, requester, showWork } from "./work.ts";
import { beginHandoff, reserveEvent, claimOutcome, copyAttachments, messageDir, readOutcome, recordOutcome, removeMessage, type Queued, type Step, storeRoot, sweep, writeJson } from "./store.ts";
import { type Outgoing, Refused, type SendResult, type Sender, type Session, UnconfirmedDelivery } from "./types.ts";

const usage = `cross-agent: start or reach an Agent session on this machine.

${modelsUsage}

${quotaUsage}

${startUsage}
${defaultsUsage}
${setupUsage}

${handbackUsage}

  cross-agent list [--folder <path>] [--via gui|cli|unknown] [--needs-you] [--all] [--include-archived] [--json [--watch]]
      Running Claude Code sessions, then recent stopped ones, Codex threads and Antigravity conversations:
      id, host, last known interface, state, last active, name, folder.
      --folder keeps the sessions working in that folder or below it.
      --needs-you shows only waits with evidence. An empty list cannot rule out other prompts.
      --watch writes one JSON array on each change while standard input stays open.
      --include-archived counts archives separately. Restore them in the host before sending.

  cross-agent send <session id> [--file <path>]... [--from-name <name> | --as <name>] [--reply <line> | --no-reply | --work | --wait <seconds> [--with-history]] [--id <uuid> | --event <key>] [--supersedes <message id>] [--open | --desktop | [--model <model>] [--effort <level>]] [--json] <text>
      Delivers <text> into that one session's conversation; an idle session starts a turn on it.
      Use - as <text> to read it from stdin. A unique id prefix is enough.
      The sender is the session that runs the command; --from-name renames it, --as <name> sends as
      a program of that name instead, with no session.
      The message ends with a line saying how to answer through cross-agent; --reply replaces it, --no-reply leaves it out.
      --wait asks Claude Code, Codex or Antigravity for a direct answer. Wait up to that many seconds (0 to collect later).
      --work asks for a result in the original session. Track these assignments with cross-agent work.
      --open lets this message open its conversation in Claude Desktop or Codex Desktop if it belongs there and is
      not open. Only for a message its user asked for. It brings a window forward, and opens nothing otherwise.
      --desktop requires a single open Claude Desktop inbox. It never resumes a session.
      --model <name> and --effort <low|medium|high|xhigh|max> apply only to a stopped Claude session with interface cli.
      Without them, a resume uses the session's Desktop choices or recent foreground settings when known.
      Codex answers agent questions in a temporary read-only project session. --with-history includes the target chat.
      Program sends (--as) remain visible in the receiving chat.
      With --wait, exit 0 includes the answer, 3 means no answer yet. Use status with the same id; do not resend.
      Ordinary delivery waits up to 90 seconds. Exits 0 for delivery or prior handling, 1 for failure, approval
      hold or interruption, 3 for a pending or uncertain outcome. --json prints {messageId, state, detail}, and a reason code when the message is refused.
      --supersedes marks an explicit correction to your own earlier ordinary message to this Codex thread.
      It does not delete a queue entry or stop work already underway.
      --id gives the message an id of your own, a lowercase UUID, so you can follow it with status
      even before send ends.
      --as <program> --event <key> sends once per recipient for 7 days, reusing the first delivery or early receipt.

${roomUsage}

  cross-agent work [--wait <seconds>] [--json]
      Current assignments sent by this session in the last 7 days, with receipts and reported results.
      --wait returns on a new report, a turn ending without a result, or a delivery issue. Exit 3 on timeout.

  cross-agent status <message id>... [--json]
      What became of a message sent in the last 7 days: pending, waiting, started, queued,
      delivered, done, aborted, unknown, held or failed. --json adds receipt: {delivery, turn, handling, work}.
      Several ids need --json and give an array in the same order, with null for an unknown id.
      A turn that ended without an acknowledgement reads turn "ended", handling "unacknowledged", work "unreported".

  cross-agent inbox [--for <message id>] [--json]
      List ordinary cross-agent messages still queued for this Codex thread. Fetching keeps them queued.
      --for also checks a current note for an explicit correction, even after the correction left the queue.

  cross-agent ack <message id> [--result completed|partial|blocked|declined [--note <text>]] [--json]
  cross-agent ack --as <program> --event <key> [--result ...] [--json]
      Only the receiver can acknowledge a handled message or retire a superseded one.
      --result tells the sender what became of the work. Ack again with a new result when it changes.
      Withdraw a waiting copy where supported. Direct questions require their answer.

  cross-agent self [--json]
      The session this command runs in: id, host, name. Exits 1 outside any session.`;

const hostLabel = { "claude-code": "Claude Code", codex: "Codex", agy: "Antigravity" } as const;
const binPath = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const command = `node "${binPath.replaceAll("\\", "/")}"`;

function parse(args: string[], own: string[] = [], switches: string[] = []) {
  const flags: Record<string, string[]> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { rest.push(...args.slice(i + 1)); break; }
    if (["--all", "--json", "--no-reply", "--with-history", "--include-archived", "--work", "--desktop"].includes(a) || switches.includes(a)) (flags[a] ??= []).push("1");
    else if (own.some((k) => a.startsWith(k + "="))) {
      const n = a.indexOf("=");
      (flags[a.slice(0, n)] ??= []).push(a.slice(n + 1));
    }
    else if (a === "--file" || a === "--from-name" || a === "--as" || a === "--folder" || a === "--reply" || a === "--id" || a === "--event" || a === "--wait" || a === "--supersedes" || a === "--for" || own.includes(a)) {
      const missing = (a === "--event" || a === "--as" || a === "--supersedes" || a === "--for" || own.includes(a)) && args[i + 1]?.startsWith("--");
      (flags[a] ??= []).push(missing ? "" : args[++i] ?? "");
    } else rest.push(a);
  }
  return { flags, rest };
}

function lookupTarget(id: string, host?: Session["host"]): Session {
  // Removing an archive from the picker must never redirect its prefix to a different conversation.
  const all: Session[] = [];
  if (!host || host === "claude-code") all.push(...findClaude(id));
  if (!host || host === "codex") all.push(...findThreads(id, true).map((t) => t.session));
  if (!host || host === "agy") all.push(...findAgy(id, true));
  if (all.length === 0) throw new Refused(`No session ${id}. Run: cross-agent list --all`, "no-session");
  if (all.length > 1) throw new Refused(`${id} matches ${all.length} sessions. No unique receiver was selected.`, "ambiguous-session");
  const [to] = all;
  if (host ? to.id !== id : !to.id.startsWith(id)) throw new Refused("Use a literal session id or prefix.", "no-session");
  if (to.claude?.route === "ambiguous") checkClaudeRoute(to);
  return to;
}

function available(to: Session) {
  if (to.deleted) throw new Refused("This session was removed in Claude Desktop. Nothing was sent.", "no-session");
  if (to.archived) throw new Refused(`This ${hostLabel[to.host]} session is archived. Restore it in the host before sending.`, "archived");
  if (to.host === "claude-code") checkClaudeRoute(to);
  return to;
}

function resolveTarget(id: string, host?: Session["host"]): Session {
  return available(lookupTarget(id, host));
}

// A message that reaches a session as a plain user prompt names its sender in a first line.
function composeBody(text: string, from: Sender, header: boolean, files: string[], reply: string | null, stamp?: string): string {
  const parts: string[] = [];
  if (header) {
    const who = from.id ? `${from.name} (${hostLabel[from.host!]} session ${from.id})` : from.name;
    parts.push(`Message from ${who}, sent with cross-agent${stamp ?? ""}:`, "");
  }
  parts.push(text);
  if (files.length) {
    parts.push("", "Attached files (open them by path; they are removed once this turn ends):");
    for (const f of files) parts.push(`- ${f}`);
  }
  if (reply) parts.push("", reply);
  return parts.join("\n");
}

// Bound the handoff even if the sender allows more time for the answer.
const sendTimeoutMs = 90_000;
const exitCode = { delivered: 0, started: 0, queued: 0, done: 0, pending: 3, waiting: 3, held: 1, failed: 1, aborted: 1, unknown: 3 } as const;

async function waitForRunner(msgId: string, deadline: number): Promise<Step> {
  for (;;) {
    const o = readOutcome(msgId);
    if (o && o.state !== "pending") return o.state === "unknown" && o.queue ? outcome(msgId) ?? o : o;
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
function claim(msgId: string, to: string, direct: boolean, owner?: string): boolean {
  try {
    return claimOutcome(msgId, { state: "pending", detail: "send is checking the session", to, pid: process.pid, sender: true, direct }, owner);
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
  const { flags, rest } = parse(args, ["--model", "--effort"], ["--open"]);
  const [id, ...words] = rest;
  if (!id || words.length === 0) {
    console.error(usage);
    return 2;
  }
  const json = !!flags["--json"];
  const wait = flags["--wait"];
  const replace = flags["--supersedes"];
  const work = flags["--work"];
  if (work && (work.length !== 1 || wait || flags["--reply"] || flags["--no-reply"] || flags["--as"] || flags["--event"])) {
    const detail = "--work needs a session sender and cannot be repeated or combined with --as, --event, --wait, --reply or --no-reply.";
    if (json) console.log(JSON.stringify({ state: "failed", detail }));
    else console.error(detail);
    return 2;
  }
  if (replace && (replace.length !== 1 || !messageIdPattern.test(replace[0]) || flags["--as"] || flags["--event"] || wait)) {
    const detail = "--supersedes takes one message id and requires an ordinary session send, without --as, --event or --wait.";
    if (json) console.log(JSON.stringify({ state: "failed", detail }));
    else console.error(detail);
    return 2;
  }
  if (flags["--open"] && (flags["--event"] || flags["--desktop"])) {
    const detail = "--open is for a message its user asked for and cannot be combined with --event or --desktop.";
    if (json) console.log(JSON.stringify({ state: "failed", detail }));
    else console.error(detail);
    return 2;
  }
  if (flags["--with-history"] && (!wait || flags["--as"] || flags["--with-history"].length !== 1)) {
    const detail = "--with-history requires --wait and cannot be combined with --as or repeated.";
    if (json) console.log(JSON.stringify({ state: "failed", detail }));
    else console.error(detail);
    return 2;
  }
  if (
    wait &&
    (wait.length !== 1 ||
      !/^\d+$/.test(wait[0]) ||
      !Number.isSafeInteger(Number(wait[0]) * 1000 + Date.now()) ||
      flags["--no-reply"] ||
      flags["--reply"])
  ) {
    const detail = "--wait takes one non-negative integer in seconds and cannot be combined with --reply or --no-reply.";
    if (json) console.log(JSON.stringify({ state: "failed", detail }));
    else console.error(detail);
    return 2;
  }
  const until = wait ? Date.now() + Number(wait[0]) * 1000 : undefined;
  const deadline = Date.now() + sendTimeoutMs;
  let event;
  let to: Session | undefined;
  let from: Sender | undefined;
  let owner: string | undefined;
  let msgId = flags["--id"]?.[0] ?? randomUUID();
  try {
    event = eventKey(flags);
  } catch (e) {
    const detail = (e as Error).message;
    if (json) console.log(JSON.stringify({ state: "failed", detail }));
    else console.error(detail);
    return 2;
  }
  if (event || work) {
    let reserved;
    try {
      to = lookupTarget(id);
      if (event) reserved = reserveEvent({ ...event, host: to.host, to: to.id }, false);
      else {
        from = detectSender(flags["--from-name"]?.[0]);
        owner = requester(from);
        if (from.id === to.id) throw new Error("That is this session; pick another one.");
      }
    } catch (e) {
      const detail = (e as Error).message;
      if (json) console.log(JSON.stringify({ state: "failed", detail, ...(e instanceof Refused && { reason: e.reason }) }));
      else console.error(detail);
      return 1;
    }
    if (reserved) msgId = reserved.outcome.messageId;
    if (reserved && !reserved.created) {
      const previous = outcome(msgId) ?? reserved.outcome;
      const detail = previous.error ?? previous.detail ?? previous.state;
      if (json) console.log(JSON.stringify({ messageId: msgId, host: previous.host, to: previous.to, state: previous.state, detail, reason: previous.reason, handledAt: previous.handledAt, claude: previous.claude, receipt: receiptFacts(previous), reused: true }));
      else console.log(`Already recorded as ${msgId}. ${detail}`);
      return exitCode[previous.state];
    }
  }
  if (!event) {
    const why =
      !messageIdPattern.test(msgId) || (flags["--id"]?.length ?? 0) > 1
        ? "--id takes a lowercase UUID."
        : !claim(msgId, to?.id ?? id, !!wait, owner)
          ? `Message id ${msgId} is already taken. Check its status before doing anything else.`
          : !recording && (flags["--id"] || wait || replace || work)
            ? "A message with --id, --wait, --work or --supersedes needs a writable cross-agent message store."
            : "";
    if (why) {
      if (json) console.log(JSON.stringify({ messageId: msgId, state: "failed", detail: why }));
      else console.error(why);
      return 1;
    }
  }
  let step: Step;
  let refused = false;
  try {
    step = await deliver(flags, id, words, msgId, deadline, (t) => (to = t), to, from);
  } catch (e) {
    refused = !(e instanceof UnconfirmedDelivery);
    step = { state: refused ? "failed" : "unknown", error: (e as Error).message, ...(e instanceof Refused && { reason: e.reason }) };
    note(msgId, { ...step, to: to?.id ?? id, host: to?.host });
  }
  if (until !== undefined && !refused && step.state !== "held" && step.state !== "failed") step = await waitForAnswer(msgId, step, until);
  const unanswered = !!wait && !step.answer && exitCode[step.state] !== 1;
  const code = unanswered ? 3 : exitCode[step.state];
  let detail = step.error ?? step.detail ?? "";
  if (json) {
    console.log(
      JSON.stringify({
        messageId: msgId,
        host: to?.host, to: to?.id, claude: step.claude,
        state: step.state,
        detail,
        ...step.progress,
        receipt: receiptFacts(step),
        ...(step.answer && { answer: step.answer }),
        ...(step.reason && { reason: step.reason }),
      }),
    );
    return code;
  }
  const who = to && `${to.name ?? "(untitled)"} (${hostLabel[to.host]} ${to.id})`;
  const settings = claudeSummary(step.claude);
  if (settings) detail += ` [${settings}]`;
  if (refused) console.error(detail);
  else if (step.state === "aborted" || step.state === "unknown")
    console.error(`Message ${msgId} is ${step.state}: ${detail}. Check status before sending anything else.`);
  else if (exitCode[step.state] === 1) console.error(`Not delivered to ${who}: ${detail}. Message ${msgId}.`);
  else if (step.answer) console.log(step.answer);
  else if (unanswered) console.log(`No direct answer yet (${step.state}). Do not resend. Run: cross-agent status ${msgId}`);
  else if (step.state === "queued") console.log(`Queued for ${who}: ${detail} Check: cross-agent status ${msgId}`);
  else if (exitCode[step.state] === 3) console.log(`Accepted for ${who}: ${detail}. Message ${msgId}; its outcome: cross-agent status ${msgId}`);
  else console.log(`Sent to ${who}: ${detail}. Message ${msgId}.`);
  return code;
}

// The user explicitly chose a shared discussion. Keep its turns in the named
// conversations, including Codex, and collect answers by the usual direct receipts.
function roomDelivery(): Delivery {
  const sessions = new Map<string, Session>();
  return {
    resolve(prefix) {
      const to = sessions.get(prefix) ?? resolveTarget(prefix);
      if (!to.id.startsWith(prefix)) throw new Refused("Use a literal session id or prefix.", "no-session");
      sessions.set(to.id, to);
      return to;
    },
    inspect: outcome,
    wait: (id, until) => waitForAnswer(id, { state: "unknown" }, until),
    async send(member, messageId, text, files) {
      try {
        const to = resolveTarget(member.id, member.host);
        const flags = { "--as": ["cross-agent room"], "--wait": ["0"], "--file": files };
        await deliver(flags, to.id, [text], messageId, Date.now() + sendTimeoutMs, () => {}, to);
      } catch (e) {
        note(messageId, {
          state: e instanceof UnconfirmedDelivery ? "unknown" : "failed",
          error: (e as Error).message,
          ...(e instanceof Refused && { reason: e.reason }),
        });
      }
    },
  };
}

type ClaudeJob = {
  sessionId: string;
  configDir: string;
  text: string;
  from: Omit<Sender, "bypass">;
  bypass: boolean;
  files: string[];
  reply: string | null;
  wait: boolean;
  options: ClaudeRunOptions;
  openUntil?: number;
};

function claudeOptions(flags: Record<string, string[]>, to: Session): ClaudeRunOptions {
  const desktop = flags["--desktop"], models = flags["--model"], efforts = flags["--effort"];
  if (!desktop && !models && !efforts) return {};
  if (to.host !== "claude-code")
    throw new Refused("--desktop, --model and --effort require a Claude Code session.", "claude-required");
  if (desktop && (desktop.length !== 1 || models || efforts))
    throw new Refused("Use --desktop alone, without --model or --effort.", "claude-settings");
  const model = parseClaudeModel(models?.[0]), effort = parseClaudeEffort(efforts?.[0]);
  if ((models && (models.length !== 1 || !model)) || (efforts && (efforts.length !== 1 || !effort)))
    throw new Refused("Use one --model name and one --effort level (low, medium, high, xhigh or max).", "claude-settings");
  return { model, effort };
}

function requireLiveSettings(options: ClaudeRunOptions) {
  if (options.model || options.effort)
    throw new Refused("Choose the model and effort in the open Claude session. Its inbox cannot change them. Nothing was sent.", "claude-live-settings");
}

async function toClaudeInbox(to: Session, job: ClaudeJob, msgId: string, dir: string): Promise<Step> {
  requireLiveSettings(job.options);
  const from = { ...job.from, bypass: () => job.bypass };
  const source = job.wait ? receipt(claudeTranscript(to)) : undefined;
  const body = composeBody(job.text, from, false, job.files, source ? instruction(source) : job.reply);
  const sentAt = Date.now();
  const claude: Step["claude"] = { route: "inbox" };
  const r = await sendClaude({ to, from, body, files: job.files, msgId }, (inbox) => {
    claude.pid = inbox.owner?.pid;
    claude.entrypoint = inbox.owner?.entrypoint;
    note(msgId, { state: "pending", pid: process.pid, claude, claudeInbox: inbox, receipt: source });
  }).catch((e) => {
    if (dir && !(e instanceof UnconfirmedDelivery)) removeMessage(dir);
    throw e;
  });
  const owner = r.claudeInbox?.owner;
  const step: Step = {
    state: r.state ?? "delivered", detail: r.note, claudeInbox: r.claudeInbox,
    progress: r.turn && { turn: r.turn }, receipt: source,
    claude,
  };
  note(msgId, { ...step, to: to.id, host: to.host });
  if (job.files.length && step.state === "delivered") {
    try {
      writeJson(join(dir, "watch.json"), { sessionId: to.id, owner, sentAt });
      detach(["_claude-watch", dir], join(dir, "log.txt"));
    } catch { /* Normal expiry still collects the files. */ }
  } else if (dir && !job.files.length) removeMessage(dir);
  return step;
}

// Delivers the message, or hands it to a detached runner and waits for the runner's first step.
// Throws when the message is refused before anything was sent.
async function deliver(flags: Record<string, string[]>, id: string, words: string[], msgId: string, deadline: number, target: (to: Session) => void, resolved?: Session, sender?: Sender): Promise<Step> {
  if (flags["--as"] && flags["--from-name"]) throw new Error("--as and --from-name both name the sender; give one.");
  const sentAt = new Date().toISOString();
  let text = words.join(" ");
  if (text === "-") text = readFileSync(0, "utf8");
  if (!text.trim() && !flags["--file"]) throw new Refused("The message is empty. Nothing was sent.", "empty-message");
  const to = resolved ?? lookupTarget(id);
  target(to);
  available(to);
  const options = claudeOptions(flags, to);
  if (flags["--with-history"] && to.host !== "codex")
    throw new Refused("--with-history requires a Codex thread. Nothing was sent.", "wait-unsupported");
  const from: Sender = flags["--as"] ? { name: flags["--as"][0] || "cross-agent", bypass: () => !!detectSender().bypass?.() } : sender ?? detectSender(flags["--from-name"]?.[0]);
  if (from.id === to.id) throw new Error("That is this session; pick another one.");
  const reach = to.host === "claude-code" ? claudeReach(to, !!flags["--desktop"]) : undefined;
  const asleep = reach instanceof Refused && reach.reason === "desktop-app";
  if (reach instanceof Refused && !(asleep && flags["--open"])) throw reach;
  if (asleep || reach === "inbox") requireLiveSettings(options);
  const origin = to.host === "codex" && !flags["--wait"] && from.id && from.host ? from.host + ":" + from.id : undefined;
  const supersedes = flags["--supersedes"]?.[0];
  if (supersedes) {
    const previous = readOutcome(supersedes);
    if (!origin || !previous || previous.host !== "codex" || previous.to !== to.id || previous.origin !== origin ||
        previous.direct || previous.program || previous.state === "failed" || previous.state === "held")
      throw new Error("Only the original sending session can correct its own ordinary message to the same Codex thread.");
    if (!text.trim()) throw new Error("A correction needs the new instruction.");
  }
  const progress = (to.host === "codex" && !flags["--wait"]) || flags["--work"] ? { sentAt, supersedes } : undefined;
  note(msgId, { state: "pending", detail: "send is checking the session", to: to.id, host: to.host, pid: process.pid, sender: true, origin, progress });
  // A temporary inbox can close after accepting bytes but before Claude takes another prompt.
  // Ends early enough for send to report an opening that failed.
  const openUntil = flags["--open"] ? deadline - 5000 : undefined;
  const headless = asleep || reach === "resume" || (to.host === "claude-code" && to.native.entrypoint === "sdk-cli" && hasTurn(to.id));
  const configDir = headless ? (to.native as { configDir: string }).configDir : "";
  if (reach === "resume") {
    const exe = claudeExe();
    const timeout = Math.min(30_000, Math.max(1000, deadline - Date.now()));
    const login = exe ? await claudeLogin(exe, configDir, timeout) : "";
    const stopped = `Claude Code session ${to.id} is not running`;
    if (!exe) throw new Refused(`${stopped} and the Claude CLI is not installed, so the message was not delivered.`, "claude-missing");
    if (login === "no answer")
      throw new Refused(`${stopped} and \`claude auth status\` did not answer within ${Math.round(timeout / 1000)} seconds, so the message was not delivered.`, "claude-no-answer");
    if (login === "out") throw new Refused(`${stopped}, and the Claude CLI is not logged in to its account (${configDir}), so the message was not delivered.`, "claude-signed-out");
  }
  const attach = flags["--file"] ?? [];
  // Only attachments and headless runs need the store; a sandboxed sender may not be able to write it.
  const dir = attach.length || to.host === "codex" || to.host === "agy" || headless ? messageDir(msgId) : "";
  const files = copyAttachments(dir, attach);
  const question = to.host !== "codex" || !flags["--wait"] ? undefined
    : flags["--as"] ? "visible" : flags["--with-history"] ? "history" : "project";
  let source: Receipt | undefined;
  if (flags["--wait"] && to.host === "agy") {
    source = receipt(agyTranscript(to));
    recordOutcome(msgId, { state: "pending", receipt: source, pid: process.pid, sender: true });
  }
  const reply = flags["--work"] ? `Report the work result to the sender: ${command} ack ${msgId} --result <${workResults.join("|")}> --note "<short evidence>"`
    : question === "visible" ? null : flags["--wait"] ? instruction(source) : flags["--no-reply"]
    ? null
    : flags["--reply"]?.[0] ??
      (!from.id ? null : `To reply: ${command} send ${from.id} "<text>"\nAfter finishing work it asks for: ${command} ack ${msgId} --result <${workResults.join("|")}>`);
  const stamp = origin ? ` at ${sentAt}` + (supersedes ? ` (supersedes ${supersedes})` : "") : undefined;
  const o: Outgoing = { to, from, body: composeBody(text, from, to.host !== "claude-code" || headless, files, reply, stamp), files, msgId };
  const log = join(dir, "log.txt");
  const permit = () => (!recording && !flags["--event"] && !flags["--id"] && !flags["--wait"]) || beginHandoff(msgId);
  const skipped = (): Step => {
    if (dir) removeMessage(dir);
    return { state: "done", detail: "the recipient handled the event before delivery" };
  };
  const sent = (r: SendResult): Step => {
    const step: Step = { state: r.state ?? "delivered", detail: r.note, claudeInbox: r.claudeInbox, progress: r.turn && { turn: r.turn } };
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

  if (to.host === "claude-code") {
    const { bypass, ...sender } = from;
    const job: ClaudeJob = {
      sessionId: to.id, configDir, text, from: sender, bypass: !!bypass?.(), files, reply, wait: !!flags["--wait"], options, openUntil: asleep ? openUntil : undefined,
    };
    if (headless) return run("_claude-run", job);
    if (!permit()) return skipped();
    return toClaudeInbox(to, job, msgId, dir);
  }

  if (to.host === "agy") {
    const r = await sendAgy(o, permit).catch((e) => {
      if (!(e instanceof UnconfirmedDelivery)) removeMessage(dir);
      throw e;
    });
    if (r === "skipped") return skipped();
    if (r !== "headless") {
      if (!files.length) removeMessage(dir);
      const step = sent(r);
      return (await reconcile(msgId)) ?? step;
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

  const check = origin && recording ? `Queued note. Check for later decisions before acting: ${command} inbox --for ${msgId} --json` : undefined;
  return run("_codex-run", { msgId, threadId: to.id, check, question, text: o.body, images: files.filter(isImage), program: flags["--as"]?.[0], openUntil } satisfies CodexJob);
}

const isImage = (f: string) => /\.(png|jpe?g|gif|webp)$/i.test(f);

function logger(): (s: string) => void {
  const file = process.env.CROSS_AGENT_LOG;
  return (s) => {
    try {
      if (file) appendFileSync(file, `${new Date().toISOString()} ${s}\n`);
    } catch {
      /* An acknowledgement can collect the message folder first. */
    }
  };
}

async function reconcile(id: string) {
  try {
    const o = readOutcome(id);
    if (o && (await withdraw(o))) return readOutcome(id);
  } catch (e) {
    logger()(`could not confirm removal: ${(e as Error).message}`);
  }
}

// A runner keeps the message's outcome record: each step with its own pid while it works, then
// how it ended. The message folder goes once the turn that read the message has ended.
async function runJob<J>(
  dir: string,
  work: (
    job: J,
    status: (s: Step) => void,
    log: (s: string) => void,
    permit: (queue?: Queued) => boolean,
  ) => Promise<"done" | "queued" | "skipped" | "inbox" | { answer?: string }>,
): Promise<number> {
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
  let startedAt: string | undefined;
  let startedClaude = false;
  const status = (s: Step) => {
    if (s.state === "started" && s.claude) startedClaude = true;
    if (s.state === "started") s = { ...s, progress: { turn: { startedAt: (startedAt ??= new Date().toISOString()) } } };
    // Publish the queue handoff just once. A status reader may already have stored its answer by the time work returns.
    keep(s.state === "queued" ? s : { ...s, pid: process.pid });
    log(JSON.stringify(s));
  };
  const turnOver = (aborted?: true) => ({ turn: { startedAt, endedAt: new Date().toISOString(), aborted } });
  status({ state: "pending", detail: "the runner is starting the session; it runs the message once the session is up" });
  try {
    const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as J;
    const completed = await work(job, status, log, (queue) => {
      // A session can be archived while a runner is waiting for its turn.
      const target = readOutcome(msgId);
      if (target?.host && !target.handledAt) resolveTarget(target.to, target.host);
      return beginHandoff(msgId, queue);
    });
    if (completed === "inbox") return 0;
    if (completed === "queued") {
      await reconcile(msgId);
      return 0;
    }
    keep({ state: "done", detail: "the receiving turn ended. Turn completion alone does not confirm the work was performed", progress: turnOver(), ...(typeof completed === "object" ? completed : {}) });
    removeMessage(dir);
    return 0;
  } catch (e) {
    const lost = e instanceof UnconfirmedDelivery;
    keep({ state: lost ? "unknown" : startedClaude ? "aborted" : "failed", error: (e as Error).message, ...(e instanceof Refused && { reason: e.reason }), progress: startedAt && !lost ? turnOver(true) : undefined });
    if (e instanceof UnconfirmedDelivery) await reconcile(msgId);
    log(`failed: ${(e as Error).message}`);
    return 1;
  }
}

// Opens the conversation for a message that may. That holds only while send itself waits, because a window that came
// later would take the screen from whatever its user does by then.
async function openFor(s: Session, openUntil: number | undefined, status: (s: Step) => void) {
  const refusal = notOpen(s);
  if (refusal.reason !== "desktop-app" || !openUntil) throw refusal;
  if (Date.now() >= openUntil) throw new Refused("There was no time left to open the conversation in its desktop app. Nothing was sent.", "desktop-unconfirmed");
  status({ state: "pending", detail: "The conversation is being opened in its desktop app. The message goes there next." });
  await openForMessage(s, openUntil);
}

const claudeRun = (dir: string) =>
  runJob<ClaudeJob>(dir, async (job, status, log, permit) => {
    const release = await takeTurn(job.sessionId, () =>
      status({ state: "waiting", detail: "An earlier message is running. The recipient will be checked again before delivery." }));
    try {
      const id = basename(dir);
      const find = () => {
        const to = resolveTarget(job.sessionId, "claude-code");
        if (to.native.configDir !== job.configDir)
          throw new Refused("The Claude session changed profiles while waiting. Nothing was sent.", "ambiguous-session");
        return to;
      };
      let to = find(), reach = claudeReach(to);
      if (reach instanceof Refused && reach.reason === "desktop-app") {
        await openFor(to, job.openUntil, status);
        to = find();
        reach = claudeReach(to, true);
      }
      if (reach instanceof Refused) throw reach;
      if (!permit()) return "skipped";
      if (reach === "inbox") {
        await toClaudeInbox(to, job, id, dir);
        return "inbox";
      }
      const body = composeBody(job.text, job.from, true, job.files, job.reply);
      const answer = await deliverClaudeHeadless(to, body, job.options, status, log);
      return { answer: job.wait ? answer : undefined };
    } finally {
      release();
    }
  });

const codexRun = (dir: string) => runJob<CodexJob>(dir, (job, status, log, permit) =>
  deliverCodex(job, status, log, permit, (s) => openFor(s, job.openUntil, status)));

const agyRun = (dir: string) => runJob<AgyJob>(dir, deliverAgyHeadless);

// The sender alone waits. The receiver's runner exits on delivery as usual.
async function waitForAnswer(id: string, first: Step, until: number): Promise<Step> {
  let step = first;
  let cursor: Receipt | undefined;
  for (;;) {
    step = outcome(id, cursor) ?? step;
    cursor ??= step.receipt;
    if (
      step.answer ||
      step.state === "done" ||
      step.state === "failed" ||
      step.state === "aborted" ||
      step.state === "held" ||
      Date.now() >= until
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(350, until - Date.now())));
  }
  return step;
}

function status(args: string[]): number {
  const { flags, rest } = parse(args);
  if (!rest.length || (rest.length > 1 && !flags["--json"])) {
    console.error(usage);
    return 2;
  }
  const queues = new Map(), found = new Map<string, ReturnType<typeof outcome>>();
  let asking: Sender | undefined;
  for (const id of new Set(rest)) {
    const o = messageIdPattern.test(id) ? outcome(id, undefined, queues) : undefined;
    if (o) collected(o, () => (asking ??= detectSender()));
    found.set(id, o);
  }
  const record = (o: NonNullable<ReturnType<typeof outcome>>) => {
    const { pid, sender, startDigest, queue, receipt, claudeInbox, direct, dispatching, origin, noticeTurn, progress, withdrawn, ...out } = o;
    return { ...out, ...progress, receipt: receiptFacts(o) };
  };
  if (rest.length > 1) {
    console.log(JSON.stringify(rest.map((id) => {
      const o = found.get(id);
      return o ? record(o) : null;
    })));
    return 0;
  }
  const o = found.get(rest[0]);
  if (!o) {
    console.error(`No message ${rest[0]} in the last 7 days. send prints the id of each message it takes.`);
    return 1;
  }
  const { progress } = o, seen = receiptFacts(o);
  const facts = [
    o.launch && `${o.host} ${o.launch.via} ${o.to || "(no id yet)"}`,
    launchSummary(o.launch),
    claudeSummary(o.claude),
    `delivery ${seen.delivery}, turn ${seen.turn}, handling ${seen.handling}, work ${seen.work}${o.work?.note ? `: ${o.work.note}` : ""}`,
    progress?.sentAt && `sent ${progress.sentAt}`,
    progress?.queuedAt && `queued ${progress.queuedAt}`,
    progress?.fetchedAt && `inbox fetched ${progress.fetchedAt}`,
    progress?.turn?.enteredAt && `entered turn ${progress.turn.enteredAt}`,
    progress?.turn?.endedAt && `turn ended ${progress.turn.endedAt}`,
    progress?.supersedes && `correction to ${progress.supersedes}`,
    progress?.supersededBy && `superseded by ${progress.supersededBy}`,
    progress?.reviewReplacement && `cannot confirm replacement ${progress.reviewReplacement}, check the latest decision`,
    o.handledAt && `recipient acknowledged handling ${o.handledAt}`,
  ].filter(Boolean);
  console.log(flags["--json"] ? JSON.stringify(record(o)) :
    (o.answer && !o.launch ? o.answer : `${o.state}: ${o.error ?? o.detail ?? ""} [${facts.join(", ")}]` + (o.answer ? "\n" + o.answer : "")));
  return 0;
}

// The receiver reads attachments during the turn the message starts; once it is idle again they can go.

async function claudeWatch(dir: string): Promise<number> {
  const { sessionId, sentAt, owner } = JSON.parse(readFileSync(join(dir, "watch.json"), "utf8"));
  const deadline = sentAt + 24 * 3600 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const r = readRecord(sessionId, owner);
    if (!r) break;
    if (r.status === "idle" && (r.statusUpdatedAt ?? 0) > sentAt + 1000) break;
  }
  removeMessage(dir);
  return 0;
}

function inFolder(root?: string) {
  // Windows paths compare without case; macOS and Linux paths compare as written.
  const norm = (p: string) => {
    const r = p.replace(/[\\/]+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const identities = new Map<string, { lexical: string; canonical?: string }>();
  const identity = (folder: string) => {
    const path = resolve(folder);
    const cached = identities.get(path);
    if (cached) return cached;
    let canonical: string | undefined;
    try { canonical = norm(realpathSync.native(path)); } catch {}
    const result = { lexical: norm(path), canonical };
    identities.set(path, result);
    return result;
  };
  const selected = root === undefined ? undefined : identity(root);
  return selected === undefined ? () => true : (f: string) => {
    if (!f) return false;
    const session = identity(f);
    const canonicalRoot = selected.canonical;
    const canonicalSession = session.canonical;
    const useCanonical = canonicalRoot !== undefined && canonicalSession !== undefined;
    const rootKey = useCanonical ? canonicalRoot : selected.lexical;
    const sessionKey = useCanonical ? canonicalSession : session.lexical;
    return sessionKey === rootKey || sessionKey.startsWith(rootKey + sep);
  };
}

async function list(args: string[]): Promise<number> {
  const { flags } = parse(args, ["--via"], ["--needs-you", "--watch"]);
  const via = flags["--via"]?.[0];
  if (via !== undefined && (flags["--via"].length !== 1 || !["gui", "cli", "unknown"].includes(via)))
    throw new Error("--via takes gui, cli or unknown.");
  const root = flags["--folder"]?.[0];
  const needsYou = !!flags["--needs-you"];
  const limit = flags["--all"] ? 500 : 15;
  const include = !!flags["--include-archived"];
  const live = flags["--watch"] ? new AbortController() : undefined;
  if (live) {
    if (!flags["--json"]) throw new Error("Use list --watch with --json.");
    process.stdin.once("end", () => live.abort()).once("error", () => live.abort()).resume();
    process.stdout.once("error", () => live.abort());
  }
  let previous: string | undefined;
  try {
    const sources = [listClaude, listCodex, listAgy];
    const lists = sessionLists(sources.map(read => observe =>
      read(limit, inFolder(root), include, via, observe, live?.signal)
    ), live?.signal);
    for await (const rows of lists) {
      const sessions = rows.filter(s => !needsYou || (s.attention && !s.archived))
        .map(s => ({ ...s, surface: surface(s), attention: s.attention ?? null, deliveryHint: deliveryHint(s) }));
      if (flags["--json"]) {
        const text = JSON.stringify(sessions, null, live ? 0 : 2);
        if (text !== previous) console.log(text);
        previous = text;
        continue;
      }
      if (needsYou && !sessions.length) console.log("No confirmed waits in this list. Some hosts do not report them.");
      for (const s of sessions)
        console.log(`${s.id}  ${s.host.padEnd(11)}  ${s.surface.padEnd(7)}  ${s.state.padEnd(5)}${s.attention ? " [" + s.attention + "]" : ""}${s.archived ? "  [archived]" : ""}${s.claude ? "  [" + s.claude.route + " · no delivery]" : ""}  ${(s.lastActive ?? "-").slice(0, 16)}  ${s.name ?? "(untitled)"}  [${s.folder}]`);
    }
  } finally {
    if (live) process.stdin.pause();
  }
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
    if (cmd === "_start") return await startRunner(args[0]);
    if (cmd === "models") return await modelsCommand(args);
    if (cmd === "quota") return await quotaCommand(args);
    if (cmd === "defaults") return await defaultsCommand(args);
    if (cmd === "setup") return await setupCommand(args);
    if (cmd === "handback") return await handbackCommand(args, resolveTarget);
    if (cmd === "_codex-run") return await codexRun(args[0]);
    if (cmd === "_claude-run") return await claudeRun(args[0]);
    if (cmd === "_claude-watch") return await claudeWatch(args[0]);
    if (cmd === "_agy-run") return await agyRun(args[0]);
    sweep();
    noteAgyShell();
    if (cmd === "list") return await list(args);
    if (cmd === "start") return await startCommand(args, binPath);
    if (cmd === "mesh-host") return await hostAction(args, roomDelivery());
    if (cmd === "room") return await roomCommand(args, roomDelivery());
    if (cmd === "self") return self(args);
    if (cmd === "work") return await showWork(detectSender(), args);
    if (cmd === "status") return status(args);
    if (cmd === "inbox") return inbox(parse(args));
    if (cmd === "ack") return await acknowledge(parse(args, ["--result", "--note"]));
    if (cmd === "send") return await send(args);
    console.log(usage);
    return cmd ? 2 : 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}
