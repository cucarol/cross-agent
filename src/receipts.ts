import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withdrawAgy } from "./agy.ts";
import { queuedItems, queueTicket, removeQueued } from "./codex.ts";
import { detectSender } from "./sender.ts";
import { markHandled, queuedOutcomes, recordOutcome, removeMessage, reserveEvent, storeRoot, type Outcome } from "./store.ts";

export const messageIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
  if (rest.length || Object.keys(flags).some((k) => k !== "--json")) {
    console.error("Usage: cross-agent inbox [--json]");
    return 2;
  }
  const from = detectSender();
  if (from.host !== "codex" || !from.id) throw new Error("Run inbox in the receiving Codex thread.");
  const order = queuedItems(from.id);
  const pending = queuedOutcomes(order);
  const items = [];
  for (const { item } of order) {
    const o = pending.get(item);
    if (!o || o.host !== from.host || o.to !== from.id || o.direct || o.receipt || !messageIdPattern.test(o.messageId)) continue;
    try {
      const job = JSON.parse(readFileSync(join(storeRoot, o.messageId, "job.json"), "utf8"));
      if (job.threadId === from.id) items.push({ messageId: o.messageId, text: job.text, program: o.program ?? job.program, event: o.event });
    } catch {
      /* A simultaneous ack may already have collected the job. */
    }
  }
  if (flags["--json"]) console.log(JSON.stringify(items));
  else for (const m of items) console.log(`Message ${m.messageId}\n${m.text}\n`);
  return 0;
}

// The receiver may finish before the sender has a queue ticket. Both sides reconcile
// after recording their own fact. Only a successful host removal retires the ticket.
export async function withdraw(o: Outcome): Promise<boolean> {
  if (!o.handledAt || o.state === "done" || o.state === "aborted") return false;
  const ticket = o.host === "codex" && o.queue && queueTicket(o.to, o.queue);
  const removed = ticket ? await removeQueued(o.to, ticket) : o.host === "agy" && withdrawAgy(o.to, o.messageId);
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
