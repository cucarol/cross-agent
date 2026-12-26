import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ca-brief-"));
process.env.USERPROFILE = process.env.HOME = home;
assert.equal(realpathSync(homedir()), realpathSync(home));
for (const key of [
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CODEX_THREAD_ID",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
])
  delete process.env[key];
const { database, messageDir, recordOutcome, readOutcome, beginHandoff } = await import("../src/store.ts");
const { ask, readRoom, reportWork, replaceAcrossRooms } = await import("../src/rooms.ts");
after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

const [a, b, c, d] = ["codex", "codex", "claude-code", "codex"].map((host) => ({ host, id: randomUUID() }));
const pipe = join(home, "mock");
mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
writeFileSync(
  join(home, ".claude", "sessions", process.pid + ".json"),
  JSON.stringify({
    pid: process.pid,
    sessionId: c.id,
    cwd: home,
    status: "idle",
    messagingSocketPath: pipe,
  }),
);
const sent = [];
const io = {
  inspect: readOutcome,
  resolve: (id) => [a, b, c, d].find((x) => x.id === id),
  send: async (peer, id, text) => {
    recordOutcome(id, { state: "delivered" });
    sent.push({ peer, id, text });
  },
};
const say = async (from, question, args) => (await ask(from, { files: [], to: [], question, ...args }, io)).round;
const start = (from, question, ...peers) => say(from, question, { to: peers.map((x) => x.id), own: "My opinion" });
function cli(peer, args, code = 0, plain = false) {
  const env = peer === c ? { CLAUDE_CODE_MESSAGING_SOCKET: pipe } : { CODEX_THREAD_ID: peer.id };
  const result = spawnSync(process.execPath, ["bin/cross-agent.mjs", "room", ...args, ...(plain ? [] : ["--json"])], {
    windowsHide: true,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, code, result.stderr + result.stdout);
  return plain ? result.stdout : JSON.parse(result.stdout);
}

test("a common member replaces exactly one question across different initiators and audiences", async () => {
  const { enterRoom } = await import("../src/room-focus.ts");
  const oldGroup = enterRoom(a, "Small", [b.id, c.id], io.resolve);
  const first = await say(a, "old words", { roomId: oldGroup.roomId, own: "My opinion" });
  const other = await say(a, "unrelated", { roomId: first.roomId, to: [c.id] });
  const group = enterRoom(d, "Larger", [a.id, b.id, c.id], io.resolve);
  const larger = await say(d, "current words", { roomId: group.roomId, own: "Current view" });
  const replacement = ["replace", first.roomId, "--round", "1", "--with", larger.roomId + ":1"];
  assert.equal(cli(d, replacement, 1).reason, "room-not-found");
  assert.equal(cli(c, replacement).movedTo.roomId, larger.roomId);
  assert.deepEqual(cli(b, replacement), cli(a, replacement));
  assert.equal(beginHandoff(first.requests[0].messageId), false);
  recordOutcome(first.requests[1].messageId, { state: "done", answer: "obsolete answer" });
  const summary = cli(b, ["status", first.roomId]);
  assert.equal(summary.latest.question, "unrelated");
  assert.equal(summary.name, "Small");
  assert.equal(summary.peers.find((p) => p.id === c.id).open[0].messageId, other.requests[0].messageId);
  assert.equal(summary.replaced[0].by.roomId, larger.roomId);
  assert.doesNotMatch(JSON.stringify(summary), /old words|obsolete answer/);
  const history = cli(a, ["read", first.roomId, "--round", "1"]).rounds[0];
  assert.equal(history.replies[1].answer, "obsolete answer");
  assert.equal(history.movedTo.roomId, larger.roomId);
  await assert.rejects(say(a, "reuse?", { roomId: first.roomId, opinions: 1 }), (e) => e.reason === "round-replaced");
  await say(a, "continue", { roomId: first.roomId });
  assert.doesNotMatch(sent.at(-2).text, /obsolete answer|old words|My opinion/);
  assert.equal(beginHandoff(other.requests[0].messageId), true);
  assert.doesNotMatch(JSON.stringify(cli(d, ["status", larger.roomId])), /old words|obsolete answer|unrelated/);
});

test("a smaller audience cannot inherit or invalidate an earlier question", async () => {
  const first = await start(a, "first", b, c);
  const next = await start(b, "second", a);
  await assert.rejects(
    () => replaceAcrossRooms(a, first, next),
    (e) => e.reason === "room-audience",
  );
  await assert.rejects(
    () => replaceAcrossRooms(b, next, first),
    (e) => e.reason === "room-order",
  );
  assert.equal(readRoom(a, first.roomId, 1)[0].movedTo, undefined);
});

test("one view counts own plus three replies, carries active notes and separates work from a silent turn", async () => {
  const q = await start(d, "Question", a, b, c);
  const { roomId } = q;
  const endedAt = new Date().toISOString();
  recordOutcome(q.requests[0].messageId, { state: "done", progress: { turn: { id: randomUUID(), endedAt } } });
  recordOutcome(q.requests[1].messageId, { state: "unknown" });
  recordOutcome(q.requests[2].messageId, { state: "done", answer: "short answer" });
  await say(a, "superseded note", { roomId, record: true });
  await say(a, "valid note", { roomId, record: true, supersedes: 2 });
  for (let i = 0; i < 4; i++) await say(c, "update " + i, { roomId, record: true });
  const before = database().prepare("SELECT count(*) AS n FROM room_read").get().n;
  cli(c, ["report", roomId, "--round", "1", "verifying", "--note", "fixture run"]);
  assert.equal(cli(a, ["report", roomId, "--round", "2", "completed"], 1).reason, "round-replaced");
  const s = cli(c, ["status", roomId]);
  assert.equal(s.peers.length, 4);
  assert.deepEqual(s.participation, { members: 4, audience: 4, contributions: 2 });
  assert.deepEqual(
    s.peers.map((p) => p.current.voice),
    ["own", "no-reply", "no-reply", "answered"],
  );
  assert.equal(s.peers[1].current.receipt.turn, "ended");
  assert.equal(s.peers[1].current.receipt.handling, "unacknowledged");
  assert.equal(s.peers[1].work, undefined);
  assert.equal(s.peers[2].current.receipt.delivery, "unknown");
  assert.equal(s.peers[3].work.state, "verifying");
  assert.equal(s.updates.length, 5);
  assert.equal(s.updates[0].question, "valid note");
  assert.equal(database().prepare("SELECT count(*) AS n FROM room_read").get().n, before);
  const plain = cli(a, ["status", roomId], 0, true);
  for (const word of ["4 peers", "turn ended", "valid note", "verifying", "fixture run", "unreported"])
    assert.ok(plain.includes(word), plain);
  assert.doesNotMatch(plain, /superseded note|short answer/);
  recordOutcome(q.requests[1].messageId, { state: "done", answer: "late answer" });
  const after = cli(a, ["status", roomId]);
  assert.equal(after.peers[2].current.voice, "answered");
  assert.equal(after.peers.flatMap((p) => p.open).length, 1);
  assert.equal(after.peers[1].open[0].messageId, q.requests[0].messageId);
});

test("a queued stale prompt is flagged only for its exact text and receiver", async () => {
  const q = await start(c, "old message", a);
  const { id, text } = sent.at(-1);
  const prompt = "Message from cross-agent room, sent with cross-agent:\n\n" + text;
  writeFileSync(join(messageDir(id), "job.json"), JSON.stringify({ threadId: a.id, msgId: id, text: prompt }));
  function check(session_id, prompt) {
    const input = JSON.stringify({ session_id, turn_id: randomUUID(), prompt, hook_event_name: "UserPromptSubmit" });
    const r = spawnSync(process.execPath, ["bin/codex-hook.mjs"], { windowsHide: true, encoding: "utf8", input });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).hookSpecificOutput?.additionalContext;
  }
  assert.equal(check(a.id, prompt), undefined);
  recordOutcome(id, { state: "queued" });
  await say(c, "keep this question", { roomId: q.roomId });
  const second = sent.at(-1);
  const follow = "Message from cross-agent room, sent with cross-agent:\n\n" + second.text;
  writeFileSync(join(messageDir(second.id), "job.json"), JSON.stringify({ threadId: a.id, msgId: second.id, text: follow }));
  assert.match(follow, /old message/);
  assert.equal(check(a.id, follow), undefined);
  await say(c, "new message", { roomId: q.roomId, record: true, supersedes: 1 });
  assert.match(check(a.id, follow), /Keep this question.*#1/);
  assert.match(check(a.id, prompt), /has been replaced/);
  assert.equal(check(b.id, prompt), undefined);
  assert.equal(check(a.id, prompt + " edited"), undefined);
});

test("no activity or late answer promotes a replaced report into the current view", async () => {
  const { roomStatus } = await import("../src/room-status.ts");
  const q = await start(c, "review", a, b);
  reportWork(a, q, "working");
  const next = await say(c, "correction", { roomId: q.roomId, supersedes: 1 });
  const before = roomStatus(a, q.roomId, readOutcome);
  recordOutcome(q.requests[0].messageId, { state: "done", answer: "late" });
  assert.deepEqual(roomStatus(a, q.roomId, readOutcome), before);
  assert.equal(before.latest.number, next.number);
  assert.equal(before.peers.find((p) => p.id === a.id).work, undefined);
});

test("the four peers see only their own audience and report on their own behalf", async () => {
  const { roomStatus } = await import("../src/room-status.ts");
  const { enterRoom } = await import("../src/room-focus.ts");
  const { editChannels } = await import("../src/room-channels.ts");
  const { roomId } = enterRoom(a, "Switches", [b.id, c.id, d.id], io.resolve);
  const first = await say(a, "question", { roomId, own: "initial opinion" });
  for (const q of first.requests) recordOutcome(q.messageId, { state: "done", answer: "independent reply" });
  for (const peer of [a, b, c, d]) reportWork(peer, first, peer === c ? "verifying" : "completed");
  const all = roomStatus(b, roomId, readOutcome);
  assert.deepEqual(all.participation, { members: 4, audience: 4, contributions: 4 });
  assert.deepEqual(
    all.peers.map((p) => p.work.state),
    ["completed", "completed", "verifying", "completed"],
  );
  editChannels(a, roomId, { off: [c.id] });
  const small = await say(a, "private line", { roomId });
  assert.match(sent.at(-1).text, /3\/4 peers including initiator/);
  reportWork(b, small, "blocked", "private note");
  const view = roomStatus(b, roomId, readOutcome);
  assert.equal(view.participation.audience, 3);
  assert.equal(view.peers.find((p) => p.id === c.id).current.voice, "outside-audience");
  assert.deepEqual(roomStatus(c, roomId, readOutcome), all);
  assert.throws(
    () => reportWork(c, small, "completed"),
    (e) => e.reason === "room-not-found",
  );
});

test("Claude and Codex catch up independently without selecting, waking or reading for each other", async () => {
  const { enterRoom } = await import("../src/room-focus.ts");
  const { roomId } = enterRoom(a, "Studio", [b.id, c.id], io.resolve);
  const count = sent.length;
  const once = cli(a, ["note", roomId, "--following", "--only", c.id, "Between us"]);
  assert.deepEqual(once.rounds[0].audience.map(p => p.id), [a.id, c.id]);
  assert.equal(cli(a, ["current"]).audience.ask, "open");
  assert.ok(cli(a, ["current"]).channels.every(p => p.enabled));
  assert.equal(cli(d, ["catchup", roomId], 1).reason, "room-not-found");
  assert.equal(cli(b, ["catchup"], 1).reason, "room-not-followed");
  assert.equal(cli(c, ["catchup", "--all"], 2).reason, "room-usage");
  assert.equal(cli(c, ["catchup", "me"], 2).reason, "room-usage");
  assert.equal(cli(c, ["current", "--peek"], 2).reason, "room-usage");
  const info = cli(c, ["follow", roomId]);
  assert.equal(info.audience.typed.shared, false);
  const peek = cli(c, ["catchup", "--peek"]);
  assert.deepEqual(peek.changes.map(e => e.text), ["Between us"]);
  assert.deepEqual(peek, cli(c, ["catchup"]));
  assert.deepEqual(cli(c, ["catchup"]).changes, []);
  cli(c, ["pause"]);
  assert.equal(cli(c, ["catchup"], 1).reason, "room-not-followed");
  cli(a, ["note", roomId, "--supersedes", "1", "Replacement"]);
  cli(a, ["note", roomId, "All"]);
  const printed = cli(c, ["catchup", roomId, "--peek"], 0, true);
  assert.match(printed, /only /);
  assert.match(printed, /replaces #1/);
  assert.doesNotMatch(printed, /Between us/);
  assert.ok(cli(c, ["current"]).paused);
  assert.deepEqual(cli(c, ["catchup", roomId]).changes.map(e => e.text), ["Replacement", "All"]);
  assert.deepEqual(cli(b, ["catchup", roomId]).changes.map(e => e.text), ["All"]);
  reportWork(a, { roomId, number: 2 }, "verifying", "Evidence");
  assert.match(cli(c, ["status", roomId], 0, true), /only .*reported verifying/);
  assert.match(cli(c, ["read", roomId, "--round", "2"], 0, true), /reported verifying.*Evidence/);
  assert.deepEqual(cli(c, ["catchup", roomId]).changes, []);
  reportWork(a, { roomId, number: 2 }, "completed", "Finished");
  assert.deepEqual(cli(c, ["catchup", roomId]).changes.map(e => e.text), ["Finished"]);
  assert.doesNotMatch(JSON.stringify(cli(b, ["catchup", roomId])), /Evidence|Finished/);
  assert.equal(sent.length, count);
});

test("brief vs transcript vs last round on ten rounds and an early decision", async (t) => {
  const { roomId } = await start(a, "first", b, c, d);
  await say(a, "decision to keep", { roomId, record: true });
  for (let n = 3; n <= 10; n++) {
    const q = await say(a, "question " + n, { roomId, own: "my view" });
    for (const request of q.requests) recordOutcome(request.messageId, { state: "done", answer: "opinion ".repeat(100) });
  }
  const brief = cli(c, ["status", roomId]);
  const read = cli(c, ["read", roomId, "--all"]);
  const last = cli(c, ["read", roomId, "--round", "10"]);
  const size = (x) => Buffer.byteLength(JSON.stringify(x));
  t.diagnostic("bytes for 10 rounds. Transcript " + size(read) + ", last " + size(last) + ", status " + size(brief));
  assert.ok(size(brief) < size(last));
  assert.equal(brief.updates[0].question, "decision to keep");
  assert.equal(brief.peers.flatMap((p) => p.open).length, 3);
  assert.equal(brief.participation.contributions, 4);
  assert.doesNotMatch(JSON.stringify(last), /decision to keep/);
  const first = readRoom(c, roomId, 1)[0];
  recordOutcome(first.requests[0].messageId, { state: "done", answer: "A late answer to the first question" });
  await say(a, "Updated decision", { roomId, supersedes: 2, record: true });
  reportWork(d, first, "completed", "Checked it");
  const delta = cli(c, ["catchup", roomId]);
  const full = cli(c, ["read", roomId, "--all"]);
  const quiet = cli(c, ["catchup", roomId]);
  t.diagnostic("bytes after correction, report and late reply. Full " + size(full) + ", catchup " + size(delta) + ", repeated " + size(quiet));
  assert.deepEqual(delta.changes.map(e => e.kind), ["correction", "report", "answer"]);
  assert.equal(delta.pending.length, 2);
  assert.equal(delta.pending[0].mine, true);
  assert.deepEqual(quiet.changes, []);
  assert.deepEqual(quiet.pending, delta.pending);
  assert.ok(size(delta) < size(full) / 5);
});

test("a cross-room replacement during quote collection also invalidates the prepared context", async () => {
  const first = await start(a, "withdraw this", b, c);
  recordOutcome(first.requests[0].messageId, { state: "done", answer: "earlier opinion" });
  const second = await start(d, "new words", a, b, c);
  let link;
  const inspect = (id) => {
    link ??= replaceAcrossRooms(b, first, second);
    return readOutcome(id);
  };
  await ask(a, { roomId: first.roomId, to: [c.id], files: [], question: "separate question" }, { ...io, inspect });
  await link;
  assert.doesNotMatch(sent.at(-1).text, /earlier opinion|withdraw this|new words/);
});
