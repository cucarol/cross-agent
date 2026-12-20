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
  assert.equal(queuedResult(f, 0, "a").state, "done");
  assert.equal(queuedResult(f, 0, "b").state, "aborted");
  assert.equal(queuedResult(f, 0, "c").state, "started");
  assert.equal(queuedResult(f, 0, "d").state, "unknown");
});

test("the queue time, turn start, transcript entry and end are different facts", () => {
  const emit = (time, payload) => JSON.stringify({ type: "event_msg", timestamp: time, payload }) + "\n";
  const started = "2026-12-20T11:00:00.000Z", entered = "2026-12-20T11:00:00.140Z", ended = "2026-12-20T11:05:00.000Z";
  const f = file(emit(started, { type: "task_started", turn_id: "ours" }) +
    emit(entered, { type: "item_completed", turn_id: "ours", item: { type: "UserMessage", client_id: "a" } }) +
    emit(ended, { type: "task_complete", turn_id: "else" }));
  assert.deepEqual(queuedResult(f, 0, "a").turn, { id: "ours", startedAt: started, enteredAt: entered });
  appendFileSync(f, emit(ended, { type: "task_complete", turn_id: "ours" }));
  assert.deepEqual(queuedResult(f, 0, "a").turn, { id: "ours", startedAt: started, enteredAt: entered, endedAt: ended });
  assert.equal(queuedResult(f, 0, "unrelated").turn, undefined);
});

test("an end before the message's turn is known, or of another turn, is not its end", () => {
  const f = file(done("t9") + done("t1") + user("t1", "a") + done("t9") + aborted("t8"));
  assert.equal(queuedResult(f, 0, "a").state, "started");
});

test("only what was written after the offset counts", () => {
  const before = user("t1", "a") + done("t1");
  const f = file(before);
  const offset = statSync(f).size;
  assert.equal(queuedResult(f, offset, "a").state, "unknown");
  appendFileSync(f, user("t2", "a"));
  assert.equal(queuedResult(f, offset, "a").state, "started");
  assert.equal(queuedResult(f, offset + 1_000_000, "a").state, "unknown");
});

test("an offset inside a line skips that line", () => {
  const f = file(user("t1", "a") + done("t1"));
  assert.equal(queuedResult(f, 5, "a").state, "unknown");
});

test("a line still being written, bad lines and a missing file give no result", () => {
  const f = file('not json\n{"type":"event_msg"\n' + user("t1", "a") + done("t1").trimEnd());
  assert.equal(queuedResult(f, 0, "a").state, "started");
  appendFileSync(f, "\n");
  assert.equal(queuedResult(f, 0, "a").state, "done");
  assert.equal(queuedResult(join(dir, "missing.jsonl"), 0, "a").state, "unknown");
});

test("a replay naming two turns for one message is unknown; the same turn twice is fine", () => {
  assert.equal(queuedResult(file(user("t1", "a") + user("t1", "a") + done("t1")), 0, "a").state, "done");
  assert.equal(queuedResult(file(user("t1", "a") + done("t1") + user("t2", "a")), 0, "a").state, "unknown");
});

test("long output across read chunks, and a line too long to read, never give another turn's end", () => {
  const long = ev({ type: "agent_message", turn_id: "t1", message: "x".repeat(300_000) });
  assert.equal(queuedResult(file(user("t1", "a") + long + done("t1")), 0, "a").state, "done");
  const huge = user("t1", "a", "y".repeat(9 * 1024 * 1024));
  assert.equal(queuedResult(file(huge + done("t1")), 0, "a").state, "unknown");
});

test("a direct question gets the final text of its single-client turn, never a different user's reply", () => {
  const reply = (turn_id, last_agent_message) => ev({ type: "task_complete", turn_id, last_agent_message });
  const f = file(user("t1", "a") + user("t2", "b") + reply("t2", "their text") + reply("t1", "our text"));
  const turn = (id) => ({ id, startedAt: undefined, enteredAt: "2026-12-13T00:00:00Z", endedAt: "2026-12-13T00:00:00Z" });
  assert.deepEqual(queuedResult(f, 0, "a"), { state: "done", answer: "our text", turn: turn("t1") });
  assert.deepEqual(queuedResult(f, 0, "b"), { state: "done", answer: "their text", turn: turn("t2") });
  for (const mixed of [user("t1", "a") + user("t1"), user("t1", "b") + user("t1", "a")]) {
    assert.deepEqual(queuedResult(file(mixed + reply("t1", "mixed")), 0, "a"), { state: "done", turn: turn("t1") });
  }
  const progress = ev({ type:"item_completed", turn_id:"t1", item:{ type:"AgentMessage", phase:"commentary", content:[{ type:"Text", text:"working" }] } });
  assert.deepEqual(queuedResult(file(user("t1", "a") + progress), 0, "a"), { state: "started", turn: { id: "t1", startedAt: undefined, enteredAt: "2026-12-13T00:00:00Z" } });
});
