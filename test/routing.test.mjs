import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { fakeProgram } from "./fake-program.mjs";

// A conversation is continued where its user works in it. Every program here is a fake that logs what
// it was asked to do, in a home that holds nothing else.
const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const windows = process.platform === "win32";
const home = mkdtempSync(join(windows ? tmpdir() : "/tmp", "ca-route-"));
const programs = join(home, "programs");
const codexHome = join(home, ".codex");
const logFile = join(home, "log.jsonl");
const claudeHome = join(home, ".claude");
const project = join(claudeHome, "projects", home.replace(/[^A-Za-z0-9]/g, "-"));
const desktopRecords = join(
  windows ? join(home, "AppData", "Local", "Claude-Data", "claude_test")
    : process.platform === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(home, ".config", "Claude"),
  "claude-code-sessions", "account", "org");
const env = {
  PATH: programs, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
  XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: codexHome, TEMP: home, TMP: home, FAKE_LOG: logFile, FAKE_PROJECT: project,
  ...(windows && { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }),
  ANTHROPIC_API_KEY: "SECRET", OPENAI_API_KEY: "SECRET", GEMINI_API_KEY: "SECRET", CLAUDE_CODE_USER_EMAIL: "SECRET", CLAUDE_CODE_CHILD_SESSION: "SECRET",
};

const logging = `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const secrets = Object.keys(process.env).filter((k) => process.env[k] === "SECRET");
const log = (row) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ ...row, secrets }) + "\\n");
`;
const claude = logging + `import { join } from "node:path";
if (args[0] === "auth") {
  log({ did: "login" });
  // The second profile has no login of its own.
  console.log(JSON.stringify({ loggedIn: !process.env.CLAUDE_CONFIG_DIR || secrets.includes("ANTHROPIC_API_KEY") }));
} else if (args[0] === "--desktop") {
  log({ did: process.stdin.isTTY ? "open" : "no terminal", id: args[args.indexOf("--resume") + 1] });
} else {
  const id = args[args.indexOf("--resume") + 1];
  log({ did: "resume", id });
  const row = { type: "assistant", sessionId: id, entrypoint: "sdk-cli", isSidechain: false, timestamp: new Date().toISOString(), message: { stop_reason: "end_turn", content: [] } };
  appendFileSync(join(process.env.FAKE_PROJECT, id + ".jsonl"), JSON.stringify(row) + "\\n");
  console.log(JSON.stringify({ type: "result", session_id: id, result: "from the background" }));
}
`;
const codex = `const { appendFileSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const args = process.argv.slice(2);
const secrets = Object.keys(process.env).filter((k) => process.env[k] === "SECRET");
const log = (row) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ ...row, secrets }) + "\\n");
const send = (reply) => console.log(JSON.stringify(reply));
if (args[0] === "exec") {
  log({ did: "exec", id: args.at(-2) });
  if (process.env.FAKE_HELD) {
    console.error("thread has an active writer");
    process.exitCode = 1;
  } else send({ type: "turn.started" });
} else require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start") send({ id, result: { sandbox: { type: "readOnly", networkAccess: false }, thread: { id: "private", path: null, ephemeral: true } } });
  if (method === "turn/start") {
    log({ did: "private" });
    send({ id, result: { turn: { id: "turn", status: "inProgress" } } });
    send({ method: "turn/completed", params: { threadId: "private", turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", phase: "final_answer", text: "privately" }] } } });
  }
  if (method === "thread/queue/add") {
    log({ did: "queue", id: params.threadId });
    const item = require("node:crypto").randomUUID();
    const db = new DatabaseSync(require("node:path").join(process.env.CODEX_HOME, "queue_1.sqlite"), { timeout: 2000 });
    db.prepare("insert into queued_items values (?, ?, ?, 1, 0, 0)")
      .run(item, params.threadId, JSON.stringify({ UserInput: { content: params.input, client_id: params.clientUserMessageId } }));
    db.close();
    send({ id, result: { queuedSubmission: { id: item, clientUserMessageId: params.clientUserMessageId } } });
  }
});
`;

before(() => {
  for (const dir of [programs, project, desktopRecords, codexHome, join(claudeHome, "sessions")]) mkdirSync(dir, { recursive: true });
  fakeProgram(programs, "claude", claude);
  // What the machine says is running, and the request that makes Codex Desktop load a thread.
  fakeProgram(programs, windows ? "powershell" : "ps", `import { existsSync } from "node:fs";
const { FAKE_APP = "", FAKE_APP_AFTER } = process.env;
console.log(!FAKE_APP_AFTER || existsSync(FAKE_APP_AFTER) ? FAKE_APP : "");`);
  fakeProgram(programs, windows ? "cmd" : "open", logging + `log({ did: "wake", id: args.at(-1).split("/").at(-1) });`);
  const cli = windows ? join(env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin") : programs;
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, windows ? "codex.js" : "codex"), (windows ? "" : `#!${process.execPath}\n`) + codex, { mode: 0o755 });
  const state = new DatabaseSync(join(codexHome, "state_5.sqlite"));
  state.exec(`create table threads (id text, name text, title text, cwd text, rollout_path text, updated_at_ms integer, updated_at integer,
    sandbox_policy text, approval_mode text, archived integer, source text, originator text)`);
  state.close();
  const queue = new DatabaseSync(join(codexHome, "queue_1.sqlite"));
  queue.exec(`create table queued_items (id text primary key not null, thread_id text not null, payload_json text not null,
    queue_order integer not null, created_at_ms integer not null, updated_at_ms integer not null)`);
  queue.close();
});
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

const run = (args, more = {}) => new Promise((resolve) => {
  execFile(process.execPath, [bin, ...args, "--json"], { cwd: home, env: { ...env, ...more }, windowsHide: true, timeout: 60_000 }, (err, stdout, stderr) =>
    resolve({ code: err ? err.code : 0, out: stdout.trim() && JSON.parse(stdout), stderr }));
});
const did = (id) => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
  .filter((row) => !id || row.id === id).map((row) => row.did);
async function settled(messageId) {
  for (const until = Date.now() + 20_000; ; await sleep(100)) {
    const { out } = await run(["status", messageId]);
    if (!["pending", "waiting", "started"].includes(out.state) || Date.now() > until) return out;
  }
}

let clock = Date.parse("2026-12-01T00:00:00Z");
const row = (entrypoint, more = {}) => ({
  type: "assistant", cwd: home, entrypoint, isSidechain: false, timestamp: new Date((clock += 1000)).toISOString(),
  message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] }, ...more,
});
const long = (entrypoint, length) => row(entrypoint, { message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "x".repeat(length) }] } });
const append = (id, ...rows) => appendFileSync(join(project, id + ".jsonl"), rows.map((r) => JSON.stringify({ sessionId: id, ...r }) + "\n").join(""));
function conversation(...rows) {
  const id = randomUUID();
  append(id, ...rows);
  return id;
}
// Desktop keeps a file for each conversation it has, with the time its user last looked at it.
const inDesktop = (id, lastFocusedAt = clock) => writeFileSync(join(desktopRecords, `local_${randomUUID()}.json`),
  JSON.stringify({ cliSessionId: id, isArchived: false, lastFocusedAt }));

// A running Claude process with an inbox that records what it takes, as Claude does.
async function running(id, entrypoint, status = "idle") {
  const inbox = windows ? `\\\\.\\pipe\\ca-route-${randomUUID()}` : join(home, `${randomUUID().slice(0, 8)}.sock`);
  const got = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = "";
    socket.on("data", (data) => (text += data)).on("end", () => {
      const message = JSON.parse(text.trim().split("\n").at(-1));
      got.push(message.msg_id);
      append(id, { ...row(entrypoint), type: "user", origin: { kind: "peer", msg_id: message.msg_id }, message: message.message });
      socket.end();
    });
  });
  await new Promise((resolve) => server.listen(inbox, resolve));
  const record = join(claudeHome, "sessions", `${process.pid}.json`);
  const key = join(claudeHome, "sessions", `${process.pid}.${createHash("sha256").update(inbox.toLowerCase()).digest("hex")}.key`);
  writeFileSync(key, JSON.stringify({ peerToken: "fixture" }));
  writeFileSync(record, JSON.stringify({ pid: process.pid, sessionId: id, cwd: home, entrypoint, status, messagingSocketPath: inbox }));
  return { got, close: () => { rmSync(record); rmSync(key); return new Promise((resolve) => server.close(resolve)); } };
}

const stopped = {
  "in Desktop": { make: () => conversation(row("claude-desktop")), surface: "gui" },
  "in Desktop, with Desktop's own file": { make: () => { const id = conversation(row("claude-desktop")); inDesktop(id); return id; }, surface: "gui" },
  "in Desktop, then run in the background": { make: () => conversation(row("claude-desktop"), row("sdk-cli"), row("sdk-cli")), surface: "gui" },
  "in Desktop, then run in the background, with Desktop's own file": {
    make: () => { const id = conversation(row("claude-desktop"), row("sdk-cli")); inDesktop(id); append(id, row("sdk-cli")); return id; }, surface: "gui" },
  "in Desktop, then a background run longer than the part a listing reads": {
    make: () => conversation(row("cli"), row("claude-desktop"), ...Array.from({ length: 40 }, () => long("sdk-cli", 100_000))), surface: "gui" },
  "in Desktop, with one very long reply": { make: () => conversation(row("cli"), long("claude-desktop", 3_000_000), row("sdk-cli")), surface: "gui" },
  "a background run opened in Desktop": { make: () => { const id = conversation(row("sdk-cli")); inDesktop(id); return id; }, surface: "gui" },
  "a terminal conversation opened in Desktop later": { make: () => { const id = conversation(row("cli")); inDesktop(id, clock + 5000); return id; }, surface: "gui" },
  "in an editor": { make: () => conversation(row("claude-vscode")), surface: "unknown", reason: "interface-unknown" },
  "with no recorded interface": { make: () => conversation(row(undefined)), surface: "unknown", reason: "interface-unknown" },
  "in a terminal": { make: () => conversation(row("claude-desktop", { isSidechain: true }), row("cli"), row("claude-desktop", { isSidechain: true })), surface: "cli", runs: true },
  "in a terminal, then run in the background": { make: () => conversation(row("cli"), row("sdk-cli")), surface: "cli", runs: true },
  "taken from Desktop to a terminal": {
    make: () => { const id = conversation(row("claude-desktop")); inDesktop(id); append(id, row("cli")); return id; }, surface: "cli", runs: true },
  "only ever in the background": { make: () => conversation(row("sdk-cli")), surface: "cli", runs: true },
};

test("a stopped Claude conversation runs in the background only if its user left it in a terminal or the background", async (t) => {
  const ids = Object.fromEntries(Object.entries(stopped).map(([name, c]) => [name, c.make()]));
  const listed = (await run(["list", "--all"])).out;
  for (const [name, { surface, runs, reason = "desktop-app" }] of Object.entries(stopped)) {
    await t.test(name, async () => {
      const id = ids[name];
      const seen = listed.find((s) => s.id === id);
      const logins = did().filter((what) => what === "login").length;
      const sent = (await run(["send", id, "--as", "tester", "hello"])).out;
      const final = await settled(sent.messageId);
      if (runs) {
        assert.equal(final.state, "done", JSON.stringify(final));
        assert.deepEqual(did(id), ["resume"]);
        assert.deepEqual([seen.surface, seen.deliveryHint], [surface, "resume"]);
        return;
      }
      assert.deepEqual(did(id), []);
      assert.equal(did().filter((what) => what === "login").length, logins);
      assert.deepEqual([sent.state, sent.reason, sent.to], ["failed", reason, id]);
      assert.equal(sent.receipt.delivery, "failed");
      assert.match(sent.detail, /Nothing was sent or started\./);
      assert.match(sent.detail, reason === "desktop-app" ? new RegExp(`handback ${id} --open, then send again\\.$`) : /then send again\.$/);
      assert.deepEqual([seen.surface, seen.deliveryHint], [surface, "blocked"]);
    });
  }
});

test("no way of asking runs a stopped Desktop conversation, and once it is open the same event arrives once", async () => {
  const id = conversation(row("claude-desktop"), row("sdk-cli"));
  inDesktop(id);
  const sender = thread("cli", "codex-tui");
  const event = () => run(["send", id, "--as", "build", "--event", "one", "ready"]);
  for (const args of [["--as", "tester", "--wait", "5"], ["--as", "tester", "--model", "opus"], ["--work"]]) {
    const { code, out } = await run(["send", id, ...args, "hello"], { CODEX_THREAD_ID: sender });
    assert.deepEqual([code, out.reason], [1, "desktop-app"], args.join(" "));
  }
  const refused = (await event()).out;
  assert.equal(refused.reason, "desktop-app");
  const desktop = await running(id, "claude-desktop");
  try {
    const delivered = (await event()).out;
    assert.equal(delivered.state, "delivered");
    assert.notEqual(delivered.messageId, refused.messageId);
    assert.equal((await event()).out.messageId, delivered.messageId);
    assert.deepEqual(desktop.got, [delivered.messageId]);
  } finally {
    await desktop.close();
  }
  assert.deepEqual(did(id), []);
});

test("asking for Desktop alone decides as any send does, and never makes a terminal conversation a Desktop one", async () => {
  const send = async (id, ...flag) => {
    const { code, out } = await run(["send", id, ...flag, "--as", "tester", "hello"]);
    return [code, out.reason, out.detail];
  };
  const same = async (id, reason) => {
    const strict = await send(id, "--desktop");
    assert.equal(strict[1], reason);
    assert.deepEqual(strict, await send(id));
  };
  const quiet = conversation(row("claude-desktop")), continued = conversation(row("claude-desktop"), row("sdk-cli"));
  await same(quiet, "desktop-app");
  await same(continued, "desktop-app");
  const terminal = conversation(row("cli"));
  assert.equal((await send(terminal, "--desktop"))[1], "claude-desktop-required");
  for (const [id, entrypoint, check] of [
    [continued, "sdk-cli", () => same(continued, "claude-background")],
    [terminal, "cli", async () => assert.equal((await send(terminal, "--desktop"))[1], "claude-desktop-required")],
    [quiet, "claude-desktop", async () => assert.equal((await send(quiet, "--desktop"))[0], 0)],
  ]) {
    const process = await running(id, entrypoint);
    try { await check(); } finally { await process.close(); }
  }
  assert.deepEqual([quiet, continued, terminal].map((id) => did(id)), [[], [], []]);
});

test("a message that waited its turn checks again where the conversation is", async () => {
  const id = conversation(row("cli"));
  const turns = join(home, ".cross-agent", "turns", id);
  mkdirSync(turns, { recursive: true });
  const ticket = join(turns, `000000000000001-${process.pid}`);
  writeFileSync(ticket, "");
  const sent = (await run(["send", id, "--as", "tester", "after the first"])).out;
  assert.equal(sent.state, "waiting");
  append(id, row("claude-desktop"));
  rmSync(ticket);
  const final = await settled(sent.messageId);
  assert.deepEqual([final.state, final.reason, final.to], ["failed", "desktop-app", id]);
  assert.deepEqual(did(id), []);
});

test("a background process holding a Desktop conversation takes no message, and nothing waits behind it", async () => {
  const id = conversation(row("claude-desktop"), row("sdk-cli"));
  const turns = join(home, ".cross-agent", "turns", id);
  mkdirSync(turns, { recursive: true });
  const background = await running(id, "sdk-cli", "busy");
  try {
    for (const managed of [false, true]) {
      if (managed) writeFileSync(join(turns, `000000000000001-${process.pid}`), "");
      const { code, out } = await run(["send", id, "--as", "tester", "hello"]);
      assert.deepEqual([code, out.state, out.reason], [1, "failed", "claude-background"]);
      assert.doesNotMatch(out.detail, /handback/);
    }
    const seen = (await run(["list"])).out.find((s) => s.id === id);
    assert.deepEqual([seen.surface, seen.deliveryHint], ["gui", "blocked"]);
    assert.equal((await run(["handback", id])).out.state, "blocked");
    assert.deepEqual(background.got, []);
  } finally {
    await background.close();
  }
  assert.deepEqual(did(id), []);
});

test("a background process on its own conversation still takes messages", async () => {
  const id = conversation(row("sdk-cli"));
  const background = await running(id, "sdk-cli");
  try {
    const { out } = await run(["send", id, "--as", "tester", "hello"]);
    assert.equal(out.state, "delivered");
    assert.deepEqual(background.got, [out.messageId]);
  } finally {
    await background.close();
  }
});

test("a group question reaches the open conversation and starts nothing for the stopped Desktop one", async () => {
  const away = conversation(row("claude-desktop"), row("sdk-cli")), open = conversation(row("claude-desktop"));
  const desktop = await running(open, "claude-desktop");
  try {
    const { out } = await run(["room", "start", "--to", away, "--to", open, "Which color?"], { CODEX_THREAD_ID: thread("cli", "codex-tui") });
    const [first, second] = out.rounds[0].replies;
    assert.deepEqual([first.state, second.state], ["failed", "delivered"]);
    assert.equal((await run(["status", first.messageId])).out.reason, "desktop-app");
    assert.deepEqual(desktop.got, [second.messageId]);
  } finally {
    await desktop.close();
  }
  assert.deepEqual([did(away), did(open)], [[], []]);
});

test("a stopped Desktop conversation can still be handed back to Desktop", async () => {
  const id = conversation(row("claude-desktop"));
  assert.equal((await run(["handback", id])).out.state, "ready");
});

test("a message to a sleeping Desktop conversation follows once Desktop has it open again, with one program on it throughout", { skip: !windows }, async () => {
  const id = conversation(row("claude-desktop"), row("sdk-cli"));
  inDesktop(id);
  // Opening needs the machine's own shell, which the other tests replace.
  const only = join(home, "claude-only");
  mkdirSync(only, { recursive: true });
  fakeProgram(only, "claude", claude);
  const real = { PATH: [only, join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";") };
  const send = () => run(["send", id, "--as", "build", "--event", "wake", "ready"], real);
  assert.equal((await send()).out.reason, "desktop-app");
  const opening = run(["handback", id, "--open"], real);
  for (const until = Date.now() + 20_000; !did(id).length && Date.now() < until; ) await sleep(50);
  // Claude has asked, and Desktop has yet to start the conversation.
  const [early, again] = await Promise.all([send(), run(["handback", id, "--open"], real)]);
  assert.deepEqual([early.out.reason, again.out.reason], ["desktop-app", "active"]);
  const desktop = await running(id, "claude-desktop");
  try {
    assert.equal((await opening).out.state, "attached");
    const delivered = await Promise.all([send(), send()]);
    assert.equal(new Set(delivered.map(({ out }) => out.messageId)).size, 1);
    assert.deepEqual(desktop.got, [delivered[0].out.messageId]);
    assert.equal((await run(["status", desktop.got[0]], real)).out.receipt.delivery, "confirmed");
  } finally {
    await desktop.close();
  }
  assert.equal((await send()).out.messageId, desktop.got[0], "asleep again, the event it took is not sent twice");
  assert.deepEqual(did(id), ["open"]);
});

function thread(source, originator) {
  const id = randomUUID();
  const rollout = join(codexHome, `${id}.jsonl`);
  writeFileSync(rollout, "");
  const db = new DatabaseSync(join(codexHome, "state_5.sqlite"), { timeout: 2000 });
  db.prepare("insert into threads values (?, 'Fake thread', '', ?, ?, ?, 0, '', '', 0, ?, ?)").run(id, home, rollout, Date.now(), source, originator);
  db.close();
  return id;
}

// Codex locks a file per thread for the program that has it open.
async function holdThread(id) {
  const dir = join(codexHome, "thread-writer-locks");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.lock`);
  writeFileSync(file, "");
  const shell = spawn("powershell.exe", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${file}','Open','ReadWrite','ReadWrite'); $f.Lock(0,1); 'locked'; [Console]::In.ReadLine() | Out-Null`], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise((resolve) => shell.on("exit", resolve));
  await new Promise((resolve) => shell.stdout.once("data", resolve));
  return () => { shell.stdin.end("\n"); return exited; };
}

const app = windows
  ? `"C:\\Program Files\\WindowsApps\\OpenAI.Codex_1_x64__test\\app\\resources\\codex.exe" app-server ${codexHome}`
  : `/Applications/Codex.app/Contents/Resources/codex app-server ${codexHome}`;
const appCanRun = windows || process.platform === "darwin";
const threads = [
  { name: "a terminal thread runs headless while Desktop is open", from: ["cli", "codex-tui"], open: true, does: ["exec"], state: "done" },
  { name: "a background thread runs headless while Desktop is open", from: ["exec", "codex_exec"], open: true, does: ["exec"], state: "done" },
  { name: "a terminal thread another program has open waits in its queue, and Desktop is not asked to load it", from: ["cli", "codex-tui"], open: true, held: true, does: ["exec", "queue"], state: "queued" },
  { name: "a Desktop thread goes to the open Desktop", from: ["vscode", "Codex Desktop"], open: true, does: ["queue", "wake"], state: "queued" },
  { name: "a thread of unknown origin is refused while Desktop is open", from: ["vscode", null], open: true, does: [], state: "failed", reason: "interface-unknown" },
  { name: "a thread another app made is refused while Desktop is open", from: ["vscode", "Another app"], open: true, does: [], state: "failed", reason: "interface-unknown" },
  { name: "a thread of unknown origin that a program has open waits in its queue, and Desktop is not asked to load it", from: ["vscode", null], open: true, lock: true, does: ["queue"], state: "queued" },
  { name: "a terminal thread runs headless while Desktop is closed", from: ["cli", "codex-tui"], does: ["exec"], state: "done" },
  { name: "a thread of unknown origin is refused while Desktop is closed", from: ["vscode", null], does: [], state: "failed", reason: "interface-unknown" },
  { name: "a Desktop thread is refused while Desktop is closed", from: ["vscode", "Codex Desktop"], does: [], state: "failed", reason: "desktop-app" },
  { name: "a Desktop thread a terminal has open waits in its queue", from: ["vscode", "Codex Desktop"], lock: true, does: ["queue"], state: "queued" },
];
for (const { name, from, open, held, lock, does, state, reason } of threads) {
  test(name, { skip: (open && !appCanRun) || (lock && !windows) }, async () => {
    const id = thread(...from);
    const release = lock && await holdThread(id);
    try {
      const sent = (await run(["send", id, "--as", "tester", "hello"], { ...(open && { FAKE_APP: app }), ...(held && { FAKE_HELD: "1" }) })).out;
      const final = await settled(sent.messageId);
      assert.deepEqual([did(id), final.state, final.reason, final.to], [does, state, reason, id], JSON.stringify(final));
      if (reason) assert.match(final.error, /Nothing was sent or started\..*then send again\.$/);
    } finally {
      await release?.();
    }
  });
}

test("reopening a Desktop thread is reported once Desktop is up, so the message can follow", { skip: !windows }, async () => {
  const id = thread("vscode", "Codex Desktop"), started = join(home, "desktop-started");
  // Desktop's server is there some time after the request, not with it.
  setTimeout(() => writeFileSync(started, ""), 4000);
  const { out } = await run(["handback", id, "--open"], { FAKE_APP: app, FAKE_APP_AFTER: started });
  assert.deepEqual([out.state, existsSync(started)], ["requested", true]);
  assert.equal((await run(["send", id, "--as", "tester", "hello"], { FAKE_APP: app, FAKE_APP_AFTER: started })).out.state, "queued");
});

test("a private question is answered whatever the thread's origin, with nothing open", async () => {
  for (const originator of ["Codex Desktop", null]) {
    const id = thread("vscode", originator);
    const { code, out } = await run(["send", id, "--wait", "20", "Which one?"], { CODEX_THREAD_ID: thread("cli", "codex-tui") });
    assert.deepEqual([code, out.answer, did(id)], [0, "privately", []], JSON.stringify(out));
  }
});

test("a conversation in another profile answers with that profile's own login, never the caller's", async () => {
  const id = randomUUID(), folder = join(home, ".claude-two", "projects", "p");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, id + ".jsonl"), JSON.stringify({ sessionId: id, ...row("cli") }) + "\n");
  const { code, out } = await run(["send", id, "--as", "tester", "hello"]);
  assert.deepEqual([code, out.reason, did(id)], [1, "claude-signed-out", []], JSON.stringify(out));
});

test("no program was given another host's credentials or the caller's account", () => {
  const own = { open: undefined, login: "ANTHROPIC_API_KEY", resume: "ANTHROPIC_API_KEY", exec: "OPENAI_API_KEY", queue: "OPENAI_API_KEY", private: "OPENAI_API_KEY", wake: "OPENAI_API_KEY" };
  const rows = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(new Set(rows.map((r) => r.did)), new Set(Object.keys(own).filter((k) => (k !== "wake" || appCanRun) && (k !== "open" || windows))));
  for (const r of rows) assert.ok(r.secrets.every((k) => k === own[r.did]), JSON.stringify(r));
});
