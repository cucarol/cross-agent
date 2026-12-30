import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
// A Unix socket path is limited to about 104 bytes on macOS, whose temp folder is long, so the
// test home sits in /tmp outside Windows.
const home = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "cross-agent-test-"));
after(() => rmSync(home, { recursive: true, force: true }));

// Every host's files are looked up under the user's home, so a fresh home holds no sessions.
function testEnv(env) {
  const base = { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), XDG_CONFIG_HOME: join(home, ".config") };
  for (const k of ["CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CONFIG_DIR", "CODEX_THREAD_ID", "CODEX_HOME", "ANTIGRAVITY_CONVERSATION_ID"]) delete base[k];
  return { ...base, ...env };
}

function run(args, { env = {}, input, cwd } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [bin, ...args], { env: testEnv(env), cwd, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
    if (input !== undefined) child.stdin.end(input);
  });
}

function linkOrCopy(from, to) {
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

// An inbox is a named pipe on Windows and a Unix socket elsewhere.
const pipeName = (tag) =>
  process.platform === "win32"
    ? `\\\\.\\pipe\\cross-agent-test-${tag}-${randomBytes(4).toString("hex")}`
    : join(home, `${tag}-${randomBytes(4).toString("hex")}.sock`);

// Listens on an inbox and hands each connection's first lines to `onLines`.
function pipeServer(path, lines, onLines) {
  const got = [];
  const server = createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8").on("data", (c) => {
      buf += c;
      const parts = buf.split("\n");
      if (parts.length > lines) {
        got.push(parts.slice(0, lines).map((l) => JSON.parse(l)));
        onLines?.(sock, got.at(-1));
      }
    });
    sock.on("error", () => {});
  });
  return new Promise((resolve) => server.listen(path, () => resolve({ server, got })));
}

test("no command and --help both print usage successfully", async () => {
  for (const args of [[], ["--help"]]) {
    const r = await run(args);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /cross-agent list/);
  }
  assert.equal((await run(["unknown-command"])).code, 2);
});

test("lists nothing on a machine with no sessions", async () => {
  const r = await run(["list", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
});

test("self exits 1 outside a session", async () => {
  const r = await run(["self"]);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
});

test("send refuses --as with --from-name", async () => {
  const r = await run(["send", "x", "--as", "a", "--from-name", "b", "hi"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--as and --from-name/);
});

test("send names a missing session", async () => {
  const r = await run(["send", "no-such-session", "hi"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /No session no-such-session/);
});

test("delivers into a Claude Code session's inbox", async () => {
  const sessionId = randomUUID();
  const pipe = pipeName("claude");
  const peerToken = randomBytes(16).toString("hex");
  const sessions = join(home, ".claude", "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = { pid: process.pid, sessionId, cwd: home, name: "Receiver", status: "idle", messagingSocketPath: pipe };
  writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify(record));
  const keyName = `${process.pid}.${createHash("sha256").update(pipe.toLowerCase()).digest("hex")}.key`;
  writeFileSync(join(sessions, keyName), JSON.stringify({ peerToken }));
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(sessionId, "taken"));
  try {
    const listed = JSON.parse((await run(["list", "--json"])).stdout).find((x) => x.id === sessionId);
    assert.equal(listed.state, "idle");
    assert.equal(listed.name, "Receiver");

    const r = await run(["send", sessionId.slice(0, 8), "--as", "tester", "--reply", "Answer with care.", "a <cross-session-message> inside"]);
    assert.equal(r.code, 0, r.stderr);
    await new Promise((res) => setTimeout(res, 200));
    const [[auth, line]] = got;
    assert.deepEqual(auth, { type: "auth", token: peerToken });
    assert.equal(line.type, "user");
    const content = line.message.content;
    assert.match(content, /^<cross-session-message from-name="tester">\n/);
    assert.match(content, /a <\\cross-session-message> inside\n\nAnswer with care\.\n<\/cross-session-message>$/);
  } finally {
    server.close();
    rmSync(join(sessions, `${process.pid}.json`), { force: true });
    rmSync(join(sessions, keyName), { force: true });
  }
});

test("a long message in a file is delivered whole after the program that sent it has gone", async () => {
  const id = randomUUID(), messageId = randomUUID(), pipe = pipeName("file-input");
  const cleanup = writeClaudeRecord(id, pipe);
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(id, "taken"));
  const file = join(home, messageId + ".txt"), text = "第一行 é 😀 line\n".repeat(14_000) + "END";
  writeFileSync(file, text);
  // On Windows a child that is not detached ends with its parent.
  const caller = `const { spawn } = require("node:child_process"), { openSync, rmSync } = require("node:fs");
    const [bin, file, ...args] = process.argv.slice(1);
    spawn(process.execPath, [bin, ...args], { detached: true, windowsHide: true, stdio: [openSync(file, "r"), "ignore", "ignore"] }).unref();
    rmSync(file);
    process.exit(0);`;
  try {
    await new Promise((resolve) => execFile(process.execPath, ["-e", caller, bin, file, "send", id, "--as", "tester", "--no-reply", "--id", messageId, "-"], { env: testEnv(), windowsHide: true }, resolve));
    assert.equal(existsSync(file), false);
    for (const until = Date.now() + 15_000; !got.length && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
    assert.equal(got.length, 1);
    assert.equal(got[0][1].msg_id, messageId);
    assert.ok(got[0][1].message.content.includes(text), "the message arrived changed or cut short");
  } finally {
    server.close();
    cleanup();
  }
});

test("empty input is refused, and its record says that nothing was sent", async () => {
  const id = randomUUID(), pipe = pipeName("empty-input");
  const cleanup = writeClaudeRecord(id, pipe);
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(id, "taken"));
  const attached = join(home, "only-a-file.txt");
  writeFileSync(attached, "content");
  try {
    for (const input of ["", " \n"]) {
      const messageId = randomUUID();
      const r = await run(["send", id, "--as", "tester", "--json", "--id", messageId, "-"], { input });
      assert.equal(r.code, 1);
      const saved = JSON.parse((await run(["status", messageId, "--json"])).stdout);
      for (const o of [JSON.parse(r.stdout), saved]) assert.deepEqual([o.state, o.reason, o.receipt.delivery], ["failed", "empty-message", "failed"]);
    }
    assert.equal(got.length, 0);
    assert.equal((await run(["send", id, "--as", "tester", "--file", attached, ""])).code, 0);
    assert.equal(got.length, 1);
  } finally {
    server.close();
    cleanup();
  }
});

test("one Claude conversation, two writers: refuse both inboxes and keep the exact receiver on the receipt", async () => {
  const id = randomUUID(), sdk = pipeName("sdk"), app = pipeName("app");
  const sessions = join(home, ".claude", "sessions");
  const cleanup = writeClaudeRecord(id, app);
  const record = (pid, entrypoint, status, pipe) => {
    const file = join(sessions, pid + ".json");
    writeFileSync(file, JSON.stringify({ pid, sessionId: id, cwd: home, entrypoint, status, messagingSocketPath: pipe }));
    return file;
  };
  record(process.pid, "claude-desktop", "idle", app);
  const other = record(process.ppid, "sdk-cli", "busy", sdk);
  const { server, got } = await pipeServer(app, 2, claudeAnswers(id, "taken"));
  try {
    const send = async (target) => JSON.parse((await run(["send", target, "--json", "--as", "test", "one task"])).stdout);
    const refused = await send(id);
    const saved = JSON.parse((await run(["status", refused.messageId, "--json"])).stdout);
    for (const r of [saved, refused]) {
      assert.deepEqual([r.state, r.host, r.to, r.reason], ["failed", "claude-code", id, "claude-overlap"]);
      assert.equal(r.receipt.delivery, "failed");
    }
    const rows = JSON.parse((await run(["list", "--json"])).stdout).filter(s => s.id === id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, "busy");
    assert.equal(rows[0].claude.route, "overlap");
    assert.deepEqual(rows[0].claude.writers.map(w => w.entrypoint).sort(), ["claude-desktop", "sdk-cli"]);
    assert.match((await run(["list"])).stdout, /overlap/);
    assert.equal((await send(id.slice(0, 12))).reason, "claude-overlap");
    const event = async () => JSON.parse((await run(["send", id, "--json", "--as", "test", "--event", "one", "one task"])).stdout);
    const blocked = await event();
    assert.equal(blocked.reason, "claude-overlap");
    assert.equal(got.length, 0);
    rmSync(other);
    const delivered = await event();
    assert.equal(delivered.state, "delivered");
    assert.notEqual(delivered.messageId, blocked.messageId);
    assert.equal((await event()).messageId, delivered.messageId);
    assert.equal(JSON.parse((await run(["status", blocked.messageId, "--json"])).stdout).reason, "claude-overlap");
    assert.deepEqual(got.map(pair => pair[1].msg_id), [delivered.messageId]);
  } finally {
    server.close();
    rmSync(other, { force: true });
    cleanup();
  }
});

test("live Claude rejects a model or effort change instead of dispatching it as text", async () => {
  const id = randomUUID(), pipe = pipeName("live-settings");
  const cleanup = writeClaudeRecord(id, pipe);
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(id, "taken"));
  try {
    for (const option of [["--effort", "xhigh"], ["--model", "claude-opus-5-6"]]) {
      const r = await run(["send", id, "--json", "--as", "test", ...option, "do not dispatch"]);
      assert.equal(r.code, 1);
      const record = JSON.parse(r.stdout);
      assert.deepEqual([record.reason, record.to, record.host], ["start-only", id, "claude-code"]);
    }
    assert.equal(got.length, 0);
  } finally {
    server.close();
    cleanup();
  }
});

test("desktop-only delivery never wakes a stopped session or selects a terminal", async () => {
  const id = randomUUID(), pipe = pipeName("desktop-only");
  const file = join(home, ".claude", "sessions", process.pid + ".json");
  writeTranscript(home.replace(/[^A-Za-z0-9]/g, "-"), id, [{ type: "user", sessionId: id, cwd: home, entrypoint: "claude-desktop" }]);
  const send = async () => JSON.parse((await run(["send", id, "--desktop", "--json", "--as", "test", "active app only"], { env: { PATH: home } })).stdout);
  const stopped = await send();
  assert.equal(stopped.reason, "desktop-app");
  const cleanup = writeClaudeRecord(id, pipe);
  const record = JSON.parse(readFileSync(file, "utf8"));
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(id, "taken"));
  try {
    for (const [entrypoint, reason] of [["sdk-cli", "claude-background"], ["cli", "claude-desktop-required"], ["claude-desktop"]]) {
      writeFileSync(file, JSON.stringify({ ...record, entrypoint }));
      const result = await send();
      assert.deepEqual([result.state, result.reason], [reason ? "failed" : "delivered", reason]);
    }
    assert.equal(got.length, 1);
    assert.doesNotMatch(got[0][1].message.content, /--desktop/);
  } finally {
    server.close();
    cleanup();
  }
});

test("tells Claude Code that the sender bypasses prompts only when the sender does", async () => {
  const sessionId = randomUUID();
  const pipe = pipeName("claude-mode");
  const sessions = join(home, ".claude", "sessions");
  mkdirSync(sessions, { recursive: true });
  const recordFile = join(sessions, `${process.pid}.json`);
  const keyFile = join(sessions, `${process.pid}.${createHash("sha256").update(pipe.toLowerCase()).digest("hex")}.key`);
  writeFileSync(recordFile, JSON.stringify({ pid: process.pid, sessionId, cwd: home, name: "Receiver", status: "idle", messagingSocketPath: pipe }));
  writeFileSync(keyFile, JSON.stringify({ peerToken: "token" }));
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(sessionId, "taken"));
  const { threadId } = fakeCodex();
  const db = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
  const claims = async (sandbox, approval, args = []) => {
    db.prepare("update threads set sandbox_policy = ?, approval_mode = ? where id = ?").run(sandbox, approval, threadId);
    const r = await run(["send", sessionId, ...args, "hello"], { env: { CODEX_THREAD_ID: threadId } });
    assert.equal(r.code, 0, r.stderr);
    return /^<cross-session-message [^>]*from-mode="bypass"/.test(got.at(-1)[1].message.content);
  };
  try {
    assert.equal(await claims('{"type":"disabled"}', "never"), true);
    assert.equal(await claims('{"type":"danger-full-access"}', "never"), true);
    assert.equal(await claims('{"type":"disabled"}', "never", ["--as", "tester"]), true);
    assert.equal(await claims('{"type":"disabled"}', "on-request"), false);
    assert.equal(await claims('{"type":"workspace-write"}', "never"), false);
    assert.equal(await claims('{"type":"workspace-write"}', "never", ["--as", "tester"]), false);
    assert.equal(await claims("", "never"), false);
  } finally {
    db.close();
    server.close();
    rmSync(recordFile, { force: true });
    rmSync(keyFile, { force: true });
  }
});

test("a Claude session says it bypasses prompts throughout a long turn, and only for a turn that does", async () => {
  const receiver = randomUUID(), sender = randomUUID();
  const pipe = pipeName("claude-long-turn"), own = pipeName("claude-long-turn-sender");
  const sessions = join(home, ".claude", "sessions");
  mkdirSync(sessions, { recursive: true });
  const receiverFile = join(sessions, `${process.pid}.json`), senderFile = join(sessions, `${process.ppid}.json`);
  const keyFile = join(sessions, `${process.pid}.${createHash("sha256").update(pipe.toLowerCase()).digest("hex")}.key`);
  writeFileSync(receiverFile, JSON.stringify({ pid: process.pid, sessionId: receiver, cwd: home, name: "Receiver", status: "idle", messagingSocketPath: pipe }));
  writeFileSync(senderFile, JSON.stringify({ pid: process.ppid, sessionId: sender, cwd: home, name: "Sender", status: "busy", messagingSocketPath: own }));
  writeFileSync(keyFile, JSON.stringify({ peerToken: "token" }));
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(receiver, "taken"));
  const said = (permissionMode) => ({ type: "user", cwd: home, origin: { kind: "human" }, permissionMode, message: { role: "user", content: "hi" } });
  const claims = async (rows, stated) => {
    writeTranscript("Long-sender", sender, rows);
    const r = await run(["send", receiver, "--as", "tester", "hello"], { env: { CLAUDE_CODE_MESSAGING_SOCKET: own, CROSS_AGENT_CLAUDE_MODE: stated } });
    assert.equal(r.code, 0, r.stderr);
    return /^<cross-session-message [^>]*from-mode="bypass"/.test(got.at(-1)[1].message.content);
  };
  try {
    assert.equal(await claims([said("bypassPermissions"), ...longWork(sender, 1), said("bypassPermissions"), ...longWork(sender, 3)]), true);
    assert.equal(await claims([said("bypassPermissions"), ...longWork(sender, 1), said("default"), ...longWork(sender, 3)]), false);
    const slashCommand = said();
    assert.equal(await claims([slashCommand]), false);
    assert.equal(await claims([slashCommand], `${sender} bypassPermissions`), true);
    assert.equal(await claims([said("bypassPermissions")], `${sender} default`), false, "changed during the turn");
    assert.equal(await claims([said("default")], `${randomUUID()} bypassPermissions`), false, "another session's mode");
  } finally {
    server.close();
    for (const f of [receiverFile, senderFile, keyFile]) rmSync(f, { force: true });
  }
});

test("leaves an ordinary message between two running sessions of one Claude account to Claude Code", async () => {
  const receiver = randomUUID(), sender = randomUUID(), folder = join(home, "peers");
  const pipe = pipeName("claude-peer"), own = pipeName("claude-peer-sender");
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(receiver, "taken"));
  const files = [], attached = join(home, "peer notes.txt");
  writeFileSync(attached, "notes");
  const record = (pid, configDir, r) => {
    const dir = join(home, configDir, "sessions");
    mkdirSync(dir, { recursive: true });
    const inbox = r.messagingSocketPath;
    files.push(join(dir, `${pid}.json`), join(dir, `${pid}.${createHash("sha256").update(inbox.toLowerCase()).digest("hex")}.key`));
    writeFileSync(files.at(-2), JSON.stringify({ pid, cwd: folder, status: "idle", entrypoint: "claude-desktop", ...r }));
    writeFileSync(files.at(-1), JSON.stringify({ peerToken: "token" }));
  };
  const clear = () => files.splice(0).forEach((f) => rmSync(f, { force: true }));
  const send = async (from, args = []) => {
    clear();
    record(process.pid, ".claude", { sessionId: receiver, name: "Receiver", messagingSocketPath: pipe });
    record(process.ppid, from.configDir ?? ".claude", { sessionId: sender, name: from.name ?? "Sender", messagingSocketPath: own, entrypoint: from.entrypoint ?? "cli" });
    const before = got.length;
    const r = await run(["send", receiver, ...args, "--json", "hello"], { env: { CLAUDE_CODE_MESSAGING_SOCKET: own } });
    return { ...JSON.parse(r.stdout), code: r.code, arrived: got.length > before };
  };
  try {
    for (const args of [[], ["--no-reply"], ["--from-name", "Someone"], ["--desktop"]]) {
      const refused = await send({}, args);
      assert.equal(refused.reason, "use-host-messaging", args.join(" "));
      assert.match(refused.detail, /SendMessage to "Receiver"/);
      assert.equal(refused.code, 1);
      assert.equal(refused.arrived, false);
    }
    for (const [why, from, args] of [
      ["a program", {}, ["--as", "cue"]],
      ["a result to report", {}, ["--work"]],
      ["an answer to collect", {}, ["--wait", "0"]],
      ["a copy of a file", {}, ["--file", attached]],
      ["a name that two sessions share", { name: "Receiver" }],
      ["another account", { configDir: ".claude-other" }],
      ["a sender without a window", { entrypoint: "sdk-cli" }],
    ]) {
      const sent = await send(from, args);
      assert.equal(sent.arrived, true, `${why}: ${sent.detail}`);
      assert.notEqual(sent.state, "failed", why);
      const reply = /^To reply: .*$/m.exec(got.at(-1)[1].message.content)?.[0];
      if (why === "a copy of a file" || why === "a name that two sessions share") assert.equal(reply, "To reply: SendMessage to the from address of this message.", why);
      if (why === "another account") assert.match(reply, new RegExp(`cross-agent\\.mjs" send ${sender} `), why);
    }
  } finally {
    clear();
    server.close();
    rmSync(join(home, ".claude-other"), { recursive: true, force: true });
  }
});

test("an agy conversation bypasses prompts by its terminal's flag, or in the app by the Turbo preset", async () => {
  const sessionId = randomUUID();
  const id = randomUUID();
  const pipe = pipeName("agy-mode");
  const sessions = join(home, ".claude", "sessions");
  const config = join(home, ".gemini", "config");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(join(config, "projects"), { recursive: true });
  const recordFile = join(sessions, `${process.pid}.json`);
  const keyFile = join(sessions, `${process.pid}.${createHash("sha256").update(pipe.toLowerCase()).digest("hex")}.key`);
  writeFileSync(recordFile, JSON.stringify({ pid: process.pid, sessionId, cwd: home, name: "Receiver", status: "idle", messagingSocketPath: pipe }));
  writeFileSync(keyFile, JSON.stringify({ peerToken: "token" }));
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(sessionId, "taken"));
  // The host is told by the name of the program that started the shell.
  const start = "require('node:child_process').spawn(process.env.TEST_NODE, JSON.parse(process.env.TEST_ARGS), { stdio: 'inherit' }).on('close', (code) => process.exit(code))";
  const claims = async (host, args = [], settings = {}, project = {}) => {
    writeFileSync(join(config, "config.json"), JSON.stringify({ userSettings: settings }));
    writeFileSync(join(config, "projects", "p1.json"), JSON.stringify(project));
    const program = join(home, process.platform === "win32" ? `${host}.exe` : host);
    if (!existsSync(program)) linkOrCopy(process.execPath, program);
    const before = got.length;
    const code = await new Promise((resolve) => execFile(program, ["-e", start, "--", ...args], { windowsHide: true, env: testEnv({
      ANTIGRAVITY_CONVERSATION_ID: id, ANTIGRAVITY_PROJECT_ID: "p1", TEST_NODE: process.execPath, TEST_ARGS: JSON.stringify([bin, "send", sessionId, "hello"]),
    }) }, (err) => resolve(err ? err.code : 0)));
    assert.equal(code, 0);
    assert.equal(got.length, before + 1);
    return /^<cross-session-message [^>]*from-mode="bypass"/.test(got.at(-1)[1].message.content);
  };
  const turbo = { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" };
  try {
    assert.equal(await claims("agy", ["--dangerously-skip-permissions"]), true);
    assert.equal(await claims("agy", [], turbo), false);
    assert.equal(await claims("language_server", [], turbo), true);
    assert.equal(await claims("language_server", [], { permissionPreset: "AGENT_PERMISSION_PRESET_AUTO" }), false);
    assert.equal(await claims("language_server", [], { ...turbo, globalPermissionGrants: { ask: ["command(git)"] } }), false);
    assert.equal(await claims("language_server", [], turbo, { permissionGrants: { permissionGrants: { deny: ["command(rm)"] } } }), false);
  } finally {
    server.close();
    rmSync(recordFile, { force: true });
    rmSync(keyFile, { force: true });
    rmSync(config, { recursive: true, force: true });
  }
});

test("a session does not send to itself", async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity", id, { title: "Sender" });
  const r = await run(["send", id, "hi"], { env: { ANTIGRAVITY_CONVERSATION_ID: id } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /That is this session/);
});

// A stopped session's transcript: Claude Code keeps one per session under ~/.claude/projects.
function writeTranscript(project, sessionId, lines) {
  const dir = join(home, ".claude", "projects", project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

test("lists a stopped Claude Code session from its transcript, once", async () => {
  const sessionId = randomUUID();
  const lines = [
    { type: "user", sessionId, cwd: join(home, "project"), permissionMode: "default", message: { role: "user", content: "hi" } },
    { type: "custom-title", customTitle: "Old title", sessionId },
    { type: "custom-title", customTitle: "Stopped session", sessionId },
  ];
  writeTranscript("A-project", sessionId, lines);
  writeTranscript("B-project", sessionId, lines);
  const found = JSON.parse((await run(["list", "--json"])).stdout).filter((x) => x.id === sessionId);
  assert.equal(found.length, 1);
  assert.equal(found[0].host, "claude-code");
  assert.equal(found[0].state, "stopped");
  assert.equal(found[0].archived, undefined);
  assert.equal(found[0].name, "Stopped session");
  assert.equal(found[0].folder, join(home, "project"));
  assert.equal(found[0].native.permissionMode, "default");

  const inOther = JSON.parse((await run(["list", "--json", "--folder", join(home, "elsewhere")])).stdout);
  assert.equal(inOther.some((x) => x.id === sessionId), false);
});

// What Claude Code writes while it works in one turn, about `mb` megabytes of it. No row says the turn's mode again.
const longWork = (sessionId, mb) => Array.from({ length: mb * 4 }, () => (
  { type: "assistant", sessionId, message: { role: "assistant", content: [{ type: "text", text: "x".repeat(256 * 1024) }] } }));

test("reads the mode, title and folder of the latest turn however much was written in it", async () => {
  const said = (permissionMode, folder = "project") => (
    { type: "user", cwd: join(home, folder), origin: { kind: "human" }, ...(permissionMode && { permissionMode }), message: { role: "user", content: "hi" } });
  const title = (customTitle) => ({ type: "custom-title", customTitle });
  const cases = {
    bypasses: ["bypassPermissions", [said("default", "old"), title("Old"), ...longWork("a", 2), title("New"), said("bypassPermissions"), ...longWork("a", 3)]],
    "no longer bypasses": ["default", [said("bypassPermissions", "old"), title("Old"), ...longWork("a", 2), title("New"), said("default"), ...longWork("a", 3)]],
    "opened by a slash command": [undefined, [said("bypassPermissions", "old"), title("Old"), title("New"), said(), ...longWork("a", 3)]],
  };
  const ids = {};
  for (const [name, [, rows]] of Object.entries(cases)) writeTranscript("Long-turns", ids[name] = randomUUID(), rows);
  // What an earlier version read from a file that has not changed since is not used.
  const file = join(home, ".claude", "projects", "Long-turns", `${ids["no longer bypasses"]}.jsonl`);
  const { size, mtimeMs } = statSync(file);
  mkdirSync(join(home, ".cross-agent"), { recursive: true });
  const cacheFile = join(home, ".cross-agent", "transcripts.json");
  writeFileSync(cacheFile, JSON.stringify({ [file]: { size, mtime: mtimeMs, info: { title: "Old", permissionMode: "bypassPermissions", lastUse: null } } }));
  const list = JSON.parse((await run(["list", "--json"])).stdout);
  for (const [name, [mode]] of Object.entries(cases)) {
    const found = list.find((x) => x.id === ids[name]);
    assert.equal(found.native.permissionMode, mode, name);
    assert.equal(found.name, "New", name);
    assert.equal(found.folder, join(home, "project"), name);
  }
});

test("lists a stopped Claude Code session kept under another Claude account", async () => {
  const sessionId = randomUUID();
  const configDir = join(home, ".claude-second");
  const dir = join(configDir, "projects", "A-project");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), JSON.stringify({ type: "user", sessionId, cwd: join(home, "project"), message: { role: "user", content: "hi" } }) + "\n");
  const found = JSON.parse((await run(["list", "--json"])).stdout).filter((x) => x.id === sessionId);
  assert.equal(found.length, 1);
  assert.equal(found[0].native.configDir, configDir);
  assert.equal(found[0].name, null);
});

test("a stopped Claude Code session without the Claude CLI is not delivered to", async () => {
  const sessionId = randomUUID();
  writeTranscript("A-project", sessionId, [{ type: "user", sessionId, cwd: home, entrypoint: "cli", message: { role: "user", content: "hi" } }]);
  const emptyBin = join(home, "empty-bin");
  mkdirSync(emptyBin, { recursive: true });
  const r = await run(["send", sessionId, "--as", "tester", "hi"], { env: { PATH: emptyBin, APPDATA: home } });
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim(), `Claude Code session ${sessionId} is not running and the Claude CLI is not installed, so the message was not delivered.`);
});

function claudeLog(sessionId) {
  return join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-"), sessionId + ".jsonl");
}

function claudeAnswers(sessionId, how) {
  const file = claudeLog(sessionId);
  return (sock, [, line]) => {
    const content = line.message.content;
    const name = /from-name="([^"]*)"/.exec(content)[1];
    const first = content.split("\n")[1];
    const origin = { kind: "peer", msg_id: line.msg_id };
    const entry =
      how === "held" || how === "legacy-hold"
        ? { type: "system", origin: how === "held" ? origin : undefined, subtype: "informational", level: "warning", content: `Held peer message \u2014 from an unidentified session (peer claims name: ${name}); preview: \u00ab${first}\u00bb \u2014 not delivered to Claude (1 held). The sending session's permission mode class doesn't match this session's.` }
        : { type: "user", sessionId, origin, message: { role: "user", content } };
    mkdirSync(join(file, ".."), { recursive: true });
    appendFileSync(file, JSON.stringify(entry) + "\n");
  };
}

function writeClaudeRecord(sessionId, pipe, { key = true } = {}) {
  const sessions = join(home, ".claude", "sessions");
  mkdirSync(sessions, { recursive: true });
  const record = join(sessions, `${process.pid}.json`);
  writeFileSync(record, JSON.stringify({ pid: process.pid, sessionId, cwd: home, status: "idle", messagingSocketPath: pipe }));
  const keyFile = join(sessions, `${process.pid}.${createHash("sha256").update(pipe.toLowerCase()).digest("hex")}.key`);
  if (key) writeFileSync(keyFile, JSON.stringify({ peerToken: randomBytes(16).toString("hex") }));
  return () => {
    rmSync(record, { force: true });
    rmSync(keyFile, { force: true });
  };
}

test("delivers into a Claude Code inbox with no key file outside Windows", { skip: process.platform === "win32" }, async () => {
  const sessionId = randomUUID();
  const pipe = pipeName("claude-nokey");
  const answer = claudeAnswers(sessionId, "taken");
  const { server, got } = await pipeServer(pipe, 1, (sock, [line]) => answer(sock, [undefined, line]));
  const cleanup = writeClaudeRecord(sessionId, pipe, { key: false });
  try {
    const r = await run(["send", sessionId, "--as", "tester", "no key"]);
    assert.equal(r.code, 0, r.stderr);
    await new Promise((res) => setTimeout(res, 200));
    const [[line]] = got;
    assert.equal(line.type, "user");
    assert.match(line.message.content, /no key/);
  } finally {
    server.close();
    cleanup();
  }
});

test("refuses a Claude Code inbox with no key file on Windows", { skip: process.platform !== "win32" }, async () => {
  const sessionId = randomUUID();
  const cleanup = writeClaudeRecord(sessionId, pipeName("claude-nokey"), { key: false });
  try {
    const r = await run(["send", sessionId, "--as", "tester", "no key"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /has no inbox key/);
  } finally {
    cleanup();
  }
});

// An agy conversation as the terminal ("antigravity-cli") or the app ("antigravity") stores it.
function writeAgyConversation(store, id, { title, archived, workspace, fresh } = {}) {
  const root = join(home, ".gemini", store);
  mkdirSync(join(root, "conversations"), { recursive: true });
  writeFileSync(join(root, "conversations", `${id}.db`), "");
  if (!fresh) {
    const logs = join(root, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "transcript_full.jsonl"), "");
  }
  if (title !== undefined) {
    mkdirSync(join(root, "annotations"), { recursive: true });
    writeFileSync(join(root, "annotations", `${id}.pbtxt`), `title:${JSON.stringify(title)}${archived ? "  archived:true" : ""}  last_user_view_time:{seconds:1}`);
  }
  if (workspace) {
    const file = join(home, ".gemini", "antigravity-cli", "cache", "conversation_metadata.json");
    mkdirSync(join(file, ".."), { recursive: true });
    const meta = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { conversations: {} };
    meta.conversations[id] = { summary: { ID: id, Title: "", WorkspaceURIs: [pathToFileURL(workspace).href] } };
    writeFileSync(file, JSON.stringify(meta));
  }
}

// The cross-agent plugin as agy installs it; only its hooks file is looked at.
function installAgyPlugin() {
  const dir = join(home, ".gemini", "config", "plugins", "cross-agent");
  mkdirSync(dir, { recursive: true });
  cpSync(fileURLToPath(new URL("../hooks.json", import.meta.url)), join(dir, "hooks.json"));
  return () => rmSync(dir, { recursive: true, force: true });
}

const agyHook = fileURLToPath(new URL("../bin/agy-hook.mjs", import.meta.url));
function hook(event, conversationId) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [agyHook, event], { windowsHide: true, env: { ...process.env, USERPROFILE: home, HOME: home } }, (err, stdout) =>
      err ? reject(err) : resolve(JSON.parse(stdout)),
    );
    child.stdin.end(JSON.stringify({ conversationId, hookEventName: event }));
  });
}

const agyInbox = (id) => join(home, ".cross-agent", "agy", "inbox", id);

test("archive visibility is independent of process state, lookup limits and delivery", async () => {
  const { threadId } = fakeCodex();
  const db = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
  db.prepare("UPDATE threads SET archived=1 WHERE id=?").run(threadId);
  db.close();
  const agy = randomUUID();
  const sibling = threadId.slice(0, 8) + randomUUID().slice(8);
  writeAgyConversation("antigravity-cli", agy, { title: "Old", archived: true });
  writeTranscript("sibling", sibling, [{ type: "user", sessionId: sibling, cwd: home }]);
  const list = async (...args) => JSON.parse((await run(["list", "--all", "--json", ...args])).stdout);
  const normal = await list(), history = await list("--include-archived");
  const plain = await run(["list", "--all", "--include-archived"]);
  for (const id of [threadId, agy]) {
    assert(!normal.some(s => s.id === id));
    assert.equal(history.find(s => s.id === id)?.archived, true);
    assert.match(plain.stdout.split("\n").find(line => line.startsWith(id)), /archived/);
    const r = await run(["send", id, "--json", "never deliver"]);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stdout).reason, "archived");
  }
  const ambiguous = await run(["send", threadId.slice(0, 8), "--json", "never redirect"]);
  assert.match(JSON.parse(ambiguous.stdout).detail, /matches 2 sessions/);
  const unknown = JSON.parse((await run(["status", JSON.parse(ambiguous.stdout).messageId, "--json"])).stdout);
  assert.equal(unknown.host, undefined);
  assert.equal(unknown.reason, "ambiguous-session");
  assert.equal(unknown.receipt.delivery, "failed");
});

test("Desktop archives and removed sessions cannot start a headless Claude turn", async () => {
  const dir = process.platform === "win32" ? join(home, "AppData", "Roaming", "Claude")
    : process.platform === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(home, ".config", "Claude");
  const account = join(dir, "claude-code-sessions", "account", "org");
  mkdirSync(account, { recursive: true });
  const archived = randomUUID(), deleted = randomUUID(), keep = randomUUID();
  const env = { XDG_CONFIG_HOME: join(home, ".config"), PATH: home };
  for (const id of [archived, deleted, keep]) writeTranscript("old", id, [{ type: "user", cwd: home }]);
  writeFileSync(join(account, "local_" + randomUUID() + ".json"), JSON.stringify({ cliSessionId: archived, isArchived: true }));
  utimesSync(join(home, ".claude", "projects", "old", deleted + ".jsonl"), 1, 1);
  writeFileSync(join(account, "deleted_" + deleted), String(Date.now()));
  const normal = JSON.parse((await run(["list", "--all", "--json"], { env })).stdout);
  const history = JSON.parse((await run(["list", "--all", "--json", "--include-archived"], { env })).stdout);
  assert(normal.some(s => s.id === keep && s.state === "stopped"));
  assert(!normal.some(s => s.id === archived || s.id === deleted));
  assert(history.some(s => s.id === archived && s.archived));
  assert(!history.some(s => s.id === deleted));
  for (const [id, reason] of [[archived, "archived"], [deleted, "no-session"]]) {
    const r = await run(["send", id, "--json", "never resume"], { env });
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stdout).reason, reason);
  }
});

test("lists agy conversations of the terminal and the app, without archived ones", async () => {
  const cli = randomUUID();
  const app = randomUUID();
  const gone = randomUUID();
  const project = join(home, "agy-project");
  writeAgyConversation("antigravity-cli", cli, { title: 'Fix the "parser" for archived:true', workspace: project });
  writeAgyConversation("antigravity", app, { title: "画一张图" });
  writeAgyConversation("antigravity", gone, { title: "Old", archived: true });
  const pb = join(home, ".gemini", "antigravity", "annotations", gone + ".pbtxt");
  writeFileSync(pb, readFileSync(pb, "utf8").replace("archived:true", "archived: true"));
  const all = JSON.parse((await run(["list", "--all", "--json"])).stdout).filter((s) => s.host === "agy");
  const byId = Object.fromEntries(all.map((s) => [s.id, s]));
  assert.equal(byId[cli].name, 'Fix the "parser" for archived:true');
  assert.equal(byId[cli].folder, project);
  assert.equal(byId[cli].state, "idle");
  assert.equal(byId[cli].native.store, "cli");
  assert.equal(byId[app].name, "画一张图");
  assert.equal(byId[app].native.store, "app");
  assert.equal(byId[gone], undefined);
  const inFolder = JSON.parse((await run(["list", "--json", "--folder", project])).stdout);
  assert.deepEqual(inFolder.map((s) => s.id), [cli]);
});

test("workspace lookup matches any local root once and never treats a missing folder as cwd", async () => {
  const root = join(home, "artist space");
  const child = join(root, "stills");
  const primary = join(home, "artist space 2");
  const multi = randomUUID(), unknown = randomUUID(), sibling = randomUUID();
  writeAgyConversation("antigravity-cli", multi, { workspace: primary });
  writeAgyConversation("antigravity", unknown, { title: "No workspace" });
  writeAgyConversation("antigravity-cli", sibling, { workspace: primary });
  const file = join(home, ".gemini", "antigravity-cli", "cache", "conversation_metadata.json");
  const meta = JSON.parse(readFileSync(file, "utf8"));
  meta.conversations[multi].summary.WorkspaceURIs.push("file:///%ZZ", pathToFileURL(child).href, pathToFileURL(root).href);
  writeFileSync(file, JSON.stringify(meta));
  mkdirSync(child, { recursive: true });
  const scoped = JSON.parse((await run(["list", "--folder", ".", "--all", "--json"], { cwd: root })).stdout);
  assert.deepEqual(scoped.map(s => [s.id, s.folder]), [[multi, child]]);
  const global = JSON.parse((await run(["list", "--all", "--json"])).stdout);
  assert.equal(global.find(s => s.id === multi).folder, primary);
  assert.equal(global.find(s => s.id === unknown).folder, "");
});

test("workspace lookup finds the same session through a directory link in either direction", async () => {
  const root = join(home, "workspace");
  const alias = join(home, "linked workspace");
  mkdirSync(join(root, "stills"), { recursive: true });
  symlinkSync(root, alias, "junction");
  const direct = randomUUID(), linked = randomUUID();
  writeAgyConversation("antigravity-cli", direct, { workspace: join(root, "stills") });
  writeAgyConversation("antigravity-cli", linked, { workspace: join(alias, "stills") });
  for (const folder of [root, alias]) {
    const result = await run(["list", "--folder", folder, "--all", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const sessions = JSON.parse(result.stdout);
    assert.deepEqual(sessions.map(s => s.id).sort(), [direct, linked].sort());
    assert.equal(sessions.find(s => s.id === linked).folder, join(alias, "stills"));
  }
});

test("self names the agy conversation it runs in", async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity-cli", id, { title: "Sender" });
  const r = await run(["self", "--json"], { env: { ANTIGRAVITY_CONVERSATION_ID: id } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { id, host: "agy", name: "Sender" });
});

// The Antigravity app's language server: it answers GetConversation for the conversations it
// knows and records what SendAgentMessage gets.
async function agyHub(known, { daemon = true, loseReply = false } = {}) {
  const got = [];
  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const j = JSON.parse(body);
      got.push({ path: req.url, token: req.headers["x-antigravity-csrf-token"], body: j });
      res.setHeader("content-type", "application/json");
      if (req.url.endsWith("/GetConversation")) {
        if (!(j.conversationId in known)) {
          res.statusCode = 404;
          return res.end(JSON.stringify({ code: "not_found", message: `conversation ${j.conversationId} not found` }));
        }
        return res.end(JSON.stringify({ id: j.conversationId, state: { runState: known[j.conversationId] } }));
      }
      if (loseReply) return req.socket.destroy();
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const csrfToken = randomUUID();
  const close = () => new Promise((r) => server.close(r));
  if (!daemon) return { got, csrfToken, address: `127.0.0.1:${port}`, close };
  const dir = join(home, ".gemini", "antigravity", "daemon");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `hub_${port}.json`);
  writeFileSync(file, JSON.stringify({ pid: process.pid, httpsPort: port - 1, httpPort: port, lsVersion: "2.36.0", csrfToken }));
  return { got, csrfToken, close: () => (rmSync(file, { force: true }), close()) };
}

test("delivers into an app conversation through the app's language server", async () => {
  const idle = randomUUID();
  const busy = randomUUID();
  writeAgyConversation("antigravity", idle, { title: "Idle one" });
  writeAgyConversation("antigravity", busy, { title: "Busy one" });
  const h = await agyHub({ [idle]: "RUN_STATE_IDLE", [busy]: "RUN_STATE_RUNNING" });
  try {
    const listed = JSON.parse((await run(["list", "--all", "--json"])).stdout);
    assert.equal(listed.find((s) => s.id === busy).state, "busy");
    assert.equal(listed.find((s) => s.id === idle).state, "idle");

    let r = await run(["send", idle.slice(0, 13), "--as", "tester", "hello app"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /the conversation was idle: it starts a turn on the message/);
    const sent = h.got.filter((g) => g.path.endsWith("/SendAgentMessage"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].token, h.csrfToken);
    assert.equal(sent[0].body.recipient, idle);
    assert.equal(sent[0].body.content, "Message from tester, sent with cross-agent:\n\nhello app");

    r = await run(["send", busy, "--as", "tester", "hello busy"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /busy: it reads the message at its next step/);
  } finally {
    await h.close();
  }
});

test("a busy Antigravity app returns only its marked, completed answer after the sender left", async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity", id, { title: "Answer test" });
  const h = await agyHub({ [id]: "RUN_STATE_RUNNING" });
  try {
    const r = await run(["send", id, "--as", "tester", "--wait", "0", "--json", "compare"]);
    assert.equal(r.code, 3, r.stderr);
    const { messageId } = JSON.parse(r.stdout);
    const sent = h.got.filter((g) => g.path.endsWith("/SendAgentMessage"));
    const question = sent[0].body.content;
    const file = join(home, ".gemini", "antigravity", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
    const line = (fields) => appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", ...fields }) + "\n");
    line({ source: "USER_EXPLICIT", content: question });
    line({ type: "TOOL_RESULT", content: marked(question, "tool") });
    line({ status: "RUNNING", content: marked(question, "not yet") });
    line({ content: "other", thinking: marked(question, "ignore") });
    assert.equal(JSON.parse((await run(["status", messageId, "--json"])).stdout).answer, undefined);
    line({ content: marked(question, "只收这一条") });
    const answer = JSON.parse((await run(["status", messageId, "--json"])).stdout);
    assert.equal(answer.answer, "只收这一条");
    assert.equal(answer.state, "done");
    assert.equal(h.got.filter((g) => g.path.endsWith("/SendAgentMessage")).length, 1);
  } finally {
    await h.close();
  }
});

test("an app conversation the app does not know, or that never ran, is not sent to", async () => {
  const id = randomUUID();
  const fresh = randomUUID();
  writeAgyConversation("antigravity", id, { title: "Unknown" });
  writeAgyConversation("antigravity", fresh, { title: "Fresh", fresh: true });
  const h = await agyHub({ [fresh]: "RUN_STATE_IDLE" });
  try {
    let r = await run(["send", id, "--as", "tester", "hello"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /does not know conversation/);
    r = await run(["send", fresh, "--as", "tester", "hello"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /has not started yet/);
    assert.equal(h.got.filter((g) => g.path.endsWith("/SendAgentMessage")).length, 0);
  } finally {
    await h.close();
  }
});

test("with the app closed, a message waits for the conversation's hooks, or is refused without the plugin", async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity", id, { title: "Closed app" });
  let r = await run(["send", id, "--as", "tester", "hello"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /app is not running/);
  const uninstall = installAgyPlugin();
  try {
    r = await run(["send", id, "--as", "tester", "hello later"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /app is not running: the conversation reads the message when it next starts a turn/);
    const files = readdirSync(agyInbox(id));
    assert.equal(files.length, 1);
    assert.match(readFileSync(join(agyInbox(id), files[0]), "utf8"), /hello later$/);
    await hook("pre", id);
    const peer = randomUUID();
    await run(["send", id, "from a peer"], { env: { ANTIGRAVITY_CONVERSATION_ID: peer } });
    assert.match((await hook("pre", id)).injectSteps[0].userMessage, new RegExp(`^To reply: .*cross-agent\\.mjs" send ${peer} `, "m"));
  } finally {
    uninstall();
  }
});

test("offline Antigravity messages wait in send order and one hook takes the entire batch", async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity", id, { title: "Offline" });
  const uninstall = installAgyPlugin();
  try {
    const words = ["first", "correction", "last"];
    const ids = words.map(() => randomUUID()).sort().reverse();
    const states = [];
    for (const [i, word] of words.entries()) {
      const r = await run(["send", id, "--as", "tester", "--id", ids[i], "--json", word]);
      assert.equal(r.code, 0, r.stderr);
      states.push(JSON.parse(r.stdout).state);
    }
    for (const mid of ids) utimesSync(join(agyInbox(id), mid + ".txt"), 1000, 1000);
    const old = join(agyInbox(id), randomUUID() + ".txt");
    writeFileSync(old, "from before upgrade");
    utimesSync(old, 100, 100);
    const before = await run(["status", ids[0], "--json"]);
    const answers = await Promise.all([hook("pre", id), hook("pre", id), hook("pre", id)]);
    const batches = answers.flatMap((r) => r.injectSteps ? [r.injectSteps.map((s) => s.userMessage.split("\n").at(-1))] : []);
    assert.deepEqual(batches, [["from before upgrade", ...words]]);
    assert.deepEqual(await hook("pre", id), {});
    assert.deepEqual(states, words.map(() => "queued"));
    assert.equal(JSON.parse(before.stdout).state, "queued");
    const after = await run(["status", ids[0], "--json"]);
    assert.equal(JSON.parse(after.stdout).state, "unknown");
  } finally {
    uninstall();
  }
});

test("the agy hooks hand a waiting message over once and keep a finishing turn going for it", async () => {
  const id = randomUUID();
  assert.deepEqual(await hook("pre", id), {});
  assert.deepEqual(await hook("stop", id), {});
  mkdirSync(agyInbox(id), { recursive: true });
  const first = join(agyInbox(id), "9-a.txt");
  writeFileSync(first, "first");
  utimesSync(first, 1000, 1000);
  writeFileSync(join(agyInbox(id), "2-b.txt"), "second");
  writeFileSync(join(agyInbox(id), "3-c.tmp"), "half written");
  assert.deepEqual(await hook("stop", id), { decision: "continue", reason: "A message arrived through cross-agent." });
  writeFileSync(first + ".claim", "");
  assert.deepEqual(await hook("pre", id), {});
  utimesSync(first + ".claim", 1000, 1000);
  const answers = await Promise.all([hook("pre", id), hook("pre", id), hook("pre", id)]);
  const steps = answers.flatMap((a) => a.injectSteps ?? []).map((s) => s.userMessage);
  assert.deepEqual(steps, ["first", "second"]);
  assert.deepEqual(readdirSync(agyInbox(id)), ["3-c.tmp"]);
  assert.deepEqual(await hook("stop", id), {});
  assert.deepEqual(await hook("pre", "../../etc"), {});
});

// agy locks the first byte of presence/<id>.lock while a terminal has the conversation open.
function lockPresence(id) {
  const dir = join(home, ".gemini", "antigravity-cli", "presence");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.lock`);
  writeFileSync(file, "");
  const ps = spawn("powershell.exe", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${file}','Open','ReadWrite','ReadWrite'); $f.Lock(0,1); 'locked'; [Console]::In.ReadLine() | Out-Null`], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise((r) => ps.on("exit", r));
  return new Promise((resolve) => ps.stdout.once("data", () => resolve(() => (ps.stdin.end("\n"), exited))));
}

test("if a terminal takes the conversation before the runner starts, only its inbox gets the question", { skip: process.platform !== "win32" }, async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity-cli", id, { title: "Took over" });
  const unlock = await lockPresence(id);
  const mid = randomUUID();
  const dir = join(home, ".cross-agent", "messages", mid);
  const transcript = join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  const key = randomUUID();
  const store = join(home, ".cross-agent", "outcomes");
  mkdirSync(dir, { recursive: true });
  mkdirSync(store, { recursive: true });
  writeFileSync(
    join(store, mid + ".json"),
    JSON.stringify({ messageId: mid, state: "pending", to: id, host: "agy", receipt: { file: transcript, offset: 0, key } }),
  );
  writeFileSync(join(dir, "job.json"), JSON.stringify({ conversationId: id, msgId: mid, cwd: home, text: "question", inboxReply: "Use <answer-" + key + ">" }));
  try {
    const r = await run(["_agy-run", dir]);
    assert.equal(r.code, 0, r.stderr);
    const { injectSteps } = await hook("pre", id);
    assert.equal(injectSteps.length, 1);
    const content = marked(injectSteps[0].userMessage, "hello");
    appendFileSync(transcript, JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content }) + "\n");
    assert.equal((await run(["status", mid])).stdout.trim(), "hello");
    assert.equal((await hook("pre", id)).injectSteps, undefined);
  } finally {
    await unlock();
  }
});

test("a conversation open in an agy terminal gets the message through its hooks", { skip: process.platform !== "win32" }, async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity-cli", id, { title: "Open in a terminal" });
  const unlock = await lockPresence(id);
  try {
    const listed = JSON.parse((await run(["list", "--all", "--json"])).stdout).find((s) => s.id === id);
    assert.equal(listed.state, "alive");
    let r = await run(["send", id, "--as", "tester", "hi"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /open in an agy terminal, which takes messages only through the cross-agent plugin/);
    const uninstall = installAgyPlugin();
    try {
      r = await run(["send", id, "--as", "tester", "hi there"]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^Queued for .*open in an agy terminal: it reads the message at its next step, or when it next starts a turn/);
      const { injectSteps } = await hook("pre", id);
      assert.deepEqual(injectSteps.map((s) => s.userMessage), ["Message from tester, sent with cross-agent:\n\nhi there"]);
      const peer = randomUUID();
      await run(["send", id, "hi from a peer"], { env: { ANTIGRAVITY_CONVERSATION_ID: peer } });
      assert.match((await hook("pre", id)).injectSteps[0].userMessage, new RegExp(`^To reply: send_message with Recipient ${peer}\\. `, "m"));
    } finally {
      uninstall();
    }
  } finally {
    await unlock();
  }
});

test("a terminal conversation that once ran cross-agent is woken through its terminal, until the terminal goes", { skip: process.platform !== "win32" }, async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity-cli", id, { title: "Ran cross-agent" });
  const ls = await agyHub({ [id]: "RUN_STATE_IDLE" }, { daemon: false });
  const shell = { ANTIGRAVITY_CONVERSATION_ID: id, ANTIGRAVITY_LS_ADDRESS: ls.address, ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken };
  const record = join(home, ".cross-agent", "agy", "shells", `${id}.json`);
  const unlock = await lockPresence(id);
  const uninstall = installAgyPlugin();
  try {
    assert.equal((await run(["self"], { env: shell })).code, 0);
    assert.equal(existsSync(record), true);
    let r = await run(["send", id, "--as", "tester", "wake up"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /the conversation was idle: it starts a turn on the message/);
    const sent = ls.got.filter((g) => g.path.endsWith("/SendAgentMessage"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].token, ls.csrfToken);
    assert.equal(sent[0].body.recipient, id);
    assert.equal(existsSync(agyInbox(id)), false);

    await ls.close();
    r = await run(["send", id, "--as", "tester", "later"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /open in an agy terminal: it reads the message at its next step/);
    assert.equal(readdirSync(agyInbox(id)).length, 1);
    assert.equal(existsSync(record), false);
  } finally {
    uninstall();
    await unlock();
  }
});

test("send --json names the message, and status reads how it went", async () => {
  const sessionId = randomUUID();
  const pipe = pipeName("claude-json");
  const { server } = await pipeServer(pipe, 2, claudeAnswers(sessionId, "taken"));
  const cleanup = writeClaudeRecord(sessionId, pipe);
  try {
    const r = await run(["send", sessionId, "--as", "tester", "--json", "hello"]);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.state, "delivered");
    assert.match(out.detail, /idle/);
    const s = await run(["status", out.messageId, "--json"]);
    assert.equal(s.code, 0, s.stderr);
    const { receipt, turn, claude, ...saved } = JSON.parse(s.stdout);
    assert.deepEqual(claude, { route: "inbox", pid: process.pid });
    assert.deepEqual(out.claude, claude);
    assert.deepEqual({ ...saved, at: undefined }, { messageId: out.messageId, to: sessionId, host: "claude-code", state: "delivered", detail: out.detail, at: undefined });
    assert.deepEqual(receipt, { delivery: "confirmed", turn: "unknown", handling: "none", work: "unreported" });
    assert.equal(turn?.endedAt, undefined);

    const plain = await run(["send", sessionId, "--as", "tester", "hello again"]);
    const id = /Message ([0-9a-f-]{36})\.$/.exec(plain.stdout.trim())?.[1];
    const human = (await run(["status", id])).stdout.trim();
    assert.ok(human.includes(out.detail), human);
    assert.match(human, /unreported/);
  } finally {
    server.close();
    cleanup();
  }

  const missing = await run(["send", "no-such-session", "--json", "hi"]);
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.stdout).state, "failed");
  const unknown = await run(["status", randomUUID()]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /^No message /);
});

test("a Claude hold with the exact message id is reported held until approval", async () => {
  const sessionId = randomUUID();
  const pipe = pipeName("claude-held");
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(sessionId, "held"));
  const cleanup = writeClaudeRecord(sessionId, pipe);
  try {
    const r = await run(["send", sessionId, "--as", "tester", "--json", "please hold"]);
    assert.equal(r.code, 1, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.state, "held");
    assert.match(out.detail, /until the user approves it there/);
    assert.equal((await run(["status", out.messageId])).stdout.trim(), `held: ${out.detail} [delivery held, turn none, handling none, work unreported]`);
    claudeAnswers(sessionId, "taken")(null, got[0]);
    assert.equal(JSON.parse((await run(["status", out.messageId, "--json"])).stdout).state, "delivered");
    assert.equal(got.length, 1);

    const held = await run(["send", sessionId, "--as", "tester", "--wait", "120", "--json", "still held"]);
    assert.equal(held.code, 1);
    assert.equal(JSON.parse(held.stdout).state, "held");
    const plain = await run(["send", sessionId, "--as", "tester", "hold this too"]);
    assert.equal(plain.code, 1);
    assert.match(plain.stderr, /^Not delivered to .*: the session holds the message until the user approves it there/);
  } finally {
    server.close();
    cleanup();
  }
});

test("a Claude session that leaves no trace of a message is unconfirmed, and a direct answer still comes back", async () => {
  const sessionId = randomUUID();
  const pipe = pipeName("claude-silent");
  const file = claudeLog(sessionId);
  const { server, got } = await pipeServer(pipe, 2, (_sock, [, line]) => {
    const { content } = line.message;
    if (!content.includes("answer me")) return;
    mkdirSync(join(file, ".."), { recursive: true });
    appendFileSync(file, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: marked(content, "Here.") }] } }) + "\n");
  });
  const cleanup = writeClaudeRecord(sessionId, pipe);
  try {
    const r = await run(["send", sessionId, "--as", "tester", "--json", "anyone there"]);
    const out = JSON.parse(r.stdout);
    assert.deepEqual([r.code, out.state], [3, "unknown"]);
    assert.equal(JSON.parse((await run(["status", out.messageId, "--json"])).stdout).state, "unknown");
    const asked = await run(["send", sessionId, "--as", "tester", "--wait", "8", "--json", "answer me"]);
    assert.deepEqual([asked.code, JSON.parse(asked.stdout).answer], [0, "Here."]);
    assert.equal(got.length, 2);
  } finally {
    server.close();
    cleanup();
  }
});

test("status confirms a busy Claude peer by id, never from a quote, a queue preview or someone else's identical words", async () => {
  const id = randomUUID();
  const file = claudeLog(id);
  const pipe = pipeName("claude-same");
  const { server, got } = await pipeServer(pipe, 2, (sock, lines) => {
    const content = lines[1].message.content;
    mkdirSync(join(file, ".."), { recursive: true });
    const other = { ...lines[1], msg_id: randomUUID() };
    appendFileSync(file, JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: id, content }) + "\n");
    appendFileSync(file, JSON.stringify({ type: "user", sessionId: id, message: { role: "user", content } }) + "\n");
    claudeAnswers(id, "taken")(sock, [null, other]);
    claudeAnswers(id, "legacy-hold")(sock, [null, other]);
  });
  const cleanup = writeClaudeRecord(id, pipe);
  try {
    const sent = await run(["send", id, "--as", "tester", "--json", "继续"]);
    const result = JSON.parse(sent.stdout);
    assert.deepEqual([sent.code, result.state], [3, "unknown"]);
    assert.match(result.detail, /approval/);
    const check = async () => JSON.parse((await run(["status", result.messageId, "--json"])).stdout);
    assert.equal((await check()).state, "unknown");
    claudeAnswers(id, "taken")(null, got[0]);
    const updated = await check();
    assert.equal(updated.state, "delivered");
    assert.equal((await check()).state, "delivered");
    assert.ok(!JSON.stringify(updated).includes("jsonl"));
    assert.equal(got.length, 1);
  } finally {
    server.close();
    cleanup();
  }
});

test("a second writer cannot answer, acknowledge, or supply effective settings for a Claude task", async () => {
  const id = randomUUID(), socket = pipeName("cc-owner"), second = pipeName("cc-other");
  const file = claudeLog(id), sessions = join(home, ".claude", "sessions");
  const record = (pid, entrypoint, messagingSocketPath) => writeFileSync(join(sessions, pid + ".json"),
    JSON.stringify({ pid, entrypoint, sessionId: id, messagingSocketPath, cwd: home, status: "busy" }));
  const append = (event) => appendFileSync(file, JSON.stringify({ sessionId: id, isSidechain: false, timestamp: new Date().toISOString(), ...event }) + "\n");
  const cleanup = writeClaudeRecord(id, socket);
  record(process.pid, "sdk-cli", socket);
  mkdirSync(join(file, ".."), { recursive: true });
  const writersAtReceipt = [];
  const { server } = await pipeServer(socket, 2, (_, [, message]) => {
    const db = new DatabaseSync(join(home, ".cross-agent", "ledger.sqlite"), { readOnly: true });
    try {
      const incoming = JSON.parse(db.prepare("SELECT data FROM messages WHERE id=?").get(message.msg_id).data);
      writersAtReceipt.push([incoming.claude?.pid, incoming.claudeInbox?.owner?.pid]);
    } finally {
      db.close();
    }
    const question = message.message.content;
    const uuid = randomUUID();
    append({ type: "user", uuid, entrypoint: "sdk-cli", origin: { kind: "peer", msg_id: message.msg_id } });
    const say = (entrypoint, effort, text) => append({
      type: "assistant", entrypoint, uuid: randomUUID(), parentUuid: uuid, effort, perTurnEffort: effort,
      message: { role: "assistant", model: "claude-example", stop_reason: "tool_use", content: [{ type: "text", text }] },
    });
    say("cli", "xhigh", question.includes("observe me") ? marked(question, "wrong") : "foreign");
    say("sdk-cli", "medium", question.includes("observe me") ? marked(question, "right") : "received");
  });
  try {
    const answer = JSON.parse((await run(["send", id, "--as", "tester", "--wait", "5", "--json", "observe me"])).stdout);
    assert.equal(answer.answer, "right");
    assert.deepEqual(answer.claude.effective, { model: "claude-example", effort: "medium" });
    const sent = JSON.parse((await run(["send", id, "--as", "tester", "--event", "assignment", "--json", "go"])).stdout);
    assert.deepEqual(writersAtReceipt, [[process.pid, process.pid], [process.pid, process.pid]]);
    record(process.ppid, "cli", second);
    const ack = (pipe, ...args) => run(["ack", ...args, "--json"], { env: { CLAUDE_CODE_MESSAGING_SOCKET: pipe } });
    assert.equal((await ack(second, sent.messageId)).code, 1);
    assert.equal((await ack(second, "--as", "tester", "--event", "assignment")).code, 1);
    const pending = JSON.parse((await run(["status", sent.messageId, "--json"])).stdout);
    assert.equal(pending.handledAt, undefined);
    assert.equal(pending.claude.effective.effort, "medium");
    const plain = await run(["status", sent.messageId]);
    assert.match(plain.stdout, /effective.*medium/);
    assert.equal((await ack(socket, sent.messageId)).code, 0);
  } finally {
    server.close();
    rmSync(join(sessions, process.ppid + ".json"), { force: true });
    cleanup();
  }
});

test("a busy Claude session confirms its own peer attachment, including when it arrives after send", async () => {
  const id = randomUUID();
  const file = claudeLog(id);
  const pipe = pipeName("claude-attachment");
  const append = (line) => appendFileSync(file, JSON.stringify(line) + "\n");
  const peer = (msg_id) => ({ type: "queued_command", origin: { kind: "peer", msg_id } });
  const { server, got } = await pipeServer(pipe, 2, (_, [, line]) => {
    mkdirSync(join(file, ".."), { recursive: true });
    const attachment = peer(line.msg_id);
    append({ type: "attachment", attachment: peer(randomUUID()) });
    append({ type: "attachment", attachment, isSidechain: true });
    append({ type: "attachment", attachment: { ...attachment, type: "other" } });
    append({ type: "attachment", attachment: { ...attachment, origin: { ...attachment.origin, kind: "composer" } } });
    append({ type: "queue-operation", operation: "enqueue", attachment });
    if (line.message.content.includes("immediate evidence")) append({ type: "attachment", attachment });
  });
  const cleanup = writeClaudeRecord(id, pipe);
  try {
    const later = await run(["send", id, "--as", "tester", "--json", "delayed evidence"]);
    const sent = JSON.parse(later.stdout);
    assert.deepEqual([later.code, sent.state], [3, "unknown"]);
    append({ type: "attachment", attachment: peer(sent.messageId) });
    const status = JSON.parse((await run(["status", sent.messageId, "--json"])).stdout);
    assert.equal(status.state, "delivered");
    assert.equal(status.answer, undefined);
    const now = await run(["send", id, "--as", "tester", "--json", "immediate evidence"]);
    assert.deepEqual([now.code, JSON.parse(now.stdout).state], [0, "delivered"]);
    assert.equal(got.length, 2);
  } finally {
    server.close();
    cleanup();
  }
});

// A Codex thread in a fake state database, run by a fake Codex CLI: `exec resume` starts a turn
// and ends it after a moment, or fails when the message asks it to.
function fakeCodex() {
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const d = new DatabaseSync(join(codexHome, "state_5.sqlite"));
  d.exec(`create table if not exists threads (id text, name text, title text, cwd text, rollout_path text, updated_at_ms integer,
    updated_at integer, sandbox_policy text, approval_mode text, archived integer, source text, model_provider text, model text, reasoning_effort text)`);
  const threadId = randomUUID();
  const rollout = join(codexHome, `${threadId}.jsonl`);
  writeFileSync(rollout, "");
  d.prepare("insert into threads values (?, ?, '', ?, ?, ?, ?, '', '', 0, 'cli', NULL, NULL, NULL)").run(threadId, "Fake thread", home, rollout, Date.now(), Math.floor(Date.now() / 1000));
  d.close();
  const q = new DatabaseSync(join(codexHome, "queue_1.sqlite"));
  q.exec(`create table if not exists queued_items (id text primary key not null, thread_id text not null, payload_json text not null,
    queue_order integer not null, created_at_ms integer not null, updated_at_ms integer not null)`);
  q.close();
  // With FAKE_CODEX_HELD another program holds every thread: \`exec resume\` is refused and \`queue\` adds a row.
  const script = `const args = process.argv.slice(2);
if (args[0] === "app-server") {
  const { DatabaseSync } = require("node:sqlite");
  const send = (reply) => console.log(JSON.stringify(reply));
  let ready = false;
  require("node:readline").createInterface({input: process.stdin}).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") {
      if (process.env.FAKE_EDIT_ON_INIT) {
        const db = new DatabaseSync(require("node:path").join(process.env.CODEX_HOME, "queue_1.sqlite"));
        db.prepare("update queued_items set payload_json=json_set(payload_json,'$.UserInput.content[0].text','edited while connecting') where id=?")
          .run(process.env.FAKE_EDIT_ON_INIT);
        db.close();
      }
      return send({id, result:{userAgent:"test"}});
    }
    if (method === "initialized") { ready = true; return; }
    if (ready && process.env.PRIVATE_LOG) {
      const fs = require("node:fs");
      fs.appendFileSync(process.env.PRIVATE_LOG, JSON.stringify({method, params}) + "\\n");
      const mode = process.env.PRIVATE_MODE;
      if (method === "thread/start" || method === "thread/fork") {
        if (mode === "unsupported") return send({id, error:{code:-32601, message:"unsupported"}});
        return send({id,result:{
          sandbox:{type:mode === "unsafe" ? "workspaceWrite" : "readOnly", networkAccess:false},
          thread:{id:mode === "same" ? params.threadId : "isolated",path:null,ephemeral:mode !== "persistent"},
        }});
      }
      if (method === "turn/start") {
        const answer = (text, phase = "final_answer") => ({ type:"agentMessage", phase, text });
        const finish = (threadId, turnId, text) => send({method:"turn/completed",params:{threadId,turn:{
          id:turnId, status:mode === "failed" ? "failed" : "completed",
          items:[answer("progress","commentary"), ...(mode === "unfinished" ? [] : [answer(text)])]
        }}});
        send({id,result:{turn:{id:"ours",status:"inProgress"}}});
        if (mode === "lost") process.exit(0);
        finish("other","ours","a human answer");
        finish("isolated","theirs","another turn");
        finish("isolated","ours","only the requested answer");
        return;
      }
      return send({id,error:{code:-32601,message:"unexpected call"}});
    }
    if (ready && method === "thread/queue/add" && !process.env.FAKE_LEGACY) {
      if (process.env.FAKE_LOST_REQUEST) process.exit(0);
      const {threadId,clientUserMessageId,input} = params;
      const fs = require("node:fs");
      const gate = process.env.FAKE_QUEUE_GATE;
      if (gate) {
        fs.writeFileSync(gate, clientUserMessageId);
        const limit = Date.now()+8000;
        while (!fs.existsSync(gate + ".release") && Date.now()<limit) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      const item = require("node:crypto").randomUUID();
      const q = new DatabaseSync(require("node:path").join(process.env.CODEX_HOME, "queue_1.sqlite"), {timeout: 2000});
      const payload = JSON.stringify({UserInput:{content:input, client_id:clientUserMessageId}});
      q.prepare("insert into queued_items select ?, ?, ?, coalesce(max(queue_order),0)+1, ?, ? from queued_items where thread_id=?")
        .run(item, threadId, payload, Date.now(), Date.now(), threadId);
      q.close();
      if (process.env.FAKE_LOST_REPLY) process.exit(0);
      return send({id, result:{queuedSubmission:{id:item, clientUserMessageId, input}}});
    }
    if (!ready || method !== "thread/queue/delete" || process.env.FAKE_NO_DELETE)
      return send({id, error:{code:-32601, message:"unsupported"}});
    if (process.env.FAKE_QUEUE_RACE) return send({id, result:{deleted:false}});
    const q = new DatabaseSync(require("node:path").join(process.env.CODEX_HOME, "queue_1.sqlite"));
    const {threadId, queuedSubmissionId} = params;
    const {changes} = q.prepare("delete from queued_items where thread_id=? and id=?").run(threadId,queuedSubmissionId);
    q.close();
    send({method:"thread/queue/changed",params:{threadId}});
    send({id,result:{deleted: changes === 1}});
  });
  return;
}
if (args[0] === "queue") {
  const { DatabaseSync } = require("node:sqlite");
  const thread = args[args.indexOf("--thread") + 1];
  const id = require("node:crypto").randomUUID();
  const q = new DatabaseSync(require("node:path").join(process.env.CODEX_HOME, "queue_1.sqlite"));
  // The fake app polls this same file. Let its read finish before committing the one insert.
  q.exec("PRAGMA busy_timeout = 2000");
  const order = q.prepare("select coalesce(max(queue_order), 0) + 1 n from queued_items where thread_id = ?").get(thread).n;
  const payload = JSON.stringify({ UserInput: { client_id: require("node:crypto").randomUUID(), content: [{ type: "text", text: args[args.indexOf("--message") + 1] }] } });
  q.prepare("insert into queued_items values (?, ?, ?, ?, ?, ?)").run(id, thread, payload, order, Date.now(), Date.now());
  q.close();
  console.log("Queued message " + id + " for thread " + thread);
  return;
}
let text = "";
process.stdin.on("data", (d) => (text += d));
process.stdin.on("end", () => {
  const inherited = ["ELECTRON_RUN_AS_NODE", "CROSS_AGENT_CLAUDE_MODE"].filter((name) => process.env[name]);
  if (inherited.length) {
    console.error("the turn inherited " + inherited);
    process.exit(1);
  }
  if (process.env.FAKE_AFTER_START) console.log(JSON.stringify({type:"turn.started"}));
  if (process.env.FAKE_CODEX_HELD) {
    console.error("thread has an active writer");
    process.exit(1);
  }
  if (text.includes("FAIL")) {
    console.error("the fake turn broke");
    process.exit(1);
  }
  // With LOCK in the message, another program holds the message's record shut while the turn starts.
  if (text.includes("LOCK")) {
    const db = new (require("node:sqlite").DatabaseSync)(require("node:path").join(process.env.USERPROFILE || process.env.HOME, ".cross-agent", "ledger.sqlite"));
    db.exec("BEGIN IMMEDIATE");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 400);
    console.log(JSON.stringify({ type: "turn.started" }));
    setTimeout(() => process.exit(0), 4000);
    return;
  }
  console.log(JSON.stringify({ type: "turn.started" }));
  setTimeout(() => process.exit(0), 1500);
});
`;
  const env = { CODEX_HOME: codexHome };
  if (process.platform === "win32") {
    const dir = join(home, "npm", "node_modules", "@openai", "codex", "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "codex.js"), script);
    env.APPDATA = home;
  } else {
    const dir = join(home, "fake-codex-bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "codex"), `#!/usr/bin/env node\n${script}`, { mode: 0o755 });
    env.PATH = `${dir}:${process.env.PATH}`;
  }
  return { threadId, env, rollout };
}

// The Codex app holding a thread: it reads a queued item as soon as the row appears and runs it as
// the thread's next turn about 3.5 seconds later, whether or not the row is still there by then.
// It waits while \`ready\` says no (a turn in progress); with \`abort\` the turn stops before any answer.
function fakeCodexApp(threadId, rollout, { abort = false, ready = () => true, answer = () => "ok" } = {}) {
  const seen = new Map();
  const ran = [];
  const line = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n";
  const timer = setInterval(() => {
    let q;
    try {
      q = new DatabaseSync(join(home, ".codex", "queue_1.sqlite"));
      for (const r of q.prepare("select id, payload_json from queued_items where thread_id = ?").all(threadId))
        if (!seen.has(r.id)) seen.set(r.id, { text: JSON.parse(r.payload_json).UserInput.content[0].text, client_id: JSON.parse(r.payload_json).UserInput.client_id, at: Date.now() });
      for (const [id, item] of seen) {
        if (item.ran || Date.now() - item.at < 3500 || !ready()) continue;
        item.ran = true;
        q.prepare("delete from queued_items where id = ?").run(id);
        ran.push(id);
        appendFileSync(
          rollout,
          line("event_msg", { type: "task_started", turn_id: id, turn_attribution: { turn_trigger: "queue" } }) +
            line("event_msg", { type: "item_completed", turn_id: id, item: { type: "UserMessage", client_id: item.client_id, content: [{ type: "text", text: item.text }] } }) +
            line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: item.text }] }) +
            (abort
              ? line("event_msg", { type: "turn_aborted", turn_id: id })
              : line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: answer(item.text) }] }) +
                line("event_msg", { type: "task_complete", turn_id: id, last_agent_message: answer(item.text) })),
        );
      }
    } catch {
    } finally {
      q?.close();
    }
  }, 100);
  return { ran, stop: () => clearInterval(timer) };
}

async function statusOnce(messageId, wanted, env) {
  const until = Date.now() + 20_000;
  for (;;) {
    const result = await run(["status", messageId, "--json"], { env });
    assert.equal(result.code, 0, result.stderr);
    const s = JSON.parse(result.stdout);
    if (s.state === wanted || Date.now() > until) return s;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const codexHook = fileURLToPath(new URL("../bin/codex-hook.mjs", import.meta.url));
function notifyCodex(env, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [codexHook], { env: testEnv(env), windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(JSON.parse(stdout).hookSpecificOutput?.additionalContext));
    child.stdin.end(JSON.stringify(input));
  });
}

function inspectQueue(env, id) {
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT id,payload_json FROM queued_items WHERE thread_id=? ORDER BY queue_order").all(id)
      .map(({ id, payload_json }) => {
        const { content, client_id } = JSON.parse(payload_json).UserInput;
        return { id, text: content[0].text, client_id };
      });
  } finally { db.close(); }
}

test("a message between two sessions of one host names that host's own tool for the reply, with the sender's id", async () => {
  const { env, threadId } = fakeCodex();
  const queued = async (sender) => {
    const r = await run(["send", threadId, "--json", "hello"], { env: { ...env, ...sender, FAKE_CODEX_HELD: "1" } });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
    try {
      return db.prepare("select payload_json from queued_items").all().map((q) => JSON.parse(q.payload_json).UserInput.content[0].text).at(-1);
    } finally {
      db.close();
    }
  };
  const from = randomUUID(), conversation = randomUUID();
  const own = await queued({ CODEX_THREAD_ID: from });
  assert.match(own, new RegExp(`^To reply: send_message_to_thread with threadId ${from}\\. If it needs a permission you lack, ask the user\\.\nOnly if you do not have that tool or it cannot find that session: .* send ${from} "<text>"$`, "m"));
  const other = await queued({ ANTIGRAVITY_CONVERSATION_ID: conversation });
  assert.match(other, new RegExp(`^To reply: .*cross-agent\\.mjs" send ${conversation} "<text>"$`, "m"));
});

test("a correction reaches a busy session before its next turn, with separate queue, fetch, and handling records", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const sender = { ...env, CODEX_THREAD_ID: randomUUID(), FAKE_CODEX_HELD: "1" };
  const receiver = { ...env, CODEX_THREAD_ID: threadId };
  const turn_id = randomUUID();
  const start = new Date(Date.now() - 2 * 3600_000).toISOString();
  const line = (payload, timestamp = new Date().toISOString()) => JSON.stringify({ timestamp, type: "event_msg", payload }) + "\n";
  appendFileSync(rollout, line({ type: "task_started", turn_id }, start) +
    line({ type: "item_completed", turn_id, item: { type: "Tool", output: "z".repeat(800_000) } }));
  const send = async (...args) => {
    const r = await run(["send", threadId, "--json", ...args], { env: sender });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };
  const hook = { hook_event_name: "PostToolUse", session_id: threadId, turn_id };
  const before = "  FIRST_DECISION keep these spaces.  ";
  const original = await send(before);
  const a = original.messageId;
  assert.equal(original.state, "queued");
  assert.ok(original.sentAt <= original.queuedAt);
  assert.equal(original.busyAtQueue, true);
  assert.match(original.detail, /busy/);
  assert.equal(original.fetchedAt, undefined);
  assert.equal(await notifyCodex(env, { ...hook, agent_id: "subagent" }), undefined);
  const reminders = await Promise.all([notifyCodex(env, hook), notifyCodex(env, hook)]);
  assert.equal(reminders.filter(Boolean).length, 1);
  assert.match(reminders.find(Boolean), /inbox/);
  assert.doesNotMatch(reminders.find(Boolean), /FIRST_DECISION/);
  assert.equal((await statusOnce(a, "queued", env)).fetchedAt, undefined);
  const b = await send("--supersedes", a, "SECOND_DECISION replaces A");
  assert.deepEqual(b.earlier, [a]);
  assert.equal(b.supersedes, a);
  const ids = [a, b.messageId];
  const newHint = await notifyCodex(env, hook);
  assert.match(newHint, /correction/i);
  assert.doesNotMatch(newHint, /SECOND_DECISION/);
  assert.equal(await notifyCodex(env, hook), undefined);
  const queue = inspectQueue(env, threadId);
  assert.deepEqual(queue.map((r) => r.client_id), ids);
  assert.ok(queue[0].text.includes(before));
  assert.ok(queue[1].text.includes("SECOND_DECISION"));
  const result = async () => JSON.parse((await run(["inbox", "--for", a, "--json"], { env: receiver })).stdout);
  const seen = await result();
  assert.equal(seen.current.historical, true);
  assert.equal(seen.current.supersededBy, b.messageId);
  assert.deepEqual(seen.pending.map((v) => v.messageId), ids);
  assert.equal(seen.pending[0].historical, true);
  assert.equal(seen.pending[1].historical, undefined);
  assert.equal(seen.pending[1].supersedes, a);
  assert.ok(seen.pending[0].text.includes(before));
  assert.equal(seen.pending[1].text.includes("SECOND_DECISION"), true);
  assert.deepEqual(inspectQueue(env, threadId), queue);
  const fetched = await statusOnce(b.messageId, "queued", env);
  assert.ok(fetched.fetchedAt);
  assert.equal(fetched.handledAt, undefined);
  assert.equal(fetched.turn, undefined);
  assert.match(await notifyCodex(env, { ...hook, turn_id: randomUUID(), hook_event_name: "UserPromptSubmit", prompt: queue[0].text }), /historical/);
  assert.equal(await notifyCodex(env, { ...hook, turn_id: randomUUID(), hook_event_name: "UserPromptSubmit", prompt: "human input" }), undefined);
  const wrong = await run(["inbox", "--for", a, "--json"], { env: sender });
  assert.equal(wrong.code, 1);
  for (const id of ids.slice().reverse()) {
    const receipt = await run(["ack", id, "--json"], { env: receiver });
    assert.equal(JSON.parse(receipt.stdout).removed, true, receipt.stderr);
    if (id === b.messageId) assert.equal((await result()).current.historical, true);
    const outcome = await statusOnce(id, "done", env);
    assert.ok(outcome.handledAt && outcome.fetchedAt && outcome.queuedAt);
    assert.equal(outcome.turn, undefined);
  }
  assert.equal((await result()).current.historical, true);
  assert.equal(inspectQueue(env, threadId).length, 0);
});

test("only a confirmed correction supersedes an earlier note, even when a queue reply goes missing", async () => {
  const { env, threadId } = fakeCodex();
  const sender = { ...env, CODEX_THREAD_ID: randomUUID(), FAKE_CODEX_HELD: "1" };
  const send = async (flags, ...args) => JSON.parse((await run(["send", threadId, "--json", ...args],
    { env: { ...sender, ...flags } })).stdout);
  const a = await send({}, "original note");
  const missing = await send({ FAKE_LOST_REQUEST: "1" }, "--supersedes", a.messageId, "never entered");
  assert.equal(missing.state, "unknown");
  assert.equal((await statusOnce(a.messageId, "queued", env)).supersededBy, undefined);
  const b = await send({ FAKE_LOST_REPLY: "1" }, "--supersedes", a.messageId, "a confirmed update");
  assert.equal(b.state, "queued");
  assert.equal((await statusOnce(a.messageId, "queued", env)).supersededBy, b.messageId);
  const receiver = { ...env, CODEX_THREAD_ID: threadId };
  const { current, pending } = JSON.parse((await run(["inbox", "--for", a.messageId, "--json"], { env: receiver })).stdout);
  assert.equal(current.historical, true);
  assert.equal(current.supersededBy, b.messageId);
  assert.deepEqual(pending.map(n => n.messageId), [a.messageId, b.messageId]);
  assert.equal((await statusOnce(b.messageId, "queued", env)).handledAt, undefined);
});

test("a changed or withdrawn correction calls for review, even if its original client id enters a turn", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const sender = { ...env, CODEX_THREAD_ID: randomUUID(), FAKE_CODEX_HELD: "1" };
  const receiver = { ...env, CODEX_THREAD_ID: threadId };
  const send = async (...args) => JSON.parse((await run(["send", threadId, "--json", ...args], { env: sender })).stdout);
  const a = await send("original");
  const b = await send("--supersedes", a.messageId, "replacement");
  const [original, replacement] = inspectQueue(env, threadId);
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"));
  const check = async () => {
    const result = JSON.parse((await run(["inbox", "--for", a.messageId, "--json"], { env: receiver })).stdout);
    for (const msg of [result.current, result.pending[0], await statusOnce(a.messageId, "queued", env)]) {
      assert.equal(msg.supersededBy, undefined);
      assert.equal(msg.historical, undefined);
      assert.equal(msg.reviewReplacement, b.messageId);
    }
    assert.equal((await statusOnce(b.messageId, "unknown", env)).handledAt, undefined);
    assert.deepEqual(result.pending.map(m => m.messageId), [a.messageId]);
  };
  try {
    db.prepare("update queued_items set payload_json=json_set(payload_json,'$.UserInput.content[0].text','review this edit') where id=?")
      .run(replacement.id);
    await check();
    const hook = { hook_event_name: "UserPromptSubmit", session_id: threadId, turn_id: randomUUID(), prompt: original.text };
    assert.match(await notifyCodex(env, hook), /cannot confirm/i);
    db.prepare("delete from queued_items where id=?").run(replacement.id);
    await check();
  } finally { db.close(); }
  const turn_id = randomUUID();
  appendFileSync(rollout, JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id,
    item: { type: "UserMessage", client_id: b.messageId, content: [{ type: "text", text: "review this edit" }] } } }) + "\n");
  await check();
  const ack = await run(["ack", a.messageId, "--json"], { env: { ...receiver, FAKE_EDIT_ON_INIT: original.id } });
  assert.equal(JSON.parse(ack.stdout).removed, false);
  assert.equal(inspectQueue(env, threadId)[0].text, "edited while connecting");
});

test("independent messages never supersede one another and a human edit keeps the original ticket", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const sender = { ...env, CODEX_THREAD_ID: randomUUID(), FAKE_CODEX_HELD: "1" };
  const send = (to, extra = [], who = sender) => run(["send", to, "--json", ...extra, "cancel the previous step"], { env: who });
  const a = JSON.parse((await send(threadId)).stdout);
  const b = JSON.parse((await send(threadId)).stdout);
  assert.equal(a.busyAtQueue, false);
  const correction = ["--supersedes", a.messageId];
  assert.equal((await send(threadId, correction, { ...sender, CODEX_THREAD_ID: randomUUID() })).code, 1);
  assert.equal((await send(fakeCodex().threadId, correction)).code, 1);
  for (const flag of [["--as", "program"], ["--wait", "0"], correction]) {
    assert.equal((await send(threadId, [...correction, ...flag])).code, 2);
  }
  const failed = await send(threadId, [...correction, "--file", join(home, "absent")]);
  assert.equal(failed.code, 1);
  assert.equal((await statusOnce(a.messageId, "queued", env)).supersededBy, undefined);
  const [first, second] = inspectQueue(env, threadId);
  assert.deepEqual([first.client_id, second.client_id], [a.messageId, b.messageId]);
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"));
  const update = db.prepare("update queued_items set payload_json=json_set(payload_json,'$.UserInput.content[0].text',?) where id=?");
  update.run("human edit", first.id);
  const current = { ...env, CODEX_THREAD_ID: threadId };
  const inbox = await run(["inbox", "--json"], { env: current });
  assert.deepEqual(JSON.parse(inbox.stdout).map((o) => o.messageId), [b.messageId]);
  assert.equal(JSON.parse((await run(["ack", a.messageId, "--json"], { env: current })).stdout).removed, false);
  assert.equal(inspectQueue(env, threadId)[0].text, "human edit");
  db.prepare("delete from queued_items where id=?").run(second.id);
  db.close();
  const turn_id = randomUUID();
  const line = (payload, timestamp) => JSON.stringify({ timestamp, type: "event_msg", payload: { turn_id, ...payload } }) + "\n";
  const started = "2026-12-20T11:00:00.000Z", entered = "2026-12-20T11:00:00.140Z", ended = "2026-12-20T11:05:00.000Z";
  appendFileSync(rollout, line({ type: "task_started" }, started) +
    line({ type: "item_completed", item: { type: "UserMessage", client_id: b.messageId, content: [{ type: "text", text: second.text }] } }, entered));
  const phase = await statusOnce(b.messageId, "started", env);
  assert.equal(phase.turn.enteredAt, entered);
  assert.equal(phase.handledAt, undefined);
  appendFileSync(rollout, line({ type: "task_complete" }, ended));
  const done = await statusOnce(b.messageId, "done", env);
  assert.deepEqual(done.turn, { id: turn_id, startedAt: started, enteredAt: entered, endedAt: ended });
  assert.equal(done.sentAt, b.sentAt);
  assert.equal(done.queuedAt, b.queuedAt);
  assert.equal(done.handledAt, undefined);
  assert.equal(done.supersededBy, undefined);
});

test("event receipts and sends meet in either order, scoped to program and actual recipient", async () => {
  const { threadId, env } = fakeCodex();
  const current = { ...env, CODEX_THREAD_ID: threadId };
  const key = randomUUID();
  const request = ["--as", "tester", "--event", key, "--json"];
  const before = await run(["ack", ...request], { env: current });
  assert.equal(before.code, 0, before.stderr);
  const receipt = JSON.parse(before.stdout);
  assert.ok(receipt.handledAt);
  assert.equal(receipt.removed, false);
  const send = (to, program) => run(["send", to, "--as", program, "--event", key, "--json", "same"], { env: { ...env, FAKE_CODEX_HELD: "1" } });
  const later = await send(threadId.slice(0, 20), "tester");
  assert.equal(later.code, 0, later.stderr);
  assert.equal(JSON.parse(later.stdout).messageId, receipt.messageId);
  assert.equal(JSON.parse(later.stdout).state, "done");
  assert.deepEqual(JSON.parse((await run(["inbox", "--json"], { env: current })).stdout), []);
  const other = fakeCodex().threadId;
  const [sibling, foreign] = await Promise.all([send(threadId, "other-program"), send(other, "tester")]);
  for (const r of [sibling, foreign]) assert.equal(JSON.parse(r.stdout).state, "queued", r.stderr);
  const status = await run(["status", receipt.messageId, "--json"], { env });
  assert.equal(JSON.parse(status.stdout).handledAt, receipt.handledAt);
  const late = await run(["ack", "--as", "other-program", "--event", key, "--json"], { env: current });
  assert.equal(JSON.parse(late.stdout).removed, true, late.stderr);
  assert.equal((await statusOnce(JSON.parse(foreign.stdout).messageId, "queued", env)).state, "queued");
});

test("event retries share one handoff even across concurrent senders and a changed body", async () => {
  const id = randomUUID(),
    pipe = pipeName("claude-events");
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(id, "taken"));
  const cleanup = writeClaudeRecord(id, pipe);
  const key = randomUUID();
  try {
    const send = (text) => run(["send", id, "--as", "tester", "--event", key, "--json", text]);
    const out = await Promise.all(["A", "B", "C", "D"].map(send));
    assert.equal(new Set(out.map((r) => JSON.parse(r.stdout).messageId)).size, 1);
    assert.equal(got.length, 1);
    const done = await run(["ack", "--as", "tester", "--event", key, "--json"], { env: { CLAUDE_CODE_MESSAGING_SOCKET: pipe } });
    assert.equal(done.code, 0, done.stderr);
    assert.equal(JSON.parse(done.stdout).removed, false);
    const late = await send("late");
    assert.equal(JSON.parse(late.stdout).state, "delivered");
    assert.ok(JSON.parse(late.stdout).handledAt);
    assert.equal(got.length, 1);
    const invalid = await run(["send", id, "--event", key, "--as", "tester", "--wait", "0", "--json", "direct"]);
    assert.equal(invalid.code, 2);
    assert.equal(got.length, 1);
  } finally {
    server.close();
    cleanup();
  }
});

test("event receipt before handoff is honored in a Gemini conversation", async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity", id, { title: "early receipt" });
  const request = ["--as", "tester", "--event", randomUUID(), "--json"];
  const early = await run(["ack", ...request], { env: { ANTIGRAVITY_CONVERSATION_ID: id } });
  assert.equal(early.code, 0, early.stderr);
  const send = await run(["send", id, ...request, "should not be read"]);
  assert.equal(send.code, 0, send.stderr);
  assert.equal(JSON.parse(send.stdout).messageId, JSON.parse(early.stdout).messageId);
  assert.equal((await hook("pre", id)).injectSteps, undefined);
});

test("event handled during Codex queue insertion is withdrawn after the ticket arrives", async () => {
  const { threadId, env } = fakeCodex();
  const gate = join(home, randomUUID());
  const request = ["--as", "tester", "--event", randomUUID(), "--json"];
  const send = run(["send", threadId, ...request, "midway"], { env: { ...env, FAKE_QUEUE_GATE: gate, FAKE_CODEX_HELD: "1" } });
  const until = Date.now() + 18000;
  while (!existsSync(gate) && Date.now() < until) await new Promise((done) => setTimeout(done, 75));
  assert.ok(existsSync(gate), "host must see the queue request");
  const mid = readFileSync(gate, "utf8");
  try {
    const ack = await run(["ack", ...request], { env: { ...env, CODEX_THREAD_ID: threadId } });
    assert.equal(ack.code, 0, ack.stderr);
    assert.equal(JSON.parse(ack.stdout).messageId, mid);
  } finally {
    writeFileSync(gate + ".release", "go");
  }
  const first = await send;
  assert.equal(first.code, 0, first.stderr);
  const o = await statusOnce(mid, "done", env);
  assert.equal(o.state, "done");
  assert.ok(o.handledAt);
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("select count(*) n from queued_items where thread_id=?").get(threadId).n, 0);
  } finally {
    db.close();
  }
});

test("event with a lost Codex response is found by client id without a second submission", async () => {
  const { threadId, env } = fakeCodex();
  const key = randomUUID();
  const send = () =>
    run(["send", threadId, "--as", "tester", "--event", key, "--json", "check"], {
      env: { ...env, FAKE_LOST_REPLY: "1", FAKE_CODEX_HELD: "1" },
    });
  const first = await send();
  const again = await send();
  assert.equal(JSON.parse(first.stdout).state, "queued", first.stderr);
  assert.equal(JSON.parse(again.stdout).messageId, JSON.parse(first.stdout).messageId);
  assert.equal(JSON.parse(again.stdout).reused, true);
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("select count(*) n from queued_items where thread_id=?").get(threadId).n, 1);
  } finally {
    db.close();
  }
  assert.equal(JSON.parse(again.stdout).state, "queued");
  const current = { ...env, CODEX_THREAD_ID: threadId };
  const inbox = JSON.parse((await run(["inbox", "--json"], { env: current })).stdout);
  assert.deepEqual(
    inbox.map((m) => m.event),
    [key],
  );
  const ack = await run(["ack", "--as", "tester", "--event", key, "--json"], { env: current });
  assert.equal(JSON.parse(ack.stdout).removed, true, ack.stderr);
  assert.equal((await statusOnce(JSON.parse(first.stdout).messageId, "done", env)).state, "done");
});

test("event acknowledgement during a headless wait prevents a later launch", async () => {
  const { threadId, env } = fakeCodex();
  const folder = join(home, ".cross-agent", "turns", threadId);
  mkdirSync(folder, { recursive: true });
  const gate = join(folder, "000000000000000-" + process.pid);
  writeFileSync(gate, "");
  const request = ["--as", "tester", "--event", randomUUID(), "--json"];
  let id;
  try {
    const sent = await run(["send", threadId, ...request, "FAIL if the runner launches"], { env });
    const msg = JSON.parse(sent.stdout);
    assert.equal(msg.state, "waiting", sent.stderr || sent.stdout);
    id = msg.messageId;
    const ack = await run(["ack", ...request], { env: { ...env, CODEX_THREAD_ID: threadId } });
    assert.equal(ack.code, 0, ack.stderr);
    assert.equal(JSON.parse(ack.stdout).messageId, id);
  } finally {
    rmSync(gate, { force: true });
  }
  const result = await statusOnce(id, "done", env);
  assert.ok(result.handledAt);
  assert.match(result.detail, /before delivery/);
});

test("event with no Codex response or queue evidence stays unknown across retries", async () => {
  const { threadId, env } = fakeCodex();
  const request = ["send", threadId, "--as", "tester", "--event", randomUUID(), "--json", "check"];
  const sent = await run(request, { env: { ...env, FAKE_LOST_REQUEST: "1", FAKE_CODEX_HELD: "1" } });
  const first = JSON.parse(sent.stdout);
  assert.equal(first.state, "unknown", sent.stderr);
  const retry = JSON.parse((await run(request, { env })).stdout);
  assert.equal(retry.messageId, first.messageId);
  assert.equal(retry.state, "unknown");
  assert.equal(retry.reused, true);
});

test("event validation rejects an ambiguous sender or identity before delivery", async () => {
  const id = randomUUID();
  for (const bad of [
    [],
    ["--as"],
    ["--as", ""],
    ["--as", "one", "--as", "two"],
    ["--as", "one", "--wait", "0"],
    ["--as", "one", "--id", randomUUID()],
    ["--as", "one", "--event", "duplicate"],
  ]) {
    const r = await run(["send", id, ...bad, "--event", "event", "--json", "payload"]);
    assert.equal(r.code, 2, r.stderr || r.stdout);
    assert.equal(JSON.parse(r.stdout).state, "failed");
  }
});

test("event sent to Gemini with a lost delivery reply never also enters the hook inbox", { skip: process.platform !== "win32" }, async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity-cli", id, { title: "Lost reply" });
  const ls = await agyHub({ [id]: "RUN_STATE_IDLE" }, { daemon: false, loseReply: true });
  const shell = { ANTIGRAVITY_CONVERSATION_ID: id, ANTIGRAVITY_LS_ADDRESS: ls.address, ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken };
  const unlock = await lockPresence(id);
  const uninstall = installAgyPlugin();
  try {
    assert.equal((await run(["self"], { env: shell })).code, 0);
    const request = ["send", id, "--as", "tester", "--event", randomUUID(), "--json", "wake up"];
    const first = await run(request);
    assert.equal(first.code, 3, first.stdout || first.stderr);
    assert.equal(JSON.parse(first.stdout).state, "unknown");
    assert.equal(JSON.parse((await run(request)).stdout).reused, true);
    assert.equal(ls.got.filter((g) => g.path.endsWith("/SendAgentMessage")).length, 1);
    assert.equal(existsSync(agyInbox(id)), false);
  } finally {
    await ls.close();
    uninstall();
    await unlock();
  }
});

test("event handled after reaching the Gemini hook inbox is removed only there", async () => {
  const id = randomUUID();
  writeAgyConversation("antigravity", id, { title: "late receipt" });
  const uninstall = installAgyPlugin();
  try {
    const request = ["--as", "tester", "--event", randomUUID(), "--json"];
    assert.equal((await run(["send", id, ...request, "handled"])).code, 0);
    assert.equal((await run(["send", id, "--as", "tester", "genuine"])).code, 0);
    const ack = await run(["ack", ...request], { env: { ANTIGRAVITY_CONVERSATION_ID: id } });
    assert.equal(JSON.parse(ack.stdout).removed, true, ack.stderr);
    const steps = (await hook("pre", id)).injectSteps;
    assert.equal(steps.length, 1);
    assert.match(steps[0].userMessage, /genuine/);
  } finally {
    uninstall();
  }
});

test("a room replacement withdraws only its exact queued question and leaves a different question alone", async () => {
  const { threadId, env } = fakeCodex();
  const sender = { ...env, CODEX_THREAD_ID: randomUUID(), FAKE_CODEX_HELD: "1" };
  async function room(args, code) {
    const r = await run(["room", ...args, "--json"], { env: sender });
    assert.equal(r.code, code, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  }
  const first = await room(["start", "--to", threadId, "obsolete"], 3);
  const old = first.rounds[0].replies[0].messageId;
  const second = await room(["ask", first.roomId, "unrelated"], 3);
  const keep = second.rounds[0].replies[0].messageId;
  const next = await room(["start", "--to", threadId, "replacement"], 3);
  const fresh = next.rounds[0].replies[0].messageId;
  for (const id of [old, keep, fresh]) await statusOnce(id, "queued", env);
  await room(["replace", first.roomId, "--round", "1", "--with", next.roomId + ":1"], 0);
  const retired = await statusOnce(old, "aborted", env);
  assert.equal(retired.reason, "round-replaced");
  assert.equal(retired.handledAt, undefined);
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT payload_json FROM queued_items WHERE thread_id=? ORDER BY queue_order").all(threadId);
    assert.deepEqual(rows.map(r => JSON.parse(r.payload_json).UserInput.client_id), [keep, fresh]);
  } finally { db.close(); }
  const progress = await room(["status", first.roomId], 0);
  assert.deepEqual(progress.peers.flatMap(p => p.open.map(q => q.messageId)), [keep]);
});

test("ack removes just the handled message from a busy Codex thread", async () => {
  const { threadId, env } = fakeCodex();
  const send = async (text, ...extra) => {
    const r = await run(["send", threadId, "--as", "watch", "--json", ...extra, text], { env: { ...env, FAKE_CODEX_HELD: "1" } });
    const messageId = JSON.parse(r.stdout).messageId;
    const queued = await statusOnce(messageId, "queued", env);
    assert.equal(queued.state, "queued", r.stderr);
    return messageId;
  };
  const one = await send("first");
  const two = await send("second");
  const direct = await send("needs a direct answer", "--wait", "0");
  const current = { ...env, CODEX_THREAD_ID: threadId };
  const ack = (id, env = current) => run(["ack", id, "--json"], { env });
  const waiting = () => {
    const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
    try {
      return db.prepare("select payload_json from queued_items where thread_id = ? order by queue_order").all(threadId)
        .map((x) => JSON.parse(x.payload_json).UserInput.content[0].text.split("\n")[2]);
    } finally { db.close(); }
  };
  const inbox = async (env = current) => {
    const r = await run(["inbox", "--json"], { env });
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal((await run(["inbox", "--json"], { env })).code, 1);
  assert.deepEqual(await inbox({ ...current, CODEX_THREAD_ID: randomUUID() }), []);
  const letters = await inbox();
  assert.deepEqual(letters.map((m) => [m.messageId, m.program]), [[one, "watch"], [two, "watch"]]);
  assert.match(letters[0].text, /first$/);
  assert.deepEqual(await inbox(), letters); // reading is not handling
  assert.equal((await ack(one, env)).code, 1);
  assert.equal((await ack(one, { ...env, CODEX_THREAD_ID: randomUUID() })).code, 1);
  assert.equal((await ack(direct)).code, 1);
  assert.equal((await ack(one, { ...current, FAKE_NO_DELETE: "1" })).code, 1);
  assert.equal(JSON.parse((await ack(one, { ...current, FAKE_QUEUE_RACE: "1" })).stdout).removed, false);
  assert.deepEqual(waiting(), ["first", "second", "needs a direct answer"]);
  assert.equal((await statusOnce(one, "queued", env)).state, "queued");
  const removed = await ack(one);
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).removed, true);
  assert.equal((await statusOnce(one, "done", env)).state, "done");
  assert.equal(JSON.parse((await ack(one)).stdout).removed, false);
  assert.deepEqual(waiting(), ["second", "needs a direct answer"]);
  assert.deepEqual(await inbox(), [letters[1]]);
  assert.equal((await statusOnce(two, "queued", env)).state, "queued");
});

test("editing a queued question keeps the user's turn and answer out of the original receipt", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const sent = await run(["send", threadId, "--wait", "0", "--as", "cue", "--json", "original question"], {
    env: { ...env, FAKE_CODEX_HELD: "1" },
  });
  assert.equal(sent.code, 3, sent.stderr);
  const { messageId } = JSON.parse(sent.stdout);
  assert.equal((await statusOnce(messageId, "queued", env)).state, "queued");
  const [queued] = inspectQueue(env, threadId);
  assert.equal(queued.client_id, messageId);

  const status = async () => {
    const r = await run(["status", messageId, "--json"], { env });
    assert.equal(r.code, 0, r.stderr);
    const { state, answer } = JSON.parse(r.stdout);
    return { state, answer };
  };
  let waiting;
  const edited = "human's edited question";
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"));
  try {
    db.prepare("update queued_items set payload_json=json_set(payload_json,'$.UserInput.content[0].text',?) where id=?")
      .run(edited, queued.id);
    assert.deepEqual(inspectQueue(env, threadId), [{ ...queued, text: edited }]);
    waiting = await status();
    db.prepare("delete from queued_items where id=?").run(queued.id);
  } finally { db.close(); }

  const turn_id = randomUUID();
  const event = (payload) => JSON.stringify({ type: "event_msg", payload: { turn_id, ...payload } }) + "\n";
  appendFileSync(rollout, event({ type: "task_started" }) +
    event({ type: "item_completed", item: { type: "UserMessage", client_id: queued.client_id, content: [{ type: "text", text: edited }] } }));
  const entered = await status();
  appendFileSync(rollout, event({ type: "task_complete", last_agent_message: "human's private answer" }));
  const completed = await status();
  const unknown = { state: "unknown", answer: undefined };
  assert.deepEqual({ waiting, entered, completed }, { waiting: unknown, entered: unknown, completed: unknown });
});

test("an answer is available as soon as it arrives and a later abort still belongs to that turn", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const sent = await run(["send", threadId, "--as", "tester", "--wait", "0", "--json", "question"], {
    env: { ...env, FAKE_CODEX_HELD: "1" },
  });
  const id = JSON.parse(sent.stdout).messageId;
  assert.equal((await statusOnce(id, "queued", env)).state, "queued");
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"));
  let text;
  try {
    const row = db.prepare("select payload_json from queued_items where thread_id=?").get(threadId);
    text = JSON.parse(row.payload_json).UserInput.content[0].text;
    db.prepare("delete from queued_items where thread_id=?").run(threadId);
  } finally {
    db.close();
  }
  const turn_id = randomUUID();
  const event = (payload) => JSON.stringify({ type: "event_msg", payload: { turn_id, ...payload } }) + "\n";
  appendFileSync(rollout, event({ type: "item_completed", item: { type: "UserMessage", client_id: id, content: [{ type: "text", text }] } }));
  appendFileSync(
    rollout,
    event({ type: "item_completed", item: { type: "AgentMessage", phase: "final_answer", content: [{ type: "Text", text: "answer before stop" }] } }),
  );
  assert.ok(!text.includes("<answer-"));
  const first = await statusOnce(id, "started", env);
  assert.equal(first.answer, "answer before stop");
  const moved = rollout + ".moved";
  renameSync(rollout, moved);
  try {
    const offline = JSON.parse((await run(["status", id, "--json"], { env })).stdout);
    assert.equal(offline.state, "unknown");
    assert.equal(offline.answer, first.answer);
  } finally {
    renameSync(moved, rollout);
  }
  const wrongAck = await run(["ack", id], { env: { ...env, CODEX_THREAD_ID: threadId } });
  assert.equal(wrongAck.code, 1, wrongAck.stdout);
  appendFileSync(rollout, event({ type: "turn_aborted" }));
  const last = await statusOnce(id, "aborted", env);
  assert.equal(last.answer, first.answer);
  assert.equal(last.state, "aborted");
});

test("a question queued before upgrade can only return the answer to its saved original", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const root = join(home, ".cross-agent");
  mkdirSync(join(root, "outcomes"), { recursive: true });
  const check = async (original, answerBeforeUpgrade) => {
    const id = randomUUID(), turn_id = randomUUID();
    const queue = { item: randomUUID(), clientId: id, rollout, offset: 0 };
    writeFileSync(join(root, "outcomes", id + ".json"), JSON.stringify({
      messageId: id, to: threadId, host: "codex", state: "queued", direct: true, queue, answer: answerBeforeUpgrade,
    }));
    if (original) {
      const dir = join(root, "messages", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "job.json"), JSON.stringify({ threadId, msgId: id, text: original }));
    }
    const event = (payload) => JSON.stringify({ type: "event_msg", payload: { turn_id, ...payload } }) + "\n";
    const item = { type: "UserMessage", client_id: id, content: [{ type: "text", text: "actual question" }] };
    appendFileSync(rollout, event({ type: "item_completed", item }) + event({ type: "task_complete", last_agent_message: "reply" }));
    const r = await run(["status", id, "--json"], { env });
    assert.equal(r.code, 0, r.stderr);
    const { state, answer } = JSON.parse(r.stdout);
    return { state, answer };
  };
  assert.deepEqual(await check("actual question"), { state: "done", answer: "reply" });
  const unconfirmed = { state: "unknown", answer: undefined };
  assert.deepEqual(await check("original question", "cached reply"), unconfirmed);
  assert.deepEqual(await check("original question"), unconfirmed);
  assert.deepEqual(await check(), unconfirmed);
});

test("a previous plugin's queued job can still be acknowledged without taking native user input", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const id = randomUUID(),
    item = randomUUID(),
    native = randomUUID();
  const direct = randomUUID(),
    directItem = randomUUID();
  const queue = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"));
  const root = join(home, ".cross-agent");
  const text = "identical marker in all three";
  try {
    for (const [i, ticket] of [native, item, directItem].entries()) {
      queue
        .prepare("insert into queued_items values(?, ?, ?, ?, 0, 0)")
        .run(ticket, threadId, JSON.stringify({ UserInput: { content: [{ type: "text", text }], client_id: randomUUID() } }), i);
    }
  } finally {
    queue.close();
  }
  mkdirSync(join(root, "outcomes"), { recursive: true });
  for (const [messageId, ticket] of [
    [id, item],
    [direct, directItem],
  ]) {
    const path = join(root, "messages", messageId);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "job.json"), JSON.stringify({ threadId, text, program: "tester" }));
    writeFileSync(
      join(root, "outcomes", messageId + ".json"),
      JSON.stringify({
        messageId,
        to: threadId,
        host: "codex",
        state: "queued",
        queue: { item: ticket, rollout, at: Date.now() },
        ...(messageId === direct && { receipt: { key: randomUUID(), offset: 0, file: rollout } }),
      }),
    );
  }
  const current = { env: { ...env, CODEX_THREAD_ID: threadId } };
  const inbox = async () => JSON.parse((await run(["inbox", "--json"], current)).stdout);
  assert.deepEqual(await inbox(), [{ messageId: id, program: "tester", text }]);
  const r = await run(["ack", id, "--json"], current);
  assert.equal(JSON.parse(r.stdout).removed, true, r.stderr);
  assert.deepEqual(await inbox(), []);
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(
      db
        .prepare("select id from queued_items where thread_id=? order by queue_order")
        .all(threadId)
        .map((r) => r.id),
      [native, directItem],
    );
  } finally {
    db.close();
  }
});

test("a writer error after the Codex turn already started cannot put a second copy in the queue", async () => {
  const { threadId, env } = fakeCodex();
  const sent = await run(["send", threadId, "--as", "tester", "--json", "run once"], {
    env: { ...env, FAKE_CODEX_HELD: "1", FAKE_AFTER_START: "1" },
  });
  const msg = JSON.parse(sent.stdout);
  assert.equal((await statusOnce(msg.messageId, "failed", env)).state, "failed");
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("select count(*) n from queued_items where thread_id=?").get(threadId).n, 0);
  } finally {
    db.close();
  }
});

test("an older Codex CLI uses its own queue command only after an explicit unsupported response", async () => {
  const { env, threadId } = fakeCodex();
  const sent = await run(["send", threadId, "--as", "tester", "--event", randomUUID(), "--json", "for older hosts"], {
    env: { ...env, FAKE_CODEX_HELD: "1", FAKE_LEGACY: "1" },
  });
  const msg = JSON.parse(sent.stdout);
  assert.equal(msg.state, "queued", sent.stderr || sent.stdout);
  const current = { env: { ...env, CODEX_THREAD_ID: threadId } };
  const inbox = JSON.parse((await run(["inbox", "--json"], current)).stdout);
  assert.deepEqual(
    inbox.map((x) => x.messageId),
    [msg.messageId],
  );
  const ack = await run(["ack", msg.messageId, "--json"], current);
  assert.equal(JSON.parse(ack.stdout).removed, true, ack.stderr);
});

test("ack after a turn has started leaves it running", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const id = randomUUID();
  mkdirSync(join(home, ".cross-agent", "outcomes"), { recursive: true });
  writeFileSync(
    join(home, ".cross-agent", "outcomes", id + ".json"),
    JSON.stringify({
      messageId: id,
      to: threadId,
      host: "codex",
      state: "queued",
      queue: { item: randomUUID(), rollout, at: Date.now() },
    }),
  );
  appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started" } }) + "\n");
  const ack = await run(["ack", id, "--json"], { env: { ...env, CODEX_THREAD_ID: threadId } });
  assert.equal(ack.code, 0, ack.stderr);
  assert.equal(JSON.parse(ack.stdout).removed, false);
  assert.equal((await statusOnce(id, "unknown", env)).state, "unknown");
});

test("a woken turn: send exits 0 once it starts, and status reads done when it ends", async () => {
  const { threadId, env } = fakeCodex();
  const r = await run(["send", threadId, "--as", "tester", "--json", "wake up"], { env });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.state, "started");
  const s = await statusOnce(out.messageId, "done", env);
  assert.equal(s.state, "done");
  assert.equal(s.pid, undefined);
  assert.equal(existsSync(join(home, ".cross-agent", "messages", out.messageId)), false);
});

test("a woken agent does not inherit what belongs to the host or session that woke it", async () => {
  const { threadId, env } = fakeCodex();
  const r = await run(["send", threadId, "--as", "tester", "--json", "wake up"], { env: { ...env, ELECTRON_RUN_AS_NODE: "1", CROSS_AGENT_CLAUDE_MODE: "someone bypassPermissions" } });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal((await statusOnce(out.messageId, "done", env)).state, "done");
});

const ledgerFile = join(home, ".cross-agent", "ledger.sqlite");

function storedMessage(id) {
  if (!existsSync(ledgerFile)) return;
  const db = new DatabaseSync(ledgerFile, { readOnly: true, timeout: 2000 });
  try {
    const row = db.prepare("select data from messages where id=?").get(id);
    return row && JSON.parse(row.data);
  } finally {
    db.close();
  }
}

function holdLedger() {
  const db = new DatabaseSync(ledgerFile);
  db.exec("BEGIN IMMEDIATE");
  return () => {
    db.exec("ROLLBACK");
    db.close();
  };
}

test("a runner whose record is held shut while the turn starts still runs the message to done", async () => {
  const { threadId, env } = fakeCodex();
  const r = await run(["send", threadId, "--as", "tester", "--json", "LOCK this"], { env });
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.notEqual(out.state, "failed");
  assert.equal((await statusOnce(out.messageId, "done", env)).state, "done");
});

test("a record held shut for a moment after delivery is written once it is free", async () => {
  const sessionId = randomUUID();
  const msgId = randomUUID();
  const pipe = pipeName("claude-lock");
  const answer = claudeAnswers(sessionId, "taken");
  const { server } = await pipeServer(pipe, 2, (sock, lines) => {
    setTimeout(holdLedger(), 300);
    answer(sock, lines);
  });
  const cleanup = writeClaudeRecord(sessionId, pipe);
  try {
    const r = await run(["send", sessionId, "--as", "tester", "--id", msgId, "--json", "hello"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).state, "delivered");
    assert.equal(r.stderr, "");
    assert.equal(JSON.parse((await run(["status", msgId, "--json"])).stdout).state, "delivered");
  } finally {
    server.close();
    cleanup();
  }
});

test("a record that stays shut after delivery leaves a warning, and send still reports delivered", async () => {
  const sessionId = randomUUID();
  const msgId = randomUUID();
  const pipe = pipeName("claude-shut");
  const answer = claudeAnswers(sessionId, "taken");
  let release;
  const { server } = await pipeServer(pipe, 2, (sock, lines) => {
    release = holdLedger();
    answer(sock, lines);
  });
  const cleanup = writeClaudeRecord(sessionId, pipe);
  try {
    const r = await run(["send", sessionId, "--as", "tester", "--id", msgId, "--json", "hello"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).state, "delivered");
    assert.match(r.stderr, new RegExp(`^Warning: the record of message ${msgId} was not written`));
  } finally {
    release?.();
    server.close();
    cleanup();
  }
});

test("a message behind an earlier one: send exits 3 and the runner still delivers it", async () => {
  const { threadId, env } = fakeCodex();
  // An earlier run into the same thread, still alive, holds the first ticket.
  const turns = join(home, ".cross-agent", "turns", threadId);
  mkdirSync(turns, { recursive: true });
  const ticket = join(turns, `${"1".padStart(15, "0")}-${process.pid}`);
  writeFileSync(ticket, "");
  const r = await run(["send", threadId, "--as", "tester", "wait your turn"], { env });
  assert.equal(r.code, 3, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /not delivered/i);
  const id = /cross-agent status (\S+)$/.exec(r.stdout.trim())?.[1];
  assert.equal(JSON.parse((await run(["status", id, "--json"], { env })).stdout).state, "waiting");
  rmSync(ticket);
  assert.equal((await statusOnce(id, "done", env)).state, "done");
});

test("a thread archived while its runner waited is never resumed", async () => {
  const { threadId, env } = fakeCodex();
  const turns = join(home, ".cross-agent", "turns", threadId);
  mkdirSync(turns, { recursive: true });
  const ticket = join(turns, `000000000000001-${process.pid}`);
  writeFileSync(ticket, "");
  let messageId;
  try {
    const r = await run(["send", threadId, "--as", "tester", "--json", "wait"], { env });
    assert.equal(r.code, 3, r.stderr);
    messageId = JSON.parse(r.stdout).messageId;
    const db = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
    db.prepare("UPDATE threads SET archived=1 WHERE id=?").run(threadId);
    db.close();
  } finally {
    rmSync(ticket);
  }
  const failed = await statusOnce(messageId, "failed", env);
  assert.equal(failed.reason, "archived");
  assert.equal(failed.turn, undefined);
});

test("a woken turn that fails: send exits 1 with the reason, and status keeps it", async () => {
  const { threadId, env } = fakeCodex();
  const r = await run(["send", threadId, "--as", "tester", "please FAIL"], { env });
  assert.equal(r.code, 1);
  assert.match(r.stderr.trim(), /^Not delivered to Fake thread \(Codex .*\): the fake turn broke\. Message \S+\.$/);
  const id = /Message (\S+)\.$/.exec(r.stderr.trim())[1];
  const s = JSON.parse((await run(["status", id, "--json"], { env })).stdout);
  assert.equal(s.state, "failed");
  assert.equal(s.error, "the fake turn broke");
});

test("send --id names the message with the caller's id, once", async () => {
  const sessionId = randomUUID();
  const pipe = pipeName("claude-id");
  const { server } = await pipeServer(pipe, 2, claudeAnswers(sessionId, "taken"));
  const cleanup = writeClaudeRecord(sessionId, pipe);
  const msgId = randomUUID();
  try {
    const first = await run(["send", sessionId, "--as", "tester", "--id", msgId, "hello"]);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout.trim(), new RegExp(`Message ${msgId}\\.$`));
    const again = await run(["send", sessionId, "--as", "tester", "--id", msgId, "--json", "hello twice"]);
    assert.equal(again.code, 1);
    assert.deepEqual(JSON.parse(again.stdout), { messageId: msgId, state: "failed", detail: `Message id ${msgId} is already taken. Check its status before doing anything else.` });
    assert.equal(JSON.parse((await run(["status", msgId, "--json"])).stdout).state, "delivered");

    const upper = await run(["send", sessionId, "--as", "tester", "--id", randomUUID().toUpperCase(), "hello"]);
    assert.equal(upper.code, 1);
    assert.equal(upper.stderr.trim(), "--id takes a lowercase UUID.");
  } finally {
    server.close();
    cleanup();
  }

  const refusedId = randomUUID();
  const missing = await run(["send", "no-such-session", "--id", refusedId, "hi"]);
  assert.equal(missing.code, 1);
  const record = JSON.parse((await run(["status", refusedId, "--json"])).stdout);
  assert.equal(record.state, "failed");
  assert.match(record.error, /^No session no-such-session/);
  const refused = JSON.parse((await run(["send", "no-such-session", "--json", "hi"])).stdout);
  assert.equal(refused.reason, "no-session");
});

// A stopped Claude Code session whose Claude CLI never answers \`auth status\`: on Windows a copy of
// Node named claude.exe runs the script named "auth" in its folder; elsewhere a script on PATH sleeps.
function hangingClaude() {
  const dir = join(home, `hanging-claude-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  const env = {};
  if (process.platform === "win32") {
    try {
      linkSync(process.execPath, join(dir, "claude.exe"));
    } catch {
      copyFileSync(process.execPath, join(dir, "claude.exe"));
    }
    // It ends with the send that started it, so the test home can be removed.
    writeFileSync(join(dir, "auth"), "setInterval(() => { try { process.kill(process.ppid, 0); } catch { process.exit(); } }, 100);\n");
    env.PATH = dir;
  } else {
    writeFileSync(join(dir, "claude"), "#!/bin/sh\nsleep 20\n", { mode: 0o755 });
    env.PATH = `${dir}:${process.env.PATH}`;
  }
  return { dir, env };
}

// A Claude CLI that answers \`auth status\` as logged out, made the same way as hangingClaude.
function signedOutClaude() {
  const dir = join(home, `signed-out-claude-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  const env = {};
  if (process.platform === "win32") {
    try {
      linkSync(process.execPath, join(dir, "claude.exe"));
    } catch {
      copyFileSync(process.execPath, join(dir, "claude.exe"));
    }
    writeFileSync(join(dir, "auth"), 'console.log(JSON.stringify({ loggedIn: false })); process.exitCode = 1;\n');
    env.PATH = dir;
  } else {
    writeFileSync(join(dir, "claude"), '#!/bin/sh\necho \'{"loggedIn":false}\'\nexit 1\n', { mode: 0o755 });
    env.PATH = `${dir}:${process.env.PATH}`;
  }
  return { dir, env };
}

test("a stopped session the CLI cannot run is refused with a reason, and one from the desktop app does not need the CLI's login", async () => {
  const { dir, env } = signedOutClaude();
  const desktop = randomUUID();
  writeTranscript("A-project", desktop, [{ type: "user", sessionId: desktop, cwd: home, entrypoint: "claude-desktop", message: { role: "user", content: "hi" } }]);
  const cli = randomUUID();
  writeTranscript("A-project", cli, [{ type: "user", sessionId: cli, cwd: home, entrypoint: "cli", message: { role: "user", content: "hi" } }]);

  const fromApp = await run(["send", desktop, "--as", "tester", "--json", "hello"], { env, cwd: dir });
  assert.equal(fromApp.code, 1);
  const a = JSON.parse(fromApp.stdout);
  assert.equal(a.state, "failed");
  assert.equal(a.reason, "desktop-unconfirmed");
  assert.match(a.detail, /Claude Desktop was asked to open the conversation and did not confirm it\. Nothing was sent\.$/);

  const fromCli = JSON.parse((await run(["send", cli, "--as", "tester", "--json", "hello"], { env, cwd: dir })).stdout);
  assert.equal(fromCli.reason, "claude-signed-out");
  assert.match(fromCli.detail, /not logged in to its account/);

  const text = await run(["send", desktop, "--as", "tester", "hello"], { env, cwd: dir });
  assert.equal(text.code, 1);
  assert.match(text.stderr, /Claude Desktop was asked to open/);
});

test("the record is pending from the start of send, and reads failed if send dies before handing off", async () => {
  const sessionId = randomUUID();
  writeTranscript("A-project", sessionId, [{ type: "user", sessionId, cwd: home, entrypoint: "cli", message: { role: "user", content: "hi" } }]);
  const { dir, env } = hangingClaude();
  const msgId = randomUUID();
  const sender = spawn(process.execPath, [bin, "send", sessionId, "--as", "tester", "--id", msgId, "hello"], { cwd: dir, env: testEnv(env), windowsHide: true, stdio: "ignore" });
  const exited = new Promise((r) => sender.once("exit", r));
  try {
    const until = Date.now() + 15_000;
    let seen;
    while (Date.now() < until) {
      seen = storedMessage(msgId);
      if (seen?.host) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(seen.state, "pending");
    assert.equal(seen.pid, sender.pid);
    assert.equal(seen.to, sessionId);
    const live = JSON.parse((await run(["status", msgId, "--json"])).stdout);
    assert.equal(live.state, "pending");
    assert.equal(live.pid, undefined);
  } finally {
    sender.kill();
    await exited;
  }
  const dead = JSON.parse((await run(["status", msgId, "--json"])).stdout);
  assert.equal(dead.state, "failed");
  assert.equal(dead.error, "the sender stopped before the message was handed off");
});

function marked(question, text) {
  const tag = question.match(/<answer-([a-f0-9-]{36})>/)?.[1];
  assert.ok(tag, question);
  return `<answer-${tag}>${text}</answer-${tag}>`;
}

test("one room follows the user from Claude to Codex to Antigravity, even when replies cross", async () => {
  const { threadId, env, rollout } = fakeCodex();
  const claude = randomUUID(), gemini = randomUUID();
  const pipe = pipeName("room");
  const release = writeClaudeRecord(claude, pipe);
  const cfile = join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-"), claude + ".jsonl");
  mkdirSync(join(cfile, ".."), { recursive: true });
  writeFileSync(cfile, JSON.stringify({ type: "user", message: { role: "user", content: "PRIVATE-SAMPLE" } }) + "\n");
  const take = claudeAnswers(claude, "taken");
  const { server, got } = await pipeServer(pipe, 2, (sock, lines) => {
    take(sock, lines);
    const text = marked(lines[1].message.content, "Keep one reflection.");
    appendFileSync(cfile, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n");
  });
  writeAgyConversation("antigravity", gemini, { title: "Room member", workspace: home });
  const hub = await agyHub({ [gemini]: "RUN_STATE_RUNNING" });
  const sent = () => hub.got.filter((r) => r.path.endsWith("/SendAgentMessage")).map((r) => r.body.content);
  const gfile = join(home, ".gemini", "antigravity", "brain", gemini, ".system_generated", "logs", "transcript_full.jsonl");
  const answer = (i, text) => appendFileSync(gfile, JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: marked(sent()[i], text) }) + "\n");
  const app = fakeCodexApp(threadId, rollout, { answer: () => "Start with one full screen." });
  const cc = { CLAUDE_CODE_MESSAGING_SOCKET: pipe };
  const cx = { CODEX_THREAD_ID: threadId };
  const ag = { ANTIGRAVITY_CONVERSATION_ID: gemini };
  const call = async (who, args, input, codes = [0]) => {
    const r = await run(["room", ...args, "--json"], { env: { ...env, FAKE_CODEX_HELD: "1", ...who }, input });
    assert.ok(codes.includes(r.code), r.code + " " + r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  const q1 = "一起聊。那座塔开头怎么拍？\n--file is part of this quote.";
  const q2 = "顺着上面那句，先选哪一张？";
  const start = ["start", "--to", threadId.slice(0, 20), "--to", threadId, "--to", gemini, "--to", claude, "--id", randomUUID(), "--own", "Pull back slowly.", "-"];
  try {
    const [a, b] = await Promise.all([call(cc, start, q1, [3]), call(cc, start, q1, [3])]);
    const { roomId } = a;
    assert.equal(b.roomId, roomId);
    assert.equal([a, b].filter((o) => o.reused).length, 1);
    assert.deepEqual(a.rounds[0].replies.map((r) => r.to), [threadId, gemini]);
    assert.equal(got.length, 0);
    assert.equal(sent().length, 1);
    assert.ok(sent()[0].includes(q1));
    assert.ok(!sent()[0].includes("Pull back slowly."));
    assert.equal((await call(cx, ["list"]))[0].roomId, roomId);
    const ticket = a.rounds[0].replies[0].messageId;
    assert.equal((await statusOnce(ticket, "done", env)).answer, "Start with one full screen.");
    assert.equal(app.ran.length, 1);
    const original = readFileSync(rollout, "utf8");
    assert.ok(original.includes("一起聊。那座塔开头怎么拍？"));
    assert.doesNotMatch(original, /PRIVATE-SAMPLE|<answer-/);
    const last = (await call(cx, ["read", roomId])).rounds[0];
    assert.equal(last.question, q1);
    assert.equal(last.own, "Pull back slowly.");
    assert.equal(last.replies[0].answer, "Start with one full screen.");
    const follow = await call(cx, ["ask", roomId, "--to", gemini, "--id", randomUUID(), q2], undefined, [3]);
    assert.equal(follow.rounds[0].number, 2);
    assert.deepEqual(follow.rounds[0].replies.map((r) => r.to), [gemini]);
    assert.equal(got.length, 0);
    assert.equal(app.ran.length, 1);
    assert.equal(sent().length, 2);
    assert.ok(sent()[1].includes(q2));
    assert.match(sent()[1], /Pull back slowly\./);
    assert.match(sent()[1], /Start with one full screen\./);
    assert.ok(!sent()[1].includes(q1));
    assert.ok(sent().every((text) => !text.includes("PRIVATE-SAMPLE")));
    answer(1, "Use the reflection.");
    const read = async () => (await call(ag, ["read", roomId])).rounds;
    const before = await read();
    assert.equal(before[0].replies[1].answer, undefined);
    assert.equal(before[1].replies[0].answer, "Use the reflection.");
    answer(0, "Give each row a darker shade.");
    const after = await read();
    assert.equal(after[0].replies[1].answer, "Give each row a darker shade.");
    assert.equal(after[1].replies[0].answer, "Use the reflection.");
    const reply = await call(ag, ["ask", roomId, "--to", claude.slice(0, 20), "--wait", "4", "Final thoughts?"]);
    assert.equal(reply.rounds[0].replies[0].answer, "Keep one reflection.");
    assert.equal(got.length, 1);
    const body = got[0][1].message.content;
    assert.match(body, /Give each row a darker shade/);
    assert.match(body, /Use the reflection/);
    assert.ok(body.includes(q2));
    assert.doesNotMatch(body, /Pull back slowly|PRIVATE-SAMPLE|<answer-.*<answer-/);
    const isolated = { CODEX_THREAD_ID: randomUUID() };
    assert.deepEqual(await call(isolated, ["list"]), []);
    await call(isolated, ["read", roomId], undefined, [1]);
    await call(isolated, ["ask", roomId, "No."], undefined, [1]);
    await call(cc, ["ask", roomId, "--to", gemini, "--to", isolated.CODEX_THREAD_ID, "No."], undefined, [1]);
    await call(cc, start, "Different words.", [1]);
    assert.equal((await call(cc, ["read", roomId, "--round", "1"])).rounds.length, 1);
    assert.equal(got.length, 1);
    assert.equal(sent().length, 2);
    assert.equal(app.ran.length, 1);
  } finally {
    app.stop();
    await hub.close();
    server.close();
    release();
  }
});

test("room speakers are independent when one is held and one is offline", async () => {
  const me = randomUUID(), claude = randomUUID(), offline = randomUUID(), online = randomUUID();
  const env = { CODEX_THREAD_ID: me };
  const pipe = pipeName("room-held");
  const release = writeClaudeRecord(claude, pipe);
  const { server, got } = await pipeServer(pipe, 2, claudeAnswers(claude, "held"));
  const known = { [online]: "RUN_STATE_IDLE" };
  const hub = await agyHub(known);
  const sent = () => hub.got.filter((r) => r.path.endsWith("/SendAgentMessage")).map((r) => r.body);
  const key = randomUUID();
  const image = join(home, "shared-room.png");
  writeFileSync(image, "shared-by-user");
  for (const id of [online, offline]) writeAgyConversation("antigravity", id, { title: "Mock room" });
  const start = ["room", "start", "--to", claude, "--to", offline, "--to", online, "--id", key, "--file", image, "--json", "Which color?"];
  try {
    const r = await run(start, { env });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const { roomId, rounds: [{ replies }] } = JSON.parse(r.stdout);
    assert.deepEqual(replies.map((r) => r.state), ["held", "failed", "delivered"]);
    assert.equal(got.length, 1);
    assert.equal(sent().length, 1);
    assert.match(sent()[0].content, /1-shared-room.png/);
    assert.equal(readFileSync(join(home, ".cross-agent", "messages", replies[2].messageId, "1-shared-room.png"), "utf8"), "shared-by-user");
    const gfile = join(home, ".gemini", "antigravity", "brain", online, ".system_generated", "logs", "transcript_full.jsonl");
    appendFileSync(gfile, JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: marked(sent()[0].content, "Amber.") }) + "\n");
    const retry = JSON.parse((await run(start, { env })).stdout);
    assert.equal(retry.reused, true);
    assert.equal(retry.rounds[0].replies[2].answer, "Amber.");
    assert.equal(sent().length, 1);
    assert.equal(got.length, 1);
    const own = await run(["room", "ask", roomId, "--to", me, "--own", "A softer one.", "--json", "What's your take?"], { env });
    assert.equal(own.code, 0, own.stdout + own.stderr);
    assert.deepEqual(JSON.parse(own.stdout).rounds[0].replies, []);
    known[offline] = "RUN_STATE_IDLE";
    const resume = await run(["room", "ask", roomId, "--to", offline, "--json", "What about you?"], { env });
    assert.equal(resume.code, 3, resume.stderr + resume.stdout);
    assert.equal(sent().length, 2);
    assert.match(sent()[1].content, /Which color\?/);
    assert.match(sent()[1].content, /Amber\./);
    assert.match(sent()[1].content, /A softer one\./);
    assert.doesNotMatch(sent()[1].content, /shared-room\.png|Attached files|\.jsonl|<answer-.*<answer-/);
    assert.equal(got.length, 1);
    const cfile = join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-"), claude + ".jsonl");
    const text = marked(got[0][1].message.content, "Copper.");
    appendFileSync(cfile, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n");
    const read = await run(["room", "read", roomId, "--round", "1", "--json"], { env });
    assert.equal(JSON.parse(read.stdout).rounds[0].replies[0].answer, "Copper.");
    assert.equal(got.length, 1);
  } finally {
    server.close();
    release();
    await hub.close();
  }
});

test("the same Mesh can narrow recipients without changing membership or exposing the closed part later", async () => {
  const me = randomUUID(), left = randomUUID(), right = randomUUID();
  for (const id of [left, right]) writeAgyConversation("antigravity", id, { title: "Recipient" });
  const hub = await agyHub({ [left]: "RUN_STATE_IDLE", [right]: "RUN_STATE_IDLE" });
  const deliveries = () => hub.got.filter(r => r.path.endsWith("/SendAgentMessage")).map(r => r.body.content);
  const room = async (args, code = 0, env = { CODEX_THREAD_ID: me }) => {
    const r = await run(["room", ...args, "--json"], {env});
    assert.equal(r.code, code, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  try {
    const outsider = { ANTIGRAVITY_CONVERSATION_ID: right };
    const group = await room(["create", "Studio", "--to", left, "--to", right]);
    const id = group.roomId;
    assert.equal(group.number, 0);
    assert.equal(group.name, "Studio");
    assert.deepEqual((await room(["read", id])).rounds, []);
    assert.equal(await room(["current"], 0, outsider), null);
    assert.equal(deliveries().length, 0);
    await room(["ask", id, "--following", "Talk with the left side."], 3);
    assert.equal((await room(["create", "Studio", "--to", left], 1)).reason, "room-roster-mismatch");
    const change = await room(["channels", id, "--off", right]);
    assert.equal(change.revision, 1);
    assert.equal((await room(["channels", id, "--off", right])).revision, 1);
    assert.equal((await room(["channels", id, "--only", left.slice(0, 7)], 2)).reason, "room-usage");
    assert.equal((await room(["channels", id, "--on", right, "--none"], 2)).reason, "room-usage");
    assert.equal((await room(["ask", id, "--to", right, "A closed recipient"], 1)).reason, "room-channel-off");
    const text = "  PRIVATE_SKETCH\n  second line  ";
    const limited = await room(["ask", id, "--following", text], 3);
    assert.deepEqual(limited.rounds[0].audience.map(m => m.id), [me, left]);
    assert.equal((await room(["read", id, "--round", "2"], 1, outsider)).reason, "room-not-found");
    assert.equal((await room(["list"], 0, outsider))[0].question, "Talk with the left side.");
    const other = await room(["channels", id], 0, outsider);
    assert.ok(other.channels.every(c => c.enabled));
    await room(["pause"]);
    assert.deepEqual((await room(["follow", id])).channels.map(c => c.enabled), [true, false]);
    await room(["channels", id, "--all"]);
    await room(["ask", id, "--following", "Together again."], 3);
    const messages = deliveries();
    assert.equal(messages.length, 5);
    assert.equal(messages.filter(t => t.includes("PRIVATE_SKETCH")).length, 1);
    assert.ok(messages[2].includes(text));
    const reopened = await room(["read", id, "--all"], 0, outsider);
    assert.doesNotMatch(JSON.stringify(reopened), /PRIVATE_SKETCH/);
    assert.deepEqual(reopened.rounds.map(r => r.number), [1, 3]);
    const one = await room(["ask", id, "--only", left, "ONLY_ONCE"], 3);
    assert.deepEqual(one.rounds[0].audience.map(m => m.id), [me, left]);
    assert.doesNotMatch(JSON.stringify(await room(["catchup", id, "--peek"], 0, outsider)), /ONLY_ONCE/);
    await room(["ask", id, "Regular audience"], 3);
    assert.equal(deliveries().length, 8);
    assert.equal(deliveries().filter(msg => msg.includes("ONLY_ONCE")).length, 1);
  } finally { hub.close(); }
});

test("a session keeps talking in the room its user chose until they pause it, and can correct a round", async () => {
  const me = randomUUID(), gemini = randomUUID();
  writeAgyConversation("antigravity", gemini, { title: "Room member" });
  const hub = await agyHub({ [gemini]: "RUN_STATE_IDLE" });
  const sent = () => hub.got.filter((r) => r.path.endsWith("/SendAgentMessage")).map((r) => r.body.content);
  const room = async (args, code = 0, who = { CODEX_THREAD_ID: me }) => {
    const r = await run(["room", ...args, "--json"], { env: who });
    assert.equal(r.code, code, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  try {
    const plain = await room(["start", "--to", gemini, "--own", "Quiet sketch.", "One-off"], 3);
    assert.equal(await room(["current"]), null);
    assert.equal(await room(["pause"]), null);
    const { roomId } = await room(["start", "--to", gemini, "--follow", "Blue door?"], 3);
    const current = await room(["current"]);
    assert.deepEqual([current.roomId, current.paused, current.topic], [roomId, false, "Blue door?"]);
    assert.equal(await room(["current"], 0, { ANTIGRAVITY_CONVERSATION_ID: gemini }), null);
    await room(["ask", roomId, "--following", "How tall?"], 3);
    assert.equal(sent().length, 3);

    assert.equal((await room(["pause"])).paused, true);
    for (const args of [["ask", roomId, "--following", "Late"], ["note", roomId, "--following", "Late"], ["ask", plain.roomId, "--following", "Never chosen"]])
      assert.equal((await room(args, 1)).reason, "room-not-followed");
    assert.equal((await room(["follow", roomId])).paused, false);

    const note = await room(["note", roomId, "--following", "--supersedes", "1", "Red door."]);
    assert.deepEqual([note.rounds[0].number, note.rounds[0].supersedes, note.rounds[0].replies], [3, 1, []]);
    assert.equal((await room(["ask", roomId, "--supersedes", "1", "Green?"], 1)).reason, "round-replaced");
    assert.equal(sent().length, 3);
    const old = await room(["read", roomId, "--round", "1"], 0, { ANTIGRAVITY_CONVERSATION_ID: gemini });
    assert.deepEqual([old.rounds[0].question, old.rounds[0].supersededBy], ["Blue door?", 3]);
    assert.equal((await room(["current"])).topic, "Red door.");
    const text = await run(["room", "read", roomId, "--all"], { env: { CODEX_THREAD_ID: me } });
    assert.match(text.stdout, /#1 via .* \(replaced by #3\)\nBlue door\?[^]*#3 via .* \(replaces #1\)\nRed door\./);

    for (const args of [["start", "--to", gemini, "--following", "x"], ["start", "--to", gemini, "--supersedes", "1", "x"], ["ask", roomId, "--follow", "x"],
      ["ask", roomId, "--supersedes", "0", "x"], ["note", roomId], ["note", roomId, "--to", gemini, "x"], ["follow"], ["current", roomId]])
      await room(args, 2);
    await room(["ask", roomId, "--to", me, "Just for me"], 1);
    assert.equal((await room(["read", roomId])).rounds.at(-1).number, 3);
    assert.equal(sent().length, 3);

    for (const args of [
      ["start", "--to", gemini, "--opinions", "none", "x"],
      ["note", roomId, "--opinions", "none", "x"],
      ["ask", roomId, "--opinions", "0", "x"],
      ["ask", roomId, "--opinions", "none", "--opinions", "1", "x"],
    ]) await room(args, 2);
    assert.equal((await room(["ask", roomId, "--opinions", "1", "x"], 1)).reason, "round-replaced");
    assert.equal(sent().length, 3);
    await room(["ask", plain.roomId, "--opinions", "none", "New subject"], 3);
    assert.doesNotMatch(sent().at(-1), /Quiet sketch/);
    await room(["ask", plain.roomId, "--opinions", "1", "Compare?"], 3);
    assert.match(sent().at(-1), /Quiet sketch/);
  } finally {
    await hub.close();
  }
});

test("a slow Claude login check does not hold up a live room member", async () => {
  const offline = randomUUID(), online = randomUUID();
  const { dir, env } = signedOutClaude();
  const ack = join(dir, "other-sent");
  const observed = join(dir, "observed");
  const cli = process.platform === "win32" ? "auth" : "claude";
  const auth = `const fs = require("node:fs");
    const until = Date.now() + 5000;
    while (!fs.existsSync("other-sent") && Date.now() < until)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    fs.writeFileSync("observed", String(fs.existsSync("other-sent")));
    console.log(JSON.stringify({ loggedIn: false }));`;
  writeFileSync(join(dir, cli), (cli === "auth" ? "" : "#!/usr/bin/env node\n") + auth);
  writeTranscript("Room", offline, [{ type: "user", sessionId: offline, cwd: dir, entrypoint: "cli", message: { role: "user", content: "hi" } }]);
  writeAgyConversation("antigravity", online, { title: "Live app" });
  const h = await agyHub({ [online]: "RUN_STATE_IDLE" });
  const timer = setInterval(() => {
    if (h.got.some((r) => r.path.endsWith("/SendAgentMessage"))) {
      writeFileSync(ack, "");
      clearInterval(timer);
    }
  }, 20);
  try {
    const r = await run(["room", "start", "--to", offline, "--to", online, "--json", "Check both"], {
      env: { ...env, CODEX_THREAD_ID: randomUUID() }, cwd: dir,
    });
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).rounds[0].replies.map((x) => x.state), ["failed", "delivered"]);
    assert.equal(readFileSync(observed, "utf8"), "true");
  } finally {
    clearInterval(timer);
    await h.close();
  }
});

test("room refuses missing identities, missing targets and invalid questions before dispatch", async () => {
  const env = { CODEX_THREAD_ID: randomUUID() };
  const id = randomUUID();
  writeAgyConversation("antigravity", id, { title: "Do not wake" });
  const hub = await agyHub({ [id]: "RUN_STATE_IDLE" });
  try {
    assert.equal((await run(["room", "start", "--to", id, "--json", "missing identity"])).code, 1);
    for (const args of [
      ["--to", id, "--to", randomUUID(), "missing target"],
      ["--to", id, "--wait", "-1", "invalid wait"],
      ["--to", id, "--file", join(home, "no-such-attachment"), "missing file"],
      ["--to", env.CODEX_THREAD_ID, "only me"],
      ["--to", id, "--id", "not-an-id", "bad id"],
      ["--to", id, "--as", "someone else", "impersonation"],
      ["--to", id, "--with-history", "private transcript"],
      ["--to", id, "   "],
    ]) {
      const bad = await run(["room", "start", "--json", ...args], { env });
      assert.notEqual(bad.code, 0, args.join(" "));
      assert.equal(JSON.parse(bad.stdout).state, "failed");
    }
    const empty = await run(["room", "list", "--json"], { env });
    assert.deepEqual(JSON.parse(empty.stdout), []);
    assert.equal(hub.got.length, 0);
  } finally {
    await hub.close();
  }
});

test("--wait returns only the requested Claude answer, including after a timeout", async () => {
  const id = randomUUID();
  const pipe = pipeName("claude-answer");
  const take = claudeAnswers(id, "taken");
  const file = join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-"), id + ".jsonl");
  const reply = (text, role = "assistant") => appendFileSync(file, JSON.stringify({ type: role, message: { role, content: [{ type: "text", text }] } }) + "\n");
  const { server, got } = await pipeServer(pipe, 2, (sock, lines) => {
    take(sock, lines);
    const question = lines[1].message.content;
    reply(marked(question, "do not echo the question"), "user");
    reply("unrelated final answer");
    if (question.includes("immediate")) reply(marked(question, "你好\nline two"));
  });
  const cleanup = writeClaudeRecord(id, pipe);
  try {
    const r = await run(["send", id, "--as", "tester", "--wait", "8", "--json", "immediate"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).answer, "你好\nline two");
    const later = await run(["send", id, "--as", "tester", "--wait", "0", "--json", "later"]);
    const o = JSON.parse(later.stdout);
    assert.equal(later.code, 3);
    assert.equal(o.answer, undefined);
    reply(marked(got[0][1].message.content, "different request"));
    assert.equal(JSON.parse((await run(["status", o.messageId, "--json"])).stdout).answer, undefined);
    reply(marked(got[1][1].message.content, "late reply"));
    const answer = JSON.parse((await run(["status", o.messageId, "--json"])).stdout);
    assert.equal(answer.answer, "late reply");
    assert.deepEqual(answer.receipt, { delivery: "confirmed", turn: "unknown", handling: "answered", work: "unreported" });
    assert.equal((await run(["status", o.messageId])).stdout.trim(), "late reply");
    assert.equal(got.length, 2);
  } finally {
    server.close();
    cleanup();
  }
});

test("status stays queued while the app has the queue database locked", async () => {
  const { env, threadId, rollout } = fakeCodex();
  const id = randomUUID();
  const dir = join(home, ".cross-agent", "outcomes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, id + ".json"), JSON.stringify({
    messageId: id, to: threadId, state: "queued", queue: { item: "locked", rollout, at: Date.now() }
  }));
  const db = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"));
  try {
    db.exec("begin exclusive");
    const r = await run(["status", id, "--json"], { env });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).state, "queued");
  } finally {
    db.close();
  }
});

test("a direct question from another agent never enters the Codex chat or its queue", async () => {
  const { threadId, env, rollout } = fakeCodex();
  const sender = randomUUID();
  const image = join(home, "sample.png");
  writeFileSync(image, "sample");
  for (const history of [false, true]) {
    const model = history ? "gpt-6.2-sol" : "gpt-6.3-astra";
    const db = new DatabaseSync(join(env.CODEX_HOME, "state_5.sqlite"));
    db.prepare("update threads set model_provider='openai', model=?, reasoning_effort='high' where id=?").run(model, threadId);
    db.close();
    const log = join(home, randomUUID());
    const args = ["send", threadId, "--wait", history ? "0" : "14", "--file", image, "--json", ...(history ? ["--with-history"] : []), "private example"];
    const r = await run(args, { env: { ...env, CODEX_THREAD_ID: sender, PRIVATE_LOG: log, FAKE_CODEX_HELD:"1" } });
    const o = JSON.parse(r.stdout);
    assert.ok([0, 3].includes(r.code), r.stdout + r.stderr);
    if (!history) assert.equal(o.answer, "only the requested answer");
    const saved = await statusOnce(o.messageId, "done", env);
    assert.equal(saved.answer, "only the requested answer");
    const calls = readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.deepEqual(calls.map(c => c.method), [history ? "thread/fork" : "thread/start", "turn/start"]);
    const [start, turn] = calls.map(c => c.params);
    assert.equal(start.threadId, history ? threadId : undefined);
    assert.equal(start.model, model);
    assert.equal(turn.effort, "high");
    assert.equal(start.cwd, home);
    assert.equal(start.ephemeral, true);
    assert.equal(start.sandbox, "read-only");
    assert.equal(turn.threadId, "isolated");
    assert.equal(turn.clientUserMessageId, o.messageId);
    assert.match(turn.input[0].text, /private example/);
    assert.ok(!turn.input[0].text.includes("<answer-"));
    assert.equal(turn.input[1].type, "localImage");
    assert.equal(existsSync(turn.input[1].path), false);
    assert.equal(readFileSync(rollout, "utf8"), "");
    const q = new DatabaseSync(join(env.CODEX_HOME, "queue_1.sqlite"), { readOnly:true });
    try {
      assert.equal(q.prepare("select count(*) n from queued_items where thread_id=?").get(threadId).n, 0);
    } finally { q.close(); }
  }
});

test("a refused or interrupted private question never falls back to the visible thread", async () => {
  const { threadId, env, rollout } = fakeCodex();
  for (const mode of ["unsupported", "same", "persistent", "unsafe", "failed", "unfinished", "lost"]) {
    const log = join(home, randomUUID());
    const result = await run(["send", threadId, "--with-history", "--wait", "5", "--json", "private test"], {
      env: { ...env, CODEX_THREAD_ID: randomUUID(), PRIVATE_LOG: log, PRIVATE_MODE: mode },
    });
    const o = JSON.parse(result.stdout);
    assert.ok(["failed","unknown"].includes(o.state), mode + result.stdout);
    assert.equal(o.answer, undefined);
    const sent = readFileSync(log, "utf8");
    assert.ok(!sent.includes("thread/queue"));
    assert.equal(sent.includes("private test"), ["failed","unfinished","lost"].includes(mode));
    assert.equal(readFileSync(rollout, "utf8"), "");
  }
});

test("--with-history only applies to private questions to Codex", async () => {
  for (const args of [[], ["--wait","0","--as","cue"], ["--wait","0","--with-history"]]) {
    const r = await run(["send","missing","--json","--with-history",...args,"question"]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).state, "failed");
  }
});

test("a human question from cue stays visible and returns the right answer without protocol text", async () => {
  const { threadId, env, rollout } = fakeCodex();
  const app = fakeCodexApp(threadId, rollout, { answer: () => "from Codex" });
  try {
    const r = await run(["send", threadId, "--as", "cue", "--wait", "25", "--json", "question"], { env: { ...env, FAKE_CODEX_HELD: "1" } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.answer, "from Codex");
    const chat = readFileSync(rollout, "utf8");
    assert.ok(chat.includes("Message from cue") && chat.includes("question"));
    assert.doesNotMatch(chat, /<answer-|cross-agent returns your answer/);
    assert.equal((await run(["status", o.messageId], { env })).stdout.trim(), "from Codex");
    assert.equal(app.ran.length, 1);
  } finally {
    app.stop();
  }
});

test("--wait rejects conflicting instructions and invalid durations before delivery", async () => {
  for (const args of [["-1"], ["3", "--reply", "custom"], ["4", "--no-reply"], ["5", "--wait", "5"]]) {
    const r = await run(["send", "missing", "--json", "question", "--wait", ...args]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).state, "failed");
  }
});

test("a message queued for the app that holds a Codex thread reaches the thread once", async () => {
  const { threadId, env, rollout } = fakeCodex();
  const app = fakeCodexApp(threadId, rollout);
  try {
    const r = await run(["send", threadId, "--as", "tester", "--json", "once only"], { env: { ...env, FAKE_CODEX_HELD: "1" } });
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.state, "queued");
    assert.equal((await statusOnce(out.messageId, "done", env)).state, "done");
    await new Promise((res) => setTimeout(res, 4000));
    assert.equal(app.ran.length, 1);
  } finally {
    app.stop();
  }
});

test("a queued message whose turn the app stops before any answer is not queued again", async () => {
  const { threadId, env, rollout } = fakeCodex();
  const app = fakeCodexApp(threadId, rollout, { abort: true });
  try {
    const r = await run(["send", threadId, "--as", "tester", "--json", "stopped once"], { env: { ...env, FAKE_CODEX_HELD: "1" } });
    assert.equal(JSON.parse(r.stdout).state, "queued", r.stderr || r.stdout);
    assert.equal((await statusOnce(JSON.parse(r.stdout).messageId, "aborted", env)).state, "aborted");
    await new Promise((res) => setTimeout(res, 5000));
    assert.equal(app.ran.length, 1);
  } finally {
    app.stop();
  }
});

test("a message queued while the thread is busy runs once, after the turn in progress, with no process waiting on it", async () => {
  const { threadId, env, rollout } = fakeCodex();
  const line = (payload) => JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload }) + "\n";
  appendFileSync(rollout, line({ type: "task_started", turn_attribution: { turn_trigger: "composer" } }));
  let busy = true;
  const app = fakeCodexApp(threadId, rollout, { ready: () => !busy });
  try {
    const r = await run(["send", threadId, "--as", "tester", "--json", "after the turn"], { env: { ...env, FAKE_CODEX_HELD: "1" } });
    const out = JSON.parse(r.stdout);
    assert.equal(out.state, "queued", r.stderr || r.stdout);
    await new Promise((res) => setTimeout(res, 6000));
    // The runner is gone once the message is queued: no process waits on the thread's turn.
    const record = storedMessage(out.messageId);
    assert.equal(record.state, "queued");
    assert.equal(record.pid, undefined);
    assert.equal(JSON.parse((await run(["status", out.messageId, "--json"], { env })).stdout).state, "queued");
    appendFileSync(rollout, line({ type: "task_complete" }));
    busy = false;
    assert.equal((await statusOnce(out.messageId, "done", env)).state, "done");
    await new Promise((res) => setTimeout(res, 5000));
    assert.equal(app.ran.length, 1);
  } finally {
    app.stop();
  }
});

test("including history never displaces a current session for any host", async () => {
  const project = join(home, "archive-scope");
  fakeCodex();
  const db = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
  const insert = db.prepare("insert into threads values (?, 'test', '', ?, '', 0, ?, '', '', ?, 'cli', NULL, NULL, NULL)");
  for (let n = 0; n < 32; n++) {
    const id = randomUUID(), archived = n >= 16;
    insert.run(randomUUID(), project, n, Number(archived));
    writeAgyConversation("antigravity-cli", randomUUID(), { title: "test", workspace: project, archived });
    writeTranscript("archive-scope", id, [{ type: "user", sessionId: id, cwd: project }]);
    if (archived) {
      const dir = join(home, ".claude", "projects", "archive-scope", id);
      mkdirSync(dir);
      writeFileSync(join(dir, "archived.json"), JSON.stringify({ archived }));
    }
  }
  db.close();
  const list = async (...extra) => JSON.parse((await run(["list", "--json", "--folder", project, ...extra])).stdout);
  const normal = await list(), extended = await list("--include-archived");
  for (const host of ["codex", "claude-code", "agy"]) {
    const current = rows => rows.filter(s => s.host === host && !s.archived).map(s => s.id);
    assert.equal(current(normal).length, 15, host);
    assert.deepEqual(current(extended), current(normal), host);
    assert.equal(extended.filter(s => s.host === host && s.archived).length, 15, host);
  }
});
