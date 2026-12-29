// A start's receipt keeps what was asked apart from what the host recorded for the turn.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeProgram } from "./fake-program.mjs";

const home = realpathSync(mkdtempSync(join(tmpdir(), "ca launch ")));
after(() => rmSync(home, { recursive: true, force: true }));
const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const programs = join(home, "programs"), codexHome = join(home, ".codex");
const codexRoot = process.platform === "win32" ? join(home, "npm", "node_modules", "@openai", "codex", "bin") : programs;
for (const dir of [programs, codexRoot, codexHome, join(home, ".claude")]) mkdirSync(dir, { recursive: true });

// Claude names the model it ran on stdout. Its effort is on the same row here.
fakeProgram(programs, "claude", `
  const session_id = "${randomUUID()}".slice(0, -12) + String(Date.now()).slice(-12);
  for (const e of [{ type: "system", subtype: "init" }, { type: "assistant", message: { model: "claude-ran" }, effort: "medium" }, { type: "result", subtype: "success", result: "ok" }])
    console.log(JSON.stringify({ session_id, ...e }));`);

// Codex names no settings on stdout. RECORD says what its rollout holds for the thread.
writeFileSync(join(codexRoot, process.platform === "win32" ? "codex.js" : "codex"), `#!${process.execPath}
  const { DatabaseSync } = require("node:sqlite"), { writeFileSync } = require("node:fs"), { join } = require("node:path");
  const id = require("node:crypto").randomUUID(), rollout = join(process.env.CODEX_HOME, id + ".jsonl"), record = process.env.RECORD;
  const context = (turn_id, model, effort) => ({ type: "turn_context", payload: { turn_id, model, effort } });
  const started = (turn_id) => ({ type: "event_msg", payload: { type: "task_started", turn_id } });
  if (record) {
    writeFileSync(rollout, [{ type: "session_meta", payload: { id } }, context("before", "gpt-other", "low"), started("first"),
      ...(record === "turn" ? [context("first", "gpt-ran", "medium")] : []), started("later"), context("later", "gpt-later", "low")].map((r) => JSON.stringify(r) + "\\n").join("") + "{");
    const db = new DatabaseSync(join(process.env.CODEX_HOME, "state_5.sqlite"));
    db.exec("create table if not exists threads (id text, archived int, name text, title text, cwd text, rollout_path text, updated_at int, source text)");
    db.prepare("insert into threads values (?, 0, null, '', ?, ?, 0, 'exec')").run(id, process.cwd(), record === "gone" ? rollout + ".gone" : rollout);
    db.close();
  }
  for (const e of [{ type: "thread.started", thread_id: id }, { type: "turn.started" }, { type: "item.completed", item: { type: "agent_message", text: "ok" } }, { type: process.env.FAIL ? "turn.failed" : "turn.completed" }]) console.log(JSON.stringify(e));`, { mode: 0o755 });

const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE|CODEX_|OPENAI_)/i.test(name)));
const run = (args, env) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", windowsHide: true, timeout: 30_000,
  env: { ...clean, HOME: home, USERPROFILE: home, APPDATA: home, CODEX_HOME: codexHome, PATH: programs, ...env } });
function start(host, args = [], env = {}) {
  const id = randomUUID();
  const r = run(["start", host, "--folder", home, "--via", "cli", "--wait", "15", "--id", id, ...args, "hello"], env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [, , , settings] = r.stdout.split("\n");
  assert.ok(run(["status", id]).stdout.includes(settings), "status says the same as start");
  const { launch, answer } = JSON.parse(run(["status", id, "--json"]).stdout);
  assert.equal(answer, "ok");
  return { settings, launch };
}

test("the receipt separates explicit choices from settings left to the host", () => {
  assert.equal(start("codex").settings, "model left to the host, effort left to the host, effective unknown / unknown");
  for (const [args, said] of [
    [["--effort", "low"], "model left to the host, effort low (requested)"],
    [["--model", "other"], "model other (requested), effort left to the host"],
    [["--model", "big", "--effort", "high"], "model big (requested), effort high (requested)"],
  ]) assert.equal(start("codex", args).settings, said + ", effective unknown / unknown");
});

test("what Claude ran is told apart from what was asked", () => {
  assert.equal(start("claude-code", ["--model", "opus", "--effort", "max"]).settings,
    "model opus (requested), effort max (requested), effective claude-ran / medium");
  assert.equal(start("claude-code").settings, "model left to the host, effort left to the host, effective claude-ran / medium");
});

test("Codex's own record of the first turn says what ran, and nothing else does", () => {
  const seen = (record) => start("codex", ["--model", "big", "--effort", "high"], { RECORD: record }).launch;
  const first = seen("turn");
  assert.deepEqual(first.effective, { model: "gpt-ran", effort: "medium" });
  assert.deepEqual([first.model, first.effort], ["big", "high"]);
  // Another turn's settings are no evidence for this one, and a missing record costs nobody the answer.
  for (const record of ["other turns", "gone"]) assert.equal(seen(record).effective, undefined, record);
  // Codex records a turn's settings before it asks for the model, so a turn that failed proves nothing about it.
  const failed = JSON.parse(run(["start", "codex", "--folder", home, "--via", "cli", "--model", "big", "--wait", "15", "--json", "hello"], { RECORD: "turn", FAIL: "1" }).stdout);
  assert.deepEqual([failed.state, failed.launch.model, failed.launch.effective], ["aborted", "big", undefined]);
});
