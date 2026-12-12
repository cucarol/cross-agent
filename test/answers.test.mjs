import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agyAnswer } from "../src/agy.ts";
import { readAnswer, receipt } from "../src/answers.ts";

test("agy only returns a successful answer from the requested conversation", () => {
  const reply = { conversation_id: "one", status: "SUCCESS", response: "你好\n第二行\n" };
  assert.equal(agyAnswer(JSON.stringify(reply), "one"), "你好\n第二行");
  assert.throws(() => agyAnswer(JSON.stringify(reply), "two"));
  assert.throws(() => agyAnswer(JSON.stringify({ ...reply, status: "ERROR" }), "one"));
  assert.throws(() => agyAnswer(JSON.stringify({ ...reply, response: "" }), "one"));
});

test("two questions in one Antigravity conversation keep their answers when the new topic finishes first", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cross-agent-topics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "thread.jsonl");
  const old = receipt(file);
  const current = receipt(file);
  const reply = (r, text) => {
    const content = `<answer-${r.key}>${text}</answer-${r.key}>`;
    appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content }) + "\n");
  };
  reply(current, "快捷键");
  assert.equal(readAnswer(old), undefined);
  reply(old, "画布");
  assert.equal(readAnswer(current), "快捷键");
  assert.equal(readAnswer(old), "画布");
});

test("a reader keeps its place through unrelated messages, partial UTF-8 and long records", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cross-agent-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "thread.jsonl");
  const cursor = receipt(file);
  const message = (text, side = false) =>
    JSON.stringify({ type: "assistant", isSidechain: side, message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
  const wrap = (s) => `<answer-${cursor.key}>${s}</answer-${cursor.key}>`;
  const old = message(wrap("old"));
  writeFileSync(file, old);
  cursor.offset = Buffer.byteLength(old);
  appendFileSync(file, message(wrap("fork"), true) + message("unrelated"));
  assert.equal(readAnswer(cursor), undefined);
  const answer = "夜".repeat(23000) + "\nsecond line";
  const row = Buffer.from(message(wrap(answer)));
  const split = row.indexOf("夜") + 1;
  appendFileSync(file, row.subarray(0, split));
  assert.equal(readAnswer(cursor), undefined);
  appendFileSync(file, row.subarray(split));
  assert.equal(readAnswer(cursor), answer);
});
