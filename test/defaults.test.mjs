import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// A made-up home, set before cross-agent looks for one.
const home = realpathSync(mkdtempSync(join(tmpdir(), "ca defaults ")));
after(() => rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, { HOME: home, USERPROFILE: home });
const { defaultsCommand } = await import("../src/defaults.ts");
const saved = join(home, ".cross-agent", "defaults");
beforeEach(() => rmSync(saved, { recursive: true, force: true }));

const menus = {
  codex: [{ id: "big", efforts: ["low", "high"], catalogDefault: true }, { id: "small", efforts: [] }],
  "claude-code": [{ id: "opus", resolvesTo: "claude-opus-9", efforts: ["high", "max"] }],
  agy: [{ id: "gem" }],
};
async function defaults(args, list = async (host) => ({ host, source: "x", state: "listed", models: menus[host], limits: [] })) {
  const out = [], print = console.log, error = console.error;
  console.log = console.error = (s) => out.push(s);
  try { return { code: await defaultsCommand(args, list), out: out.join("\n") }; } finally { Object.assign(console, { log: print, error }); }
}
const show = async () => JSON.parse((await defaults(["--json"], () => assert.fail("asked a host"))).out).defaults;

test("a choice is saved only when the host lists it, and one host's choice leaves the others alone", async () => {
  assert.equal((await defaults(["codex", "--model", "big", "--effort", "high"])).code, 0);
  assert.equal((await defaults(["claude-code", "--model", "claude-opus-9", "--effort", "max"])).code, 0);
  assert.equal((await defaults(["agy", "--model", "gem"])).code, 0);
  const all = { codex: { model: "big", effort: "high" }, "claude-code": { model: "claude-opus-9", effort: "max" }, agy: { model: "gem" } };
  assert.deepEqual(await show(), all);
  for (const args of [["codex", "--model", "gone"], ["codex", "--model", "small", "--effort", "high"], ["codex", "--effort", "ultra"], ["agy", "--model", "gem", "--effort", "high"]]) {
    const { code, out } = await defaults(args);
    assert.deepEqual([code, /does not list .* Nothing was saved/.test(out)], [1, true], args.join(" "));
  }
  const silent = await defaults(["codex", "--model", "big"], async (host) => ({ host, source: "x", state: "no-answer", detail: "Silent." }));
  assert.equal(silent.code, 1);
  assert.deepEqual(await show(), all);
});

test("a new choice replaces the whole earlier one, and clearing gives the host its own settings back", async () => {
  await defaults(["codex", "--model", "big", "--effort", "high"]);
  await defaults(["codex", "--effort", "low"]);
  assert.deepEqual((await show()).codex, { effort: "low" });
  await defaults(["codex", "--model", "exact-1", "--effort", "ultra", "--unlisted"], () => assert.fail("asked a host"));
  assert.deepEqual((await show()).codex, { model: "exact-1", effort: "ultra" });
  for (let i = 0; i < 2; i++) assert.equal((await defaults(["codex", "--clear"])).code, 0);
  assert.deepEqual(await show(), { codex: {}, "claude-code": {}, agy: {} });
});

test("unclear requests change nothing", async () => {
  for (const args of [["codex"], ["other", "--model", "big"], ["--model", "big"], ["--clear"], ["codex", "--clear", "--model", "big"], ["codex", "--clear", "--unlisted"],
    ["codex", "--model", "Big Model"], ["claude-code", "--effort", "ultra", "--unlisted"], ["codex", "--model"], ["codex", "--what"]])
    assert.equal((await defaults(args)).code, 2, args.join(" "));
  assert.ok(!existsSync(saved));
});

const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const log = join(home, "launched");
function start(args, id = randomUUID()) {
  const win = process.platform === "win32";
  const root = win ? join(home, "npm", "node_modules", "@openai", "codex", "bin") : home;
  mkdirSync(root, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(join(root, win ? "codex.js" : "codex"), `#!${process.execPath}
    require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
    for (const e of [{ type: "thread.started", thread_id: "${randomUUID()}" }, { type: "turn.started" }, { type: "turn.completed" }]) console.log(JSON.stringify(e));`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [bin, "start", "codex", "--folder", home, "--via", "cli", "--id", id, "--wait", "15", "--json", ...args, "hello"],
    { encoding: "utf8", windowsHide: true, timeout: 30_000, env: { ...process.env, CODEX_HOME: join(home, ".codex"), APPDATA: home, PATH: home } });
  const argv = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const after = (flag) => argv[0]?.[argv[0].indexOf(flag) + 1];
  return { code: r.status, launches: argv.length, answer: JSON.parse(r.stdout),
    model: argv[0]?.includes("--model") ? after("--model") : undefined, effort: argv[0]?.includes("-c") ? /"(.*)"/.exec(after("-c"))[1] : undefined };
}

test("start uses the saved choice, a flag wins, and the receipt says which was saved", async () => {
  const none = start([]);
  assert.deepEqual([none.code, none.model, none.effort, none.answer.launch.defaults], [0, undefined, undefined, undefined]);
  await defaults(["codex", "--model", "big", "--effort", "high"]);
  for (const [args, model, effort, from] of [
    [[], "big", "high", ["model", "effort"]],
    [["--effort", "low"], "big", "low", ["model"]],
    // The saved effort was chosen for the saved model.
    [["--model", "other"], "other", undefined, undefined],
    [["--model", "other", "--effort", "low"], "other", "low", undefined],
  ]) {
    const r = start(args);
    assert.deepEqual([r.code, r.model, r.effort, r.answer.launch.defaults], [0, model, effort, from], args.join(" "));
    assert.deepEqual([r.answer.launch.model, r.answer.launch.effort], [model, effort]);
  }
});

test("repeating a start after the default changed reads the first receipt", async () => {
  await defaults(["codex", "--model", "big"]);
  const id = randomUUID();
  const first = start([], id);
  await defaults(["codex", "--model", "small"]);
  const again = start([], id);
  assert.deepEqual([again.code, again.launches, again.answer.to, again.answer.launch.model], [0, 0, first.answer.to, "big"]);
  assert.equal(start(["--model", "big"], id).answer.reason, "id-in-use");
  writeFileSync(join(saved, "codex.json"), "{");
  assert.deepEqual([start([], id).answer.to, start([]).answer.reason], [first.answer.to, "invalid-defaults"]);
});

test("an unreadable default starts nothing", async () => {
  mkdirSync(saved, { recursive: true });
  for (const text of ["{", "null", '{"model":5}', '{"effort":"x y"}']) {
    writeFileSync(join(saved, "codex.json"), text);
    const r = start([]);
    assert.deepEqual([r.code, r.launches, r.answer.reason], [2, 0, "invalid-defaults"], text);
  }
  assert.equal(start(["--model", "big"]).code, 0);
  await defaults(["codex", "--clear"]);
  assert.equal(start([]).code, 0);
});
