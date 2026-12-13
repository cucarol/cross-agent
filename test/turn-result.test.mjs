import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { queuedResult } from "../src/turn-result.ts";

const dir = mkdtempSync(join(tmpdir(), "turn-result-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (text = "") => {
  const f = join(dir, `${++n}.jsonl`);
  writeFileSync(f, text);
  return f;
};

const ev = (payload) => JSON.stringify({ timestamp: "2026-12-13T00:00:00Z", type: "event_msg", payload }) + "\n";
const user = (turn, clientId, text = "same text") =>
  ev({
    type: "item_completed",
    thread_id: "t",
    turn_id: turn,
    item: { type: "UserMessage", id: `u-${turn}`, ...(clientId ? { client_id: clientId } : {}), content: [{ type: "text", text }] },
  });
const done = (turn) => ev({ type: "task_complete", turn_id: turn });
const aborted = (turn) => ev({ type: "turn_aborted", turn_id: turn });

test("three identical messages and one typed by hand each get only their own turn's end", () => {
  const f = file(user("t1", "a") + user("t0", undefined) + done("t0") + done("t1") + user("t2", "b") + aborted("t2") + user("t3", "c"));
  assert.equal(queuedResult(f, 0, "a"), "done");
  assert.equal(queuedResult(f, 0, "b"), "aborted");
  assert.equal(queuedResult(f, 0, "c"), "started");
  assert.equal(queuedResult(f, 0, "d"), "unknown");
});

test("an end before the message's turn is known, or of another turn, is not its end", () => {
  const f = file(done("t9") + done("t1") + user("t1", "a") + done("t9") + aborted("t8"));
  assert.equal(queuedResult(f, 0, "a"), "started");
});

test("only what was written after the offset counts", () => {
  const before = user("t1", "a") + done("t1");
  const f = file(before);
  const offset = statSync(f).size;
  assert.equal(queuedResult(f, offset, "a"), "unknown");
  appendFileSync(f, user("t2", "a"));
  assert.equal(queuedResult(f, offset, "a"), "started");
  assert.equal(queuedResult(f, offset + 1_000_000, "a"), "unknown");
});

test("an offset inside a line skips that line", () => {
  const f = file(user("t1", "a") + done("t1"));
  assert.equal(queuedResult(f, 5, "a"), "unknown");
});

test("a line still being written, bad lines and a missing file give no result", () => {
  const f = file('not json\n{"type":"event_msg"\n' + user("t1", "a") + done("t1").trimEnd());
  assert.equal(queuedResult(f, 0, "a"), "started");
  appendFileSync(f, "\n");
  assert.equal(queuedResult(f, 0, "a"), "done");
  assert.equal(queuedResult(join(dir, "missing.jsonl"), 0, "a"), "unknown");
});

test("a replay naming two turns for one message is unknown; the same turn twice is fine", () => {
  assert.equal(queuedResult(file(user("t1", "a") + user("t1", "a") + done("t1")), 0, "a"), "done");
  assert.equal(queuedResult(file(user("t1", "a") + done("t1") + user("t2", "a")), 0, "a"), "unknown");
});

test("long output across read chunks, and a line too long to read, never give another turn's end", () => {
  const long = ev({ type: "agent_message", turn_id: "t1", message: "x".repeat(300_000) });
  assert.equal(queuedResult(file(user("t1", "a") + long + done("t1")), 0, "a"), "done");
  const huge = user("t1", "a", "y".repeat(9 * 1024 * 1024));
  assert.equal(queuedResult(file(huge + done("t1")), 0, "a"), "unknown");
});
