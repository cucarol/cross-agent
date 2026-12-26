import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ca-round-"));
process.env.HOME = process.env.USERPROFILE = home;
assert.equal(realpathSync(homedir()), realpathSync(home));
const { database, recordOutcome, readOutcome } = await import("../src/store.ts");
const { ask, listRooms, markRead, readRoom, replaceAcrossRooms, reportWork } = await import("../src/rooms.ts");
const { editChannels } = await import("../src/room-channels.ts");
const { enterRoom, currentRoom } = await import("../src/room-focus.ts");
const { roomStatus } = await import("../src/room-status.ts");
after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

function group() {
  const [me, b, c, d] = ["codex", "claude-code", "agy", "codex"].map(host => ({ host, id: randomUUID() }));
  const sent = [];
  const io = {
    resolve: id => [me, b, c, d].find(p => p.id === id),
    inspect: readOutcome,
    send: async (peer, id, text) => {
      recordOutcome(id, { state: "delivered" });
      sent.push({ peer, id, text });
    },
  };
  const { roomId } = enterRoom(me, "Team", [b.id, c.id, d.id], io.resolve);
  const say = (question, options = {}, who = me) => ask(who, { roomId, question, files: [], to: [], ...options }, io);
  return { me, b, c, d, roomId, sent, io, say };
}

test("a speaker is not a private audience; a one-round audience changes no saved choice", async () => {
  const { me, b, c, d, roomId, sent, say } = group();
  const focus = currentRoom(me);
  const channels = editChannels(me, roomId, { off: [d.id] });
  const publicRound = await say("Public", { to: [b.id] });
  assert.equal(publicRound.round.requests.length, 1);
  assert.equal(readRoom(c, roomId, 1)[0].question, "Public");
  const before = roomStatus(c, roomId, readOutcome);
  const id = randomUUID();
  const options = { only: [b.id], own: "PRIVATE view", following: true, id };
  const { round } = await say("PRIVATE question", options);
  assert.deepEqual(round.audience, [me, b]);
  assert.deepEqual(round.requests.map(r => r.to), [b.id]);
  assert.equal((await say("PRIVATE question", options)).reused, true);
  await assert.rejects(say("PRIVATE question", { ...options, only: [c.id] }), /different request/);
  assert.equal(sent.length, 2);
  assert.equal(readRoom(b, roomId, 2)[0].question, "PRIVATE question");
  recordOutcome(round.requests[0].messageId, { state: "done", answer: "PRIVATE reply" });
  reportWork(b, round, "completed", "PRIVATE result");
  await say("PRIVATE brief", { only: [b.id], record: true });
  assert.deepEqual(roomStatus(c, roomId, readOutcome), before);
  assert.equal(listRooms(c)[0].question, "Public");
  assert.throws(() => readRoom(c, roomId, 2), e => e.reason === "room-not-found");
  assert.deepEqual(currentRoom(me), focus);
  assert.deepEqual(editChannels(me, roomId, {}), channels);
  await assert.rejects(say("Share that view", { opinions: 2 }), e => e.reason === "room-audience");
  const next = await say("Back together", { following: true });
  assert.deepEqual(next.round.audience, [me, b, c]);
  assert.deepEqual(sent.slice(2).map(s => s.peer.id), [b.id, c.id]);
  for (const s of sent.slice(2)) assert.doesNotMatch(s.text, /PRIVATE/);
  await say("Continue in private", { only: [b.id] });
  assert.match(sent.at(-1).text, /PRIVATE brief/);
});

test("a smaller round cannot silently broaden, undo a switch or be corrected for a different audience", async () => {
  const { me, b, c, d, sent, roomId, say } = group();
  editChannels(me, roomId, { off: [d.id] });
  for (const only of [[], [me.id], [b.id.slice(0, 8)], [d.id], [b.id, randomUUID()]]) {
    await assert.rejects(say("Stay local", { only }), e => ["room-usage", "room-channel-off"].includes(e.reason));
  }
  await assert.rejects(say("No", { only: [b.id], to: [c.id] }), e => e.reason === "room-channel-off");
  assert.equal(sent.length, 0);
  const q = await say("B and C only, B answers", { only: [c.id, b.id], to: [b.id] });
  assert.deepEqual(q.round.audience, [me, b, c]);
  assert.equal(q.round.requests.length, 1);
  const small = await say("B only", { only: [b.id] });
  await assert.rejects(say("Redirect", { supersedes: small.round.number, only: [c.id] }), e => e.reason === "room-audience");
  await assert.rejects(say("Narrow", { supersedes: 1, only: [b.id] }), e => e.reason === "room-audience");
  const fixed = await say("Correction", { supersedes: small.round.number });
  assert.deepEqual(fixed.round.audience, [me, b]);
  assert.equal(readRoom(c, roomId, "all").length, 1);
  assert.equal(sent.length, 3);
  const anonymous = await say("One-off", { roomId: undefined, to: [b.id, c.id] });
  await assert.rejects(say("No fallback", { roomId: anonymous.round.roomId, only: [b.id] }), e => e.reason === "room-unnamed");
  assert.equal(sent.length, 5);
});

test("a wider question warns only the earlier audience of a narrower correction, without quoting it", async () => {
  const { me, b, c, d, roomId, say, sent } = group();
  await say("PRIVATE X", { only: [b.id, c.id] });
  await say("PRIVATE Y", { supersedes: 1, record: true });
  const latest = p => sent.findLast(s => s.peer.id === p.id).text;
  await say("Start");
  for (const p of [b, c]) {
    assert.match(latest(p), /replaced #1 by #2/);
    assert.match(latest(p), /smaller audience|different audience/);
    assert.doesNotMatch(latest(p), /PRIVATE/);
  }
  assert.doesNotMatch(latest(d), /PRIVATE|#1|#2/);
  await say("Follow-up");
  assert.doesNotMatch(latest(b), /replaced #1 by #2|PRIVATE/);
  await say("Small again", { only: [b.id, c.id] });
  assert.match(latest(b), /PRIVATE Y/);
  assert.doesNotMatch(latest(b), /PRIVATE X/);
  assert.deepEqual(roomStatus(c, roomId, readOutcome).updates[0].audience, [me.id, b.id, c.id]);
});

test("channel changes during a one-off abort it even if the channel is reopened", async () => {
  const { me, b, roomId, say, io, sent } = group();
  await say("Start");
  io.inspect = id => {
    editChannels(me, roomId, { off: [b.id] });
    editChannels(me, roomId, { on: [b.id] });
    return readOutcome(id);
  };
  await assert.rejects(say("Do not send", { only: [b.id] }), e => e.reason === "room-channels-changed");
  assert.equal(sent.length, 3);
  assert.equal(readRoom(b, roomId, "all").length, 1);
});

const { catchup } = await import("../src/room-catchup.ts");

function readChanges(who, roomId, inspect = readOutcome) {
  const { summary, lines } = catchup(who, roomId, inspect);
  markRead(who, roomId, lines);
  return summary;
}

test("catching up collects late answers and changed reports without consuming the original", async () => {
  const { me, b, c, d, roomId, say, sent } = group();
  const { round: first } = await say("First", { to: [c.id], own: "View" });
  const msg = first.requests[0].messageId;
  recordOutcome(msg, { state: "done" });
  await say("Latest", { record: true });
  reportWork(c, first, "verifying", "test");
  const before = catchup(b, roomId, readOutcome).summary;
  assert.deepEqual(before, readChanges(b, roomId));
  assert.deepEqual(before.changes.map(e => e.kind).sort(), ["note", "question", "report", "view"]);
  assert.equal(before.pending.length, 1);
  assert.equal(before.pending[0].who, c.id);
  assert.equal(before.pending[0].receipt.handling, "unacknowledged");
  assert.equal(before.pending[0].work, "verifying");
  assert.deepEqual(readChanges(b, roomId).changes, []);
  recordOutcome(msg, { state: "done", answer: "First returned late" });
  reportWork(c, first, "completed", "proof");
  const late = readChanges(b, roomId);
  assert.deepEqual(late.changes.map(e => e.text).sort(), ["First returned late", "proof"]);
  assert.deepEqual(late.pending, []);
  assert.deepEqual(readChanges(b, roomId, () => assert.fail("Already caught up")).changes, []);
  assert.equal(readChanges(d, roomId).changes.length, 5);
  assert.equal(readChanges(me, roomId).changes.length, 2);
  await say("Next", { to: [b.id] });
  assert.match(sent.at(-1).text, /First returned late/);
  assert.match(sent.at(-1).text, /Latest/);
});

test("unrelated work survives replacements; no superseded or out-of-audience words enter catchup", async () => {
  const { me, b, c, d, roomId, say } = group();
  const { round: old } = await say("OBSOLETE", { to: [c.id] });
  reportWork(c, old, "blocked", "OBSOLETE result");
  await say("Still waiting", { to: [d.id] });
  await say("Correct", { supersedes: 1, record: true });
  recordOutcome(old.requests[0].messageId, { state: "done", answer: "OBSOLETE answer" });
  const { round: small } = await say("PRIVATE", { only: [b.id] });
  reportWork(b, small, "working", "PRIVATE");
  const toC = readChanges(c, roomId);
  assert.doesNotMatch(JSON.stringify(toC), /OBSOLETE|PRIVATE/);
  assert.deepEqual(toC.changes[0].replaces, [1]);
  assert.equal(toC.changes[0].kind, "correction");
  assert.deepEqual(toC.pending.map(p => p.who), [d.id]);
  const toB = readChanges(b, roomId);
  assert.deepEqual(toB.changes.find(e => e.text === "PRIVATE").audience, [me.id, b.id]);
  const { round: other } = await say("Different group", { roomId: undefined, to: [b.id, c.id, d.id] });
  await replaceAcrossRooms(me, small, other);
  const moved = readChanges(b, roomId);
  assert.deepEqual(moved.changes.map(e => e.kind), ["moved"]);
  assert.deepEqual(moved.changes[0].movedTo, { roomId: other.roomId, number: 1 });
  assert.doesNotMatch(JSON.stringify(moved), /Different group|PRIVATE/);
  assert.deepEqual(readChanges(c, roomId).changes, []);
});

test("a replacement during receipt checks invalidates the earlier question before catchup prints", async () => {
  const { me, b, c, d, roomId, say } = group();
  const { round: old } = await say("OBSOLETE", { to: [b.id] });
  const { round: other } = await say("Elsewhere", { roomId: undefined, to: [b.id, c.id, d.id] });
  let result;
  const seen = readChanges(c, roomId, id => {
    result = replaceAcrossRooms(me, old, other);
    return { state: "done", answer: "OBSOLETE answer" };
  });
  await result;
  assert.equal(seen.changes[0].kind, "moved");
  assert.deepEqual(seen.pending, []);
  assert.doesNotMatch(JSON.stringify(seen), /OBSOLETE/);
});

test("status and catchup both reflect a linked replacement made during inspection", async () => {
  const { me, b, c, d, roomId, say } = group();
  const { round: old } = await say("Stale words");
  const { round: next } = await say("Next", { roomId: undefined, to: [b.id, c.id, d.id] });
  let replacing;
  const status = roomStatus(b, roomId, () => {
    replacing ??= replaceAcrossRooms(me, old, next);
    return { state: "queued" };
  });
  await replacing;
  assert.doesNotMatch(JSON.stringify(status), /Stale words|queued/);
  assert.equal(status.replaced[0].by.roomId, next.roomId);
});

test("recovering after answering many questions prioritizes my open request and a peer's late answer", async () => {
  const { b, c, roomId, say } = group();
  const first = await say("One for me", { to: [b.id] });
  let late;
  for (let i = 0; i < 15; i++) {
    const { round } = await say("Handled " + i, { to: [b.id, c.id] });
    recordOutcome(round.requests[0].messageId, { state: "done", answer: "My reply" });
    if (i === 1) late = round.requests[1].messageId;
  }
  recordOutcome(late, { state: "done", answer: "Late reply" });
  const page = readChanges(b, roomId);
  assert.ok(page.changes.some(e => e.text === "Late reply"));
  assert.doesNotMatch(JSON.stringify(page), /Handled|My reply/);
  assert.equal(page.pending[0].mine, true);
  assert.equal(page.pending[0].at, new Date(first.round.created).toISOString());
  assert.equal(page.pending[0].number, 1);
  assert.equal(page.morePending, 3);
});

test("full reads suppress previews, previews are bounded, and overflow stays for later", async () => {
  const { b, roomId, say } = group();
  const { round: first } = await say("Already read", { record: true });
  markRead(b, roomId, [first.id]);
  for (let i = 0; i < 40; i++) await say("🙂".repeat(800) + i, { record: true });
  const one = readChanges(b, roomId);
  assert.ok(one.remaining > 0 && one.changes.length > 0);
  assert.ok(one.changes.every(e => e.clipped && e.text.length <= 240 && e.text.isWellFormed()));
  const numbers = one.changes.map(e => e.number);
  for (let i = 0; i < 40; i++) {
    const next = readChanges(b, roomId);
    numbers.push(...next.changes.map(e => e.number));
    if (!next.remaining) break;
  }
  assert.deepEqual(numbers.sort((a,b) => a-b), Array.from({ length: 40 }, (_,i) => i + 2));
  assert.deepEqual(readChanges(b, roomId).changes, []);
});
