import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { firstTurn, parseStart, planStart } from "../src/start.ts";
import { surface } from "../src/route.ts";
import { sessionList } from "../src/session-list.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "ca start ")));
const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const id = randomUUID();
after(() => rmSync(home, { force: true, recursive: true }));

test("native evidence distinguishes GUI, CLI and unknown without misrouting a shared id", () => {
  const detect = (host, native, extra = {}) => surface({ host, native, ...extra });
  assert.equal(detect("claude-code", { interface: "claude-desktop", entrypoint: "sdk-cli" }), "gui");
  assert.equal(detect("claude-code", { interface: "sdk-cli", desktop: {} }), "cli");
  assert.equal(detect("claude-code", { interface: "cli" }, {state:"stopped"}), "cli");
  assert.equal(detect("claude-code", { interface: "cli" }, {claude:{route:"overlap"}}), "unknown");
  assert.equal(detect("codex", { source: "exec", originator: "Codex Desktop" }), "cli");
  assert.equal(detect("codex", { source: "vscode", originator: "Codex Desktop" }), "gui");
  assert.equal(detect("codex", { source: "vscode", originator: "other" }), "unknown");
  assert.equal(detect("codex", { source: "exec", originator: "codex_exec" }), "cli");
  assert.equal(detect("agy", {store:"cli"}), "cli");
  assert.equal(detect("agy", {store:"app"}), "gui");
  const list = sessionList(1, false, "gui");
  for (const store of ["cli","app"]) list.add({ host:"agy", native:{store} });
  assert.deepEqual(list.sessions.map(surface), ["gui"]);
});

const flags = ["--folder",home,"--via","cli"];
test("no silent GUI fallback, missing brief, conflicting flags or account guesses", () => {
  for (const bad of [
    ["codex", "--folder",home,"hi"], ["codex","--folder",home,"--via","gui","hi"],
    ["agy",...flags], ["other",...flags,"hi"], ["agy",...flags,"--profile","other","hi"],
    ["claude-code",...flags,"--profile","../other","hi"], ["codex",...flags,"--folder",home,"hi"],
    ["codex",...flags,"--model=-x","hi"], ["codex",...flags,'--effort=x"',"hi"], ["codex",...flags,"--wait=NaN","hi"],
  ]) assert.throws(() => parseStart(bad));
});

test("CLI arguments preserve the selected model and keep the task out of argv", () => {
  const task = "--resume \"hello\"\n你好";
  const r = planStart(parseStart(["codex", ...flags, "--model", "local-1", "--effort", "ultra", "--", task]));
  assert.ok(r.args.includes('model_reasoning_effort="ultra"'));
  assert.ok(r.args.includes("local-1"));
  assert.ok(!r.args.join(" ").includes(task));
  assert.equal(r.input, task);
  assert.ok(!r.args.some(a => a.includes("bypass")));
  assert.equal(r.env.CODEX_THREAD_ID, undefined);
  assert.equal(r.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, undefined);
});

const lines = {
  codex: [{type:"thread.started",thread_id:id},{type:"turn.started"},{type:"item.completed",item:{type:"agent_message",text:"yes"}},{type:"turn.completed"}],
  "claude-code": [{type:"system",subtype:"init",session_id:id},{type:"assistant",session_id:id,message:{model:"m"},effort:"medium",perTurnEffort:"high"},{type:"result",session_id:id,subtype:"success",result:"yes"}],
  agy: [{event:"init",conversation_id:id},{event:"step_update",step_update:{conversation_id:id}},{event:"result",result:{conversation_id:id,status:"SUCCESS",response:"yes"}}],
};

for (const [host,events] of Object.entries(lines)) {
  test(host + " requires host evidence for id, first turn and answer", () => {
    const t = firstTurn(host);
    t.read("not json");
    t.read(JSON.stringify({type:"noise",event:"noise",thread_id:id,session_id:id,conversation_id:id}));
    assert.equal(t.id,undefined);
    t.read(JSON.stringify(events[0]));
    assert.equal(t.id,id);
    assert.equal(t.started,false);
    assert.equal(t.result(0).state,"unknown");
    for (const row of events.slice(1)) t.read(JSON.stringify(row));
    assert.equal(t.started,true);
    assert.equal(t.result(0).answer,"yes");
    if(host==="claude-code") assert.deepEqual(t.effective,{model:"m",effort:"high"});
    assert.equal(t.result(1).state,"unknown");
    t.read(JSON.stringify(events[0]).replaceAll(id,randomUUID()));
    assert.equal(t.id,undefined);
    assert.equal(t.result(0).state,"unknown");
  });
}

test("an explicit failure and a lost answer are not completed work", () => {
  const turn = firstTurn("codex");
  turn.read(JSON.stringify(lines.codex[0]));
  turn.read(JSON.stringify({type:"turn.failed"}));
  assert.equal(turn.result(1).state,"aborted");
  assert.equal(firstTurn("agy").result(0).state,"unknown");
  const commentary = firstTurn("codex");
  commentary.read(JSON.stringify(lines.codex[0]));
  commentary.read(JSON.stringify({type:"item.completed",item:{type:"agent_message",phase:"commentary",text:"working"}}));
  commentary.read(JSON.stringify({type:"turn.completed"}));
  assert.equal(commentary.result(0).answer,undefined);
});

test("Claude confirms effort only against the same assistant record in the requested profile", () => {
  const profile = join(home, "profile");
  const project = join(profile, "projects", "demo");
  mkdirSync(project, { recursive: true });
  const row = { type:"assistant", sessionId:id, entrypoint:"sdk-cli", isSidechain:false,
    uuid:randomUUID(), message:{model:"m"}, perTurnEffort:"medium" };
  const t = firstTurn("claude-code");
  t.read("{}");
  t.read(JSON.stringify({type:"assistant", session_id:id, uuid:row.uuid, message:row.message}));
  t.read(JSON.stringify({type:"assistant", session_id:id, isSidechain:true, message:{model:"other"}, effort:"high"}));
  writeFileSync(join(project,id+".jsonl"), JSON.stringify(row)+"\n");
  t.confirmClaude(home);
  assert.equal(t.effective.effort,undefined);
  t.confirmClaude(profile);
  assert.deepEqual(t.effective, {model:"m",effort:"medium"});
});

test("the host is drained even if a progress write fails", () => {
  const stub = 'for(const row of ' + JSON.stringify(lines.codex) + ') console.log(JSON.stringify(row));';
  const runner = `
    import { runFirstTurn, parseStart } from "${new URL("../src/start.ts", import.meta.url).href}";
    const job = parseStart(["codex", "--folder", ".", "--via", "cli", "check"]);
    await runFirstTurn(job, step => {
      if (step.state !== "done") throw Error("ledger busy");
      console.log(step.answer);
    }, {file:process.execPath, args:["-e", ${JSON.stringify(stub)}],input:"",env:process.env});
  `;
  const r = spawnSync(process.execPath, ["--input-type=module","-e",runner], {
    env: {...process.env,HOME:home,USERPROFILE:home},cwd:home,windowsHide:true,encoding:"utf8",timeout:10000,
  });
  assert.equal(r.status,0,r.stderr);
  assert.equal(r.stdout.trim(),"yes");
});

test("detached start, status and replay use one receipt and a single native run", () => {
  const win = process.platform === "win32";
  const root = win ? join(home,"npm","node_modules","@openai","codex","bin") : home;
  mkdirSync(root,{recursive:true});
  const launches = join(home,"launched");
  const stub = [
    '#!' + process.execPath,
    'const fs = require("node:fs");',
    'fs.appendFileSync(' + JSON.stringify(launches) + ',fs.readFileSync(0,"utf8"));',
    'const rows = '+JSON.stringify(lines.codex)+';',
    'for(const e of rows.slice(0,2))console.log(JSON.stringify(e));',
    'const deadline = Date.now()+15000;',
    'const timer=setInterval(()=>{ if (!fs.existsSync("finish") && Date.now()<deadline) return;',
    'clearInterval(timer); for(const e of rows.slice(2))console.log(JSON.stringify(e)); },50);',
  ].join("\n");
  writeFileSync(join(root,win?"codex.js":"codex"),stub,{mode:0o755});
  const env = { ...process.env, HOME:home, USERPROFILE:home, CODEX_HOME:join(home,".codex"), APPDATA:home, PATH:home };
  const message = randomUUID();
  const run = (...args) => spawnSync(process.execPath,[bin,...args,"--json"],{encoding:"utf8",input:"hello",env,windowsHide:true,timeout:20000});
  const start = () => run("start","codex",...flags,"--wait","8","--id",message,"-");
  const first = run("start", "codex", ...flags, "--id", message, "-");
  assert.equal(first.status,0,first.stderr+first.stdout);
  assert.equal(JSON.parse(first.stdout).to,id);
  const running = JSON.parse(run("start", "codex", ...flags, "--id", message, "--wait","0","-").stdout);
  assert.equal(running.state,"started");
  assert.equal(running.to,id);
  assert.ok(!("startDigest" in running));
  writeFileSync(join(home,"finish"),"");
  const replay = start();
  assert.equal(replay.status,0);
  assert.equal(JSON.parse(replay.stdout).to,id);
  const mismatch = run("start","codex",...flags,"--id",message,"different");
  assert.equal(mismatch.status,2);
  assert.equal(JSON.parse(mismatch.stdout).reason,"id-in-use");
  assert.equal(readFileSync(launches,"utf8"),"hello");
  const o = JSON.parse(run("status",message).stdout);
  assert.equal(o.launch.via,"cli");
  assert.equal(o.answer,"yes");
  assert.equal(o.to,id);
  assert.equal(o.receipt.turn,"ended");
  assert.equal(o.receipt.work,"unreported");
});
