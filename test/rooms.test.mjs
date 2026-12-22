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
const { beginHandoff, database, readOutcome, recordOutcome, sweep } = await import("../src/store.ts");
const { ask, listRooms, markRead, readRoom } = await import("../src/rooms.ts");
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
    resolve: (id) => [me, friend, other].find((m) => m.id === id),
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
  return { sent, say, io };
}
const last = (sent, member) => sent.findLast((s) => s.peer.id === member.id);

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

test("one speaker can compare an earlier round without piping other replies into new questions", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "Opening?", own: "Wide shot." });
  const askAgain = (options) => say(me, { roomId, ...options });
  recordOutcome(sent[0].id, { state: "done", answer: "Blue light." });
  await askAgain({ question: "Music?", opinions: "none", own: "Quiet strings." });
  assert.doesNotMatch(sent[2].text + sent[3].text, /Wide shot|Blue light/);
  recordOutcome(sent[1].id, { state: "done", answer: "Late close-up." });
  recordOutcome(sent[3].id, { state: "done", answer: "Use drums." });
  const review = { id: randomUUID(), to: [friend.id], opinions: 1, question: "Any change?" };
  await askAgain(review);
  assert.equal(sent.length, 5);
  assert.deepEqual(sent[4].peer, friend);
  assert.match(sent[4].text, /Wide shot\./);
  assert.match(sent[4].text, /Late close-up\./);
  assert.doesNotMatch(sent[4].text, /Blue light|Quiet strings|Use drums/);
  assert.ok((await askAgain(review)).reused);
  await assert.rejects(askAgain({ ...review, opinions: "none" }), /already in use/);
  assert.equal(sent.length, 5);
  await askAgain({ to: [friend.id], question: "Continue." });
  assert.match(sent[5].text, /Quiet strings\./);
  assert.match(sent[5].text, /Use drums\./);
  assert.doesNotMatch(sent[5].text, /Wide shot|Late close-up/);
  assert.equal(readRoom(other, roomId, 1)[0].own, "Wide shot.");
});

test("opinion selection keeps user corrections and refuses a replaced or missing source before dispatch", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "wood" });
  const next = (options) => say(me, { roomId, question: "paper", ...options });
  await assert.rejects(next({ opinions: 1, supersedes: 1 }), e => e.reason === "round-replaced");
  await next({ record: true, supersedes: 1 });
  recordOutcome(sent[0].id, { state: "done", answer: "Late wood suggestion." });
  await assert.rejects(next({ opinions: 1 }), e => e.reason === "round-replaced");
  await assert.rejects(next({ opinions: 5 }), e => e.reason === "round-not-found");
  assert.equal(sent.length, 2);
  await next({ opinions: "none", question: "Dimensions?" });
  for (const { text } of sent.slice(2)) {
    assert.match(text, /#2 User \(replaces #1\)\n> paper/);
    assert.doesNotMatch(text, /wood/);
  }
  assert.equal(readRoom(me, roomId, "all").length, 3);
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

test("a late answer to a corrected round stays readable and is not quoted as a current view", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "WRONG", own: "OLDVIEW" });
  const { id: late } = last(sent, friend);
  const { id: useful } = last(sent, other);
  await say(other, { roomId, to: [friend.id], question: "RIGHT", supersedes: 1 });
  assert.match(last(sent, friend).text, /User · #2 \(replaces #1\)\nRIGHT$/);
  assert.doesNotMatch(last(sent, friend).text, /WRONG|OLDVIEW/);
  recordOutcome(late, { state: "done", answer: "LATE" });
  recordOutcome(useful, { state: "done", answer: "ALSO LATE" });
  await say(friend, { roomId, question: "Next?" });
  for (const m of [me, other].filter((m) => last(sent, m))) assert.doesNotMatch(last(sent, m).text, /WRONG|OLDVIEW|LATE/);
  const [old, now] = readRoom(me, roomId, "all");
  assert.deepEqual([old.question, old.own, old.supersededBy, now.supersedes, now.supersededBy], ["WRONG", "OLDVIEW", 2, 1, undefined]);
  assert.equal(readOutcome(late).answer, "LATE");
  assert.equal(listRooms(me).find((r) => r.roomId === roomId).topic, "RIGHT");
});

test("a member away for many rounds learns which words were replaced, once", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "WRONG" });
  await say(me, { roomId, record: true, question: "NEARLY", supersedes: 1 });
  await say(me, { roomId, record: true, question: "RIGHT", supersedes: 2 });
  for (let i = 4; i <= 40; i++) await say(me, { roomId, to: [other.id], question: i + " words".repeat(80) });
  await say(me, { roomId, to: [friend.id], question: "Back to you." });
  const { text } = last(sent, friend);
  assert.match(text, /The user has since replaced #1 by #3\./);
  assert.match(text, /#3 User \(replaces #1, #2\)\n> RIGHT/);
  assert.doesNotMatch(text, /WRONG|NEARLY/);
  assert.ok(text.length < 4400, String(text.length));
  assert.deepEqual(readRoom(other, roomId, "all").slice(0, 3).map((r) => r.supersededBy), [3, 3, undefined]);
  await say(me, { roomId, to: [friend.id], question: "And now?" });
  assert.doesNotMatch(last(sent, friend).text, /replace/);
});

test("a correction names one current round, and a refused one sends and records nothing", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "one" });
  const fix = { roomId, id: randomUUID(), question: "fixed", supersedes: 1 };
  await say(friend, fix);
  const before = sent.length;
  await assert.rejects(say(other, { roomId, question: "rival", supersedes: 1 }), (e) => e.reason === "round-replaced" && /#2/.test(e.message));
  for (const supersedes of [0, 3, 1.5]) await assert.rejects(say(me, { roomId, question: "x", supersedes }), (e) => e.reason === "round-not-found");
  await assert.rejects(say(me, { to: [friend.id], question: "x", supersedes: 1 }));
  for (const other of [{ supersedes: undefined }, { record: true }]) await assert.rejects(say(friend, { ...fix, ...other }), /already in use/);
  await say(other, { roomId, record: true, question: "again", supersedes: 2 });
  const retry = await say(friend, fix);
  assert.deepEqual([retry.reused, retry.round.supersededBy], [true, 3]);
  assert.equal(sent.length, before);
  assert.equal(readRoom(me, roomId, "all").length, 3);
});

test("asking only yourself is refused instead of publishing the words", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id], question: "one" });
  await assert.rejects(say(me, { roomId, to: [me.id], question: "aside" }), /room note/);
  await assert.rejects(say(me, { roomId, to: [me.id], question: "aside", supersedes: 1 }), /room note/);
  assert.deepEqual([sent.length, readRoom(me, roomId, "all").length], [1, 1]);
});

test("a correction that lands while the quotes are collected is in them", async () => {
  const { sent, say, io } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "WRONG" });
  recordOutcome(last(sent, friend).id, { state: "done", answer: "OLDPLAN" });
  let raced = false;
  const inspect = (id) => {
    if (!raced) {
      raced = true;
      void say(friend, { roomId, record: true, question: "RIGHT", supersedes: 1 });
    }
    return readOutcome(id);
  };
  const { round } = await ask(me, { files: [], roomId, to: [other.id], question: "Next?" }, { ...io, inspect });
  assert.equal(round.number, 3);
  assert.match(last(sent, other).text, /RIGHT/);
  assert.doesNotMatch(last(sent, other).text, /OLDPLAN/);
});

test("a question still in a queue is not taken as read, and what a member read is not quoted back", async () => {
  const { sent, say } = fixture();
  const { round: first } = await say(me, { to: [friend.id, other.id], question: "FIRST" });
  const { roomId } = first;
  const [a, b] = [last(sent, friend).id, last(sent, other).id];
  recordOutcome(a, { state: "queued" });
  recordOutcome(b, { state: "done", answer: "READ ALREADY" });
  await say(me, { roomId, to: [friend.id], question: "SECOND" });
  assert.match(last(sent, friend).text, /FIRST/);
  markRead(me, roomId, [b]);
  recordOutcome(a, { state: "done", answer: "NOT YET READ" });
  await say(friend, { roomId, to: [me.id], question: "What do you think?" });
  assert.match(last(sent, me).text, /NOT YET READ/);
  assert.doesNotMatch(last(sent, me).text, /READ ALREADY|FIRST|SECOND/);
});

test("a member whose queued question quotes words that are then replaced is told", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id, other.id], question: "seed" });
  await say(me, { roomId, to: [other.id], question: "BLUE" });
  await say(me, { roomId, to: [friend.id], question: "Any concerns?" });
  assert.match(last(sent, friend).text, /BLUE/);
  recordOutcome(last(sent, friend).id, { state: "queued" });
  await say(me, { roomId, record: true, question: "RED", supersedes: 2 });
  await say(me, { roomId, record: true, question: "GREEN", supersedes: 4 });
  for (let i = 0; i < 4; i++) await say(me, { roomId, record: true, question: "long ".repeat(250) });
  await say(me, { roomId, to: [friend.id], question: "Start?" });
  assert.match(last(sent, friend).text, /replaced #2 by #5\.[^]*#5 User \(replaces #2, #4\)\n> GREEN/);
  assert.doesNotMatch(last(sent, friend).text, /BLUE|RED/);
});

test("replaced words are out of reach of a version that quotes every round, and are not delivered late", async () => {
  const { sent, say } = fixture();
  const { round: { roomId } } = await say(me, { to: [friend.id], question: "BLUE", own: "BLUE suits it" });
  const { id } = last(sent, friend);
  recordOutcome(id, { state: "pending" });
  assert.equal(beginHandoff(id), true);
  await say(me, { roomId, record: true, question: "RED", supersedes: 1 });
  const row = JSON.parse(database().prepare("SELECT data FROM room_rounds WHERE room=? AND number=1").get(roomId).data);
  assert.deepEqual([row.question, row.own, row.requests], ["(Replaced by #2.)", undefined, []]);
  const [first] = readRoom(me, roomId, "all");
  assert.deepEqual([first.question, first.own, first.requests[0].messageId], ["BLUE", "BLUE suits it", id]);
  assert.equal(beginHandoff(id), false);
  recordOutcome(id, { state: "done" });
  assert.deepEqual([readOutcome(id).state, readOutcome(id).reason], ["aborted", "round-replaced"]);
});

test("a follow-up that requires the current room is refused after a pause or a switch, except as a retry", async () => {
  const { sent, say } = fixture();
  const { round: { roomId: a } } = await say(me, { to: [friend.id], question: "A", follow: true });
  const next = { roomId: a, id: randomUUID(), question: "Next", following: true };
  await say(me, next);
  const { round: { roomId: b } } = await say(me, { to: [other.id], question: "B", follow: true });
  const before = sent.length;
  await assert.rejects(say(me, { roomId: a, question: "Late", following: true }), (e) => e.reason === "room-not-followed");
  await assert.rejects(say(friend, { roomId: a, question: "I only answered here", following: true }), (e) => e.reason === "room-not-followed");
  assert.equal((await say(me, next)).reused, true);
  assert.equal(sent.length, before);
  assert.deepEqual([readRoom(me, a, "all").length, readRoom(me, b, "all").length], [2, 1]);
});
