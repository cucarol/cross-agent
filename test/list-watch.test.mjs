import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));

function follow(t, home, ...args) {
  const env = { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: home, APPDATA: home, XDG_CONFIG_HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex") };
  const child = spawn(process.execPath, [bin, "list", "--json", "--watch", ...args], { env, windowsHide: true });
  const exit = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exit;
    rmSync(home, { force: true, recursive: true });
  });
  return { child, exit };
}

test("one visible project hears changes from each host, then its reader closes", { timeout: 25000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ca-feed-"));
  const project = join(home, "project");
  const config = join(home, ".claude");
  const codex = join(home, ".codex");
  const agy = join(home, ".gemini", "antigravity-cli");
  const sessions = join(config, "sessions");
  for (const dir of [project, sessions, codex, join(agy, "conversations"), join(agy, "annotations"), join(agy, "cache")])
    mkdirSync(dir, { recursive: true });

  const claudeId = randomUUID(), codexId = randomUUID(), agyId = randomUUID();
  const claude = (status, cwd = project) => writeFileSync(join(sessions, process.pid + ".json"),
    JSON.stringify({ sessionId: claudeId, cwd, status, pid: process.pid, entrypoint: "claude-desktop", waitingFor: "permission prompt" }));
  claude("idle");
  const rollout = join(codex, "events.jsonl");
  writeFileSync(rollout, "");
  const db = new DatabaseSync(join(codex, "state_5.sqlite"));
  db.exec("create table threads (id text, title text, cwd text, rollout_path text, source text, archived integer, updated_at integer)");
  db.prepare("insert into threads values (?, 'Edited here', ?, ?, 'cli', 0, 123)").run(codexId, project, rollout);
  db.close();
  writeFileSync(join(agy, "conversations", agyId + ".db"), "");
  writeFileSync(join(agy, "cache", "last_conversations.json"), JSON.stringify({ [project]: agyId }));
  const { child, exit } = follow(t, home, "--folder", project);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await lines.next();
    assert.ok(!done, "the list should stay open");
    return JSON.parse(value);
  };
  const first = await next();
  assert.deepEqual(first.map(s => s.id), [claudeId, codexId, agyId]);
  claude("idle");
  claude("waiting");
  const wait = await next();
  assert.equal(wait[0].attention, "approval");
  assert.equal(wait[0].surface, "gui");
  appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started" } }) + "\n");
  assert.equal((await next())[1].state, "busy");
  writeFileSync(join(agy, "annotations", agyId + ".pbtxt"), 'title:"Read later" archived:true');
  assert.deepEqual((await next()).map(s => s.id), [claudeId, codexId]);
  claude("idle", home);
  assert.deepEqual((await next()).map(s => s.id), [codexId]);
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});

test("closing the reader cancels a host that has yet to answer", { timeout: 15000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ca-end-"));
  const hub = createServer();
  hub.listen(0, "localhost");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const store = join(home, ".gemini", "antigravity");
  for (const name of ["conversations", "daemon"]) mkdirSync(join(store, name), { recursive: true });
  writeFileSync(join(store, "conversations", randomUUID() + ".db"), "");
  const httpPort = hub.address().port;
  writeFileSync(join(store, "daemon", "hub_" + httpPort + ".json"),
    JSON.stringify({ pid: process.pid, httpPort, csrfToken: "local" }));
  const requested = once(hub, "request");
  const { child, exit } = follow(t, home);
  await requested;
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});
