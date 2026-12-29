import type { Outcome, Step } from "./store.ts";

export const workResults = ["completed", "partial", "blocked", "declined"] as const;
export type WorkResult = (typeof workResults)[number];
// Only the recipient writes this. No host event stands in for it.
export type Work = { result: WorkResult; note?: string; at: string };

// Four separate questions about one message. No answer to one of them is inferred from another,
// except that a turn, an answer or a receipt proves the message arrived.
export type ReceiptFacts = {
  // withdrawn: handled or replaced before a copy entered the chat.
  delivery: "pending" | "queued" | "held" | "confirmed" | "withdrawn" | "failed" | "unknown";
  turn: "none" | "running" | "ended" | "aborted" | "unknown";
  // unacknowledged: the turn is over and the recipient neither answered nor acknowledged this id.
  handling: "none" | "answered" | "acknowledged" | "unacknowledged";
  work: WorkResult | "unreported";
};

type Known = Step & Partial<Pick<Outcome, "handledAt" | "event" | "work">>;

function turnOf(o: Known): ReceiptFacts["turn"] {
  const { state, progress } = o;
  if (o.withdrawn || state === "pending" || state === "waiting" || state === "queued" || state === "held") return "none";
  const turn = progress?.turn;
  if (state === "aborted" || turn?.aborted) return "aborted";
  if (turn?.endedAt) return "ended";
  if (state === "failed") return "none";
  if (state === "started") return "running";
  // An answer settles a Claude message while its turn can still run. The cursor stays until the turn is over.
  if (turn && o.claudeInbox) return turn.enteredAt && !turn.lost ? "running" : "unknown";
  // Without an answer or a receipt, only the end of the turn gives "done".
  if (state === "done" && (turn || (!o.answer && !o.handledAt))) return "ended";
  return "unknown";
}

function deliveryOf(o: Known): ReceiptFacts["delivery"] {
  if (o.withdrawn) return "withdrawn";
  switch (o.state) {
    case "waiting":
      return "pending";
    case "pending":
    case "queued":
    case "held":
      return o.state;
    case "failed":
      return o.progress?.turn ? "confirmed" : "failed";
    case "unknown":
      // An event can be acknowledged by its key before any copy arrives.
      return o.answer || o.progress?.turn || (o.handledAt && !o.event) ? "confirmed" : "unknown";
    default:
      return "confirmed";
  }
}

export function receiptFacts(o: Known): ReceiptFacts {
  const turn = turnOf(o);
  return {
    delivery: deliveryOf(o),
    turn,
    handling: o.handledAt ? "acknowledged" : o.answer ? "answered" : turn === "ended" || turn === "aborted" ? "unacknowledged" : "none",
    work: o.work?.result ?? "unreported",
  };
}

// Only a flag on this message is a request. What the host then ran is separate, and unknown until the host records it.
const origins = { explicit: "requested", desktop: "Desktop choice", foreground: "kept from the conversation" };
const setting = (name: "model" | "effort", value?: string, origin: keyof typeof origins = "explicit") =>
  `${name} ${value ? `${value} (${origins[origin]})` : "left to the host"}`;
const effectiveSummary = (ran?: { model?: string; effort?: string }) => `effective ${ran?.model ?? "unknown"} / ${ran?.effort ?? "unknown"}`;

export function launchSummary(info: Step["launch"]): string | undefined {
  if (!info) return;
  return [
    info.profile && "profile " + info.profile,
    ...(["model", "effort"] as const).map((k) => setting(k, info[k])),
    effectiveSummary(info.effective),
  ].filter(Boolean).join(", ");
}

export function claudeSummary(info: Step["claude"]): string | undefined {
  if (!info || (info.route === "inbox" && !info.effective)) return;
  const { requested, effective } = info;
  const route = info.route === "resume" ? "Claude background resume" : `Claude inbox (${info.entrypoint ?? "live"})`;
  return [
    route,
    ...(requested ? (["model", "effort"] as const).map((k) => setting(k, requested[k]?.value, requested[k]?.source)) : []),
    effectiveSummary(effective),
  ].filter(Boolean).join(", ");
}
