import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
const home = mkdtempSync(join(tmpdir(), "mesh-rooms-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(realpathSync(homedir()), realpathSync(home));
const { editChannels } = await import("../src/room-channels.ts");
const { onHost } = await import("../src/mesh-host.ts");
const { enterRoom, followRoom, currentRoom, pauseRoom } = await import("../src/room-focus.ts");
const { ask, listRooms, readRoom } = await import("../src/rooms.ts");
const { database, recordOutcome, readOutcome } = await import("../src/store.ts");
after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const one = (host) => ({ host, id: randomUUID() });
  const me = one("claude-code"),
    a = one("codex"),
    b = one("agy"),
    other = one("claude-code");
  const messages = [];
  const find = (id) => [me, a, b, other].find((m) => m.id === id);
  const io = {
    resolve: find,
    inspect: readOutcome,
    send: async (peer, id, text) => {
      messages.push({ peer, id, text });
      recordOutcome(id, { state: peer.host === "codex" ? "queued" : "delivered" });
    },
  };
  const call = (action, lease, args = {}, member = me) =>
    onHost(member, action, { host: me.host, session: me.id, lease, ...args }, io);
  const create = (name, peers, member = me) =>
    enterRoom(
      member,
      name,
      peers.map((m) => m.id),
      find,
    ).roomId;
  const send = (text, lease, fields) => call("say", lease, { room: currentRoom(me)?.roomId, text, ...fields });
  return { me, a, b, other, messages, call, create, send, io };
}

test("only this window can choose its group. A sole invitation works without a name", async () => {
  const { me, a, b, other, call, create, send, messages } = fixture();
  const no = await call("enter", 1);
  assert.ok(!no.room);
  const id = create("Design", [me, b], a);
  assert.equal(currentRoom(me), undefined);
  const on = await call("enter", 2);
  assert.equal(on.room, id);
  assert.deepEqual(
    on.channels.map((c) => c.id),
    [a.id, b.id],
  );
  assert.equal(currentRoom(me).roomId, id);
  for (const member of [a, b, other])
    await assert.rejects(call("say", 2, { text: "x" }, member), (e) => e.reason === "wrong-host");
  const res = await send("  原话\n  第二行  ", 2);
  assert.ok(res.sent);
  assert.ok(messages.every((m) => m.text.includes("Mesh · Design")));
  assert.match(res.notice, /1 queued/);
  assert.deepEqual(
    messages.map((s) => s.peer.id),
    [a.id, b.id],
  );
  assert.ok(messages.every((s) => s.text.endsWith("  原话\n  第二行  ")));
  assert.equal(readRoom(a, id)[0].question, "  原话\n  第二行  ");
});

test("more than one group requires a choice even with a recent or current room", async () => {
  const { me, a, b, other, create, call, send, messages } = fixture();
  const x = create("设计", [a]),
    y = create("Studio", [b]);
  create("Only them", [a], other);
  assert.equal(currentRoom(me).roomId, y);
  for (const [n, name] of [
    [1, undefined],
    [2, "design"],
    [3, "Only them"],
  ]) {
    const r = await call("enter", n, { name });
    assert.ok(!r.room);
    assert.deepEqual(r.choices.map((c) => c.name).sort(), ["Studio", "设计"]);
    assert.ok(!r.notice.includes("Only them") && !r.notice.includes(a.id) && !r.notice.includes(b.id));
    assert.equal((await send("must stay here", n)).sent, false);
  }
  assert.equal((await call("enter", 4, { name: "设计" })).room, x);
  assert.equal((await send("one", 4)).name, "设计");
  assert.equal((await call("enter", 5, { choice: y })).room, y);
  assert.equal((await send("two", 5)).name, "Studio");
  assert.deepEqual(
    messages.map((s) => s.peer.id),
    [a.id, b.id],
  );
});

test("explicit changes follow the selected group. Invitations, interruptions, and words do not switch it", async () => {
  const { me, a, b, other, call, create, send, messages } = fixture();
  const first = create("First", [a]);
  await call("enter", 101);
  create("Invited", [me], other);
  assert.equal((await send("I like this one.", 101)).room, first);
  assert.equal((await send("I like this one.", 101)).room, first);
  const second = create("Second", [b]);
  assert.equal((await send("now B", 101)).room, second);
  followRoom(me, first);
  assert.equal((await send("now A", 101)).room, first);
  assert.deepEqual(
    messages.map((m) => m.peer.id),
    [a.id, a.id, b.id, a.id],
  );
  pauseRoom(me);
  followRoom(me, second);
  assert.equal((await send("private", 101)).sent, false);
  assert.equal(messages.length, 4);
});

test("a delayed enter, leave, old window send, and leave then rejoin cannot resurrect the old stay", async () => {
  const { me, a, call, create, send, messages } = fixture();
  const group = create("Design", [a]);
  await call("enter", 1);
  await call("leave", 3);
  await assert.rejects(call("enter", 2), (e) => e.reason === "mesh-stale");
  assert.equal((await send("private", 1)).sent, false);
  await call("enter", 4);
  await assert.rejects(call("leave", 3), (e) => e.reason === "mesh-stale");
  assert.equal((await send("old conversation", 1)).sent, false);
  assert.equal((await send("fresh", 4)).sent, true);
  await call("leave", 5);
  assert.equal(readRoom(me, group).length, 1);
  assert.equal(messages.length, 1);
});

test("after a group change, a pending send to the previous group cannot commit", async () => {
  const { me, a, b, call, create, send, messages, io } = fixture();
  const first = create("One", [a]);
  const second = create("Two", [b]);
  await call("enter", 1, { name: "One" });
  await send("first", 1);
  followRoom(me, second);
  const pending = { roomId: first, following: true, meshLease: 1, question: "crossing", files: [], to: [] };
  await assert.rejects(ask(me, pending, io), (e) => e.reason === "room-not-followed");
  assert.equal(messages.length, 1);
  assert.equal(readRoom(me, first).length, 1);
  assert.equal(readRoom(me, second).length, 0);
});

test("leaving and returning to the same group invalidates a send already being prepared", async () => {
  const { me, a, call, create, send, messages, io } = fixture();
  const roomId = create("One", [a]);
  await call("enter", 1);
  await send("first", 1);
  const pending = { roomId, following: true, meshLease: 1, question: "old stay", files: [], to: [] };
  await call("leave", 2);
  await call("enter", 3);
  await assert.rejects(ask(me, pending, io), (e) => e.reason === "mesh-left");
  assert.equal(messages.length, 1);
  assert.equal((await send("new stay", 3)).sent, true);
});

test("the displayed group must match the one accepting the words", async () => {
  const { me, a, b, call, create, send, messages } = fixture();
  const one = create("One", [a]);
  await call("enter", 1);
  const two = create("Two", [b]);
  const r = await send("before the display updated", 1, { room: one });
  assert.equal(r.sent, false);
  assert.equal(r.name, "Two");
  assert.equal(r.room, two);
  assert.equal(messages.length, 0);
  assert.equal((await send("after", 1)).sent, true);
  assert.equal(messages[0].peer.id, b.id);
});

test("an empty window stays local until the user chooses who to bring in", async () => {
  const { me, a, b, call, create, send, messages } = fixture();
  assert.equal((await call("enter", 1, { name: "typo" })).empty, undefined);
  assert.deepEqual(await call("enter", 2), { empty: true });
  assert.deepEqual(await call("show", 2), { empty: true });
  assert.equal((await send("no group", 2)).sent, false);
  create("Unasked", [me], a);
  assert.deepEqual(await call("show", 2), { empty: true });
  const id = create("Chosen", [b]);
  assert.equal((await call("show", 2)).room, id);
  assert.equal((await send("hello", 2)).sent, true);
  assert.deepEqual(
    messages.map((m) => m.peer.id),
    [b.id],
  );
});

test("one-off conversations do not enroll anyone in Mesh or become a fallback", async () => {
  const { me, a, b, call, create, send, io, messages } = fixture();
  const ordinary = await ask(me, { to: [a.id], files: [], follow: true, question: "An ordinary question" }, io);
  assert.equal(currentRoom(me).roomId, ordinary.round.roomId);
  assert.deepEqual(await call("enter", 1), { empty: true });
  assert.deepEqual(await call("show", 1), { empty: true });
  const id = create("Review", [b]);
  assert.equal((await call("enter", 2)).room, id);
  followRoom(me, ordinary.round.roomId);
  assert.equal((await send("must stay here", 2)).off, true);
  assert.deepEqual(
    messages.map((m) => m.peer.id),
    [a.id],
  );
});

test("a burst of direct messages carries each line once, even if the recipient is busy", async () => {
  const { me, a, create, call, send, messages, io } = fixture();
  const group = create("Studio", [a]);
  await call("enter", 1);
  let lookups = 0;
  io.inspect = (id) => {
    lookups++;
    return readOutcome(id);
  };
  const texts = ["Try the window.", "Hold on.", "Keep the first take."];
  for (const t of texts) await send(t, 1);
  assert.equal(messages.length, texts.length);
  for (const t of texts) assert.equal(messages.filter((m) => m.text.includes(t)).length, 1);
  assert.equal(lookups, 3);
  assert.equal(readOutcome(messages[0].id).state, "queued");
  await ask(me, { roomId: group, record: true, files: [], to: [], question: "Use the second take.", supersedes: 3 }, io);
  await send("Does this help?", 1);
  assert.match(messages[3].text, /replaced #3 by #4[\s\S]+Use the second take\./);
  assert.doesNotMatch(messages[3].text, /first take/);
});

test("closing one channel preserves the Mesh and its group-specific selection across leave and switches", async () => {
  const { me, a, b, call, create, send, io, messages } = fixture();
  const first = create("First", [a, b]),
    second = create("Second", [a, b]);
  await call("enter", 1, { name: "First" });
  const change = { room: first, revision: 0, peer: b.id, enabled: false };
  const state = await call("channel", 1, change);
  assert.deepEqual(
    state.channels.map((c) => c.enabled),
    [true, false],
  );
  assert.equal(state.revision, 1);
  assert.equal((await send("stale", 1, { revision: 0 })).sent, false);
  assert.equal((await send("only A", 1, { revision: 1 })).sent, true);
  await call("leave", 2);
  assert.equal((await call("channel", 1, { ...change, revision: 1, enabled: true })).off, true);
  assert.ok((await call("enter", 3, { name: "Second" })).channels.every((c) => c.enabled));
  await send("both", 3);
  const again = await call("enter", 4, { choice: first });
  assert.deepEqual(again.channels, state.channels);
  assert.equal(again.revision, 1);
  assert.equal((await send("return to A", 4, { revision: 1 })).sent, true);
  assert.equal((await call("show", 4)).room, first);
  assert.deepEqual(
    messages.map((m) => m.peer.id),
    [a.id, a.id, b.id, a.id],
  );
  assert.equal(readRoom(b, first, "all").length, 0);
  assert.equal(readRoom(b, second, "all").length, 1);
  const back = await call("channel", 4, { room: first, revision: 1, peer: b.id, enabled: true });
  assert.equal(back.revision, 2);
  await assert.rejects(call("channel", 4, change), (e) => e.reason === "room-channels-changed");
  await assert.rejects(
    ask(
      me,
      { roomId: first, following: true, meshLease: 4, channelRevision: 0, files: [], to: [], question: "outdated" },
      io,
    ),
    (e) => e.reason === "room-channels-changed",
  );
  assert.equal(messages.length, 4);
});

test("a closed peer receives no automatic quotes, indirect quotes, private answers, previews or older-client data", async () => {
  const { me, a, b, call, create, send, io, messages } = fixture();
  const roomId = create("Team", [a, b]);
  await call("enter", 1);
  await send("Public start", 1);
  const edit = await call("channel", 1, { room: roomId, revision: 0, peer: b.id, enabled: false });
  const restricted = await send("SECRET question", 1, { revision: edit.revision });
  assert.equal(restricted.round, 2);
  const id = messages.at(-1).id;
  recordOutcome(id, { state: "done", answer: "SECRET late reply" });
  const post = (by, question, fields = {}) => ask(by, { roomId, files: [], to: [], question, ...fields }, io);
  await post(me, "SECRET note", { record: true, own: "SECRET point" });
  assert.equal(listRooms(b).find((g) => g.roomId === roomId).at, new Date(readRoom(b, roomId, 1)[0].created).toISOString());
  assert.equal(listRooms(b).find((g) => g.roomId === roomId).question, "Public start");
  assert.equal(listRooms(b).find((g) => g.roomId === roomId).number, 1);
  assert.throws(
    () => readRoom(b, roomId, 2),
    (e) => e.reason === "room-not-found",
  );
  await assert.rejects(post(b, "unauthorized", { opinions: 2 }), (e) => e.reason === "round-not-found");
  await assert.rejects(post(b, "unauthorized", { supersedes: 2 }), (e) => e.reason === "round-not-found");
  await assert.rejects(post(me, "not a way around", { to: [b.id] }), (e) => e.reason === "room-channel-off");
  await assert.rejects(post(me, "correction cannot reach all", { supersedes: 1 }), (e) => e.reason === "room-channel-off");
  const count = messages.length;
  await assert.rejects(post(a, "Both of you, discuss the smaller round", { opinions: 2 }), e => e.reason === "room-audience");
  assert.equal(messages.length, count);
  await post(a, "Can the two of you answer?");
  assert.deepEqual(
    messages.slice(-2).map((m) => m.peer.id),
    [me.id, b.id],
  );
  for (const msg of messages.slice(-2)) assert.doesNotMatch(msg.text, /SECRET/);
  await call("channel", 1, { room: roomId, revision: 1, peer: b.id, enabled: true });
  await post(me, "SECRET revision", { supersedes: 2 });
  assert.equal(messages.at(-1).peer.id, a.id);
  await post(me, "Welcome back");
  await post(b, "Now everyone?");
  const visible = readRoom(b, roomId, "all");
  assert.deepEqual(
    visible.map((r) => r.number),
    [1, 4, 6, 7],
  );
  assert.doesNotMatch(JSON.stringify(visible), /SECRET/);
  assert.ok(messages.filter((m) => m.peer.id === b.id).every((m) => !m.text.includes("SECRET")));
  assert.deepEqual(
    readRoom(a, roomId, "all").map((r) => r.number),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.ok(messages.some((m) => m.peer.id === a.id && m.text.includes("SECRET note")));
  // Old clients look for membership in the round itself and know nothing about channels.
  const old = database().prepare(`SELECT count(*) AS n FROM room_rounds WHERE room=? AND EXISTS (
   SELECT 1 FROM json_each(data,'$.members') WHERE value ->> '$.id'=? AND value ->> '$.host'=?)`);
  for (const member of [me, a, b]) assert.equal(old.get(roomId, member.id, member.host).n, 0);
});

test("all channels off keeps the group selected. Only this session changes and others can speak", async () => {
  const { me, a, b, call, create, send, io, messages } = fixture();
  const id = create("Group", [a, b]);
  await call("enter", 1);
  const closed = editChannels(me, id, { none: true });
  assert.equal((await send("local only", 1, { revision: closed.revision })).sent, false);
  assert.equal(readRoom(me, id).length, 0);
  assert.equal((await call("show", 1)).room, id);
  await ask(b, { roomId: id, files: [], to: [], question: "Can you hear me?" }, io);
  assert.deepEqual(
    messages.map((m) => m.peer.id),
    [me.id, a.id],
  );
  const only = editChannels(me, id, { only: [b.id] });
  assert.equal(only.revision, 2);
  assert.throws(
    () => editChannels(me, id, { only: [me.id] }),
    (e) => e.reason === "room-usage",
  );
  assert.throws(
    () => editChannels(me, id, { only: [a.id, b.id.slice(0, 12)] }),
    (e) => e.reason === "room-usage",
  );
  assert.throws(
    () => editChannels(me, id, { on: [a.id], all: true }),
    (e) => e.reason === "room-usage",
  );
  await send("Just B", 1, { revision: 2 });
  assert.equal(messages.at(-1).peer.id, b.id);
  assert.equal(messages.length, 3);
});

test("a concurrent recipient edit during planning aborts the whole round, even if they turn it back on", async () => {
  const { me, a, b, create, messages, io } = fixture();
  const roomId = create("Studio", [a, b]);
  const send = (question) => ask(me, { roomId, following: true, files: [], to: [], question }, io);
  await send("Before");
  let changed = false;
  io.inspect = (id) => {
    if (!changed) {
      changed = true;
      editChannels(me, roomId, { off: [b.id] });
      editChannels(me, roomId, { on: [b.id] });
    }
    return readOutcome(id);
  };
  await assert.rejects(send("Between two changes"), (e) => e.reason === "room-channels-changed");
  assert.equal(changed, true);
  assert.equal(messages.length, 2);
  assert.equal(readRoom(b, roomId).length, 1);
  await send("After");
  assert.equal(messages.length, 4);
  assert.deepEqual(
    readRoom(b, roomId).map((r) => r.question),
    ["Before", "After"],
  );
  assert.ok(messages.every((m) => !m.text.includes("Between two changes")));
});

test("only the expanded controls resolve ambiguous session titles. Names stay out of group records and prompts", async () => {
  const { me, a, b, call, create, send, io, messages } = fixture();
  b.host = a.host;
  const room = create("Development", [a, b]);
  let lookups = 0;
  io.resolve = (id) => {
    lookups++;
    if (id === a.id) return { ...a, name: "Sessions\nReview" };
    throw new Error("the other session is offline");
  };
  const open = await call("enter", 1);
  assert.ok(!open.names);
  await call("show", 1);
  await send("Ready?", 1);
  assert.equal(lookups, 0);
  const details = await call("show", 1, { details: true, room });
  assert.deepEqual(details.names, { [a.id]: "Sessions Review" });
  assert.equal(lookups, 2);
  assert.doesNotMatch(JSON.stringify([messages, readRoom(me, room), listRooms(b)]), /Sessions Review/);
});
