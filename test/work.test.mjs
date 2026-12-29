import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "ca-work-"));
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: join(home, ".codex") });
for (const name of ["CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CONFIG_DIR", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID"])
  delete process.env[name];
const { claimOutcome, database, markHandled, recordOutcome, readOutcome } = await import("../src/store.ts");
after(() => {
  database().close();
  rmSync(home, { recursive: true, force: true });
});

function run(name, args, input = {}, env = {}) {
  const file = fileURLToPath(new URL("../bin/" + name + ".mjs", import.meta.url));
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [file, ...args], { env: { ...process.env, ...env }, windowsHide: true },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}
const cli = (id, ...args) => run("cross-agent", args, {}, { CODEX_THREAD_ID: id });
const to = randomUUID();
const owner = (id) => "codex:" + id;
function assign(sender, state = "delivered", extra = {}) {
  const id = randomUUID();
  assert(claimOutcome(id, { host: "codex", to, state, ...extra }, sender));
  return id;
}
const codex = async (session_id, other = {}) => {
  const r = await run("codex-hook", [], { session_id, turn_id: randomUUID(), hook_event_name: "PostToolUse", ...other });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout).hookSpecificOutput?.additionalContext;
};

test("a turn ending without a result notifies only its sender once, even on concurrent tools", async () => {
  const sender = randomUUID();
  const id = assign(owner(sender));
  assign(undefined, "done");
  assert.equal(await codex(sender), undefined);
  recordOutcome(id, { state: "done", progress: { turn: { endedAt: new Date().toISOString() } } });
  assert.equal(await codex(sender, { agent_id: "sub" }), undefined);
  assert.equal(await codex(randomUUID()), undefined);
  const notices = (await Promise.all([codex(sender), codex(sender)])).filter(Boolean);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /ended without a work result.*work --json/);
  assert.equal(await codex(sender), undefined);
  assert.equal(readOutcome(id).handledAt, undefined);
  markHandled(id, "codex", to);
  assert.equal(await codex(sender), undefined, "plain ack is not a work report");
  const data = { result: "blocked", note: "Private: never put in a hook." };
  markHandled(id, "codex", to, data);
  const update = await codex(sender, { hook_event_name: "UserPromptSubmit", prompt: "hi" });
  assert.match(update, /work report/);
  assert.doesNotMatch(update, /Private|blocked/);
  markHandled(id, "codex", to, data);
  assert.equal(await codex(sender), undefined);
  markHandled(id, "codex", to, { result: "completed" });
  await cli(randomUUID(), "status", id);
  assert.match(await codex(sender), /work report/);
  assert.equal(JSON.parse((await cli(sender, "work", "--json")).stdout)[0].work.result, "completed");
});

test("an explicit read consumes the update, while late reports and a different host stay independent", async () => {
  const sender = randomUUID();
  const id = assign(owner(sender), "done");
  const other = assign("agy:" + sender, "done");
  await cli(sender, "status", id);
  assert.equal(await codex(sender), undefined);
  const agy = async event => JSON.parse((await run("agy-hook", [event], { conversationId: sender })).stdout);
  assert.deepEqual(await agy("stop"), {});
  const pre = await agy("pre");
  assert.match(pre.injectSteps[0].systemMessage.systemMessage, /without a work result/);
  assert.equal(pre.injectSteps[0].userMessage, undefined);
  assert.deepEqual(await agy("pre"), {});
  assert.equal(readOutcome(other).handledAt, undefined);
  const hint = join(home, ".cross-agent", "claude-work", sender);
  assert.equal(existsSync(hint), false);
  assign("claude-code:" + sender, "held");
  assert.equal(statSync(hint).size, 0);
  const cc = () => run("work-notice", [sender]);
  assert.match((await cc()).stdout, /needs attention/);
  assert.equal((await cc()).stdout, "");
  markHandled(id, "codex", to, { result: "completed" });
  await cli(sender, "work");
  assert.equal(await codex(sender), undefined);
});

test("reading several at once consumes each update as reading it alone does", async () => {
  const sender = randomUUID();
  const ids = [assign(owner(sender), "done"), assign(owner(sender), "held")];
  assert.equal(JSON.parse((await cli(randomUUID(), "status", ...ids, "--json")).stdout).length, 2);
  assert.match(await codex(sender), /without a work result/, "another session's look leaves the update");
  const more = [assign(owner(sender), "done"), assign(owner(sender), "held")];
  await cli(sender, "status", ...more, "--json");
  assert.equal(await codex(sender), undefined);
});

test("no alarm for a replaced instruction, an unrelated assignment survives and a lost correction needs checking", async () => {
  const sender = randomUUID(), origin = owner(sender);
  const old = assign(origin, "done", { origin });
  const other = assign(origin, "started", { origin });
  const next = assign(origin, "pending", { origin });
  recordOutcome(next, { state: "queued", progress: { supersedes: old } });
  assert.equal(await codex(sender), undefined);
  const list = JSON.parse((await cli(sender, "work", "--json")).stdout);
  assert.deepEqual(list.map(x => x.messageId), [next, other]);
  recordOutcome(next, { state: "unknown" });
  assert.match(await codex(sender), /correction needs checking/);
  assert.equal((await cli(sender, "status", old, "--json")).stdout.includes(next), true);
  recordOutcome(other, { state: "aborted" });
  assert.match(await codex(sender), /without a work result/);
});

test("a bounded wait returns the receipt on timeout, and the next wait collects a report", async () => {
  const sender = randomUUID();
  const id = assign(owner(sender), "unknown");
  const wait = (seconds) => cli(sender, "work", "--wait", seconds, "--json");
  assert.equal((await wait("-1")).code, 2);
  const first = await wait("1");
  assert.equal(first.code, 3);
  assert.equal(JSON.parse(first.stdout)[0].receipt.delivery, "unknown");
  const pending = wait("8");
  markHandled(id, "codex", to);
  await new Promise(resolve => setTimeout(resolve, 600));
  markHandled(id, "codex", to, { result: "completed", note: "done" });
  const r = await pending;
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).map(o => o.work.note), ["done"]);
  assert.equal(await codex(sender), undefined);
  database().prepare("DELETE FROM messages WHERE id=?").run(id);
  assert.equal(database().prepare("SELECT 1 FROM work_requests WHERE message=?").get(id), undefined);
});

test("a live wait sees a new report even when a hook collected it first and another assignment is pending", async t => {
  const { showWork, workNotice } = await import("../src/work.ts");
  const sender = randomUUID();
  const a = assign(owner(sender)), b = assign(owner(sender));
  const log = t.mock.method(console, "log", () => {});
  const wait = showWork({ host: "codex", id: sender, name: "sender" }, ["--wait", "2", "--json"]);
  markHandled(a, "codex", to, { result: "completed" });
  assert.match(workNotice(owner(sender), "ca"), /work report/);
  assert.equal(await wait, 0);
  const rows = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.equal(rows.find(r => r.messageId === a).receipt.work, "completed");
  assert.equal(rows.find(r => r.messageId === b).receipt.work, "unreported");
  assert.equal(workNotice(owner(sender), "ca"), undefined);
});
