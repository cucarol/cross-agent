import { test } from "node:test";
import assert from "node:assert/strict";
import { authored } from "../hooks/authored.ts";
const e = (text, more = {}) => ({ text, origin: { kind: "composer" }, ...more });
test("only the person's own Enter is sent", () => {
  assert.deepEqual(authored(e("I like this one.")), { text: "I like this one." });
  for (const kind of [
    "sdk",
    "peer",
    "peer-send-message",
    "scheduled-trigger",
    "task-notification",
    "coordinator",
    "auto-continuation",
    "unclassified",
    "plugin",
    "bridge",
    "channel",
    "added-later",
  ])
    assert.equal(authored(e("I like this one.", { origin: { kind } })), undefined, kind);
  assert.equal(authored(e("I like this one.", { isMeta: true })), undefined);
  assert.equal(authored(e("/x y", { command: { name: "x", args: "y" } })), undefined);
});
test("text the app put in front never leaves, and unclear cases stay local", () => {
  assert.deepEqual(
    authored(e("<system-reminder>\nPRIVATE\n</system-reminder>\n<ide_opened_file>c:\\a</ide_opened_file>\nwords")),
    { text: "words" },
  );
  for (const text of [
    "<ide_selection>a </ide_selection> PRIVATE\n</ide_selection>\nwords",
    "<ide_selection>PRIVATE never closed\nwords",
    "words <system-reminder>x</system-reminder>",
  ])
    assert.ok("local" in authored(e(text)), text);
  assert.ok("local" in authored(e("/cross-agent:mesh off")));
  assert.deepEqual(authored(e("/usr/bin/node fails")), { text: "/usr/bin/node fails" });
  assert.equal(authored(e("<system-reminder>only</system-reminder>")), undefined);
  assert.ok("local" in authored(e("look", { attachments: [{ type: "image" }] })));
});
test("the words keep their spaces and line breaks", () => {
  for (const text of ["  two  spaces ", "\n\tindented\n\n  list\n", "a\r\nb"]) {
    assert.deepEqual(authored(e(text)), { text });
    assert.deepEqual(authored(e("<system-reminder>x</system-reminder>\n" + text.trimStart())), { text: text.trimStart() });
  }
  assert.equal(authored(e(" \n ")), undefined);
});
