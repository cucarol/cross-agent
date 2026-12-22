import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const home = mkdtempSync(join(tmpdir(), "cross-agent-focus-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(realpathSync(homedir()), realpathSync(home));

const modules = ["store", "rooms", "room-focus"].map((name) => new URL(`../src/${name}.ts`, import.meta.url).href);
const { change, database, readOutcome, recordOutcome, sweep } = await import(modules[0]);
const { ask, listRooms, readRoom } = await import(modules[1]);
const { currentRoom, followRoom, pauseRoom, requireFollowing } = await import(modules[2]);
after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

const day = 24 * 3600 * 1000;
const member = (host) => ({ id: randomUUID(), host });
const refused = (reason) => (e) => e.reason === reason;
const notFollowed = refused("room-not-followed");

const io = {
  resolve: () => assert.fail("no lookup needed"),
  inspect: readOutcome,
  send: async (_peer, id) => void recordOutcome(id, { state: "delivered" }),
};
const say = async (from, input) => (await ask(from, { files: [], to: [], ...input }, io)).round;
const start = async (from, peer, question = "Hello?") =>
  (await ask(from, { files: [], to: [peer.id], question }, { ...io, resolve: () => peer })).round.roomId;

const count = (roomId) => database().prepare("SELECT count(*) AS n FROM room_rounds WHERE room=?").get(roomId).n;

// What an opted-in follow-up does: check the choice and add the round in one transaction.
function followUp(me, roomId) {
  change((db) => {
    requireFollowing(me, roomId);
    insertRound(db, roomId, [me]);
  });
}
function insertRound(db, roomId, members) {
  const number = Number(db.prepare("SELECT max(number) AS n FROM room_rounds WHERE room=?").get(roomId).n ?? 0) + 1;
  db.prepare("INSERT INTO room_rounds VALUES (?,?,?,?,?)").run(randomUUID(), roomId, number, Date.now(),
    JSON.stringify({ from: members[0].id, question: "SECRET", members, requests: [], fingerprint: "" }));
}

const child = (dir, script, ...args) =>
  exec(process.execPath, ["--input-type=module", "-e", script, ...modules, ...args], {
    cwd: dir, windowsHide: true, timeout: 60000, env: { ...process.env, USERPROFILE: dir, HOME: dir },
  }).then((r) => r.stdout.trim());
const preamble = `
  import { existsSync, realpathSync, writeFileSync } from "node:fs";
  import { homedir } from "node:os";
  import { setTimeout as delay } from "node:timers/promises";
  if (realpathSync(homedir()) !== realpathSync(process.cwd())) throw Error("test home is not isolated");
  const [store, , focus, ...args] = process.argv.slice(1);
  const { change, database, readOutcome, sweep } = await import(store);
  const { currentRoom, followRoom, pauseRoom, requireFollowing } = await import(focus);
  async function together(name, i, n) {
    writeFileSync(name + i, "");
    const until = Date.now() + 20000;
    for (let j = 0; j < n; j++) while (!existsSync(name + j)) {
      if (Date.now() > until) throw Error("a process did not start");
      await delay(5);
    }
  }
`;

test("only an explicit follow chooses a room, and only for that host and session", async () => {
  const [me, friend, stranger] = [member("codex"), member("claude-code"), member("agy")];
  const a = await start(me, friend);
  const b = await start(friend, me);
  readRoom(me, a);
  listRooms(me);
  recordOutcome(readRoom(me, b)[0].requests[0].messageId, { state: "done", answer: "Yes." });
  assert.equal(currentRoom(me), undefined);
  assert.equal(pauseRoom(me), undefined);

  assert.deepEqual(followRoom(me, a), { roomId: a, paused: false });
  await say(friend, { roomId: b, question: "Newer activity in the other room" });
  assert.deepEqual(currentRoom(me), { roomId: a, paused: false });
  assert.equal(currentRoom(friend), undefined);
  assert.equal(currentRoom({ ...me, host: "claude-code" }), undefined);

  for (const outsider of [stranger, { ...me, host: "agy" }, { ...friend, id: me.id }])
    assert.throws(() => followRoom(outsider, a), refused("room-not-found"));
  assert.throws(() => followRoom(me, randomUUID()), refused("room-not-found"));
  assert.deepEqual(currentRoom(me), { roomId: a, paused: false });
});

test("a delayed follow-up is refused whole after a pause or a switch, and works again after resuming", async () => {
  const [me, friend] = [member("agy"), member("codex")];
  const a = await start(me, friend);
  const b = await start(me, friend);
  assert.throws(() => followUp(me, a), notFollowed);
  followRoom(me, a);
  followUp(me, a);
  assert.equal(count(a), 2);

  assert.deepEqual(pauseRoom(me), { roomId: a, paused: true });
  assert.deepEqual(pauseRoom(me), { roomId: a, paused: true });
  assert.deepEqual(currentRoom(me), { roomId: a, paused: true });
  assert.throws(() => followUp(me, a), notFollowed);

  followRoom(me, b);
  assert.throws(() => followUp(me, a), notFollowed);
  followUp(me, b);
  assert.deepEqual([count(a), count(b)], [2, 2]);
  await say(me, { roomId: a, question: "An ask by room id needs no opt-in" });
  assert.deepEqual(currentRoom(me), { roomId: b, paused: false });

  assert.deepEqual(followRoom(me, a), { roomId: a, paused: false });
  followUp(me, a);
  assert.equal(count(a), 4);
  assert.throws(() => requireFollowing(me, a), /transaction/);
});

test("starting a room and following it commit or fail together", () => {
  const me = member("codex");
  const roomId = randomUUID();
  const startFollowing = (crash) => change((db) => {
    insertRound(db, roomId, [me]);
    followRoom(me, roomId);
    if (crash) throw new Error("crash");
  });
  assert.throws(() => startFollowing(true), /crash/);
  assert.equal(currentRoom(me), undefined);
  startFollowing(false);
  assert.deepEqual(currentRoom(me), { roomId, paused: false });
});

test("speaking keeps the choice for seven more days; an expired one never comes back by itself", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const at = (days) => t.mock.timers.setTime(now + days * day);
  const [me, quiet, friend] = [member("claude-code"), member("agy"), member("codex")];
  const roomId = await start(me, friend);
  const other = await start(quiet, friend);
  followRoom(me, roomId);
  followRoom(quiet, other);
  pauseRoom(quiet);

  at(6);
  followUp(me, roomId);
  at(6.9);
  assert.deepEqual(currentRoom(quiet), { roomId: other, paused: true });
  await say(friend, { roomId: other, question: "The room lives on without the quiet member" });
  at(8);
  assert.deepEqual(currentRoom(me), { roomId, paused: false });
  // Before and after cleanup, neither time nor new rounds from others revive the choice.
  for (const clean of [() => {}, sweep]) {
    clean();
    await say(friend, { roomId: other, question: "Still here" });
    assert.equal(currentRoom(quiet), undefined);
    assert.equal(pauseRoom(quiet), undefined);
    assert.throws(() => followUp(quiet, other), notFollowed);
  }
  assert.deepEqual(followRoom(quiet, other), { roomId: other, paused: false });

  at(13.1);
  assert.equal(currentRoom(me), undefined);
  assert.throws(() => followRoom(me, roomId), refused("room-not-found"));
  sweep();
  assert.equal(currentRoom(me), undefined);
  assert.deepEqual(currentRoom(quiet), { roomId: other, paused: false });
});

test("cleanup drops the choice of a room that is gone", async () => {
  const [me, friend] = [member("codex"), member("agy")];
  const roomId = await start(me, friend);
  followRoom(me, roomId);
  database().prepare("UPDATE room_rounds SET created=0 WHERE room=?").run(roomId);
  sweep();
  assert.equal(currentRoom(me), undefined);
});

test("the choice survives a restart and stores no conversation text", async () => {
  const [me, friend] = [member("codex"), member("agy")];
  const roomId = await start(me, friend, "SECRET question");
  followRoom(me, roomId);
  const read = preamble + `console.log(JSON.stringify(currentRoom(JSON.parse(args[0]))));`;
  assert.deepEqual(JSON.parse(await child(home, read, JSON.stringify(me))), { roomId, paused: false });
  pauseRoom(me);
  assert.deepEqual(JSON.parse(await child(home, read, JSON.stringify(me))), { roomId, paused: true });
  const row = database().prepare("SELECT * FROM room_focus WHERE session=?").get(me.id);
  assert.deepEqual(Object.keys(row).sort(), ["expires", "host", "paused", "room", "session"]);
});

test("no follow-up lands after a switch or pause committed by another process", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cross-agent-focus-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The switcher leaves a mark in the transaction that changes the choice, so row order is the commit order.
  const script = preamble + `
    const [i, a, b] = args;
    const me = { id: "same-session", host: "codex" };
    const add = (db, room, question) => db.prepare("INSERT INTO room_rounds SELECT ?, ?, coalesce(max(number), 0) + 1, ?, ? FROM room_rounds WHERE room=?")
      .run(crypto.randomUUID(), room, Date.now(), JSON.stringify({ question, members: [me] }), room);
    if (i === "0") change((db) => { for (const room of [a, b]) add(db, room, "start"); });
    await together("race-", i, 5);
    let sent = 0, refused = 0;
    if (i === "0") {
      for (let n = 0; n < 60; n++) {
        const to = [a, b, "pause"][n % 3];
        change((db) => { to === "pause" ? pauseRoom(me) : followRoom(me, to); add(db, "marks", to); });
        await delay(4);
      }
      writeFileSync("finished", "");
    } else while (!existsSync("finished")) {
      const room = Number(i) % 2 ? a : b;
      try { change((db) => { requireFollowing(me, room); add(db, room, "follow-up"); }); sent++; }
      catch (e) { if (e.reason !== "room-not-followed") throw e; refused++; }
      await delay(1);
    }
    console.log(JSON.stringify([sent, refused]));
  `;
  const [a, b] = [randomUUID(), randomUUID()];
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => child(dir, script, String(i), a, b)));
  const [sent, rejected] = results.map((r) => JSON.parse(r)).reduce((x, y) => [x[0] + y[0], x[1] + y[1]]);
  assert.ok(sent > 0 && rejected > 0, `sent ${sent}, refused ${rejected}`);
  const db = new DatabaseSync(join(dir, ".cross-agent", "ledger.sqlite"), { readOnly: true });
  try {
    let chosen = "none";
    let landed = 0;
    for (const { room, question } of db.prepare("SELECT room, data ->> 'question' AS question FROM room_rounds ORDER BY rowid").all()) {
      if (room === "marks") chosen = question;
      else if (question === "follow-up") {
        assert.equal(room, chosen);
        landed++;
      }
    }
    assert.equal(landed, sent);
  } finally {
    db.close();
  }
});

const messagesTable = `CREATE TABLE messages (id TEXT PRIMARY KEY, address TEXT UNIQUE, updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE INDEX messages_age ON messages(updated);`;
const roundsTable = `CREATE TABLE room_rounds (id TEXT PRIMARY KEY, room TEXT NOT NULL, number INTEGER NOT NULL, created INTEGER NOT NULL,
  data TEXT NOT NULL, UNIQUE(room, number)); CREATE INDEX room_rounds_age ON room_rounds(created);`;

for (const version of [0, 1, 2]) {
  test(`eight sessions opening a version ${version} store together keep its data and their own choices`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cross-agent-focus-open-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const members = Array.from({ length: 8 }, (_, i) => ({ id: "session-" + i, host: ["codex", "claude-code", "agy"][i % 3] }));
    const path = join(dir, ".cross-agent", "ledger.sqlite");
    if (version) {
      mkdirSync(join(dir, ".cross-agent"));
      const old = new DatabaseSync(path);
      old.exec(messagesTable + (version > 1 ? roundsTable : "") + `PRAGMA user_version=${version};`);
      old.prepare("INSERT INTO messages VALUES ('old-message', NULL, ?, ?)").run(Date.now(), JSON.stringify({ state: "done", answer: "KEPT" }));
      if (version > 1) old.prepare("INSERT INTO room_rounds VALUES ('old-round', 'old-room', 1, ?, ?)")
        .run(Date.now(), JSON.stringify({ from: "session-0", question: "KEPT", members, requests: [] }));
      old.close();
    }
    const script = preamble + `
      const [i, version, members] = args;
      const me = JSON.parse(members)[i];
      await together("open-", i, 8);
      const answer = readOutcome("old-message")?.answer;
      const room = version === "2" ? "old-room" : "room-" + i;
      if (version !== "2") change((db) => db.prepare("INSERT INTO room_rounds VALUES (?,?,1,?,?)")
        .run(room, room, Date.now(), JSON.stringify({ question: "", members: [me] })));
      followRoom(me, room);
      if (Number(i) % 2) pauseRoom(me);
      sweep();
      console.log(JSON.stringify([answer ?? null, currentRoom(me)]));
    `;
    const results = await Promise.all(members.map((_, i) => child(dir, script, String(i), String(version), JSON.stringify(members))));
    results.forEach((result, i) => assert.deepEqual(JSON.parse(result),
      [version ? "KEPT" : null, { roomId: version === 2 ? "old-room" : "room-" + i, paused: i % 2 === 1 }]));
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      if (version === 2) assert.equal(db.prepare("SELECT data ->> 'question' AS q FROM room_rounds").get().q, "KEPT");
    } finally {
      db.close();
    }
  });
}
