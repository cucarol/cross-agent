import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "cross-agent-view-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(realpathSync(homedir()), realpathSync(home));

const { database } = await import("../src/store.ts");
const { ask, listRooms } = await import("../src/rooms.ts");
const { currentRoom, enterRoom, followRoom, pauseRoom } = await import("../src/room-focus.ts");
const { channels, editChannels } = await import("../src/room-channels.ts");
const { focusReport, printFocus } = await import("../src/room-view.ts");
const { Refused } = await import("../src/types.ts");
after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

const day = 24 * 3600 * 1000;
const member = (host) => ({ id: randomUUID(), host });
const session = (m, more = {}) => ({ ...m, name: "Peer", state: "idle", folder: "C:/SECRET", native: { note: "SECRET" }, ...more });

// Answers like the real resolver and remembers each lookup.
function host(...sessions) {
  const looked = [];
  const resolve = (id) => {
    looked.push(id);
    const s = sessions.find((x) => x.id === id);
    if (!s) throw new Refused("No session.", "no-session");
    if (s.error) throw s.error;
    return s;
  };
  return { resolve, looked };
}
const group = (me, ...peers) => {
  enterRoom(me, "g" + randomUUID().slice(0, 8), peers.map((p) => p.id), host(...peers.map((p) => session(p))).resolve);
  return currentRoom(me).roomId;
};
const unnamed = async (me, peer) => {
  const io = { resolve: () => peer, inspect: () => undefined, send: async () => {} };
  const { round } = await ask(me, { files: [], to: [peer.id], question: "Hello?" }, io);
  followRoom(me, round.roomId);
  return round.roomId;
};
const openMesh = (me, active = 1, updated = Date.now()) =>
  database().prepare("INSERT OR REPLACE INTO mesh_windows (host,session,active,lease,updated) VALUES (?,?,?,1,?)").run(me.host, me.id, active, updated);
const report = (me, resolve) => focusReport(me, currentRoom(me), resolve);
function printed(view) {
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try { printFocus(view); } finally { console.log = log; }
  return lines;
}

test("without a followed room there is no view and nobody is looked up", () => {
  const { resolve, looked } = host();
  assert.equal(focusReport(member("codex"), undefined, resolve), undefined);
  assert.equal(focusReport(member("codex"), { roomId: randomUUID(), paused: false }, resolve), undefined);
  assert.deepEqual(looked, []);
  assert.deepEqual(printed(undefined), ["This session follows no room."]);
});

test("the earlier fields stay as they were, and channels only in a named group", async () => {
  const [me, peer] = [member("claude-code"), member("codex")];
  const roomId = group(me, peer);
  const { audience, ...before } = report(me, host(session(peer)).resolve);
  const room = listRooms(me).find((r) => r.roomId === roomId);
  assert.deepEqual(before, { ...room, paused: false, channels: channels(me, room).channels });
  assert.deepEqual(audience.peers.map(({ id, host }) => ({ id, host })), [peer]);

  await unnamed(me, peer);
  const view = report(me, host(session(peer)).resolve);
  assert.equal("channels" in view, false);
  assert.equal(view.audience.peers[0].enabled, true);
});

test("an old followed group alone never says that typed text is shared", async () => {
  const [me, peer] = [member("claude-code"), member("codex")];
  const roomId = await unnamed(me, peer);
  database().prepare("UPDATE room_rounds SET created=? WHERE room=?").run(Date.now() - 3 * day - 1000, roomId);
  const view = report(me, host(session(peer)).resolve);
  assert.deepEqual(view.audience.typed, { shared: false });
  assert.equal(view.audience.ask, "open");
  assert.deepEqual([view.audience.last.number, view.audience.last.ago], [1, "3 days ago"]);
  const [head, typed, questions] = printed(view);
  assert.match(head, /^Following .*last round #1, 3 days ago$/);
  assert.equal(typed, "Typed text: stays here.");
  assert.match(questions, /only when you run room ask, addressed to 1 of 1 peers/);
});

test("an open Mesh window is reported as unconfirmed, and ruled out when nothing could be sent", async () => {
  const [me, peer] = [member("claude-code"), member("codex")];
  const roomId = group(me, peer);
  const typed = () => report(me).audience.typed;
  assert.deepEqual(typed(), { shared: false });

  const seen = Date.now() - 2 * 3600 * 1000 - 1000;
  openMesh(me, 1, seen);
  assert.deepEqual(typed(), { shared: "unconfirmed", lastSeen: new Date(seen).toISOString() });
  assert.match(printed(report(me))[1], /Mesh was on in this window, last seen 2 hours ago\. If it still is/);

  editChannels(me, roomId, { none: true });
  assert.deepEqual([typed(), report(me).audience.ask], [{ shared: false }, "all-off"]);
  editChannels(me, roomId, { all: true });
  openMesh(me, 0);
  assert.deepEqual(typed(), { shared: false });
  openMesh(me, 1, Date.now() - 8 * day);
  assert.deepEqual(typed(), { shared: false });

  openMesh(me);
  assert.equal(typed().shared, "unconfirmed");
  await unnamed(me, peer);
  assert.deepEqual(typed(), { shared: false });
  followRoom(me, roomId);
  pauseRoom(me);
  openMesh(me);
  const paused = report(me);
  assert.deepEqual([paused.paused, paused.audience.typed, paused.audience.ask], [true, { shared: false }, "paused"]);
  assert.match(printed(paused)[0], /^Paused /);
});

test("the switch and what the host knows are separate, with one lookup for each peer", () => {
  const me = member("claude-code");
  const [off, archived, missing, broken, swapped] = ["codex", "codex", "agy", "claude-code", "agy"].map(member);
  const roomId = group(me, off, archived, missing, broken, swapped);
  editChannels(me, roomId, { off: [off.id] });
  const { resolve, looked } = host(
    session(off, { state: "busy" }),
    { ...archived, error: new Refused("Archived.", "archived") },
    { ...broken, error: new Error("SECRET path") },
    session(swapped, { host: "codex" }),
  );
  const view = report(me, resolve);
  assert.deepEqual(view.audience.peers.map((p) => [p.id, p.enabled, p.lookup, p.state]), [
    [off.id, false, "found", "busy"],
    [archived.id, true, "archived", undefined],
    [missing.id, true, "missing", undefined],
    [broken.id, true, "unclear", undefined],
    [swapped.id, true, "unclear", undefined],
  ]);
  assert.deepEqual(looked.sort(), [off, archived, missing, broken, swapped].map((m) => m.id).sort());

  const lines = printed(view);
  assert.match(lines[2], /4 of 5 peers/);
  assert.match(lines[3], /^ {2}Off .*busy/);
  assert.match(lines[4], /^ {2}On .*archived, cannot receive/);
  assert.match(lines[5], /not found/);
  for (const [i, m] of [off, archived, missing, broken, swapped].entries()) assert.ok(lines[i + 3].endsWith(m.id));
  assert.doesNotMatch(JSON.stringify(view) + lines.join("\n"), /SECRET/);
});

test("without a resolver nobody is looked up", () => {
  const [me, peer] = [member("codex"), member("agy")];
  group(me, peer);
  const view = report(me);
  assert.equal(view.audience.peers[0].lookup, "unchecked");
  assert.match(printed(view)[3], /not checked/);
});

test("labels tell apart peers with the same name and peers with none", () => {
  const me = member("claude-code");
  const [a, b, c, d] = ["codex", "codex", "claude-code", "agy"].map(member);
  group(me, a, b, c, d);
  const { resolve } = host(session(a, { name: "Same" }), session(b, { name: "Same" }), session(c, { name: " Same\n\u001b[31m" + "x".repeat(60) }), session(d, { name: null }));
  const peers = report(me, resolve).audience.peers;
  assert.equal(peers[0].label, `Codex "Same" …${a.id.slice(-8)}`);
  assert.equal(peers[1].label, `Codex "Same" …${b.id.slice(-8)}`);
  assert.match(peers[2].label, /^Claude Code "Same \[31mx+"$/);
  assert.ok(peers[2].name.length <= 30);
  assert.equal(peers[3].label, `Antigravity …${d.id.slice(-8)}`);
  assert.equal("name" in peers[3], false);
});

test("looking changes nothing that is saved", () => {
  const [me, peer] = [member("claude-code"), member("codex")];
  group(me, peer);
  openMesh(me);
  const saved = () => JSON.stringify(["room_focus", "mesh_windows", "room_names", "room_channels", "room_rounds", "room_read", "messages"]
    .map((t) => database().prepare(`SELECT * FROM ${t}`).all()));
  const before = saved();
  printed(report(me, host(session(peer)).resolve));
  assert.equal(saved(), before);
});
