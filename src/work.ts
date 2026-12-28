import { claudeSummary, receiptFacts } from "./receipt-facts.ts";
import { outcome } from "./receipts.ts";
import { database, outcomeKeepMs } from "./store.ts";
import type { Sender } from "./types.ts";

type Observed = NonNullable<ReturnType<typeof outcome>>;
type Request = { message: string; announced: string | null };

export function requester(s: Pick<Sender, "host" | "id">): string {
  if (!s.host || !s.id) throw new Error("Work requests need a sending session.");
  return s.host + ":" + s.id;
}

function requests(sender: string): Request[] {
  return database().prepare(
    `SELECT message, announced FROM work_requests JOIN messages ON id=message
     WHERE sender=? AND updated>=? ORDER BY messages.rowid DESC`,
  ).all(sender, Date.now() - outcomeKeepMs) as Request[];
}

function describe(o: Observed) {
  const { messageId, host, to, work, progress } = o;
  return {
    messageId, host, to, sentAt: progress?.sentAt, receipt: receiptFacts(o), work, claude: o.claude,
    reviewReplacement: progress?.reviewReplacement,
  };
}

// A report is the recipient's statement. Neither ending a turn nor acknowledging
// a message supplies one. A superseded request stays available by its id.
function signal(o: Observed) {
  if (o.progress?.supersededBy) return;
  if (o.progress?.reviewReplacement) return "check-correction";
  if (o.work) return "report:" + o.work.result + ":" + o.work.at;
  const { delivery, turn } = receiptFacts(o);
  if (turn === "ended" || turn === "aborted") return "no-result";
  if (delivery === "failed" || delivery === "held") return delivery;
}

// A simultaneous hook, a newer report or a new correction can win the race.
// Losing this claim never changes the receipt or marks a message handled.
function announce(sender: string, previous: string | null, o: Observed, key = signal(o)) {
  if (!key || key === previous) return;
  const changed = database().prepare(
    `UPDATE work_requests SET announced=? WHERE message=? AND sender=? AND announced IS ?
       AND EXISTS (SELECT 1 FROM messages WHERE id=message AND data ->> '$.at' = ?)`,
  ).run(key, o.messageId, sender, previous, o.at);
  return changed.changes ? key : undefined;
}

export function collected(o: Observed, who: () => Sender) {
  const row = database().prepare("SELECT sender, announced FROM work_requests WHERE message=?").get(o.messageId);
  if (!row) return;
  const s = who();
  if (s.host && s.id && row.sender === requester(s)) announce(row.sender, row.announced as string | null, o);
}

function snapshot(sender: string, observed?: Map<string, string | undefined>) {
  const rows = [];
  const changes = new Set<string>();
  let waiting = false;
  for (const { message, announced } of requests(sender)) {
    const o = outcome(message);
    if (!o || o.progress?.supersededBy) continue;
    rows.push(describe(o));
    const key = signal(o);
    if (!key) waiting = true;
    // Only the hint has a single consumer. A wait already in progress must see
    // the change even if a concurrent tool collected the hint first.
    else if (announce(sender, announced, o, key) || (observed?.has(message) && observed.get(message) !== key))
      changes.add(key.startsWith("report:") ? "report" : key);
    observed?.set(message, key);
  }
  return { rows, changes, waiting };
}

export function workNotice(sender: string, command: string) {
  const { changes } = snapshot(sender);
  if (!changes.size) return;
  const reason = changes.has("no-result") ? "A receiving turn ended without a work result."
    : changes.has("check-correction") ? "A correction needs checking."
    : changes.has("held") || changes.has("failed") ? "A work request needs attention."
    : "A work report arrived.";
  return `Cross-agent: ${reason} Check ${command} work --json. Do not resend.`;
}

export async function showWork(s: Sender, args: string[]) {
  const json = args.includes("--json");
  const rest = args.filter(a => a !== "--json");
  const seconds = rest.length ? Number(rest[1]) : 0;
  const until = Date.now() + seconds * 1000;
  if (rest.length && (rest.length !== 2 || rest[0] !== "--wait" || !/^\d+$/.test(rest[1]) || !Number.isSafeInteger(until))) {
    console.error("Usage: cross-agent work [--wait <seconds>] [--json]");
    return 2;
  }
  const sender = requester(s);
  const observed = new Map<string, string | undefined>();
  let view = snapshot(sender, observed);
  while (view.waiting && !view.changes.size && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, Math.min(1000, until - Date.now())));
    view = snapshot(sender, observed);
  }
  const { rows } = view;
  if (json) console.log(JSON.stringify(rows));
  else if (!rows.length) console.log("No current work requests from this session.");
  else for (const row of rows) {
    const { delivery, turn, handling, work } = row.receipt;
    const note = row.work?.note ? " · " + row.work.note : "";
    const check = row.reviewReplacement ? " · verify correction " + row.reviewReplacement : "";
    const summary = claudeSummary(row.claude);
    const settings = summary ? " · " + summary : "";
    console.log(`${row.host} ${row.to} · ${row.messageId} · delivery ${delivery}, turn ${turn}, handling ${handling}, work ${work}${note}${check}${settings}`);
  }
  return seconds && view.waiting && !view.changes.size ? 3 : 0;
}
