import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ca-desktop-"));
const local = join(home, "AppData", "Local");
const roaming = join(home, "AppData", "Roaming");
delete process.env.CLAUDE_CONFIG_DIR;
Object.assign(process.env, { USERPROFILE: home, HOME: home, LOCALAPPDATA: local, APPDATA: roaming, XDG_CONFIG_HOME: join(home, ".config") });
const { desktopSessions } = await import("../src/claude-desktop.ts");
const { findClaude, listClaude } = await import("../src/claude.ts");

const data = process.platform === "win32" ? join(local, "Claude-Data", "claude_test")
  : process.platform === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(home, ".config", "Claude");
const work = join(home, "work");
beforeEach(() => {
  for (const d of [".claude", ".claude-other", ".config", "AppData", "Library"]) rmSync(join(home, d), { recursive: true, force: true });
});
after(() => rmSync(home, { recursive: true, force: true }));

// The app's own file for a session. Its id differs from the one Claude Code uses, as it does in the app.
function desktop(cliSessionId, isArchived, { root = data, account = "account", text } = {}) {
  const dir = join(root, "claude-code-sessions", account, "org");
  mkdirSync(dir, { recursive: true });
  const sessionId = "local_" + randomUUID();
  writeFileSync(join(dir, sessionId + ".json"), text ?? JSON.stringify({ sessionId, cliSessionId, title: "Same title", isArchived }));
}

let clock = 1_790_000_000;
function transcript({ id = randomUUID(), profile = ".claude" } = {}) {
  const dir = join(home, profile, "projects", "work");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, id + ".jsonl");
  writeFileSync(file, JSON.stringify({ type: "user", cwd: work }) + "\n" + JSON.stringify({ type: "custom-title", customTitle: "Same title" }) + "\n");
  utimesSync(file, ++clock, clock);
  return id;
}

function running(id) {
  const dir = join(home, ".claude", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, process.pid + ".json"), JSON.stringify({ pid: process.pid, sessionId: id, cwd: work, status: "idle" }));
}

const flag = (id) => {
  const [s, ...more] = findClaude(id);
  assert.equal(more.length, 0);
  return "archived" in s ? s.archived : "unknown";
};
const listed = (...args) => listClaude(...args).map((s) => s.id);
const anywhere = () => true;

test("only the session whose own record says so is archived", () => {
  const [archived, open, terminal] = [transcript(), transcript(), transcript()];
  desktop(archived, true);
  desktop(open, false);
  assert.deepEqual([archived, open, terminal].map(flag), [true, false, "unknown"]);
});

test("an older transcript left by Desktop deletion is neither a recipient nor an archive", () => {
  const dir = join(data, "claude-code-sessions", "account", "org");
  mkdirSync(dir, { recursive: true });
  const [old, newer, invalid, live, open, copy] = Array.from({ length: 6 }, () => transcript());
  const time = Date.now() - 60000;
  for (const id of [old, newer, invalid, live, open, copy]) {
    const t = id === newer ? time + 1000 : time - 1000;
    utimesSync(join(home, ".claude", "projects", "work", id + ".jsonl"), t / 1000, t / 1000);
    writeFileSync(join(dir, "deleted_" + id), id === invalid ? "half" : String(time));
  }
  running(live);
  desktop(open, false);
  transcript({ id: copy, profile: ".claude-other" });
  assert.deepEqual(listed(10, anywhere, true).sort(), [newer, invalid, live, open, copy].sort());
  assert.deepEqual(listed(10, anywhere).sort(), [newer, invalid, live, open, copy].sort());
  assert.equal(findClaude(old)[0].deleted, true, "the id still blocks redirection");
  assert.equal(findClaude(old)[0].name, null, "do not load the old title");
});

test("the list leaves archived sessions out before it counts, and shows them when asked", () => {
  const ids = [transcript(), transcript(), transcript(), transcript()];
  desktop(ids[3], true);
  desktop(ids[2], true);
  desktop(ids[1], false);
  assert.deepEqual(listed(2, anywhere), [ids[1], ids[0]]);
  assert.deepEqual(listed(2, anywhere, true), [ids[3], ids[2], ids[1], ids[0]]);
  assert.deepEqual(listed(1, anywhere, true), [ids[3], ids[1]]);
  assert.deepEqual(listClaude(9, anywhere, true).map((s) => s.archived), [true, true, false, undefined]);
});

test("a prefix still finds an archived session next to an open one", () => {
  const ids = ["aaaa0000-0000-4000-8000-000000000001", "aaaa0000-0000-4000-8000-000000000002"].map((id) => transcript({ id }));
  desktop(ids[0], true);
  assert.deepEqual(findClaude("aaaa").map((s) => s.id).sort(), ids);
});

test("a session that runs again after it was archived is not called archived", () => {
  const id = transcript();
  desktop(id, true);
  assert.equal(flag(id), true);
  running(id);
  assert.equal(flag(id), "unknown");
  assert.deepEqual(listed(9, anywhere), [id]);
});

test("the SDK can archive a running session without stopping it, independently of Desktop", () => {
  const live = transcript(), stopped = transcript(), other = transcript(), unknown = transcript();
  const mark = (id, archived) => {
    const dir = join(home, ".claude", "projects", "work", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "archived.json"), JSON.stringify({ archived, at: new Date().toISOString(), by: "sdk" }));
  };
  desktop(stopped, true);
  desktop(live, false);
  running(live);
  mark(live, true);
  mark(stopped, false);
  mark(other, true);
  mark(unknown, "true");
  assert.deepEqual([live, stopped, other, unknown].map(flag), [true, true, true, "unknown"]);
  assert.deepEqual(listed(9, anywhere), [unknown]);
  assert.equal(listed(9, anywhere, true).length, 4);
  mark(live, false);
  mark(other, false);
  assert.deepEqual([live, stopped, other].map(flag), [false, true, false]);
  assert.deepEqual(listed(9, anywhere), [live, unknown, other]);
});

test("a record that is missing a field, broken or half written says nothing", () => {
  const ids = [transcript(), transcript(), transcript(), transcript()];
  desktop(ids[0], undefined);
  desktop(ids[1], "true");
  desktop(undefined, true);
  desktop(ids[2], true, { text: `{"cliSessionId":"${ids[2]}","isArch` });
  desktop(ids[3], true, { text: "null" });
  assert.deepEqual(ids.map(flag), ["unknown", "unknown", "unknown", "unknown"]);
  assert.equal(desktopSessions().archived.size, 0);
});

test("records of two accounts count when they agree and say nothing when they do not", () => {
  const [same, split] = [transcript(), transcript()];
  for (const account of ["one", "two"]) desktop(same, true, { account });
  desktop(split, true, { account: "one" });
  desktop(split, false, { account: "two" });
  assert.deepEqual([same, split].map(flag), [true, "unknown"]);
});

test("only a unique Desktop record can choose a stopped session's model and effort", () => {
  const id = transcript();
  const setting = (effort) => JSON.stringify({ cliSessionId: id, isArchived: false, model: "claude-opus-5-6", effort });
  desktop(id, false, { account: "one", text: setting("xhigh") });
  assert.deepEqual(findClaude(id)[0].native.desktop, { model: "claude-opus-5-6", effort: "xhigh" });
  desktop(id, false, { account: "two", text: setting("medium") });
  assert.equal(findClaude(id)[0].native.desktop, undefined);
});

test("a session id that two Claude profiles hold is not matched to either", () => {
  const id = transcript();
  desktop(id, true);
  const only = transcript({ profile: ".claude-other" });
  desktop(only, true);
  assert.deepEqual([id, only].map(flag), [true, true]);
  transcript({ id, profile: ".claude-other" });
  assert.equal(flag(id), "unknown");
  assert.equal(findClaude(id)[0].claude.route, "ambiguous");
  running(id);
  assert.equal(findClaude(id)[0].claude.route, "ambiguous");
  assert.ok(listed(9, anywhere).includes(id));
});

test("every place the Windows app has kept its data is read", { skip: process.platform !== "win32" }, () => {
  const ids = [transcript(), transcript(), transcript()];
  desktop(ids[0], true);
  desktop(ids[1], true, { root: join(local, "Packages", "Claude_test", "LocalCache", "Roaming", "Claude") });
  desktop(ids[2], true, { root: join(roaming, "Claude") });
  assert.deepEqual(ids.map(flag), [true, true, true]);
});
