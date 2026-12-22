import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { promisify } from "node:util";

const home = mkdtempSync(join(tmpdir(), "cross-agent-room-names-"));
process.env.HOME = process.env.USERPROFILE = home;
assert.equal(realpathSync(homedir()), realpathSync(home));
const focusModule = new URL("../src/room-focus.ts", import.meta.url).href;
const roomsModule = new URL("../src/rooms.ts", import.meta.url).href;
const { currentRoom, enterRoom, followRoom, pauseRoom } = await import(focusModule);
const { ask, listRooms, readRoom, roomInfo } = await import(roomsModule);
const { channels, editChannels } = await import("../src/room-channels.ts");
const { database, outcomeKeepMs, sweep } = await import("../src/store.ts");
const member = (host) => ({ id: randomUUID(), host });
const find =
  (...members) =>
  (id) =>
    members.find((m) => m.id === id);
const noLookup = () => assert.fail("This room is already known or inaccessible");
const reason = (expected) => (error) => error.reason === expected;

after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

test("named rooms exist without rounds and only the caller enters", async () => {
  const [me, friend, stranger] = [member("codex"), member("claude-code"), member("agy")];
  const { roomId } = enterRoom(me, "  Cafe\u0301  ", [friend.id], find(friend));
  assert.match(roomId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(currentRoom(me), { roomId, paused: false });
  assert.equal(currentRoom(friend), undefined);
  assert.deepEqual(readRoom(friend, roomId), []);
  assert.deepEqual(roomInfo(friend, roomId), { roomId, name: "Café", number: 0, members: [me, friend] });
  assert.throws(() => readRoom(friend, roomId, 1), reason("room-not-found"));
  assert.equal(listRooms(friend)[0].topic, "Café");
  assert.equal(listRooms(friend)[0].question, "");
  assert.equal(database().prepare("SELECT count(*) AS n FROM messages").get().n, 0);
  assert.equal(database().prepare("SELECT count(*) AS n FROM room_rounds WHERE room=?").get(roomId).n, 0);

  assert.equal(enterRoom(friend, "Café", [], noLookup).roomId, roomId);
  assert.deepEqual(listRooms(stranger), []);
  assert.throws(() => followRoom(stranger, roomId), reason("room-not-found"));
  assert.throws(() => enterRoom(stranger, "Café", [], noLookup), reason("room-not-found"));
  assert.throws(() => enterRoom(me, "café", [], noLookup), reason("room-not-found"));

  const sent = [];
  const { round } = await ask(
    friend,
    { roomId, following: true, to: [], files: [], question: "First real question" },
    {
      inspect: () => undefined,
      resolve: noLookup,
      send: async (peer) => {
        sent.push(peer);
      },
    },
  );
  assert.equal(round.number, 1);
  assert.deepEqual(sent, [me]);
  assert.equal(listRooms(me)[0].name, "Café");
  assert.equal(listRooms(me)[0].question, "First real question");
});

test("failed re-entry leaves the private selection and public roster intact", () => {
  const [me, friend, other, stranger] = [member("codex"), member("claude-code"), member("agy"), member("codex")];
  const first = enterRoom(me, "Stage", [friend.id], find(friend));
  const unrelated = enterRoom(me, "Green Room", [other.id], find(other));
  const disjoint = enterRoom(stranger, "Stage", [other.id], find(other));
  assert.notEqual(disjoint.roomId, first.roomId);

  assert.throws(() => enterRoom(me, "Stage", [other.id], noLookup), reason("room-roster-mismatch"));
  assert.throws(() => enterRoom(me, "Stage", [friend.id, other.id], noLookup), reason("room-roster-mismatch"));
  assert.throws(() => enterRoom(me, "Stage\n", [], noLookup), reason("room-usage"));
  assert.throws(() => enterRoom(me, "Sketches", [friend.id.slice(0, 6)], () => friend), reason("room-usage"));
  assert.deepEqual(currentRoom(me), unrelated);
  assert.deepEqual(roomInfo(friend, first.roomId).members, [me, friend]);
  assert.deepEqual(
    listRooms(me)
      .map((r) => r.name)
      .sort(),
    ["Green Room", "Stage"],
  );
  assert.equal(enterRoom(me, "Stage", [friend.id, me.id], noLookup).roomId, first.roomId);
  pauseRoom(me);
  assert.equal(enterRoom(me, "Stage", [], noLookup).paused, false);
});

test("rooms and focus expire on their own seven-day deadlines", async () => {
  const [me, friend, other] = [member("codex"), member("claude-code"), member("agy")];
  const realNow = Date.now;
  const started = Date.now();
  try {
    Date.now = () => started;
    const active = enterRoom(me, "Long rehearsal", [friend.id], find(friend));
    enterRoom(friend, "Long rehearsal", [], noLookup);
    const empty = enterRoom(other, "Empty rehearsal", [friend.id], find(friend));
    editChannels(other, empty.roomId, { none: true });
    editChannels(friend, active.roomId, { none: true });
    Date.now = () => started + outcomeKeepMs - 1;
    await ask(
      me,
      { roomId: active.roomId, following: true, record: true, to: [], files: [], question: "Still here" },
      {
        resolve: noLookup,
        inspect: () => undefined,
        send: noLookup,
      },
    );
    Date.now = () => started + outcomeKeepMs + 1;
    assert.equal(currentRoom(friend), undefined);
    assert.equal(currentRoom(other), undefined);
    assert.throws(() => roomInfo(friend, empty.roomId), reason("room-not-found"));
    assert.equal(enterRoom(friend, "Long rehearsal", [], noLookup).roomId, active.roomId);
    const fresh = enterRoom(other, "Empty rehearsal", [friend.id], find(friend));
    assert.notEqual(fresh.roomId, empty.roomId);
    sweep();
    assert.equal(channels(friend, roomInfo(friend, active.roomId)).channels[0].enabled, false);
    assert.equal(database().prepare("SELECT count(*) AS n FROM room_channels WHERE room=?").get(empty.roomId).n, 0);
    assert.equal(channels(other, roomInfo(other, fresh.roomId)).revision, 0);
    Date.now = () => started + 2 * outcomeKeepMs + 2;
    sweep();
    assert.throws(() => readRoom(friend, active.roomId), reason("room-not-found"));
    assert.equal(database().prepare("SELECT count(*) AS n FROM room_channels WHERE room=?").get(active.roomId).n, 0);
    assert.equal(database().prepare("SELECT count(*) AS n FROM room_names WHERE room=?").get(empty.roomId).n, 0);
  } finally {
    Date.now = realNow;
  }
});

const exec = promisify(execFile);
const enterInProcess = async (run, i, name, me, peer, question = "") => {
  const script = `
    import { existsSync, realpathSync, writeFileSync } from "node:fs";
    import { homedir } from "node:os";
    import { setTimeout as delay } from "node:timers/promises";
    if (realpathSync(homedir()) !== realpathSync(process.cwd())) throw Error("test home is not isolated");
    const [focus, rooms, run, index, name, meJson, peerJson, question] = process.argv.slice(1);
    const [me, peer] = [JSON.parse(meJson), JSON.parse(peerJson)];
    const { enterRoom } = await import(focus);
    const { ask } = await import(rooms);
    writeFileSync(run + index, "");
    const until = Date.now() + 10000;
    while (!existsSync(run + (1 - Number(index)))) {
      if (Date.now() > until) throw Error("other process did not start");
      await delay(5);
    }
    try {
      const chosen = enterRoom(me, name, [peer.id], () => peer);
      if (!question) console.log(JSON.stringify(chosen));
      else {
        const { round } = await ask(me, { roomId: chosen.roomId, question, to: [], files: [], following: true, record: true }, {});
        console.log(JSON.stringify(round.number));
      }
    } catch (e) { if (!e.reason) throw e; console.log(JSON.stringify({ reason: e.reason })); }
  `;
  const { stdout } = await exec(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      script,
      focusModule,
      roomsModule,
      run,
      String(i),
      name,
      JSON.stringify(me),
      JSON.stringify(peer),
      question,
    ],
    { cwd: home, windowsHide: true, timeout: 20000 },
  );
  return JSON.parse(stdout);
};

test("processes starting the same named group converge on one room", async () => {
  const [me, friend] = [member("codex"), member("claude-code")];
  const [first, second] = await Promise.all([
    enterInProcess("same", 0, "Wireframes", me, friend),
    enterInProcess("same", 1, "Wireframes", friend, me),
  ]);
  assert.ok(first.roomId);
  assert.deepEqual(first, second);
  assert.deepEqual(currentRoom(me), first);
  assert.deepEqual(currentRoom(friend), first);
  assert.deepEqual(readRoom(friend, first.roomId), []);
});

test("two processes can write the first real rounds of an empty room", async () => {
  const [me, friend] = [member("codex"), member("claude-code")];
  const { roomId } = enterRoom(me, "First lines", [friend.id], find(friend));
  const numbers = await Promise.all([
    enterInProcess("lines", 0, "First lines", me, friend, "Left"),
    enterInProcess("lines", 1, "First lines", friend, me, "Right"),
  ]);
  assert.deepEqual(numbers.sort(), [1, 2]);
  assert.deepEqual(
    readRoom(me, roomId, "all")
      .map((r) => r.question)
      .sort(),
    ["Left", "Right"],
  );
});

test("processes cannot give a shared member two rooms under one name", async () => {
  const [me, friend, other] = [member("codex"), member("claude-code"), member("agy")];
  const results = await Promise.all([
    enterInProcess("overlap", 0, "Lighting", me, other),
    enterInProcess("overlap", 1, "Lighting", friend, other),
  ]);
  const chosen = results.find((r) => r.roomId);
  assert.ok(chosen);
  assert.equal(results.filter((r) => r.reason === "room-name-conflict").length, 1);
  assert.equal(currentRoom(other), undefined);
  assert.deepEqual(enterRoom(other, "Lighting", [], noLookup), chosen);
  assert.equal(listRooms(other).length, 1);
});

test("a version-three ledger keeps its unnamed room and selection when named rooms become available", async () => {
  const oldHome = mkdtempSync(join(home, "v3-"));
  const root = join(oldHome, ".cross-agent");
  mkdirSync(root);
  const old = new DatabaseSync(join(root, "ledger.sqlite"));
  old.exec(`CREATE TABLE room_rounds (id TEXT PRIMARY KEY, room TEXT NOT NULL, number INTEGER NOT NULL,
    created INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(room,number));
    CREATE TABLE room_focus (host TEXT NOT NULL, session TEXT NOT NULL, room TEXT NOT NULL, paused INTEGER NOT NULL,
      expires INTEGER NOT NULL, PRIMARY KEY(host,session));
    PRAGMA user_version=3;`);
  const [me, friend, roomId] = [member("codex"), member("claude-code"), randomUUID()];
  old.prepare("INSERT INTO room_rounds VALUES (?,?,?,?,?)").run(
    randomUUID(),
    roomId,
    1,
    Date.now(),
    JSON.stringify({
      members: [me, friend],
      from: me.id,
      question: "Original wording",
      requests: [],
      fingerprint: "legacy",
    }),
  );
  old.prepare("INSERT INTO room_focus VALUES (?,?,?,1,?)").run(me.host, me.id, roomId, Date.now() + outcomeKeepMs);
  old.close();
  const script = `
    import { homedir } from "node:os";
    import { realpathSync } from "node:fs";
    if (realpathSync(homedir()) !== realpathSync(process.cwd())) throw Error("test home is not isolated");
    const [focus, rooms, meJson, friendJson] = process.argv.slice(1);
    const [me, friend] = [JSON.parse(meJson), JSON.parse(friendJson)];
    const { enterRoom, currentRoom } = await import(focus);
    const { listRooms } = await import(rooms);
    const previous = currentRoom(me);
    const created = enterRoom(me, "New studio", [friend.id], () => friend);
    console.log(JSON.stringify({ previous, created, rooms: listRooms(friend) }));
  `;
  const { stdout } = await exec(
    process.execPath,
    ["--input-type=module", "-e", script, focusModule, roomsModule, JSON.stringify(me), JSON.stringify(friend)],
    { cwd: oldHome, windowsHide: true, timeout: 20000, env: { ...process.env, HOME: oldHome, USERPROFILE: oldHome } },
  );
  const result = JSON.parse(stdout);
  assert.deepEqual(result.previous, { roomId, paused: true });
  const rooms = new Map(result.rooms.map((r) => [r.roomId, r]));
  assert.equal(rooms.get(roomId).question, "Original wording");
  assert.equal(rooms.get(result.created.roomId).name, "New studio");
});
