import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

// A made-up home, set before cross-agent looks for one. No real host is started.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "ca setup ")));
const keep = { ...process.env };
after(() => rmSync(home, { recursive: true, force: true }));
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|GEMINI)_/i.test(k)) delete process.env[k];
Object.assign(process.env, { HOME: home, USERPROFILE: home, ANTHROPIC_API_KEY: "SECRET" });
const { setupCommand } = await import("../src/setup.ts");

const hostsFile = join(home, "hosts.json"), log = join(home, "log");
const folder = join(home, "a folder"), project = join(home, "project");
const release = (dir, version) => {
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "cross-agent", version }));
};

// Answers the plugin commands in the form Claude Code 2.1.354, codex-cli 0.177.3 and agy 1.5.20 do, and logs each one.
const fake = join(home, "fake.cjs");
writeFileSync(fake, `
const fs = require("node:fs"), path = require("node:path");
const [host, ...args] = process.argv.slice(2);
const profile = process.env.CLAUDE_CONFIG_DIR ? path.basename(process.env.CLAUDE_CONFIG_DIR).slice(8) : "default";
const seat = host === "claude-code" ? host + ":" + profile : host;
const all = JSON.parse(fs.readFileSync(${JSON.stringify(hostsFile)}, "utf8"));
const mine = all.seats[seat] ??= [];
const line = args.join(" ");
const listing = args[1] === "list";
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ seat, line, listing, cwd: process.cwd(), secret: Object.values(process.env).includes("SECRET") }) + "\\n");
if (listing) {
  if (all.garbled === seat) { console.log("No plugins, sorry"); process.exit(0); }
  const market = args[args.indexOf("--marketplace") + 1];
  if (host === "codex" && market === "list") throw Error("asks the remote marketplaces");
  // Outside the project, Claude Code lists a project's copy as not enabled and without its folder.
  const row = ({ id, version, enabled = true, from, scope = "user", projectPath, git }) =>
    host === "claude-code" && projectPath ? { id, version, enabled: false, scope, projectPath } :
    host === "agy" ? { name: "cross-agent", version, enabled, path: "x" }
    : host === "codex" ? { pluginId: id, name: "cross-agent", version, enabled, marketplaceSource: from && !git ? { sourceType: "local", source: "\\\\\\\\?\\\\" + from } : { sourceType: "git", source: "x" } }
    : { id, version, enabled, scope, projectPath, ...(from && { readFromFolder: from }) };
  const rows = mine.map(row);
  console.log(JSON.stringify(host === "codex" ? { installed: rows.filter((r) => r.pluginId.endsWith("@" + market)), available: [] }
    : [{ id: "other@somewhere", name: "other", version: "1" }, ...rows]));
  process.exit(0);
}
if (all.fails && line.includes(all.fails)) { console.error("HOST WORDS"); process.exit(1); }
if (all.idle) process.exit(0);
const versionOf = (from) => from ? JSON.parse(fs.readFileSync(path.join(from, ".claude-plugin", "plugin.json"), "utf8")).version : all.published;
if (args[1] === "marketplace" && args[2] === "add") (all.markets ??= {})[seat] = args[3];
else if (args[1] !== "marketplace") {
  const id = host === "agy" ? "cross-agent" : args[2], scope = args[4] ?? "user";
  const old = mine.find((i) => i.id === id && (i.scope ?? "user") === scope);
  const from = old ? old.from : host === "agy" ? (args[2].startsWith("https:") ? undefined : args[2]) : id.endsWith("@cucai") ? undefined : all.markets[seat];
  if (old) old.version = versionOf(host === "agy" && !args[2].startsWith("https:") ? args[2] : from);
  else mine.push({ id, from, scope, version: versionOf(from) });
}
fs.writeFileSync(${JSON.stringify(hostsFile)}, JSON.stringify(all));
`);
const command = (host, args) => [process.execPath, [fake, host, ...args]];

function machine(seats, extra = {}) {
  rmSync(join(home, ".gemini"), { recursive: true, force: true });
  for (const p of [".claude", ".claude-two"]) mkdirSync(join(home, p, "projects"), { recursive: true });
  mkdirSync(project, { recursive: true });
  release(folder, "2.0.0");
  writeFileSync(hostsFile, JSON.stringify({ seats, published: "2.0.0", ...extra }));
}
const queried = [];
const menus = async (host, { profile }) => {
  const name = [host, profile].filter(Boolean).join(":");
  queried.push(name);
  if (host === "agy") return { host, source: "test", state: "no-answer", detail: "Offline" };
  return { host, profile, state: "listed", source: "test", signedIn: true, models: [{ id: name, efforts: ["high"] }], limits: [] };
};
async function setup(...args) {
  queried.length = 0;
  writeFileSync(log, "");
  const out = [], print = console.log, error = console.error;
  console.log = (s) => out.push(s);
  console.error = () => {};
  let code;
  try { code = await setupCommand([...args, "--json"], command, menus); } finally { Object.assign(console, { log: print, error }); }
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(!calls.some((c) => c.secret));
  return { code, answer: out.length ? JSON.parse(out[0]) : undefined, ran: calls.filter((c) => !c.listing) };
}
const installed = () => JSON.parse(readFileSync(hostsFile, "utf8")).seats;
const local = (version = "2.0.0", extra = {}) => [{ id: "cross-agent@cross-agent", version, from: folder, ...extra }];
const cucai = (version = "2.0.0") => [{ id: "cross-agent@cucai", version }];
afterEach(() => assert.ok(!existsSync(join(home, ".cross-agent"))));
after(() => { process.env = keep; });

test("a look shows every host and Claude profile on its own and runs nothing", async () => {
  machine({ "claude-code:two": cucai() });
  const { code, answer, ran } = await setup();
  assert.equal(code, 0);
  assert.deepEqual(ran, []);
  assert.deepEqual(answer.hosts.map((h) => [h.host, h.profile, h.installs.length, h.next.action, h.next.from]), [
    ["codex", undefined, 0, "install", "published"],
    ["claude-code", "default", 0, "install", "published"],
    ["claude-code", "two", 1, "update", "published"],
    ["agy", undefined, 0, "install", "published"],
  ]);
  assert.deepEqual(answer.hosts[0].next.commands, ["codex plugin marketplace add cucarol/cucai", "codex plugin marketplace upgrade cucai", "codex plugin add cross-agent@cucai"]);
  assert.deepEqual(answer.hosts[2].next.commands, ["claude plugin marketplace update cucai", "claude plugin update cross-agent@cucai --scope user"].map((c) => `CLAUDE_CONFIG_DIR="${join(home, ".claude-two")}" ${c}`));
  assert.deepEqual(answer.hosts[3].next.commands, ["agy plugin install https://github.com/cucarol/cross-agent"]);
});

test("inspection shows the native menu per profile even if another menu is offline, without saving anything", async () => {
  machine({ codex: local(), agy: local(), "claude-code:two": cucai() });
  const { answer, ran } = await setup();
  const names = ["codex", "claude-code:default", "claude-code:two", "agy"];
  assert.deepEqual(queried.toSorted(), names.toSorted());
  assert.deepEqual(answer.hosts.map(r => r.menu.models?.[0].id ?? r.menu.state), [...names.slice(0,3), "no-answer"]);
  assert.equal(answer.hosts[2].menu.signedIn, true);
  assert.deepEqual(answer.hosts[2].menu.models[0].efforts, ["high"]);
  assert.equal(answer.hosts[3].state, "read");
  assert.deepEqual(ran, []);
  await setup("claude-code", "--profile", "two");
  assert.deepEqual(queried, ["claude-code:two"]);
  await setup("codex", "--install");
  assert.deepEqual(queried, []);
});

test("an install changes only the chosen seat and takes the source the machine already uses", async () => {
  machine({ "claude-code:default": local() });
  for (const [args, seat] of [[["codex"], "codex"], [["claude-code", "--profile", "two"], "claude-code:two"], [["agy"], "agy"]]) {
    const before = installed();
    const { code, answer, ran } = await setup(...args, "--install");
    assert.deepEqual([code, answer.result, answer.installs[0].version], [0, "done", "2.0.0"]);
    assert.ok(ran.length && ran.every((c) => c.seat === seat && !c.line.includes("cucai")));
    assert.deepEqual({ ...installed(), [seat]: undefined }, { ...before, [seat]: undefined });
  }
  const again = await setup("codex", "--install");
  assert.deepEqual([again.code, again.answer.result, again.ran], [0, "unchanged", []]);
});

test("a copy from a folder follows that folder, never the published release", async () => {
  machine({ codex: local(), "claude-code:default": local() }, { published: "9.0.0" });
  release(folder, "2.1.0");
  const { answer } = await setup("codex");
  assert.deepEqual(answer.hosts[0].next, { action: "update", from: folder, commands: ["codex plugin add cross-agent@cross-agent"] });
  const refused = await setup("codex", "--install", "--from", "published");
  assert.deepEqual([refused.code, refused.answer.result, refused.ran], [1, "failed", []]);
  const done = await setup("claude-code", "--profile", "default", "--install");
  assert.deepEqual([done.answer.result, done.answer.installs[0].version], ["done", "2.1.0"]);
  assert.equal(installed().codex[0].version, "2.0.0");
});

test("a published copy updates through its marketplace and says when nothing was newer", async () => {
  machine({ codex: cucai() }, { published: "2.1.0" });
  const first = await setup("codex", "--install");
  assert.deepEqual([first.answer.result, first.ran.map((c) => c.line)], ["done", ["plugin marketplace upgrade cucai", "plugin add cross-agent@cucai"]]);
  assert.equal((await setup("codex", "--install")).answer.result, "unchanged");
});

test("a copy for one project is shown and left alone", async () => {
  const own = { id: "cross-agent@cross-agent", version: "1.0.0", scope: "project", projectPath: project };
  machine({ "claude-code:two": [own], codex: local() });
  const { answer } = await setup("claude-code", "--profile", "two");
  assert.deepEqual([answer.hosts[0].installs, answer.hosts[0].next.action], [[{ id: own.id, version: "1.0.0", scope: "project", project }], "install"]);
  const done = await setup("claude-code", "--profile", "two", "--install");
  assert.ok(done.ran.every((c) => realpathSync.native(c.cwd) === home));
  assert.deepEqual([done.answer.result, done.answer.installs.map((i) => [i.scope, i.version])], ["done", [["project", "1.0.0"], ["user", "2.0.0"]]]);
});

test("an unknown or mixed source is the person's choice, and nothing runs before it", async () => {
  const agy = [{ id: "cross-agent", version: "1.0.0" }];
  for (const [seats, extra, args] of [
    // agy never says where a copy came from, whatever the others use.
    [{ agy }, {}, ["agy"]],
    [{ agy, codex: cucai() }, {}, ["agy"]],
    [{ agy, codex: local() }, {}, ["agy"]],
    [{ agy }, {}, ["codex"]],
    [{ codex: local(), "claude-code:default": cucai() }, {}, ["claude-code", "--profile", "two"]],
    // A copy may be there that the host did not report.
    [{ codex: local() }, { garbled: "codex" }, ["claude-code", "--profile", "two"]],
  ]) {
    machine(seats, extra);
    const label = JSON.stringify([seats, args]);
    assert.equal((await setup(...args)).answer.hosts[0].next.action, "choose-source", label);
    const { code, answer, ran } = await setup(...args, "--install");
    assert.deepEqual([code, answer.result, ran], [1, "failed", []], label);
  }
  machine({ agy, codex: local() });
  const chosen = await setup("agy", "--install", "--from", folder);
  assert.deepEqual([chosen.answer.result, chosen.ran.map((c) => c.line)], ["done", ["plugin install " + folder]]);
  assert.equal((await setup("agy")).answer.hosts[0].next.action, "none");
});

test("a copy from a marketplace setup does not know stays as it is", async () => {
  // The published marketplace added from a clone, and a development marketplace added from git.
  for (const copy of [{ id: "cross-agent@cucai", version: "1.0.0", from: folder }, { id: "cross-agent@cross-agent", version: "1.0.0", git: true }]) {
    machine({ codex: [copy] });
    const { code, answer, ran } = await setup("codex", "--install");
    assert.deepEqual([code, answer.result, answer.installs[0].source, ran], [0, "unchanged", undefined, []]);
    assert.equal((await setup("agy")).answer.hosts[0].next.action, "choose-source");
  }
});

test("setup leaves a plugin the person turned off and an open Antigravity app alone", async () => {
  machine({ codex: local("1.0.0", { enabled: false }) });
  const off = await setup("codex", "--install");
  assert.deepEqual([off.code, off.answer.result, off.ran], [0, "unchanged", []]);
  const daemon = join(home, ".gemini", "antigravity", "daemon");
  mkdirSync(daemon, { recursive: true });
  const app = createServer(socket => socket.end());
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  try {
    const httpPort = app.address().port;
    writeFileSync(join(daemon, `hub_${httpPort}.json`), JSON.stringify({ pid: process.pid, httpPort, csrfToken: "x" }));
    const open = await setup("agy", "--install");
    assert.deepEqual([open.code, open.ran], [1, []]);
    assert.match(open.answer.detail, /Quit the Antigravity app/);
  } finally {
    await new Promise(resolve => app.close(resolve));
  }
  const stale = await setup("agy", "--install");
  assert.equal(stale.answer.result, "done", "a live PID with a closed server is a stale record");
});

test("a failed host command and an unreadable list are never reported as installed", async () => {
  machine({}, { fails: "marketplace add" });
  const failed = await setup("codex", "--install");
  assert.deepEqual([failed.code, failed.answer.result, failed.ran.length, failed.answer.installs], [1, "failed", 1, []]);
  assert.match(failed.answer.detail, /codex plugin marketplace add/);
  for (const seats of [{}, { codex: local("1.0.0") }]) {
    machine(seats, { idle: true });
    const idle = await setup("codex", "--install");
    assert.deepEqual([idle.code, idle.answer.result, idle.ran.length > 0], [1, "failed", true]);
  }
  machine({}, { garbled: "agy" });
  const look = await setup();
  assert.deepEqual([look.code, look.answer.hosts.at(-1).state], [1, "no-answer"]);
  assert.deepEqual((await setup("agy", "--install")).ran, []);
});

test("an install names one host, one Claude profile and a real source", async () => {
  machine({});
  for (const args of [["--install"], ["claude-code", "--install"], ["codex", "--from", "published"], ["codex", "--install", "--from"], ["codex", "--install", "--from", home], ["codex", "--profile", "two"]]) {
    const { code, ran } = await setup(...args);
    assert.deepEqual([code, ran], [2, []], args.join(" "));
  }
});
