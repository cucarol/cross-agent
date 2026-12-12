import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readAnswer, receipt } from "../src/answers.ts";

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
