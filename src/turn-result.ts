import { closeSync, openSync, readSync, statSync } from "node:fs";

export type TurnResult = "started" | "done" | "aborted" | "unknown";

const chunkBytes = 64 * 1024;
// A line longer than this is skipped unread. A skipped mapping line leaves the result unknown, never another turn's.
const maxLineBytes = 8 * 1024 * 1024;

// What became of the turn that ran the queued message with this client id, read from the rollout
// past `offset`, its size before the message was queued. Only the turn the message's own UserMessage
// names counts, and only that turn's own end; a line with no newline yet is still being written.
export function queuedResult(rollout: string, offset: number, clientId: string): TurnResult {
  let fd: number;
  try {
    if (statSync(rollout).size < offset) return "unknown";
    fd = openSync(rollout, "r");
  } catch {
    return "unknown";
  }
  try {
    let turn: string | undefined;
    let end: "done" | "aborted" | undefined;
    let conflict = false;
    const take = (line: string) => {
      let e: { type?: unknown; payload?: { type?: unknown; turn_id?: unknown; item?: { type?: unknown; client_id?: unknown } } };
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      const p = e?.payload;
      if (e?.type !== "event_msg" || !p || typeof p.turn_id !== "string") return;
      if (p.type === "item_completed" && p.item?.type === "UserMessage" && p.item.client_id === clientId) {
        if (turn !== undefined && turn !== p.turn_id) conflict = true;
        turn ??= p.turn_id;
      } else if (p.turn_id === turn && (p.type === "task_complete" || p.type === "turn_aborted")) {
        end ??= p.type === "task_complete" ? "done" : "aborted";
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
    if (conflict || turn === undefined) return "unknown";
    return end ?? "started";
  } finally {
    closeSync(fd);
  }
}

function endsLine(fd: number, at: number): boolean {
  const b = Buffer.alloc(1);
  return readSync(fd, b, 0, 1, at) === 1 && b[0] === 10;
}
