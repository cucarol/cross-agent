import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const windows = process.platform === "win32";

const socketPath = (folder, sessionId, host) => windows ? `\\\\.\\pipe\\ca-takeover-${sessionId}-${host}` : join(folder, `${host}.sock`);

function writeRecord(file, record) {
  appendFileSync(file, `${JSON.stringify(record)}\n`);
}

async function until(operation, description) {
  const deadline = Date.now() + 12_000;
  do {
    const result = await operation();
    if (result) return result;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

// Both shims use the same Node fixture. Windows needs an executable wrapper because
// Node itself interprets Claude's -p and --resume as its own options.
function fakeClaude(folder) {
  const fixture = join(folder, "fake-claude.mjs");
  writeFileSync(fixture, `
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const args = process.argv.slice(2);
const [command, flag, sessionId] = args;
if (command === "auth" && flag === "status") {
  console.log(JSON.stringify({ loggedIn: true }));
  process.exit();
}
if (command !== "-p" || flag !== "--resume") process.exit(2);
const folder = process.env.FIXTURE_ROOT;
const pid = Number(process.env.FIXTURE_LAUNCHER_PID ?? process.pid);
const text = readFileSync(0, "utf8");
const first = text.includes("first note");
const sessions = join(process.env.CLAUDE_CONFIG_DIR, "sessions");
const record = join(sessions, pid + ".json");
const transcript = process.env.FIXTURE_TRANSCRIPT;
const inbox = process.env.FIXTURE_SDK_INBOX;
const inboxKey = join(sessions, pid + "." + createHash("sha256").update(inbox.toLowerCase()).digest("hex") + ".key");
const write = (file, data) => appendFileSync(file, JSON.stringify(data) + "\\n");
const emit = (event) => console.log(JSON.stringify(event));
write(join(folder, "launches.jsonl"), { pid, sessionId, text, args });
const server = createServer((socket) => {
  socket.on("data", (data) => write(join(folder, "sdk-inbox.jsonl"), data.toString()));
});
await new Promise((resolve) => server.listen(inbox, resolve));
writeFileSync(inboxKey, JSON.stringify({ peerToken: "fixture SDK token" }));
writeFileSync(record, JSON.stringify({ pid, sessionId, cwd: folder, kind: "interactive", entrypoint: "sdk-cli", status: "busy", startedAt: Date.now(), statusUpdatedAt: Date.now(), messagingSocketPath: inbox }));
write(transcript, { sessionId, cwd: folder, type: "assistant", entrypoint: "sdk-cli", message: { stop_reason: "tool_use" }, timestamp: new Date().toISOString() });
emit({ type: "system", subtype: "init", session_id: sessionId, model: "startup-model", effort: "max" });
if (text.includes("init only")) process.exit(0);
emit({ type: "assistant", session_id: sessionId, uuid: randomUUID(), timestamp: new Date().toISOString(), perTurnEffort: "high", message: { model: "claude-opus-5-6" } });
if (text.includes("partial work")) process.exit(1);
if (text.includes("interrupted work")) {
  emit({ type: "result", session_id: sessionId, is_error: true, result: "stopped after working" });
  process.exit(1);
}
const deadline = Date.now() + 20_000;
while (first && !existsSync(join(folder, "finish-sdk")) && Date.now() < deadline) await sleep(30);
const answer = first ? "first answer" : "second from SDK";
write(transcript, { sessionId, cwd: folder, type: "assistant", entrypoint: "sdk-cli", message: { stop_reason: "end_turn", content: [{ type: "text", text: answer }] }, timestamp: new Date().toISOString() });
rmSync(record, { force: true });
rmSync(inboxKey, { force: true });
await new Promise((resolve) => server.close(resolve));
emit({ type: "result", result: answer });
`);
  if (!windows) {
    const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
    writeFileSync(join(folder, "claude"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o755 });
    return;
  }
  const source = join(folder, "launcher.cs");
  writeFileSync(source, String.raw`
using System;
using System.Diagnostics;

class FakeClaude {
  static string Quote(string arg) { return "\"" + arg.Replace("\"", "\\\"") + "\""; }
  static int Main(string[] args) {
    var node = new ProcessStartInfo(Environment.GetEnvironmentVariable("FIXTURE_NODE"));
    node.UseShellExecute = false;
    node.Arguments = Quote(Environment.GetEnvironmentVariable("FIXTURE_SCRIPT")) + " " + string.Join(" ", Array.ConvertAll(args, Quote));
    node.EnvironmentVariables["FIXTURE_LAUNCHER_PID"] = Process.GetCurrentProcess().Id.ToString();
    using (var child = Process.Start(node)) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
`);
  const csc = join(process.env.SystemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe");
  execFileSync(csc, ["/nologo", "/target:exe", `/out:${join(folder, "claude.exe")}`, source], { windowsHide: true });
}

function scenario() {
  const folder = mkdtempSync(join(tmpdir(), "ca-takeover-"));
  const config = join(folder, "fixture-config");
  const sessionId = randomUUID();
  const transcript = join(config, "projects", folder.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
  const sessions = join(config, "sessions");
  const tickets = join(folder, ".cross-agent", "turns", sessionId);
  const blocker = join(tickets, `000000000000000-${process.pid}`);
  for (const dir of [dirname(transcript), sessions, tickets]) mkdirSync(dir, { recursive: true });
  writeRecord(transcript, { type: "user", entrypoint: "claude-desktop", cwd: folder, sessionId, message: { content: "fixture history" } });
  writeFileSync(blocker, "");
  fakeClaude(folder);
  const env = {
    PATH: folder,
    HOME: folder,
    USERPROFILE: folder,
    APPDATA: join(folder, "Roaming"),
    LOCALAPPDATA: join(folder, "Local"),
    XDG_CONFIG_HOME: join(folder, ".config"),
    CODEX_HOME: join(folder, ".codex"),
    CLAUDE_CONFIG_DIR: config,
    TEMP: folder,
    TMP: folder,
    FIXTURE_ROOT: folder,
    FIXTURE_TRANSCRIPT: transcript,
    FIXTURE_SDK_INBOX: socketPath(folder, sessionId, "sdk"),
    FIXTURE_NODE: process.execPath,
    FIXTURE_SCRIPT: join(folder, "fake-claude.mjs"),
    ...(windows && { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }),
  };
  const run = (...args) => new Promise((resolve, reject) => {
    execFile(process.execPath, [bin, ...args], { cwd: folder, env, windowsHide: true, timeout: 26_000 }, (err, stdout, stderr) => {
      try {
        resolve({ code: err ? err.code : 0, result: JSON.parse(stdout) });
      } catch {
        reject(new Error(`cross-agent ${args[0]}: ${stderr || stdout || err?.message}`));
      }
    });
  });
  const launches = () => {
    const log = join(folder, "launches.jsonl");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  };
  return { folder, sessionId, transcript, sessions, blocker, run, launches };
}

async function desktop(fixture) {
  const { sessionId, folder, transcript, sessions } = fixture;
  const pipe = socketPath(folder, sessionId, "desktop");
  const record = join(sessions, `${process.pid}.json`);
  const key = join(sessions, `${process.pid}.${createHash("sha256").update(pipe.toLowerCase()).digest("hex")}.key`);
  const token = randomUUID();
  const got = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.setEncoding("utf8");
    let payload = "";
    socket.on("data", (data) => { payload += data; });
    socket.on("end", () => {
      const [auth, request] = payload.trim().split("\n").map(JSON.parse);
      got.push({ auth, request });
      const key = /<answer-([\w-]+)>/.exec(request.message.content)?.[1];
      const reply = key ? `<answer-${key}>second from Desktop</answer-${key}>` : "second from Desktop";
      const stamp = { sessionId, timestamp: new Date().toISOString() };
      writeRecord(transcript, { ...stamp, type: "user", origin: { kind: "peer", msg_id: request.msg_id }, promptId: randomUUID(), message: request.message });
      writeRecord(transcript, { ...stamp, type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: reply }] } });
      writeRecord(transcript, { ...stamp, type: "system", subtype: "turn_duration" });
      socket.end();
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(pipe, resolve));
  writeFileSync(key, JSON.stringify({ peerToken: token }));
  writeFileSync(record, JSON.stringify({ pid: process.pid, sessionId, cwd: folder, kind: "interactive", entrypoint: "claude-desktop", status: "idle", startedAt: Date.now(), statusUpdatedAt: Date.now(), messagingSocketPath: pipe }));
  return { got, token, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("a queued Claude resume moves to Desktop without rerunning the first send", async () => {
  const fixture = scenario();
  const { folder, sessionId, blocker, run, launches } = fixture;
  const firstId = randomUUID();
  const secondId = randomUUID();
  const overlapId = randomUUID();
  const send = (id, note) => run("send", sessionId, "--id", id, "--as", "fixture sender", "--wait", "20", "--json", note);
  const status = async (id) => (await run("status", id, "--json")).result;
  const callers = [];
  let foreground;
  try {
    callers.push(send(firstId, "first note"));
    await until(async () => (await status(firstId).catch(() => null))?.state === "waiting", "first stopped send to take a ticket");
    callers.push(send(secondId, "second note"));
    await until(async () => (await status(secondId).catch(() => null))?.state === "waiting", "second stopped send to take a ticket");
    assert.deepEqual(launches(), []);
    rmSync(blocker);
    await until(async () => (await status(firstId)).state === "started", "first headless turn to start");
    foreground = await desktop(fixture);
    const overlap = (await run("list", "--json")).result.filter((entry) => entry.id === sessionId);
    const firstWhileSplit = await status(firstId);
    const secondWhileSplit = await status(secondId);
    const duringOverlap = await run("send", sessionId, "--id", overlapId, "--as", "fixture sender", "--no-reply", "--json", "overlap probe");
    const overlapReceipt = await status(overlapId);
    writeFileSync(join(folder, "finish-sdk"), "");
    const [first, second] = await Promise.all(callers);
    const [firstFinal, secondFinal] = await Promise.all([status(firstId), status(secondId)]);

    assert.deepEqual(launches().map(({ text }) => text.includes("first note") ? "first" : "second"), ["first"], JSON.stringify({ second, secondFinal, overlap }));
    assert.equal(foreground.got.length, 1);
    const [{ auth, request }] = foreground.got;
    assert.deepEqual(auth, { type: "auth", token: foreground.token });
    assert.equal(request.msg_id, secondId);
    assert.match(request.message.content, /second note/);
    assert.doesNotMatch(request.message.content, /first note/);
    assert.match(request.message.content, /<answer-[\w-]+>/);
    assert.equal(overlap.length, 1);
    assert.equal(duringOverlap.code, 1);
    assert.equal(duringOverlap.result.reason, "claude-overlap");
    assert.equal(overlapReceipt.to, sessionId);
    assert.equal(overlapReceipt.host, "claude-code");
    assert.equal(overlapReceipt.receipt.delivery, "failed");
    assert.equal(existsSync(join(folder, "sdk-inbox.jsonl")), false);
    assert.equal(firstWhileSplit.state, "started");
    assert.equal(firstWhileSplit.receipt.turn, "running");
    assert.equal(firstWhileSplit.turn?.lost, undefined);
    assert.equal(secondWhileSplit.state, "waiting");
    assert.equal(secondWhileSplit.receipt.delivery, "pending");
    assert.deepEqual([first, second].map(({ code, result }) => [code, result.messageId, result.answer]), [[0, firstId, "first answer"], [0, secondId, "second from Desktop"]]);
    assert.equal(firstFinal.answer, "first answer");
    assert.equal(secondFinal.answer, "second from Desktop");
    assert.ok(secondFinal.turn.enteredAt);
  } finally {
    rmSync(blocker, { force: true });
    writeFileSync(join(folder, "finish-sdk"), "");
    await Promise.allSettled(callers);
    await foreground?.close();
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("a send made during a managed resume waits for its own turn instead of entering a temporary inbox", async () => {
  const { folder, sessionId, blocker, run, launches } = scenario();
  const id = randomUUID();
  const status = async (key) => (await run("status", key, "--json")).result;
  rmSync(blocker);
  const first = run("send", sessionId, "--id", id, "--as", "fixture", "--wait", "20", "--json", "first note");
  try {
    await until(async () => (await status(id).catch(() => null))?.state === "started", "the first resume");
    const next = await run("send", sessionId, "--as", "fixture", "--event", "second", "--json", "second note");
    assert.equal(next.result.state, "waiting");
    const again = await run("send", sessionId, "--as", "fixture", "--event", "second", "--json", "duplicate");
    assert.equal(again.result.messageId, next.result.messageId);
    assert.equal(again.result.reused, true);
    writeFileSync(join(folder, "finish-sdk"), "");
    assert.equal((await first).result.answer, "first answer");
    await until(async () => (await status(next.result.messageId)).state === "done", "the second resume");
    assert.equal(launches().length, 2);
    assert.match(launches()[1].text, /second note/);
    assert.equal(existsSync(join(folder, "sdk-inbox.jsonl")), false);
  } finally {
    writeFileSync(join(folder, "finish-sdk"), "");
    await first;
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("an explicit Claude error after work began is an aborted turn, not a failed delivery", async () => {
  const { folder, sessionId, blocker, run } = scenario();
  try {
    rmSync(blocker);
    const { result } = await run("send", sessionId, "--as", "fixture", "--wait", "8", "--json", "interrupted work");
    assert.equal(result.state, "aborted");
    assert.equal(result.receipt.delivery, "confirmed");
    assert.equal(result.receipt.turn, "aborted");
    assert.equal(result.receipt.work, "unreported");
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("a Claude process without a result cannot confirm delivery by starting or disprove it by dying", async () => {
  const { folder, sessionId, blocker, run, launches } = scenario();
  try {
    rmSync(blocker);
    for (const [text, expected] of [["init only", "unknown"], ["partial work", "confirmed"]]) {
      const attempt = () => run("send", sessionId, "--as", "fixture", "--event", text, "--json", text);
      const first = await attempt();
      const final = await until(async () => {
        const { result } = await run("status", first.result.messageId, "--json");
        return !["started", "pending"].includes(result.state) && result;
      }, text);
      assert.equal(final.state, "unknown");
      assert.equal(final.receipt.delivery, expected);
      assert.equal(final.receipt.turn, "unknown");
      assert.equal(final.receipt.work, "unreported");
      const retry = await attempt();
      assert.equal(retry.result.messageId, first.result.messageId);
      assert.equal(retry.result.reused, true);
    }
    assert.equal(launches().length, 2);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("a stopped Claude session distinguishes inherited, explicit, and effective settings", async () => {
  const { folder, sessionId, transcript, blocker, run, launches } = scenario();
  const inheritedId = randomUUID();
  const explicitId = randomUUID();
  const send = (id, flags) => run("send", sessionId, "--id", id, "--as", "fixture sender", "--wait", "20", "--json", ...flags, "check settings");
  const status = async (id) => (await run("status", id, "--json")).result;
  try {
    writeRecord(transcript, {
      sessionId, type: "assistant", entrypoint: "claude-desktop", isSidechain: false, timestamp: new Date().toISOString(),
      perTurnEffort: "medium", effort: "high", requestedModel: "claude-sonnet-test", message: { model: "claude-sonnet-test" },
    });
    rmSync(blocker);
    const inherited = await send(inheritedId, []);
    const explicit = await send(explicitId, ["--effort", "xhigh", "--model", "claude-opus-5-6"]);
    const [inheritedFinal, explicitFinal] = await Promise.all([status(inheritedId), status(explicitId)]);
    const option = (args, flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

    assert.deepEqual([inherited, explicit].map(({ code, result }) => [code, result.messageId]), [[0, inheritedId], [0, explicitId]]);
    assert.deepEqual(launches().map(({ args }) => [option(args, "--model"), option(args, "--effort")]), [["claude-sonnet-test", "high"], ["claude-opus-5-6", "xhigh"]]);
    assert.deepEqual(inheritedFinal.claude.requested, { model: { value: "claude-sonnet-test", source: "foreground" }, effort: { value: "high", source: "foreground" } });
    assert.deepEqual(explicitFinal.claude.requested, { model: { value: "claude-opus-5-6", source: "explicit" }, effort: { value: "xhigh", source: "explicit" } });
    for (const outcome of [inheritedFinal, explicitFinal]) {
      assert.deepEqual(outcome.claude.effective, { model: "claude-opus-5-6", effort: "high" });
    }
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
