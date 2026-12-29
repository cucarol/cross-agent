import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";

// aborted: it stopped before it finished. lost: it is over, or its host is gone, with no record of how it ended.
export type TurnTimes = { id?: string; startedAt?: string; enteredAt?: string; endedAt?: string; aborted?: true; lost?: true };
export type TurnResult = { turn?: TurnTimes; state: "started" | "done" | "aborted" | "unknown"; answer?: string };

// A human edit can preserve the queue id and client id. Match the exact
// submitted text even after Codex has removed the item from its queue.
export function messageText(content: unknown): string | null {
  if (!Array.isArray(content) || content.length !== 1) return null;
  const item = content[0];
  return item?.type === "text" && typeof item.text === "string" && !item.text_elements?.length ? item.text : null;
}

export function digest(text: string | null | undefined): string | undefined {
  return typeof text === "string" ? createHash("sha256").update(text).digest("hex") : undefined;
}

// Tool output can be much larger than a block. Scan backwards to a lifecycle
// event, overlapping the blocks by one marker. Never load the whole transcript.
const openTurn = Buffer.from('"type":"event_msg","payload":{"type":"task_started"');
const closeTurn = Buffer.from('"type":"event_msg","payload":{"type":"task_complete"');
const abortTurn = Buffer.from('"type":"event_msg","payload":{"type":"turn_aborted"');

export function busyAt(file: string, end: number): boolean {
  const state = activityAt(file, end);
  return state === "busy" || state === "waiting";
}

// Only a blocking question without its own result counts. Async prompts let the agent continue.
function unanswered(block: Buffer): boolean {
  if (!block.includes('"request_user_input"') || block.at(-1) !== 10) return false;
  const answered = new Set<string>();
  for (const line of block.toString("utf8").split("\n").reverse()) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { return false; }
    const p = e?.payload;
    if (e?.type === "event_msg" && p?.type === "task_started") break;
    if (e?.type !== "response_item" || typeof p?.call_id !== "string" || !p.call_id) continue;
    if (p.type === "function_call_output") answered.add(p.call_id);
    if (p.type === "function_call" && p.name === "request_user_input" && !answered.has(p.call_id)) return true;
  }
  return false;
}

export function activityAt(file: string, end: number): "busy" | "idle" | "waiting" | undefined {
  const fd = openSync(file, "r");
  try {
    let question = false;
    const size = end;
    const block = Buffer.allocUnsafe(Math.min(end, 256 * 1024));
    while (end > 0) {
      const start = Math.max(0, end - block.length);
      const buffer = block.subarray(0, readSync(fd, block, 0, end - start, start));
      const lastStart = buffer.lastIndexOf(openTurn);
      const lastEnd = Math.max(buffer.lastIndexOf(closeTurn), buffer.lastIndexOf(abortTurn));
      if (lastEnd > lastStart) return "idle";
      if (size === end) question = unanswered(buffer);
      if (lastStart > lastEnd) return question ? "waiting" : "busy";
      if (!start) break;
      end = start + closeTurn.length - 1;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}

const chunkBytes = 64 * 1024;
// A line longer than this is skipped unread. A skipped mapping line leaves the result unknown, never another turn's.
const maxLineBytes = 8 * 1024 * 1024;

// What became of the turn that ran the queued message with this client id, read from the rollout
// past `offset`, its size before the message was queued. Only the turn the message's own UserMessage
// names counts, and only that turn's own end; a line with no newline yet is still being written.
export function queuedResult(rollout: string, offset: number, clientId: string, expected?: string, verifiedAnswer?: string): TurnResult {
  let fd: number;
  try {
    if (statSync(rollout).size < offset) return { state: "unknown" };
    fd = openSync(rollout, "r");
  } catch {
    return { state: "unknown", answer: verifiedAnswer };
  }
  try {
    let turn: string | undefined;
    let times: TurnTimes | undefined;
    const starts = new Map<string, string>();
    let end: "done" | "aborted" | undefined;
    let conflict = false;
    let answer: string | undefined;
    const shared = new Set<string>();
    const take = (line: string) => {
      let e: { timestamp?: unknown; type?: unknown; payload?: { type?: unknown; turn_id?: unknown; last_agent_message?: unknown; item?: { type?: unknown; client_id?: unknown; phase?: unknown; content?: unknown } } };
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      const p = e?.payload;
      if (e?.type !== "event_msg" || !p || typeof p.turn_id !== "string") return;
      const at = typeof e.timestamp === "string" ? e.timestamp : undefined;
      if (p.type === "task_started" && at) starts.set(p.turn_id, at);
      if (p.type === "item_completed" && p.item?.type === "UserMessage") {
        if (p.item.client_id !== clientId) shared.add(p.turn_id);
        else if (expected && digest(messageText(p.item.content)) !== expected) conflict = true;
        else if (turn !== undefined && turn !== p.turn_id) conflict = true;
        else if (!turn) {
          turn = p.turn_id;
          times = { id: turn, startedAt: starts.get(turn), enteredAt: at };
        }
      } else if (p.turn_id === turn && !end) {
        if (p.type === "item_completed" && p.item?.type === "AgentMessage" && p.item.phase === "final_answer" && Array.isArray(p.item.content)) {
          answer = p.item.content.filter(c => c?.type === "Text" && typeof c.text === "string").map(c => c.text).join("").trim() || undefined;
        } else if (p.type === "task_complete") {
          end = "done";
          if (typeof p.last_agent_message === "string") answer ??= p.last_agent_message.trim() || undefined;
        } else if (p.type === "turn_aborted") end = "aborted";
        if (end && at && times) times.endedAt = at;
      }
    };

    let pos = offset;
    // An offset inside a line belongs to a line written before the message was queued.
    let skipping = offset > 0 && !endsLine(fd, offset - 1);
    let carry: Buffer[] = [];
    let carried = 0;
    const buf = Buffer.alloc(chunkBytes);
    for (;;) {
      const n = readSync(fd, buf, 0, chunkBytes, pos);
      if (n === 0) break;
      pos += n;
      let start = 0;
      for (let i = buf.indexOf(10, 0); i !== -1 && i < n; i = buf.indexOf(10, start)) {
        if (!skipping) take(Buffer.concat([...carry, buf.subarray(start, i)]).toString("utf8"));
        skipping = false;
        carry = [];
        carried = 0;
        start = i + 1;
      }
      if (start < n && !skipping) {
        carried += n - start;
        if (carried > maxLineBytes) {
          skipping = true;
          carry = [];
          carried = 0;
        } else carry.push(Buffer.from(buf.subarray(start, n)));
      }
    }
    if (conflict || turn === undefined) return { state: "unknown" };
    // A shared turn can include a human's reply. Never return it to a different caller.
    return { state: end ?? "started", turn: times, ...(answer && !shared.has(turn) && { answer }) };
  } finally {
    closeSync(fd);
  }
}

function endsLine(fd: number, at: number): boolean {
  const b = Buffer.alloc(1);
  return readSync(fd, b, 0, 1, at) === 1 && b[0] === 10;
}
