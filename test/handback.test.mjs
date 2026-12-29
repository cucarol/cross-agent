import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { fakeProgram } from "./fake-program.mjs";

const home = mkdtempSync(join(tmpdir(), "ca-handoff-"));
process.env.USERPROFILE = process.env.HOME = home;
process.env.CODEX_HOME = join(home, ".codex");
process.env.APPDATA = process.env.LOCALAPPDATA = process.env.XDG_CONFIG_HOME = home;
delete process.env.CLAUDE_CONFIG_DIR;
const { handback, handbackPlan, desktopLaunch, openForMessage } = await import("../src/handback.ts");
const { takeTurn, hasTurn } = await import("../src/turns.ts");
const { database, claimOutcome } = await import("../src/store.ts");
const { rolloutState } = await import("../src/codex.ts");
const { listClaude } = await import("../src/claude.ts");
const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));
const command = (...args) => spawnSync(process.execPath, [bin,...args], {windowsHide:true, encoding:"utf8",timeout:15000});
const line = x => JSON.stringify(x) + "\n";
const profile = join(home, ".claude");
const sessions = join(profile, "sessions");
mkdirSync(sessions, {recursive:true});
mkdirSync(process.env.CODEX_HOME);
after(() => { database().close(); rmSync(home, { recursive:true, force:true }); });

test("waiting state comes from one live Claude process, including one without a socket", () => {
  const id = randomUUID();
  const write = (pid,status,waitingFor) => writeFileSync(join(sessions,pid+".json"),JSON.stringify({
    pid,sessionId:id,entrypoint:"cli",cwd:home,status,waitingFor,
  }));
  for (const [reason, expected] of [
    ["sandbox request","sandbox"],["input needed","input"],["dialog open","dialog"],
    ["worker request","worker"],["other","unspecified"],["permission prompt","approval"],
  ]) {
    write(process.pid,"waiting",reason);
    const [s] = listClaude(15,()=>true);
    assert.equal(s.state,"waiting");
    assert.equal(s.attention,expected);
  }
  const result = command("list","--needs-you","--json");
  assert.equal(result.status,0,result.stderr);
  const [s] = JSON.parse(result.stdout);
  assert.equal(s.attention,"approval");
  assert.equal(s.deliveryHint,"blocked");
  assert.match(command("list","--needs-you").stdout,/waiting \[approval\]/);
  write(process.ppid,"busy");
  assert.equal(listClaude(15,()=>true)[0].attention,undefined);
  rmSync(join(sessions,process.ppid+".json"));
  write(process.pid,"idle","permission prompt");
  assert.deepEqual(JSON.parse(command("list","--needs-you","--json").stdout),[]);
  rmSync(join(sessions,process.pid+".json"));
});

test("Codex sync input must match the current turn and stay unanswered", () => {
  const path = join(home,"turn.jsonl");
  const event = type => line({type:"event_msg",payload:{type}});
  const call = name => line({type:"response_item",payload:{type:"function_call",name,call_id:"q"}});
  const answer = call_id => line({type:"response_item",payload:{type:"function_call_output",call_id}});
  writeFileSync(path,event("task_started")+call("request_user_input_async"));
  assert.equal(rolloutState(path),"busy");
  appendFileSync(path,call("request_user_input")+answer("other"));
  assert.equal(rolloutState(path),"waiting");
  appendFileSync(path,answer("q"));
  assert.equal(rolloutState(path),"busy");
  appendFileSync(path,call("request_user_input")+event("turn_aborted"));
  assert.equal(rolloutState(path),"idle");
  appendFileSync(path,event("task_started"));
  assert.equal(rolloutState(path),"busy");
});

const claude = () => {
  const id = randomUUID();
  const transcript = join(home,id+".jsonl");
  writeFileSync(transcript,line({type:"assistant",sessionId:id,message:{stop_reason:"end_turn"}}));
  return {id,host:"claude-code",folder:home,state:"stopped",native:{configDir:profile,transcript}};
};
const codex = () => {
  const id = randomUUID();
  const path = join(home,id+".jsonl");
  writeFileSync(path,line({type:"event_msg",payload:{type:"task_complete"}}));
  return {id,host:"codex",state:"idle",native:{rollout_path:path}};
};
const never = () => assert.fail("must not open a window");

test("a quiet thread without an end record or with a newer start is not ready", async () => {
  const s = codex();
  for (const body of ["",line({type:"event_msg",payload:{type:"task_started"}})]) {
    writeFileSync(s.native.rollout_path,body);
    assert.equal((await handback(s.id,"gui",true,()=>s,never)).reason,"unfinished");
  }
});

test("desktop launch targets the existing id and preserves the Claude profile and project", () => {
  const c = claude();
  c.native.configDir = join(home,".claude-second");
  const launch = desktopLaunch(c,process.platform,()=>"claude");
  assert.equal(launch.options.env.CLAUDE_CONFIG_DIR,c.native.configDir);
  assert.equal(launch.options.cwd,home);
  const s = codex();
  const url = "codex://threads/"+s.id;
  assert.ok(desktopLaunch(s,"win32").args.at(-1).includes("'"+url+"'"));
  assert.deepEqual(desktopLaunch(s,"darwin").args,[url]);
  assert.throws(()=>desktopLaunch({...s,id:"bad"}));
  assert.throws(()=>desktopLaunch({...s,host:"agy"}));
});

test("Claude opens the session from a terminal nobody sees, in its profile and with that profile's own login", () => {
  const programs = join(home,"it's a folder"), log = join(home,"opened.json");
  mkdirSync(programs);
  // As Claude Code 2.1.354 does, it opens Desktop only when a person could be typing.
  fakeProgram(programs,"claude",`import { writeFileSync } from "node:fs";
    if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(1);
    const e = process.env;
    writeFileSync(e.FAKE_LOG,JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),profile:e.CLAUDE_CONFIG_DIR,key:e.ANTHROPIC_API_KEY,other:e.OPENAI_API_KEY}));`);
  const c = claude();
  c.native.configDir = join(home,".claude-second");
  Object.assign(process.env,{FAKE_LOG:log,ANTHROPIC_API_KEY:"SECRET",OPENAI_API_KEY:"SECRET"});
  try {
    const {exe,args,options} = desktopLaunch(c,process.platform,()=>join(programs,process.platform === "win32" ? "claude.exe" : "claude"));
    assert.equal(spawnSync(exe,args,options).status,0);
  } finally { for (const k of ["FAKE_LOG","ANTHROPIC_API_KEY","OPENAI_API_KEY"]) delete process.env[k]; }
  const seen = JSON.parse(readFileSync(log,"utf8"));
  assert.equal(realpathSync.native(seen.cwd),realpathSync.native(home));
  assert.deepEqual({...seen,cwd:undefined},{args:["--desktop","--resume",c.id],cwd:undefined,profile:c.native.configDir});
});

test("a Desktop session goes back to its own window after an interrupted turn, and a terminal one still has to finish", async () => {
  const s = claude();
  appendFileSync(s.native.transcript,line({type:"user",sessionId:s.id,message:{content:"[Request interrupted by user]"}}));
  s.native.interface = "claude-desktop";
  assert.equal((await handback(s.id,"gui",false,()=>s,never)).state,"ready");
  s.native.interface = "cli";
  assert.equal((await handback(s.id,"gui",false,()=>s,never)).reason,"unfinished");
});

test("an open request is confirmed only by the session running in Desktop, in its own profile", async () => {
  const s = claude();
  s.native.interface = "claude-desktop";
  const second = join(home,".claude-other");
  mkdirSync(join(second,"projects"),{recursive:true});
  mkdirSync(join(second,"sessions"));
  // Each look at the clock is a wait, so an unconfirmed request does not take its whole 30 seconds here.
  mock.timers.enable({apis:["Date"],now:Date.now()});
  const clock = setInterval(()=>mock.timers.tick(10_000),50);
  try {
    for (const [folder,entrypoint,state] of [[sessions,"claude-desktop","attached"],[join(second,"sessions"),"claude-desktop","requested"],[sessions,"cli","requested"]]) {
      const record = join(folder,process.pid+".json");
      const open = ()=>{ writeFileSync(record,JSON.stringify({pid:process.pid,sessionId:s.id,entrypoint,cwd:home,status:"idle",messagingSocketPath:"inbox"})); return Promise.resolve(true); };
      assert.equal((await handback(s.id,"gui",true,()=>s,open)).state,state,entrypoint);
      rmSync(record);
    }
    // A request that never answers is reported, and nothing ends it.
    assert.equal((await handback(s.id,"gui",true,()=>s,()=>new Promise(()=>{}))).state,"unknown");
  } finally { clearInterval(clock); mock.timers.reset(); }
});

test("Codex Desktop can reopen its own thread after a turn it was closed in, and another program's still has to finish", async () => {
  const s = codex();
  writeFileSync(s.native.rollout_path,line({type:"event_msg",payload:{type:"task_started"}}));
  s.state = "busy";
  assert.equal((await handback(s.id,"gui",false,()=>s,never)).reason,"active");
  s.native.originator = "Codex Desktop";
  assert.equal((await handback(s.id,"gui",false,()=>s,never)).state,"ready");
  assert.equal((await handback(s.id,"cli",false,()=>s,never)).reason,"active");
});

test("preview and manual routes never open a client or create a conversation", async () => {
  const s = claude();
  assert.equal((await handback(s.id,"gui",false,()=>s,never)).state,"ready");
  assert.deepEqual(handbackPlan(s,"cli").command,["claude","--resume",s.id]);
  assert.equal((await handback(s.id,"cli",true,()=>s,never)).state,"blocked");
  assert.equal((await handback(s.id.slice(0,8),"gui",true,never,never)).state,"blocked");
  const a = {id:randomUUID(),host:"agy",state:"idle",native:{store:"cli"}};
  const result = await handback(a.id,"gui",true,()=>a,never);
  assert.equal(result.state,"manual");
  assert.deepEqual(result.command,["agy","--conversation",a.id]);
  a.native.store = "app";
  assert.equal(handbackPlan(a,"cli").command,undefined);
});

test("a real session id resolves only once, with no open on unknown, partial or extra input", () => {
  const s = claude();
  const project = join(profile,"projects","test");
  mkdirSync(project,{recursive:true});
  writeFileSync(join(project,s.id+".jsonl"),line({type:"assistant",sessionId:s.id,cwd:home,entrypoint:"sdk-cli",message:{stop_reason:"end_turn"}}));
  const preview = command("handback",s.id,"--json");
  assert.equal(preview.status,0,preview.stderr+preview.stdout);
  assert.equal(JSON.parse(preview.stdout).state,"ready");
  assert.equal(command("handback",s.id.slice(0,8),"--open","--json").status,2);
  assert.equal(command("handback",s.id,"--open","prompt","--json").status,2);
  assert.equal(command("handback",randomUUID(),"--open","--json").status,1);
});

test("a live or unfinished Claude session cannot get a second writer", async () => {
  const s = claude();
  for (const fields of [{state:"alive"},{state:"waiting"},{state:"busy"},{archived:true},{deleted:true},{claude:{route:"overlap"}}]) {
    assert.equal((await handback(s.id,"gui",true,()=>({...s,...fields}),never)).state,"blocked");
  }
  const desktop = {...s,state:"idle",native:{entrypoint:"claude-desktop"}};
  assert.equal((await handback(s.id,"gui",true,()=>desktop,never)).state,"attached");
  for (const row of [{type:"user"},{type:"assistant",message:{stop_reason:"tool_use"}},{type:"assistant",sessionId:randomUUID(),message:{stop_reason:"end_turn"}}]) {
    appendFileSync(s.native.transcript,line({sessionId:s.id,...row}));
    assert.equal((await handback(s.id,"gui",true,()=>s,never)).reason,"unfinished");
  }
});

test("opening shares the writer ticket, never queues a delayed open and does not claim to see a window", async () => {
  const s = codex();
  const release = await takeTurn(s.id,never);
  assert.equal((await handback(s.id,"gui",true,()=>s,never)).state,"blocked");
  release();
  let calls = 0;
  const result = await handback(s.id,"gui",true,()=>s,target=>{
    assert.equal(target.id,s.id);
    assert.equal(hasTurn(s.id),true);
    calls++;
    return Promise.resolve(true);
  });
  assert.equal(result.state,"requested");
  assert.equal(calls,1);
  assert.equal(hasTurn(s.id),false);
  assert.equal((await handback(s.id,"gui",true,()=>s,()=>Promise.resolve(false))).state,"unknown");
  assert.equal(hasTurn(s.id),false);
  claimOutcome(randomUUID(),{state:"pending",host:"codex",to:s.id,pid:process.pid,sender:true});
  assert.equal((await handback(s.id,"gui",true,()=>s,never)).state,"blocked");
});

test("a message goes on once Claude's own app runs the conversation or Codex's app is up, and otherwise says why not", async () => {
  const soon = () => Date.now() + 600, says = (answer) => () => Promise.resolve(answer);
  const asleep = (native) => { const s = claude(); Object.assign(s.native,{interface:"claude-desktop",...native}); return s; };
  const record = join(sessions,process.pid+".json"), s = asleep();
  await openForMessage(s,soon(),()=>{
    writeFileSync(record,JSON.stringify({pid:process.pid,sessionId:s.id,entrypoint:"claude-desktop",cwd:home,status:"idle",messagingSocketPath:"inbox"}));
    return Promise.resolve(true);
  });
  rmSync(record);
  await openForMessage(codex(),soon(),says(true));
  for (const [target,answer] of [[asleep(),true],[asleep(),false],[codex(),false]])
    await assert.rejects(openForMessage(target,soon(),says(answer)),{reason:"desktop-unconfirmed",message:/Nothing was sent\.$/});
  await assert.rejects(openForMessage(asleep({configDir:undefined}),soon(),never),{reason:"missing-context"});
  await assert.rejects(openForMessage({...asleep(),folder:join(home,"gone")},soon(),never),{reason:"missing-context"});
  await assert.rejects(openForMessage({...asleep(),claude:{route:"overlap"}},soon(),never),{reason:"unavailable"});
});

test("a pending Codex queue entry prevents handback and stays exactly where it was", async () => {
  const s = codex();
  const db = new DatabaseSync(join(process.env.CODEX_HOME,"queue_1.sqlite"));
  try {
    db.exec("CREATE TABLE queued_items(id TEXT,thread_id TEXT,queue_order INTEGER,payload_json TEXT)");
    db.prepare("INSERT INTO queued_items VALUES ('item',?,0,'{}')").run(s.id);
    assert.equal((await handback(s.id,"gui",true,()=>s,never)).reason,"queued");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM queued_items").get().n,1);
    assert.equal(handbackPlan(codex(),"gui").state,"ready");
  } finally { db.close(); }
});
