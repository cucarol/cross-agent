import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { messageIdPattern, queueCandidates, storeRoot, type Outcome, type QueueItem, type Queued } from "./store.ts";
import { digest, messageText, queuedResult, type TurnResult } from "./turn-result.ts";

export const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
export const plainPath = (p: string) => p.replace(/^\\\\\?\\/, "");

export function queuedText(job: { text: string; check?: string }): string {
  return job.check ? job.check + "\n" + job.text : job.text;
}

export function original(o: Outcome): { text: string; check?: string; program?: string } | undefined {
  if (!messageIdPattern.test(o.messageId)) return;
  try {
    const job = JSON.parse(readFileSync(join(storeRoot, o.messageId, "job.json"), "utf8"));
    if (job?.threadId === o.to && typeof job.text === "string" &&
        (job.msgId === undefined || job.msgId === o.messageId) &&
        (job.check === undefined || typeof job.check === "string")) return job;
  } catch {}
}

type Ticket = Pick<Queued, "item" | "clientId" | "digest">;
type Evidence = { state: "queued"; row: QueueItem } | { state: "absent" | "unknown" };

function readItems(threadId: string): QueueItem[] {
  const file = join(codexHome, "queue_1.sqlite");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true, timeout: 500 });
  try {
    const rows = db.prepare(`SELECT id, payload_json FROM queued_items
      WHERE thread_id = ? ORDER BY queue_order`).all(threadId);
    return rows.map(({ id, payload_json }) => {
      const item = String(id);
      try {
        const input = JSON.parse(String(payload_json))?.UserInput;
        const clientId = typeof input?.client_id === "string" ? input.client_id : undefined;
        return { item, clientId, text: messageText(input?.content) };
      } catch {
        return { item, text: null };
      }
    });
  } finally {
    db.close();
  }
}

// One snapshot per read. A second snapshot is required before a write because
// Codex keeps both ids when the user edits a queued submission.
export class CodexQueue {
  readonly threadId: string;
  #index?: { byItem: Map<string, QueueItem>; byClient: Map<string, QueueItem | null> };

  constructor(threadId: string) {
    this.threadId = threadId;
  }

  get pending(): boolean {
    return this.index.byItem.size > 0;
  }

  private get index() {
    if (this.#index) return this.#index;
    const byItem = new Map<string, QueueItem>();
    const byClient = new Map<string, QueueItem | null>();
    for (const row of readItems(this.threadId)) {
      byItem.set(row.item, row);
      const id = row.clientId;
      if (id) byClient.set(id, byClient.has(id) ? null : row);
    }
    return this.#index = { byItem, byClient };
  }

  match(ticket: Ticket): Evidence {
    const { byItem, byClient } = this.index;
    const row = ticket.item ? byItem.get(ticket.item) : ticket.clientId ? byClient.get(ticket.clientId) : undefined;
    if (row === undefined) return { state: "absent" };
    if (!row || (ticket.clientId && row.clientId && ticket.clientId !== row.clientId) ||
        (ticket.digest && ticket.digest !== digest(row.text))) return { state: "unknown" };
    return { state: "queued", row };
  }

  result(o: Outcome): TurnResult | { state: "queued"; answer?: never; turn?: never } | undefined {
    let q = o.queue;
    if (!q) return;
    const verifiedAnswer = q.digest && o.direct && !o.receipt ? o.answer : undefined;
    if (q.clientId && !q.digest) {
      const job = q.clientId === o.messageId ? original(o) : undefined;
      if (!job) return { state: "unknown" };
      q = { ...q, digest: digest(queuedText(job)) };
    }
    try {
      const match = this.match(q);
      if (match.state !== "absent") return { state: match.state };
      if (!q.clientId || q.offset === undefined) return { state: "unknown" };
      return queuedResult(plainPath(q.rollout), q.offset, q.clientId, q.digest, verifiedAnswer);
    } catch (error) {
      const busy = (error as { errcode?: number }).errcode === 5;
      return { state: busy && q.item && !q.digest ? "queued" : "unknown" };
    }
  }

  *messages(before?: string) {
    const { byItem } = this.index;
    if (before && !byItem.has(before)) return;
    const rows = [];
    for (const row of byItem.values()) {
      if (row.item === before) break;
      rows.push(row);
    }
    const candidates = queueCandidates(rows);
    for (const row of rows) {
      const o = candidates.get(row.item);
      if (!o?.queue || o.to !== this.threadId || o.host !== "codex") continue;
      const match = this.match(o.queue);
      if (match.state === "queued" && match.row === row) yield { o, row };
    }
  }
}
