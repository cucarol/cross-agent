import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeProgram } from "./fake-program.mjs";

const home = realpathSync(mkdtempSync(join(tmpdir(), "ca native ")));
after(() => rmSync(home, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 }));
for (const key of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|CODEX|AGY|GEMINI|OPENAI)_/.test(key)) delete process.env[key];
const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const profile = join(home, ".claude-two");
const argsFile = join(home, "args.json");
const old = join(home, ".cross-agent", "defaults");
for (const dir of [old, join(profile, "projects")]) mkdirSync(dir, { recursive: true });
Object.assign(process.env, { USERPROFILE: home, HOME: home, APPDATA: home, PATH: home });
for (const seat of ["claude-code.two", "agy"])
  writeFileSync(join(old, seat + ".json"), JSON.stringify({ model: "stale", effort: "xhigh" }));
const capture = `import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ args, dir: process.env.CLAUDE_CONFIG_DIR }));`;
fakeProgram(home, "claude", capture + `
  const session_id = "${randomUUID()}";
  console.log(JSON.stringify({ session_id, type: "system", subtype: "init" }));
  console.log(JSON.stringify({ session_id, type: "result", subtype: "success", result: "ok" }));`);
fakeProgram(home, "agy", capture + `
  const conversation_id = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : "${randomUUID()}";
  const result = { conversation_id, status: "SUCCESS", response: "ok" };
  console.log(JSON.stringify(args.includes("--conversation") ? result : { event: "result", result }));`);

function start(host, ...flags) {
  const result = spawnSync(process.execPath, [bin, "start", host, "--via", "cli", "--folder", home,
    "--wait", "15", "--json", ...flags, "echo"], { windowsHide: true, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return { ...JSON.parse(readFileSync(argsFile, "utf8")), launch: JSON.parse(result.stdout).launch };
}

test("one verbatim preference note is visible with fresh menus but never becomes launch arguments", async () => {
  const { setupCommand } = await import("../src/setup.ts");
  const { modelsCommand } = await import("../src/models.ts");
  const file = join(home, ".cross-agent", "model-preferences.md");
  const words = [
    "| 平台 | 新建主会话 | 子 Agent |",
    "| --- | --- | --- |",
    "| Codex | 至少 Astra Medium | |",
    "| Claude | 限定 Opus High | Sonnet 或 Opus |",
    "",
    "新开指定模型前先问我。",
  ].join("\n");
  const save = (args, input) => spawnSync(process.execPath, [bin, "setup", "--json", ...args],
    { windowsHide: true, encoding: "utf8", input, timeout: 15000 });
  const saved = save(["--prefer", "-"], words);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).preferences, words);
  assert.equal(readFileSync(file, "utf8"), words);
  const command = () => [process.execPath, ["-e", "console.log('[]')"]];
  let current = "first";
  const menu = async host => ({ host, state: "listed", models: [{ id: current }], limits: [] });
  const offline = async host => ({ host, state: "no-answer", detail: "offline" });
  const menuArgs = ["claude-code", "--profile", "two", "--json"];
  const out = [], log = console.log;
  console.log = line => out.push(line);
  try {
    assert.equal(await setupCommand(menuArgs, command, menu), 0);
    current = "next";
    assert.equal(await modelsCommand(menuArgs, menu), 0);
    assert.equal(await modelsCommand(["codex", "--json"], offline), 1);
    assert.equal(await modelsCommand(["agy"], menu), 0);
  } finally { console.log = log; }
  const [setup, models, missing] = out.slice(0, 3).map(line => JSON.parse(line));
  for (const result of [setup, models, missing]) assert.equal(result.preferences, words);
  assert.equal(setup.hosts[0].menu.models[0].id, "first");
  assert.equal(models.hosts[0].models[0].id, "next");
  assert.equal(missing.hosts[0].state, "no-answer");
  assert.ok(out.slice(3).join("\n").includes(words));
  const native = start("claude-code", "--profile", "two");
  assert.equal(native.args.includes("--model") || native.args.includes("--effort"), false);
  const one = start("claude-code", "--profile", "two", "--model", "big");
  assert.deepEqual([one.launch.model, one.launch.effort], ["big", undefined]);
  for (const args of [["--prefer", "   "], ["--prefer", "x", "--install"], ["--prefer", "x", "--clear-preference"], ["codex", "--prefer", "x"]])
    assert.equal(save(args).status, 2);
  assert.equal(readFileSync(file, "utf8"), words);
  assert.equal(save(["--prefer", "Astra & Sol"]).status, 0);
  assert.equal(readFileSync(file, "utf8"), "Astra & Sol");
  assert.equal(save(["--clear-preference"]).status, 0);
  assert.throws(() => readFileSync(file), { code: "ENOENT" });
});

test("new tasks only name what was chosen for this start, including in another Claude profile", () => {
  for (const [host, scope] of [["claude-code", ["--profile", "two"]], ["agy", []]]) {
    const picked = start(host, ...scope, "--model", "picked", "--effort", "high");
    assert.equal(picked.args[picked.args.indexOf("--model") + 1], "picked");
    assert.equal(picked.args[picked.args.indexOf("--effort") + 1], "high");
    const native = start(host, ...scope);
    if (host === "claude-code") assert.equal(native.dir, profile);
    assert.equal(native.args.includes("--model") || native.args.includes("--effort"), false);
    assert.deepEqual([native.launch.model, native.launch.effort, native.launch.effective], [undefined, undefined, undefined]);
  }
});

test("an Antigravity follow-up cannot be diverted by a cross-agent model variable", async (t) => {
  process.env.CROSS_AGENT_AGY_MODEL = "unwanted";
  const { deliverAgyHeadless } = await import("../src/agy.ts");
  const { database } = await import("../src/store.ts");
  t.after(() => database().close());
  const conversationId = randomUUID();
  await deliverAgyHeadless({ conversationId, cwd: home, msgId: randomUUID(), text: "hello" }, () => {}, () => {}, () => true);
  const { args } = JSON.parse(readFileSync(argsFile, "utf8"));
  assert.equal(args[args.indexOf("--conversation") + 1], conversationId);
  assert.equal(args.includes("--model"), false);
});
