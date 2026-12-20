import { join } from "node:path";
import { withdrawAgy } from "./agy.ts";
import { queuedItems, removeQueued } from "./codex.ts";
import { currentNote, messageIdPattern, noteInfo, pendingNotes, unchanged } from "./codex-inbox.ts";
import { detectSender } from "./sender.ts";
import { markHandled, matchesTicket, observe, recordOutcome, removeMessage, reserveEvent, storeRoot, type Outcome } from "./store.ts";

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

export function inbox({ flags, rest }: { flags: Flags; rest: string[] }): number {
  const key = flags["--for"];
  if (rest.length || (key && (key.length !== 1 || !messageIdPattern.test(key[0]))) ||
      Object.keys(flags).some((k) => k !== "--json" && k !== "--for")) {
    console.error("Usage: cross-agent inbox [--for <message id>] [--json]");
    return 2;
  }
  const from = detectSender();
  if (from.host !== "codex" || !from.id) throw new Error("Run inbox in the receiving Codex thread.");
  const current = key ? currentNote(from.id, key[0]) : undefined;
  const notes = pendingNotes(from.id);
  const items = notes.map(({ o, job }) => ({
    ...noteInfo(o), text: job.text, program: o.program ?? job.program, event: o.event,
  }));
  if (flags["--json"]) console.log(JSON.stringify(current ? { current, pending: items } : items));
  else {
    if (current) console.log("Current:", JSON.stringify(current));
    for (const { text, ...meta } of items) console.log(`Message ${JSON.stringify(meta)}\n${text}\n`);
  }
  observe(notes.filter(({ o }) => o.origin && !o.progress?.fetchedAt).map(({ o }) => o.messageId), from.id);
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
      const rows = queuedItems(o.to, true).filter((r) => matchesTicket(queue, r));
      return rows.length === 1 && unchanged(o, rows[0].text) ? rows[0].item : undefined;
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
