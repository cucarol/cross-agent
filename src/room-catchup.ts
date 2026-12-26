import { receiptFacts, type ReceiptFacts } from "./receipt-facts.ts";
import { historical, inspectRoom, numbers, reportLine, roomInfo, scopeOf, type Delivery, type Member, type RoundRef } from "./rooms.ts";
import { database } from "./store.ts";

type Update = {
  number: number;
  kind: "correction" | "moved" | "note" | "question" | "view" | "report" | "answer";
  from?: string;
  audience?: string[];
  text?: string;
  clipped?: boolean;
  replaces?: number[];
  movedTo?: RoundRef;
  at?: string;
  state?: string;
};

type Pending = { number: number; who: string; at: string; mine?: true; receipt?: ReceiptFacts; work?: string; audience?: string[] };
const limit = 12;
const priority = { correction: 0, moved: 0, note: 1, report: 2, answer: 3, question: 4, view: 5 };

// A preview has its own key. It must never suppress an original in the next question.
// A full read, on the other hand, also covers the preview.
export function catchup(me: Member, roomId: string, inspect: Delivery["inspect"]) {
  const { name, members } = roomInfo(me, roomId);
  const known = new Set(database().prepare("SELECT line FROM room_read WHERE room=? AND session=?")
    .all(roomId, me.id).map(row => String(row.line)));
  const seen = (id: string) => known.has(id) || known.has("preview/" + id);
  const updates: { line: string; item: Update }[] = [];
  const pending: Pending[] = [];
  const add = (id: string, item: Update) => {
    if (seen(id) || item.from === me.id) return;
    if (item.text && item.text.length > 240) {
      item.text = item.text.slice(0, 239).toWellFormed() + "…";
      item.clipped = true;
    }
    updates.push({ line: "preview/" + id, item });
  };

  const { rounds, results } = inspectRoom(me, roomId, inspect, seen);
  const answered: string[] = [];
  for (const r of rounds) {
    if (historical(r)) continue;
    for (const { messageId, to, included } of r.requests) {
      if (to !== me.id) continue;
      const step = results.get(messageId);
      // A queued or unanswered question may still need attention. Answering
      // it proves this session already had that prompt and its quotes.
      if (step?.answer) answered.push("preview/" + messageId);
      if (seen(messageId) || step?.answer || (step && receiptFacts(step).handling === "acknowledged")) {
        known.add(r.id);
        for (const key of included) known.add(key);
      }
    }
  }
  for (const r of rounds) {
    const { number, id } = r;
    const scope = scopeOf(r);
    if (r.movedTo) add(id + "/moved", { number, ...scope, kind: "moved", movedTo: r.movedTo });
    if (historical(r)) continue;
    const by = { number, ...scope, from: r.from, at: new Date(r.created).toISOString() };
    add(id, { ...by, kind: r.replaces ? "correction" : r.record ? "note" : "question", replaces: r.replaces, text: r.question });
    if (r.own) add(id + "/own", { ...by, kind: "view", text: r.own });
    const open = new Map<string, Pending>();
    for (const { messageId, to } of r.requests) {
      if (seen(messageId)) continue;
      const step = results.get(messageId) ?? { state: "unknown" };
      if (step.answer) add(messageId, { number, ...scope, kind: "answer", from: to, text: step.answer });
      else open.set(to, { number, ...scope, who: to, at: by.at, receipt: receiptFacts(step) });
    }
    for (const [from, report] of Object.entries(r.reports ?? {})) {
      const { state, at, note } = report;
      add(reportLine(id, from, report), { number, ...scope, kind: "report", from, state, at, text: note });
      if (open.has(from) || (state !== "completed" && state !== "declined"))
        open.set(from, { number, ...scope, who: from, at, ...open.get(from), work: state });
    }
    for (const p of open.values()) {
      if (p.who === me.id) p.mine = true;
      pending.push(p);
    }
  }
  updates.sort((a,b) => priority[a.item.kind] - priority[b.item.kind] || b.item.number - a.item.number);
  pending.sort((a,b) => Number(!!b.mine) - Number(!!a.mine) || b.number - a.number);
  const page = updates.slice(0, limit);
  const summary = {
    roomId, name, changes: page.map(x => x.item), remaining: updates.length - page.length,
    pending: pending.slice(0, limit), morePending: Math.max(0, pending.length - limit),
  };
  return { summary, members, lines: [...answered, ...page.map(x => x.line)] };
}

export function printCatchup({ summary: s, members }: ReturnType<typeof catchup>) {
  const label = (id: string) => members.find(m => m.id === id)!.host + " …" + id.slice(-8);
  const scope = (ids?: string[]) => ids ? " [only " + ids.map(label).join(", ") + "]" : "";
  console.log(`Room ${s.name ? s.name + " · " : ""}${s.roomId} · ${s.changes.length} new`);
  for (const e of s.changes) {
    const what = e.movedTo ? `replaced by ${e.movedTo.roomId} #${e.movedTo.number}`
      : [e.kind, e.from && label(e.from), e.state, e.replaces && "replaces " + numbers(e.replaces), e.at].filter(Boolean).join(" · ");
    console.log(`#${e.number} ${what}${scope(e.audience)}${e.text ? "\n> " + e.text.replaceAll("\n", "\n> ") : ""}`);
    if (e.clipped) console.log(`Read in full with room read ${s.roomId} --round ${e.number}`);
  }
  if (s.remaining) console.log(`${s.remaining} more. Run room catchup ${s.roomId} again without --peek.`);
  for (const p of s.pending) {
    const facts = p.receipt;
    const reply = facts && `no reply (delivery ${facts.delivery}, turn ${facts.turn}, ${facts.handling})`;
    console.log([`#${p.number} ${p.mine ? "you" : label(p.who)}${scope(p.audience)}`, p.at, reply, p.work && "reported " + p.work].filter(Boolean).join(" · "));
  }
  if (s.morePending) console.log(`${s.morePending} more open. Use room status ${s.roomId}.`);
}
