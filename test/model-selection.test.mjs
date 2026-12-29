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

test("setup saves a per-profile suggestion that both menus see and no launch applies", async () => {
  const { setupCommand } = await import("../src/setup.ts");
  const { modelsCommand } = await import("../src/models.ts");
  let menu = async (host, { profile }) => ({ host, profile, state: "listed",
    models: [{ id: "small", efforts: ["high"] }, { id: "big", efforts: ["max"] }], limits: [] });
  const command = () => [process.execPath, ["-e", "console.log('[]')"]];
  async function call(args, models = false, code = 0) {
    let out;
    const log = console.log, error = console.error;
    console.log = (s) => { out = s; };
    console.error = () => {};
    try {
      const flags = [...args, "--json"];
      assert.equal(await (models ? modelsCommand(flags, menu) : setupCommand(flags, command, menu)), code, args.join(" "));
      return out && JSON.parse(out);
    } finally { console.log = log; console.error = error; }
  }
  const seat = ["claude-code", "--profile", "two"];
  const selected = { model: "small", effort: "high" };
  assert.deepEqual((await call([...seat, "--prefer", "small", "--effort", "high"])).preference, selected);
  assert.deepEqual((await call(seat)).hosts[0].preference, selected);
  assert.deepEqual((await call(seat, true)).hosts[0].preference, selected);
  assert.equal((await call(["claude-code", "--profile", "default"], true)).hosts[0].preference, undefined);
  assert.equal((await call(["claude-code"], true)).hosts[0].preference, undefined);
  const native = start("claude-code", "--profile", "two");
  assert.equal(native.args.includes("--model") || native.args.includes("--effort"), false);
  const one = start("claude-code", "--profile", "two", "--model", "big");
  assert.deepEqual([one.launch.model, one.launch.effort], ["big", undefined]);
  await call([...seat, "--prefer", "small", "--effort", "max"], false, 1);
  await call([...seat, "--prefer", "missing"], false, 1);
  await call([...seat, "--prefer", "small", "--install"], false, 2);
  await call(["claude-code", "--prefer", "small"], false, 2);
  assert.deepEqual((await call(seat, true)).hosts[0].preference, selected);
  assert.equal((await call(seat, true)).hosts[0].preferenceState, "listed");
  menu = async host => ({ host, state: "listed", models: [{ id: "big" }] });
  const stale = (await call(seat)).hosts[0];
  assert.equal(stale.preferenceState, "unlisted");
  assert.deepEqual(stale.preference, selected);
  menu = async host => ({ host, state: "no-answer" });
  assert.equal((await call(seat, true, 1)).hosts[0].preferenceState, "unknown");
  await call([...seat, "--clear-preference"]);
  assert.equal((await call(seat, true, 1)).hosts[0].preference, undefined);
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
