import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ca-claude-receipts-"));
const desktopConfig = join(home, ".claude");
const sdkConfig = join(home, ".claude-sdk");
Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: desktopConfig, APPDATA: home, LOCALAPPDATA: home });
const { claudeReceipt, claudeTurn } = await import("../src/claude.ts");
const { outcome } = await import("../src/receipts.ts");
const store = await import("../src/store.ts");
const at = (second) => new Date(Date.UTC(2026, 11, 28, 14, 48, second)).toISOString();
const sdk = "sdk-cli";
const desktop = "claude-desktop";

function row(uuid, parentUuid, entrypoint, second, details) {
  return { uuid, parentUuid, entrypoint, timestamp: at(second), ...details };
}

function assistant(uuid, parentUuid, entrypoint, second, stop_reason, extra) {
  return row(uuid, parentUuid, entrypoint, second, { type: "assistant", message: { role: "assistant", stop_reason }, ...extra });
}

function user(uuid, parentUuid, entrypoint, second, content, origin) {
  return row(uuid, parentUuid, entrypoint, second, { type: "user", message: { role: "user", content }, origin });
}

function fixture(secondary, { queued = true, owner = true, sameConfig = false } = {}) {
  const id = randomUUID();
  const messageId = randomUUID();
  const file = join(sdkConfig, "projects", "project", `${id}.jsonl`);
  const sdkRecord = join(sdkConfig, "sessions", `${process.pid}.json`);
  const desktopRecord = join(sameConfig ? sdkConfig : desktopConfig, "sessions", `${secondary}.json`);
  [join(file, ".."), join(sdkRecord, ".."), join(desktopRecord, "..")].forEach((where) => mkdirSync(where, { recursive: true }));
  writeFileSync(file, "");
  const startedAt = Date.parse(at(-10));
  const write = (...entries) => appendFileSync(file, entries.map((entry) => JSON.stringify(entry) + "\n").join(""));
  const markSdk = (status = "busy", start = startedAt) =>
    writeFileSync(sdkRecord, JSON.stringify({ pid: process.pid, sessionId: id, cwd: home, entrypoint: sdk, startedAt: start, status, statusUpdatedAt: Date.parse(at(6)) }));
  const markDesktop = (status = "idle", entrypoint = desktop) =>
    writeFileSync(desktopRecord, JSON.stringify({ pid: secondary, sessionId: id, cwd: home, entrypoint, startedAt: Date.parse(at(3)), status, statusUpdatedAt: Date.parse(at(4)) }));
  markSdk();
  markDesktop();
  write(user("old-prompt", null, sdk, -5, "old work", { kind: "human" }));
  const cursor = { file, offset: statSync(file).size, ...(owner && { owner: { pid: process.pid, configDir: sdkConfig, startedAt, entrypoint: sdk } }) };
  const origin = { kind: "peer", msg_id: messageId };
  const receive = (entrypoint = sdk, uuid = "received", second = 0) => write(queued
    ? row(uuid, "old-prompt", entrypoint, second, { type: "attachment", attachment: { type: "queued_command", origin } })
    : user(uuid, "old-prompt", entrypoint, second, "take this peer message", origin));
  return { id, messageId, file, cursor, write, receive, markSdk, markDesktop, removeSdk: () => rmSync(sdkRecord) };
}

const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
const childSpawned = once(child, "spawn");
const childExited = once(child, "exit");
after(async () => {
  child.stdin.end();
  await childExited;
  store.database().close();
  rmSync(home, { recursive: true, force: true });
});
await childSpawned;

test("another live writer's later idle status does not lose a confirmed busy turn", () => {
  const s = fixture(child.pid);
  s.receive();
  const seen = claudeReceipt(s.cursor, s.messageId);
  assert.deepEqual(seen, { state: "delivered", turn: { enteredAt: at(0) } });
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), seen.turn);
  s.markDesktop("busy");
  s.removeSdk();
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), { ...seen.turn, lost: true });
});

test("other writers' errors, closing replies and interruptions never settle this turn", () => {
  const s = fixture(child.pid, { sameConfig: true });
  s.markDesktop("busy");
  s.receive();
  const seen = claudeReceipt(s.cursor, s.messageId);
  s.write(
    assistant("sdk-tool", "received", sdk, 1, "tool_use"),
    assistant("sdk-tool-continuation", "sdk-tool", sdk, 2, "tool_use"),
    assistant("desktop-synthetic", "sdk-tool", desktop, 3, "stop_sequence", { message: { model: "<synthetic>", stop_reason: "stop_sequence" } }),
    assistant("foreign-reply", "old-prompt", sdk, 2, "end_turn"),
    user("foreign-stop", "foreign-reply", sdk, 3, "[Request interrupted by user]"),
    assistant("stale-reply", "received", sdk, -2, "end_turn"),
    row("stale-summary", "stale-reply", sdk, -1, { type: "system", subtype: "turn_duration" }),
    assistant("desktop-api-error", "sdk-tool-continuation", desktop, 4, "stop_sequence", { isApiErrorMessage: true }),
    assistant("sdk-tool-final", "sdk-tool-continuation", sdk, 4, "tool_use"),
  );
  s.write(
    row("compact", null, sdk, 5, { type: "system", subtype: "compact_boundary", logicalParentUuid: "sdk-tool-final" }),
    assistant("sdk-end", "compact", sdk, 6, "end_turn"),
  );
  const attributed = [];
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn, s.messageId, (entry) => attributed.push(entry.uuid)), seen.turn, "the SDK may continue in a Stop hook");
  assert.deepEqual(attributed, ["sdk-tool", "sdk-tool-continuation", "sdk-tool-final", "sdk-end"]);
  s.write(row("sdk-summary", "sdk-end", undefined, 7, { type: "system", subtype: "stop_hook_summary", hookErrors: [] }));
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), { ...seen.turn, endedAt: at(6) });
});

test("two peer questions keep their own replies across a backdated compact summary", () => {
  const s = fixture(child.pid, { queued: false });
  const ask = (id) => {
    const receipt = { file: s.file, offset: s.cursor.offset, key: randomUUID() };
    store.claimOutcome(id, { to: s.id, host: "claude-code", state: "unknown", direct: true, receipt, claudeInbox: s.cursor });
    return { id, tag: (text) => `<answer-${receipt.key}>${text}</answer-${receipt.key}>` };
  };
  const a = ask(s.messageId);
  const b = ask(randomUUID());
  const reply = (id, parent, time, text, extra) => row(id, parent, sdk, time, {
    type: "assistant", sessionId: s.id,
    message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "tool_use" },
    ...extra,
  });
  s.receive();
  s.write(
    row("queued", "received", sdk, 1, { type: "attachment", attachment: { type: "queued_command", origin: { kind: "peer", msg_id: b.id } } }),
    assistant("before", "queued", sdk, 2, "tool_use"),
    row("boundary", null, sdk, 4, { type: "system", subtype: "compact_boundary", logicalParentUuid: "before" }),
    row("context", "boundary", sdk, 3, { type: "attachment" }),
    { ...user("summary", "context", sdk, -600, a.tag("quoted")), isCompactSummary: true },
    reply("stale", "summary", -1, a.tag("old answer")),
    reply("rival", "summary", 5, a.tag("other writer"), { entrypoint: desktop }),
    reply("foreign", "summary", 5, a.tag("other session"), { sessionId: randomUUID() }),
    reply("side", "summary", 5, b.tag("other agent"), { isSidechain: true }),
    reply("unrelated", "old-prompt", 5, b.tag("other branch")),
    reply("other-key", "summary", 5, "<answer-elsewhere>unrelated</answer-elsewhere>"),
  );
  for (const question of [a, b]) {
    const pending = outcome(question.id);
    assert.equal(pending.state, "delivered");
    assert.equal(pending.answer, undefined);
    assert.equal(pending.progress.turn.endedAt, undefined);
  }

  s.write(reply("first", "other-key", 6, b.tag("B")));
  assert.equal(outcome(b.id).answer, "B");
  assert.equal(outcome(a.id).answer, undefined);

  s.write(
    reply("second", "first", 7, b.tag("duplicate B") + a.tag("A")),
    reply("third", "second", 8, a.tag("duplicate A")),
    assistant("end", "third", sdk, 9, "end_turn"),
    row("closed", "end", sdk, 10, { type: "system", subtype: "turn_duration" }),
  );
  for (const [question, expected] of [[a, "A"], [b, "B"]]) {
    const result = outcome(question.id);
    assert.equal(result.state, "done");
    assert.equal(result.answer, expected);
    assert.equal(result.progress.turn.endedAt, at(9));
    assert.equal(store.readOutcome(question.id).answer, expected);
    assert.equal(outcome(question.id).answer, expected);
  }
});

test("a tool result and an attachment can be siblings on the receiving branch", () => {
  const s = fixture(child.pid, { sameConfig: true });
  s.receive();
  const seen = claudeReceipt(s.cursor, s.messageId);
  s.write(
    assistant("call", "received", sdk, 1, "tool_use"),
    row("extra", "call", sdk, 2, { type: "attachment" }),
    user("result", "call", sdk, 3, "done"),
    assistant("other", "call", desktop, 2, "stop_sequence", { message: { model: "<synthetic>", stop_reason: "stop_sequence" } }),
    assistant("final", "result", sdk, 5, "end_turn"),
  );
  s.removeSdk();
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), { ...seen.turn, endedAt: at(5) });
});

test("live writers with indistinguishable entrypoints cannot lend each other terminal records", () => {
  const s = fixture(child.pid, { sameConfig: true });
  s.receive();
  const seen = claudeReceipt(s.cursor, s.messageId);
  s.markDesktop("busy", sdk);
  s.write(user("rival-interruption", "received", sdk, 5, "[Request interrupted by user]"));
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), seen.turn);
  s.removeSdk();
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), { ...seen.turn, lost: true });
});

test("a tagged answer without a recorded input requires a unique writer and no conflicting parent", () => {
  const s = fixture(child.pid, { sameConfig: true });
  const receipt = { file: s.file, offset: s.cursor.offset, key: randomUUID() };
  store.claimOutcome(s.messageId, {
    to: s.id, host: "claude-code", state: "unknown", direct: true, receipt, claudeInbox: s.cursor,
  });
  const say = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `<answer-${receipt.key}>${text}</answer-${receipt.key}>` }] } });
  s.write(row("other", "old-prompt", sdk, 1, say("rival")));
  assert.equal(outcome(s.messageId).answer, undefined);
  s.write(say("unattributed"));
  assert.equal(outcome(s.messageId).answer, undefined);
  s.removeSdk();
  assert.equal(outcome(s.messageId).answer, undefined);
});

test("an answer must descend from the matching input even after a competing writer exits", () => {
  const s = fixture(child.pid, { sameConfig: true, queued: false });
  const receipt = { file: s.file, offset: s.cursor.offset, key: randomUUID() };
  s.receive();
  const { turn } = claudeReceipt(s.cursor, s.messageId);
  store.claimOutcome(s.messageId, {
    to: s.id, host: "claude-code", state: "delivered", direct: true, receipt,
    claudeInbox: s.cursor, progress: { turn },
  });
  const answer = (parent, text) => assistant(text, parent, sdk, 5, "tool_use", {
    message: { role: "assistant", content: [{ type: "text", text: `<answer-${receipt.key}>${text}</answer-${receipt.key}>` }] },
  });
  s.markDesktop("busy", sdk);
  s.write(user("rival", "old-prompt", sdk, 4, "competing branch"), answer("rival", "wrong"));
  assert.equal(outcome(s.messageId, { ...receipt }).answer, undefined);
  s.markDesktop("idle", desktop);
  assert.equal(outcome(s.messageId).answer, undefined);
  s.write(answer("received", "right"));
  assert.equal(outcome(s.messageId, { ...receipt }).answer, "right");
  assert.equal(outcome(s.messageId).answer, "right");
});

test("a pinned idle receipt waits for its own interruption and ignores a PID replacement", () => {
  const s = fixture(child.pid, { queued: false });
  s.receive(desktop, "foreign-received", -1);
  s.receive();
  const seen = claudeReceipt(s.cursor, s.messageId);
  assert.deepEqual(seen, { state: "delivered", turn: { startedAt: at(0), enteredAt: at(0) } });
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), seen.turn);
  s.write(user("sdk-interruption", "received", sdk, 5, "[Request interrupted by user]"));
  assert.deepEqual(claudeTurn(s.cursor, s.id, seen.turn), { ...seen.turn, endedAt: at(5), aborted: true });

  const replaced = fixture(child.pid, { queued: false });
  replaced.receive();
  const receipt = claudeReceipt(replaced.cursor, replaced.messageId);
  replaced.markSdk("busy", Date.parse(at(3)));
  replaced.markDesktop("busy");
  assert.deepEqual(claudeTurn(replaced.cursor, replaced.id, receipt.turn), { ...receipt.turn, lost: true });
});

test("a saved unbound receipt can recover its exact branch without borrowing a rival's status", () => {
  const s = fixture(child.pid, { owner: false });
  s.receive();
  const seen = claudeReceipt(s.cursor, s.messageId);
  const legacyCursor = { file: s.file, offset: s.cursor.offset };
  store.claimOutcome(s.messageId, { state: "delivered", host: "claude-code", to: s.id, claudeInbox: legacyCursor, progress: { turn: seen.turn } });
  s.write(assistant("foreign-error", "received", desktop, 7, "stop_sequence", { isApiErrorMessage: true }));
  assert.deepEqual(outcome(s.messageId).progress.turn, seen.turn);
  s.write(
    assistant("sdk-end", "received", sdk, 8, "end_turn"),
    row("sdk-duration", "sdk-end", sdk, 9, { type: "system", subtype: "turn_duration" }),
  );
  assert.deepEqual(outcome(s.messageId).progress.turn, { ...seen.turn, endedAt: at(8) });
});

test("a late receipt saves the bound anchor and entered turn together", () => {
  const s = fixture(child.pid);
  store.claimOutcome(s.messageId, { state: "unknown", host: "claude-code", to: s.id, claudeInbox: s.cursor });
  assert.equal(outcome(s.messageId).state, "unknown");
  s.receive();
  const receipt = outcome(s.messageId);
  assert.equal(receipt.state, "delivered");
  assert.deepEqual(receipt.progress.turn, { enteredAt: at(0) });
  assert.deepEqual(store.readOutcome(s.messageId).claudeInbox.anchor, { uuid: "received", entrypoint: sdk });
  assert.deepEqual(store.readOutcome(s.messageId).claudeInbox.owner, s.cursor.owner);
  assert.deepEqual(outcome(s.messageId).progress.turn, receipt.progress.turn);
});
