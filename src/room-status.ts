import { receiptFacts } from "./receipt-facts.ts";
import { historical, inspectRoom, roomInfo, scopeOf, type Delivery, type Member, type Round } from "./rooms.ts";
import type { Step } from "./store.ts";

export function evidence(o: Step) {
  const { sentAt, queuedAt, busyAtQueue, turn } = o.progress ?? {};
  return { receipt: receiptFacts(o), sentAt, queuedAt, busyAtQueue, turn };
}

// Reading progress never marks a reply read. A paused or unanswered older request
// remains visible even if the same peer already answered a newer one.
export function roomStatus(me: Member, roomId: string, inspect: Delivery["inspect"]) {
  const { members, name } = roomInfo(me, roomId);
  const { rounds, results } = inspectRoom(me, roomId, inspect);
  const active = rounds.filter((r) => !historical(r));
  const latest = active.findLast((r) => r.requests.length > 0) ?? active.at(-1);
  const audience = latest?.audience ?? members;
  const peers = members.map((m) => {
    const work = active.filter((r) => r.reports?.[m.id]).map((r) => ({ number: r.number, ...scopeOf(r), ...r.reports![m.id] }));
    const open = [];
    let current;
    for (const r of active) {
      const request = r.requests.find((q) => q.to === m.id);
      if (request) {
        const result = results.get(request.messageId) ?? { state: "unknown" as const };
        const entry = { number: r.number, ...scopeOf(r), messageId: request.messageId, state: result.state, ...evidence(result) };
        if (!result.answer) open.push(entry);
        if (r === latest) current = { voice: result.answer ? "answered" : "no-reply", ...entry };
      } else if (r === latest) {
        const voice =
          r.from === m.id ? (r.own ? "own" : "asked") : audience.some((x) => x.id === m.id) ? "not-asked" : "outside-audience";
        current = { voice, number: r.number };
      }
    }
    const last = work.sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    return {
      ...m,
      current,
      open,
      work: last,
      unresolved: work.filter((w) => w !== last && w.state !== "completed" && w.state !== "declined"),
    };
  });
  const words = (r: Round) => ({
    number: r.number,
    ...scopeOf(r),
    at: new Date(r.created).toISOString(),
    from: r.from,
    question: r.question,
    replaces: r.replaces,
  });
  return {
    roomId,
    name,
    peers,
    ...(latest && {
      participation: {
        members: members.length,
        audience: audience.length,
        contributions: peers.filter((p) => p.current?.voice === "own" || p.current?.voice === "answered").length,
      },
    }),
    latest: latest && words(latest),
    updates: active.filter((r) => r !== latest && (r.record || r.replaces || (!r.requests.length && !r.own))).map(words),
    replaced: rounds.filter(historical).map((r) => ({ number: r.number, by: r.movedTo ?? { roomId, number: r.supersededBy! } })),
  };
}

export function printStatus(s: ReturnType<typeof roomStatus>) {
  const counts = s.participation;
  const scope = (ids?: string[]) => ids ? " [only " + ids.join(", ") + "]" : "";
  console.log(
    `Room ${s.name ? s.name + " · " : ""}${s.roomId} · ${s.peers.length} peers` +
      (counts ? ` · ${counts.audience} in audience · ${counts.contributions} contributions` : ""),
  );
  for (const r of s.replaced)
    console.log(`#${r.number} replaced by ${r.by.roomId === s.roomId ? "" : r.by.roomId + " "}#${r.by.number}`);
  if (s.latest) console.log(`Latest discussion #${s.latest.number}${scope(s.latest.audience)} · ${s.latest.at}\n${s.latest.question}`);
  for (const r of s.updates) console.log(`Update #${r.number}${scope(r.audience)} · ${r.at}\n${r.question}`);
  for (const p of s.peers) {
    const lines = [p.host + " " + p.id];
    if (p.current?.voice !== "no-reply")
      lines.push(p.current?.voice === "own" ? "contributed (initiator)" : (p.current?.voice ?? "no question"));
    if (p.current && "receipt" in p.current && p.current.voice === "answered")
      lines.push(`delivery ${p.current.receipt.delivery}, turn ${p.current.receipt.turn}`);
    for (const q of p.open) {
      const { delivery, turn, handling } = q.receipt;
      lines.push(
        `#${q.number}${scope(q.audience)} no reply (delivery ${delivery}, turn ${turn}, ${handling})` +
          (q.busyAtQueue && delivery === "queued" ? " · busy when queued" : ""),
      );
    }
    if (!p.work) lines.push("work unreported");
    for (const w of [...p.unresolved, ...(p.work ? [p.work] : [])])
      lines.push(`#${w.number}${scope(w.audience)} reported ${w.state} at ${w.at}${w.note ? " — " + w.note : ""}`);
    console.log(lines.join(" · "));
  }
}
