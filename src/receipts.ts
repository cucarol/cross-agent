import { join } from "node:path";
import { waitingForAgy, withdrawAgy } from "./agy.ts";
import { readAnswer, type Receipt } from "./answers.ts";
import { claudeReceipt } from "./claude.ts";
import { CodexQueue } from "./codex-queue.ts";
import { removeQueued } from "./codex.ts";
import { currentNote, noteInfo, pendingNotes, progressFor, unchanged } from "./codex-inbox.ts";
import { detectSender } from "./sender.ts";
import { markHandled, messageIdPattern, observe, readOutcome, recordOutcome, removeMessage, reserveEvent, storeRoot, type Outcome } from "./store.ts";

export { messageIdPattern };
type Flags = Record<string, string[]>;

export function eventKey(flags: Flags) {
  const events = flags["--event"];
  if (!events) return;
  const programs = flags["--as"];
  if (
    events.length !== 1 ||
    !events[0]?.trim() ||
    programs?.length !== 1 ||
    !programs[0]?.trim() ||
    flags["--wait"] ||
    flags["--id"] ||
    flags["--from-name"]
  )
    throw new Error("An event needs one --as <program> and one --event <key>. It cannot be combined with --id, --from-name or --wait.");
  return { program: programs[0], event: events[0] };
}

export function outcome(id: string, cursor?: Receipt) {
  const saved = readOutcome(id);
  if (!saved) return;
  const queue = new CodexQueue(saved.to);
  const o = reconcile(saved, queue, cursor);
  return { ...o, progress: progressFor(o, queue) };
}

function reconcile(o: Outcome, queue: CodexQueue, cursor?: Receipt): Outcome {
  if (o.state === "failed") return o;
  const id = o.messageId;
  const result = o.state === "queued" || o.state === "unknown" ? queue.result(o) : undefined;
  const turn = result?.state;
  const progress = result?.turn ? { turn: result.turn } : undefined;
  if (o.direct && o.queue && !o.receipt) {
    const answer = result?.answer;
    if (turn === "started" && o.queue.digest && answer && answer !== o.answer)
      recordOutcome(id, { state: o.state, detail: "the requested answer arrived", queue: o.queue, answer, progress });
    o = { ...o, answer };
  }
  if (o.receipt && ["held", "delivered", "done", "queued", "unknown"].includes(o.state)) {
    try {
      const answer = readAnswer(cursor ?? { ...o.receipt });
      if (answer) o = { ...o, answer };
    } catch {
      // The transcript can be busy while the host is writing it.
    }
  }
  if (turn === "aborted" || turn === "done" || (o.answer && o.receipt && !o.queue)) {
    const detail =
      turn === "aborted"
        ? "the recipient stopped this turn"
        : o.answer
          ? "the requested answer arrived"
          : "the receiving turn ended. Turn completion alone does not confirm the work was performed";
    const saved = recordOutcome(id, { state: turn === "aborted" ? "aborted" : "done", detail, answer: o.answer, progress });
    if (turn === "done" || turn === "aborted") removeMessage(join(storeRoot, id));
    return saved;
  }
  if (o.claudeInbox && (o.state === "unknown" || o.state === "held")) {
    const state = claudeReceipt(o.claudeInbox, id);
    if (state === "delivered") return recordOutcome(id, { state, detail: "the receiving Claude session recorded this message" });
    if (state === "held" && o.state !== "held")
      return recordOutcome(id, { state, detail: "the session holds the message until the user approves it there", claudeInbox: o.claudeInbox });
  }
  if (o.host === "agy" && o.state === "queued" && !waitingForAgy(o.to, id))
    return { ...o, state: "unknown", detail: "the message left the hook inbox, but Antigravity has not confirmed receipt" };
  if (turn === "queued" && o.state === "unknown")
    return recordOutcome(id, { state: turn, detail: "the host queue contains this message", queue: o.queue });
  if (turn === "started") return { ...o, progress: { ...o.progress, ...progress }, error: undefined, state: turn, detail: "the matching message id entered a Codex turn" };
  if (turn === "unknown") return { ...o, state: turn, detail: "no matching turn has been confirmed" };
  return o;
}

export function inbox({ flags, rest }: { flags: Flags; rest: string[] }): number {
  const key = flags["--for"];
  if (rest.length || (key && (key.length !== 1 || !messageIdPattern.test(key[0]))) ||
      Object.keys(flags).some((k) => k !== "--json" && k !== "--for")) {
    console.error("Usage: cross-agent inbox [--for <message id>] [--json]");
    return 2;
  }
  const from = detectSender();
  if (from.host !== "codex" || !from.id) throw new Error("Run inbox in the receiving Codex thread.");
  const queue = new CodexQueue(from.id);
  const current = key ? currentNote(queue, key[0]) : undefined;
  const notes = pendingNotes(queue);
  const items = notes.map(({ o, job }) => ({
    ...noteInfo(o, queue), text: job.text, program: o.program ?? job.program, event: o.event,
  }));
  if (flags["--json"]) console.log(JSON.stringify(current ? { current, pending: items } : items));
  else {
    if (current) console.log("Current:", JSON.stringify(current));
    for (const { text, ...meta } of items) console.log(`Message ${JSON.stringify(meta)}\n${text}\n`);
  }
  observe(notes.filter(({ o }) => o.origin && !o.progress?.fetchedAt).map(({ o }) => o.messageId), from.id, "fetch");
  return 0;
}

// The receiver may finish before the sender has a queue ticket. Both sides reconcile
// after recording their own fact. Only a successful host removal retires the ticket.
export async function withdraw(o: Outcome): Promise<boolean> {
  if (!o.handledAt || o.state === "done" || o.state === "aborted") return false;
  let removed = false;
  if (o.host === "codex" && o.queue) {
    const queue = o.queue;
    const originalTicket = () => {
      const match = new CodexQueue(o.to).match(queue);
      return match.state === "queued" && unchanged(o, match.row.text) ? match.row.item : undefined;
    };
    const ticket = originalTicket();
    // The host can take seconds to start. Recheck immediately before delete.
    if (ticket) removed = await removeQueued(o.to, ticket, () => originalTicket() === ticket);
  } else if (o.host === "agy") removed = withdrawAgy(o.to, o.messageId);
  if (removed) {
    recordOutcome(o.messageId, { state: "done", detail: "the recipient handled the message and the queued copy was removed" });
    removeMessage(join(storeRoot, o.messageId));
  }
  return removed;
}

export async function acknowledge({ flags, rest }: { flags: Flags; rest: string[] }): Promise<number> {
  const key = eventKey(flags);
  if (
    key
      ? rest.length || Object.keys(flags).some((k) => !["--json", "--event", "--as"].includes(k))
      : rest.length !== 1 || !messageIdPattern.test(rest[0]) || Object.keys(flags).some((k) => k !== "--json")
  ) {
    console.error("Usage: cross-agent ack <message id> | --as <program> --event <key> [--json]");
    return 2;
  }
  const from = detectSender();
  if (!from.host || !from.id) throw new Error("Only the receiving session can acknowledge this message.");
  const o = key ? reserveEvent({ ...key, host: from.host, to: from.id }, true).outcome : markHandled(rest[0], from.host, from.id);
  const removed = await withdraw(o);
  const detail = removed ? "Removed the handled message from the queue." : "Handling recorded. No queued copy was removed.";
  console.log(flags["--json"] ? JSON.stringify({ messageId: o.messageId, handledAt: o.handledAt, removed, detail }) : detail);
  return 0;
}
