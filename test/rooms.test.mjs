import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "cross-agent-room-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(realpathSync(homedir()), realpathSync(home));

// Begin with a ledger written by the single-recipient plugin.
const root = join(home, ".cross-agent");
mkdirSync(root);
const legacy = new DatabaseSync(join(root, "ledger.sqlite"));
const oldId = randomUUID();
legacy.exec("PRAGMA user_version=1; CREATE TABLE messages(id TEXT PRIMARY KEY, address TEXT UNIQUE, updated INTEGER NOT NULL, data TEXT NOT NULL);");
legacy.prepare("INSERT INTO messages VALUES (?,NULL,?,?)").run(oldId, Date.now(), JSON.stringify({ state: "done", answer: "UNRELATED" }));
legacy.close();
const { database, readOutcome, recordOutcome, sweep } = await import("../src/store.ts");
const { ask, listRooms, readRoom } = await import("../src/rooms.ts");
after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

const me = { id: randomUUID(), host: "codex" };
const friend = { id: randomUUID(), host: "claude-code" };
const other = { id: randomUUID(), host: "agy" };

function fixture() {
  const sent = [];
  const io = {
    resolve: (id) => [friend, other].find((m) => m.id === id),
    inspect: readOutcome,
    send: async (peer, id, text) => {
      const o = readOutcome(id);
      assert.equal(o.direct, true);
      assert.equal(o.state, "pending");
      assert.equal(o.to, peer.id);
      recordOutcome(id, { state: "delivered" });
      sent.push({ peer, id, text });
    },
  };
  const say = (from, input) => ask(from, { files: [], to: [], ...input }, io);
  return { sent, say };
}

test("late answers are new even for a member caught up on later rounds", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "Opening?" });
  assert.deepEqual(sent.map((s) => s.peer), [friend, other]);
  recordOutcome(sent[0].id, { state: "done", answer: "A blue door." });
  await say(me, { roomId, question: "Next shot?" });
  assert.doesNotMatch(sent[2].text, /A blue door|Opening/);
  assert.match(sent[3].text, /A blue door/);
  recordOutcome(sent[1].id, { state: "done", answer: "Late answer about the door." });
  await say(me, { roomId, question: "What about the music?" });
  assert.match(sent[4].text, /#1 Antigravity\n> Late answer about the door/);
  assert.doesNotMatch(sent[5].text, /A blue door|Late answer|Next shot/);
  await say(me, { roomId, question: "Any concerns?" });
  assert.doesNotMatch(sent[6].text, /Late answer|Opening|Next shot|music/);
  assert.deepEqual(readRoom(friend, roomId).map((r) => r.number), [2, 3, 4]);
  assert.equal(readRoom(friend, roomId, "all").length, 4);
  const topic = listRooms(other).find((t) => t.roomId === roomId);
  assert.equal(topic.topic, "Opening?");
  assert.equal(topic.question, "Any concerns?");
});

test("a long history has a bounded preview and exact originals, including the current user message", async () => {
  const { sent, say } = fixture();
  const own = "🪟".repeat(5000) + "original ending";
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "Sketch?", own });
  const full = "用户原话".repeat(2200) + "end of question";
  await say(me, { roomId, to: [friend.id], question: full });
  assert.ok(sent[2].text.endsWith(full));
  assert.ok(sent[2].text.length - full.length < 4200);
  assert.match(sent[2].text, /🪟.*…/);
  assert.match(sent[2].text, /--round 1/);
  assert.ok(sent[2].text.isWellFormed());
  assert.doesNotMatch(sent[2].text, /original ending|UNRELATED/);
  assert.equal(readRoom(friend, roomId, 1)[0].own, own);
  await say(me, { roomId, to: [friend.id], question: "Again?" });
  assert.doesNotMatch(sent[3].text, /🪟|用户原话/);
  assert.deepEqual(listRooms({ host: other.host, id: friend.id }), []);
  assert.throws(() => readRoom({ host: other.host, id: friend.id }, roomId));
});

test("a room expires one round at a time and leaves existing message receipts intact", async () => {
  const { say } = fixture();
  const { round: first } = await say(me, { to: [friend.id], question: "Old one" });
  const { roomId } = first;
  const { round: next } = await say(friend, { roomId, question: "Recent one" });
  const expire = (r) => {
    database().prepare("UPDATE room_rounds SET created=0 WHERE id=?").run(r.id);
    sweep();
  };
  expire(first);
  assert.deepEqual(readRoom(friend, roomId, "all").map((r) => r.number), [2]);
  assert.equal(listRooms(me).find((r) => r.roomId === roomId).topic, "Recent one");
  expire(next);
  assert.throws(() => readRoom(me, roomId));
  assert.ok(!listRooms(me).some((r) => r.roomId === roomId));
  assert.equal(readOutcome(oldId).answer, "UNRELATED");
  assert.equal(database().prepare("PRAGMA integrity_check").get().integrity_check, "ok");
});
