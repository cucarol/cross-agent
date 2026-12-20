import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CodexJob } from "./codex.ts";
import { CodexQueue, queuedText } from "./codex-queue.ts";
import { accepted, observe, readOutcome, storeRoot, type Outcome, type Progress } from "./store.ts";

export const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function original(o: Outcome): CodexJob | undefined {
  if (!messageIdPattern.test(o.messageId)) return;
  try {
    const job: CodexJob = JSON.parse(readFileSync(join(storeRoot, o.messageId, "job.json"), "utf8"));
    if (job.threadId === o.to && typeof job.text === "string") return job;
  } catch { /* The recipient may already have finished this job. */ }
}

// A human can edit a queued submission without changing either id. A different
// body belongs to the host, not to our inbox or our early acknowledgements.
export function unchanged(o: Outcome, text: string | null | undefined): boolean {
  const job = original(o);
  return !!job && queuedText(job) === text;
}

export function pendingNotes(queue: CodexQueue) {
  const notes = [];
  for (const { o, row } of queue.messages()) {
    if (o.direct || o.receipt) continue;
    const job = original(o);
    if (job && queuedText(job) === row.text) notes.push({ o, job });
  }
  return notes;
}

// A link records what the sender requested. Re-check the replacement at the
// moment of use because the host lets a person edit or remove it in the meantime.
export function progressFor(o: Outcome, queue: CodexQueue): (Progress & { reviewReplacement?: string }) | undefined {
  if (!o.progress?.supersededBy) return o.progress;
  const { supersededBy: id, ...progress } = o.progress;
  const b = readOutcome(id);
  if (b?.origin && b.origin === o.origin && b.to === o.to && b.progress?.supersedes === o.messageId) {
    if (b.handledAt || accepted(b.queue ? queue.result(b.queue).state : b.state)) return o.progress;
  }
  return { ...progress, reviewReplacement: id };
}

export function noteInfo(o: Outcome, queue: CodexQueue) {
  const progress = progressFor(o, queue);
  return {
    messageId: o.messageId,
    ...(o.origin && {
      sentAt: progress?.sentAt, queuedAt: progress?.queuedAt, supersedes: progress?.supersedes,
      supersededBy: progress?.supersededBy, reviewReplacement: progress?.reviewReplacement, handledAt: o.handledAt,
      ...(o.handledAt || progress?.supersededBy ? { historical: true } : {}),
    }),
  };
}

export function currentNote(queue: CodexQueue, id: string) {
  const o = readOutcome(id);
  if (!o || o.to !== queue.threadId || o.host !== "codex" || !o.origin || o.direct || o.receipt)
    throw new Error("That ordinary message does not belong to this Codex thread.");
  return noteInfo(o, queue);
}

type Hook = { hook_event_name?: string; session_id?: string; turn_id?: string; agent_id?: string; agent_type?: string; prompt?: string };

// No user-provided text (including names and message bodies) is elevated to
// hook context. The recipient reads the actual messages with its normal tools.
export function reminder(input: Hook, command: string): string | undefined {
  const { session_id: to, turn_id: turn, hook_event_name: event } = input;
  if (!to || !turn || input.agent_id || input.agent_type || !messageIdPattern.test(to)) return;
  if (event !== "PostToolUse" && event !== "UserPromptSubmit") return;

  const queue = new CodexQueue(to);
  if (event === "UserPromptSubmit") {
    const prompt = input.prompt;
    if (!prompt?.startsWith("Queued note.")) return;
    const id = / inbox --for ([0-9a-f-]{36}) --json\n/.exec(prompt)?.[1];
    if (!id || !messageIdPattern.test(id)) return;
    const current = readOutcome(id);
    if (!current?.origin || current.to !== to || !unchanged(current, prompt)) return;
    const info = noteInfo(current, queue);
    if (info.historical)
      return "This queued cross-agent note is historical. Do not carry it out. Check the updated instruction with " + command + " inbox --for " + id + " --json";
    if (info.reviewReplacement)
      return "Cannot confirm the original correction. Check the latest decision before acting on either note with " + command + " inbox --for " + id + " --json";
  }

  const notes = pendingNotes(queue).filter(({ o }) => o.origin && !o.handledAt && o.noticeTurn !== turn);
  if (!observe(notes.map(({ o }) => o.messageId), to, { noticeTurn: turn })) return;
  const kind = notes.some(({ o }) => o.progress?.supersedes) ? "A correction is waiting" : "New project messages are waiting";
  return kind + ". Before acting or reporting completion, check " + command +
    " inbox --json. Respect later decisions. Only ack exact ids after handling them.";
}
