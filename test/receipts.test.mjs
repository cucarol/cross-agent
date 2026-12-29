import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "ca-receipts-"));
for (const k of ["CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CONFIG_DIR", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID"]) delete process.env[k];
Object.assign(process.env, { USERPROFILE: home, HOME: home, CODEX_HOME: join(home, ".codex"), APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: join(home, ".config") });
const { claudeTurn } = await import("../src/claude.ts");
const { claudeSummary, receiptFacts } = await import("../src/receipt-facts.ts");
const { outcome, withdraw } = await import("../src/receipts.ts");
const store = await import("../src/store.ts");
const { digest } = await import("../src/turn-result.ts");
after(() => {
  store.database().close();
  rmSync(home, { recursive: true, force: true });
});

const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const run = (args, env = {}) =>
  new Promise((resolve) =>
    execFile(process.execPath, [bin, ...args], { env: { ...process.env, ...env }, windowsHide: true }, (e, stdout, stderr) =>
      resolve({ code: e ? e.code : 0, stdout, stderr })));

const at = (second) => new Date(Date.UTC(2026, 11, 26, 12, 0, second)).toISOString();
const peer = (id, second = 0) => ({ type: "user", isMeta: true, promptId: "p1", timestamp: at(second), origin: { kind: "peer", msg_id: id }, message: { role: "user", content: "x" } });
const prompt = (second) => ({ type: "user", timestamp: at(second), origin: { kind: "human" }, message: { role: "user", content: "next" } });
const says = (second, stop_reason, text = "x", more = {}) => ({ type: "assistant", timestamp: at(second), message: { role: "assistant", stop_reason, content: [{ type: "text", text }] }, ...more });
const summary = (second, hookErrors = []) => ({ type: "system", subtype: "stop_hook_summary", timestamp: at(second), hookErrors, preventedContinuation: false });
const note = (second, content) => ({ type: "user", timestamp: at(second), message: { role: "user", content } });

// A Claude Code session with its transcript, and its live record while `status` is given.
function session(status) {
  const id = randomUUID();
  const file = join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-"), id + ".jsonl");
  const record = join(home, ".claude", "sessions", process.pid + ".json");
  mkdirSync(join(file, ".."), { recursive: true });
  mkdirSync(join(record, ".."), { recursive: true });
  writeFileSync(file, "");
  const mark = (now, more = {}) => writeFileSync(record, JSON.stringify({ pid: process.pid, sessionId: id, cwd: home, status: now, ...more }));
  const gone = () => rmSync(record, { force: true });
  status ? mark(status) : gone();
  return { id, file, mark, gone, write: (...entries) => appendFileSync(file, entries.map((e) => JSON.stringify(e) + "\n").join("")) };
}

test("each fact is told apart from the others", () => {
  const facts = (o) => Object.values(receiptFacts(o)).join(" ");
  const turn = { startedAt: at(0), enteredAt: at(0) };
  const claudeInbox = { file: "f", offset: 0 };
  assert.equal(facts({ state: "waiting" }), "pending none none unreported");
  assert.equal(facts({ state: "queued" }), "queued none none unreported");
  assert.equal(facts({ state: "held" }), "held none none unreported");
  assert.equal(facts({ state: "failed" }), "failed none none unreported");
  assert.equal(facts({ state: "unknown" }), "unknown unknown none unreported");
  assert.equal(facts({ state: "delivered" }), "confirmed unknown none unreported");
  assert.equal(facts({ state: "delivered", claudeInbox, progress: { turn } }), "confirmed running none unreported");
  assert.equal(facts({ state: "delivered", claudeInbox, progress: { turn: { ...turn, lost: true } } }), "confirmed unknown none unreported");
  assert.equal(facts({ state: "delivered", claudeInbox, progress: { turn: {} } }), "confirmed unknown none unreported", "no time to go by");
  assert.equal(facts({ state: "done", claudeInbox, progress: { turn }, answer: "a" }), "confirmed running answered unreported");
  assert.equal(facts({ state: "delivered", progress: { turn: { ...turn, endedAt: at(9) } } }), "confirmed ended unacknowledged unreported");
  assert.equal(facts({ state: "done" }), "confirmed ended unacknowledged unreported");
  assert.equal(facts({ state: "aborted" }), "confirmed aborted unacknowledged unreported");
  assert.equal(facts({ state: "failed", progress: { turn: { startedAt: at(0), endedAt: at(1), aborted: true } } }), "confirmed aborted unacknowledged unreported");
  assert.equal(facts({ state: "queued", handledAt: at(1) }), "queued none acknowledged unreported");
  assert.equal(facts({ state: "unknown", handledAt: at(1) }), "confirmed unknown acknowledged unreported");
  assert.equal(facts({ state: "unknown", handledAt: at(1), event: "run-1" }), "unknown unknown acknowledged unreported");
  assert.equal(facts({ state: "done", handledAt: at(1), withdrawn: true, work: { result: "declined", at: at(1) } }), "withdrawn none acknowledged declined");
});

test("a Claude turn ends only on its own closing reply, once something confirms it", () => {
  const after = (status, ...entries) => {
    const s = session(status);
    s.write(...entries);
    return claudeTurn({ file: s.file, offset: 0 }, s.id, { enteredAt: at(0) });
  };
  const running = { enteredAt: at(0) };
  const ended = { ...running, endedAt: at(3) };
  assert.deepEqual(after("busy", says(1, "tool_use")), running);
  assert.deepEqual(after("busy", says(3, "end_turn")), running, "a Stop hook may still run");
  assert.deepEqual(after("busy", says(3, "end_turn"), summary(4)), ended);
  assert.deepEqual(after("busy", says(3, "end_turn"), prompt(5)), ended);
  assert.deepEqual(after("idle", says(3, "end_turn")), ended);
  assert.deepEqual(after(undefined, says(3, "end_turn")), ended);
  assert.deepEqual(after("busy", says(2, "end_turn"), summary(2, ["keep going"]), says(2, "tool_use")), running, "the hook sent Claude on");
  assert.deepEqual(after("busy", says(2, "end_turn"), summary(2, ["keep going"]), says(3, "end_turn"), summary(4)), ended);
  assert.deepEqual(after("busy", says(1, "end_turn", "x", { isSidechain: true }), summary(1)), running, "a subagent's reply");
  assert.deepEqual(after("busy", prompt(0), peer("other"), says(3, "end_turn"), summary(4)), ended, "prompts taken together share the turn");
});

test("a Claude turn that stopped short is aborted or lost, never ended", () => {
  const after = (status, more, ...entries) => {
    const s = session(status);
    if (status) s.mark(status, more);
    s.write(...entries);
    return claudeTurn({ file: s.file, offset: 0 }, s.id, { enteredAt: at(0) });
  };
  const stop = "[Request interrupted by user]";
  const aborted = { enteredAt: at(0), endedAt: at(3), aborted: true };
  const lost = { enteredAt: at(0), lost: true };
  const running = { enteredAt: at(0) };
  assert.deepEqual(after("busy", {}, says(1, "tool_use"), note(3, [{ type: "text", text: stop }])), aborted);
  assert.deepEqual(after("busy", {}, note(3, "the log says " + stop)), running, "a quote stops nothing");
  assert.deepEqual(after("busy", {}, { ...prompt(3), message: { role: "user", content: stop } }), running, "typed words stop nothing");
  assert.deepEqual(after("idle", {}, says(3, "stop_sequence", "API Error", { isApiErrorMessage: true })), aborted);
  assert.deepEqual(after("busy", {}, says(1, "tool_use"), prompt(5)), lost);
  assert.deepEqual(after(undefined, {}, says(1, "tool_use")), lost, "its process is gone");
  assert.deepEqual(after("idle", { statusUpdatedAt: Date.parse(at(9)) }, says(1, "tool_use")), lost);
  assert.deepEqual(after("idle", { statusUpdatedAt: Date.parse(at(0)) - 5000 }), running, "the session has yet to turn busy");
});

// Listens as a running session does and records what it takes as the session's next prompt.
async function listen(s, how = peer) {
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\ca-receipts-${randomUUID()}` : join(home, randomUUID().slice(0, 8));
  const got = [];
  const server = createServer((sock) => {
    let text = "";
    sock.on("error", () => {});
    sock.on("data", (d) => {
      text += d;
      for (let i; (i = text.indexOf("\n")) >= 0; text = text.slice(i + 1)) {
        const line = JSON.parse(text.slice(0, i));
        if (line.type !== "user") continue;
        got.push(line.message.content);
        s.write(how(line.msg_id));
      }
    });
  });
  await new Promise((r) => server.listen(pipe, r));
  const { createHash } = await import("node:crypto");
  const key = `${process.pid}.${createHash("sha256").update(pipe.toLowerCase()).digest("hex")}.key`;
  writeFileSync(join(home, ".claude", "sessions", key), JSON.stringify({ peerToken: "t" }));
  s.mark("busy", { messagingSocketPath: pipe });
  return { got, pipe, close: () => server.close() };
}

test("a Claude message whose turn ended stays unacknowledged until the recipient says what became of the work", async () => {
  const s = session("busy");
  const { got, pipe, close } = await listen(s);
  const look = async (id) => JSON.parse((await run(["status", id, "--json"])).stdout);
  try {
    const sent = JSON.parse((await run(["send", s.id, "--json", "--from-name", "Asker", "please fix it"], { CODEX_THREAD_ID: randomUUID() })).stdout);
    const id = sent.messageId;
    assert.deepEqual([sent.state, sent.receipt], ["delivered", { delivery: "confirmed", turn: "running", handling: "none", work: "unreported" }]);
    assert.match(got[0], new RegExp(`ack ${id} --result <completed\\|partial\\|blocked\\|declined>\\n</cross-session-message>$`));

    s.write(says(4, "tool_use"), says(7, "end_turn"), summary(8));
    const ended = await look(id);
    assert.deepEqual([ended.state, ended.receipt], ["delivered", { delivery: "confirmed", turn: "ended", handling: "unacknowledged", work: "unreported" }]);
    assert.deepEqual(ended.turn, { id: "p1", startedAt: at(0), enteredAt: at(0), endedAt: at(7) });
    assert.match((await run(["status", id])).stdout, /\[delivery confirmed, turn ended, handling unacknowledged, work unreported, /);

    // Later turns, and the transcript itself, no longer matter to this one.
    rmSync(s.file);
    const me = { CLAUDE_CODE_MESSAGING_SOCKET: pipe };
    const stranger = await run(["ack", id, "--result", "completed"], { CODEX_THREAD_ID: randomUUID() });
    assert.equal(stranger.code, 1);
    for (const bad of [["--result", "great"], ["--result"], ["--note", "alone"], ["--result", "partial", "--note", " "]])
      assert.equal((await run(["ack", id, ...bad], me)).code, 2, bad.join(" "));
    assert.equal((await look(id)).receipt.handling, "unacknowledged");

    const first = JSON.parse((await run(["ack", id, "--result", "partial", "--note", "tests are left", "--json"], me)).stdout);
    assert.deepEqual([first.removed, first.work.result, first.work.note], [false, "partial", "tests are left"]);
    assert.equal(JSON.parse((await run(["ack", id, "--json"], me)).stdout).work.result, "partial", "a plain ack leaves the report");
    assert.match((await run(["status", id])).stdout, /handling acknowledged, work partial: tests are left, /);
    await run(["ack", id, "--result", "completed"], me);
    const after = await look(id);
    assert.equal(after.handledAt, first.handledAt);
    assert.equal(after.work.note, undefined);
    assert.deepEqual(after.receipt, { delivery: "confirmed", turn: "ended", handling: "acknowledged", work: "completed" });
  } finally {
    close();
  }
});

test("an explicit handoff survives the sending process, without converting FYIs or handling into results", async () => {
  const s = session("busy");
  const { got, pipe, close } = await listen(s);
  const owner = { CODEX_THREAD_ID: randomUUID() };
  const recipient = { CLAUDE_CODE_MESSAGING_SOCKET: pipe };
  const board = async (env = owner) => JSON.parse((await run(["work", "--json"], env)).stdout);
  try {
    for (const flags of [["--as", "program"], ["--wait", "0"], ["--no-reply"], ["--reply", "x"], ["--work"]]) {
      const r = await run(["send", s.id, "--work", ...flags, "no"], owner);
      assert.equal(r.code, 2, String(flags));
    }
    assert.equal((await run(["send", s.id, "--work", "no"])).code, 1);
    assert.equal(got.length, 0);
    await run(["send", s.id, "--json", "no reply needed"], owner);
    const sent = await run(["send", s.id, "--work", "--json", "Private instructions"], owner);
    assert.equal(sent.code, 0, sent.stderr || sent.stdout);
    const { messageId: id } = JSON.parse(sent.stdout);
    assert.equal(got.length, 2);
    assert.match(got[1], new RegExp("ack " + id + " --result"));
    assert(!got[1].includes("--work"));
    const [pending] = await board();
    assert.equal(pending.receipt.turn, "running");
    assert.equal(pending.messageId, id);
    assert.deepEqual(await board({ CODEX_THREAD_ID: randomUUID() }), []);
    assert.deepEqual(await board({ ANTIGRAVITY_CONVERSATION_ID: owner.CODEX_THREAD_ID }), []);
    await run(["ack", id], recipient);
    s.write(says(7, "end_turn"), summary(8));
    const ended = await board();
    assert.equal(ended.length, 1);
    assert.deepEqual(ended[0].receipt, { delivery: "confirmed", turn: "ended", handling: "acknowledged", work: "unreported" });
    assert.match((await run(["work"], owner)).stdout, /ended.*unreported/);
    assert(!JSON.stringify(ended).includes("Private instructions"));
    await run(["ack", id, "--result", "completed", "--note", "test passed"], recipient);
    const [done] = await board();
    assert.equal(done.work.note, "test passed");
    assert.equal(done.receipt.work, "completed");
    assert.equal(got.length, 2, "no extra turns");
  } finally {
    close();
  }
});

test("a direct question to Claude is answered first and its turn ends later", async () => {
  const s = session("busy");
  const { got, close } = await listen(s);
  try {
    const { messageId: id } = JSON.parse((await run(["send", s.id, "--as", "room", "--wait", "0", "--json", "which one?"])).stdout);
    const [open, shut] = /<answer-[0-9a-f-]+> and (<\/answer-[0-9a-f-]+>)/.exec(got[0]).map((t) => t.split(" ")[0]);
    s.write(says(2, "tool_use", `${open}The second.${shut}`));
    const answered = outcome(id);
    assert.deepEqual([answered.state, answered.answer], ["done", "The second."]);
    assert.deepEqual(receiptFacts(answered), { delivery: "confirmed", turn: "running", handling: "answered", work: "unreported" });
    s.write(says(5, "end_turn"), summary(6));
    assert.deepEqual([outcome(id).answer, receiptFacts(outcome(id)).turn], ["The second.", "ended"]);

    const silent = JSON.parse((await run(["send", s.id, "--as", "room", "--wait", "0", "--json", "and now?"])).stdout).messageId;
    s.write(says(9, "end_turn"), summary(9));
    assert.equal(outcome(silent).state, "delivered");
    assert.deepEqual(receiptFacts(outcome(silent)), { delivery: "confirmed", turn: "ended", handling: "unacknowledged", work: "unreported" });
  } finally {
    close();
  }
});

test("several ids at once give what each gives alone, in the order asked, with null for an unknown one", async () => {
  const s = session("busy");
  const { close } = await listen(s);
  const send = async () => JSON.parse((await run(["send", s.id, "--as", "tester", "--json", "x"])).stdout).messageId;
  try {
    const ended = await send(), queued = queuedQuestion().id, failed = randomUUID();
    s.write(says(4, "end_turn"), summary(5));
    store.recordOutcome(failed, { state: "failed", to: s.id, host: "claude-code", error: "refused" });
    const ids = [queued, randomUUID(), ended, "not-an-id", failed, ended];
    const batch = await run(["status", ...ids, "--json"]);
    assert.equal(batch.code, 0, batch.stderr);
    const alone = await Promise.all(ids.map(async (id) => {
      const r = await run(["status", id, "--json"]);
      return r.code ? null : JSON.parse(r.stdout);
    }));
    assert.deepEqual(JSON.parse(batch.stdout), alone);
    assert.deepEqual(alone.map((o) => o && [o.messageId, o.state, o.receipt.turn]),
      [[queued, "queued", "none"], null, [ended, "delivered", "ended"], null, [failed, "failed", "none"], [ended, "delivered", "ended"]]);
    assert.equal((await run(["status", ended, failed])).code, 2, "several records have no text form");
  } finally {
    close();
  }
});

// A question in a Codex queue, served by a fake app-server that can only delete queue items.
function queuedQuestion({ replaced, edited, state = "queued" } = {}) {
  const codex = process.env.CODEX_HOME;
  const cli = join(home, "npm", "node_modules", "@openai", "codex", "bin");
  mkdirSync(cli, { recursive: true });
  mkdirSync(codex, { recursive: true });
  const script = `const { DatabaseSync } = require("node:sqlite");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return console.log(JSON.stringify({ id, result: {} }));
  if (method !== "thread/queue/delete") return;
  const q = new DatabaseSync(${JSON.stringify(join(codex, "queue_1.sqlite"))});
  const { changes } = q.prepare("delete from queued_items where thread_id=? and id=?").run(params.threadId, params.queuedSubmissionId);
  q.close();
  console.log(JSON.stringify({ id, result: { deleted: changes === 1 } }));
});`;
  if (process.platform === "win32") writeFileSync(join(cli, "codex.js"), script);
  else {
    writeFileSync(join(cli, "codex"), "#!/usr/bin/env node\n" + script, { mode: 0o755 });
    if (!process.env.PATH.startsWith(cli)) process.env.PATH = cli + ":" + process.env.PATH;
  }
  const [id, to, item] = [randomUUID(), randomUUID(), randomUUID()];
  const rollout = join(codex, to + ".jsonl");
  writeFileSync(rollout, "");
  const text = "Which one?";
  const q = new DatabaseSync(join(codex, "queue_1.sqlite"));
  q.exec("create table if not exists queued_items (id text primary key, thread_id text, payload_json text, queue_order integer)");
  const payload = { UserInput: { client_id: id, content: [{ type: "text", text: edited ? "Which one, please?" : text }] } };
  q.prepare("insert into queued_items values (?, ?, ?, 1)").run(item, to, JSON.stringify(payload));
  q.close();
  store.claimOutcome(id, { state: "pending", to, host: "codex", direct: true });
  store.writeJson(join(store.messageDir(id), "job.json"), { msgId: id, threadId: to, text });
  store.recordOutcome(id, { state, queue: { item, rollout, offset: 0, clientId: id, digest: digest(text) } });
  const requests = [{ to, messageId: id, included: [] }];
  store.database().prepare("insert into room_rounds values (?, ?, 1, ?, ?)")
    .run(randomUUID(), randomUUID(), Date.now(), JSON.stringify(replaced ? { requests: [], was: { requests } } : { requests }));
  const waiting = () => {
    const db = new DatabaseSync(join(codex, "queue_1.sqlite"), { readOnly: true });
    try {
      return db.prepare("select count(*) n from queued_items where id=?").get(item).n;
    } finally {
      db.close();
    }
  };
  return { id, waiting, withdraw: () => withdraw(store.readOutcome(id)) };
}

test("a replaced room question leaves the Codex queue, and no one is said to have handled it", async () => {
  for (const state of ["queued", "unknown"]) {
    const q = queuedQuestion({ replaced: true, state });
    assert.equal(await q.withdraw(), true);
    assert.equal(q.waiting(), 0);
    const o = outcome(q.id);
    assert.deepEqual([o.state, o.reason, o.handledAt], ["aborted", "round-replaced", undefined]);
    assert.deepEqual(receiptFacts(o), { delivery: "withdrawn", turn: "none", handling: "none", work: "unreported" });
    assert.equal(await q.withdraw(), false);
  }
});

test("a current question, and one the user edited in the queue, stay there", async () => {
  for (const how of [{ replaced: false }, { replaced: true, edited: true }]) {
    const q = queuedQuestion(how);
    assert.equal(await q.withdraw(), false);
    assert.equal(q.waiting(), 1);
    assert.equal(store.readOutcome(q.id).state, "queued");
  }
});

test("a resume says where each setting came from, and only a flag was requested", () => {
  const resume = (requested, effective) => claudeSummary({ route: "resume", requested, effective });
  assert.equal(resume({ model: { value: "opus", source: "desktop" }, effort: { value: "high", source: "foreground" } }),
    "Claude background resume, model opus (Desktop choice), effort high (kept from the conversation), effective unknown / unknown");
  assert.equal(resume({ effort: { value: "low", source: "foreground" } }, { model: "claude-ran" }),
    "Claude background resume, model left to the host, effort low (kept from the conversation), effective claude-ran / unknown");
  assert.equal(claudeSummary({ route: "inbox", entrypoint: "claude-desktop", effective: { model: "claude-ran", effort: "max" } }),
    "Claude inbox (claude-desktop), effective claude-ran / max");
});

test("a runner that writes its result and exits during a read has not lost it", (t) => {
  const id = randomUUID(), pid = 2 ** 22 + 1;
  const launch = { via: "cli", folder: home };
  store.recordOutcome(id, { state: "started", host: "codex", launch, pid });
  t.mock.method(process, "kill", () => {
    store.recordOutcome(id, { state: "done", answer: "ok" });
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  assert.deepEqual([store.readOutcome(id).state, store.readOutcome(id).answer], ["done", "ok"]);
  const lost = randomUUID();
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
  store.recordOutcome(lost, { state: "started", host: "codex", launch, pid });
  assert.equal(store.readOutcome(lost).state, "unknown");
});
