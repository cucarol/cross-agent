import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rolloutState, servesHome } from "../src/codex.ts";

const app = String.raw`"C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\codex.exe" -c features.code_mode_host=true app-server --analytics-default-enabled --plugin-mcp-launch-cwd unified-computer-use@openai-bundled cua_repl C:\Users\me\.codex --mcp-launch-cwd node_repl "C:\Program Files\WindowsApps\x\node_repl.exe" C:\Users\me\.codex`;

test("the Codex desktop app serves the Codex home its app-server names", () => {
  assert.equal(servesHome(app, String.raw`C:\Users\me\.codex`, "win32"), true);
  assert.equal(servesHome(app, String.raw`c:\users\me\.codex`, "win32"), true);
  assert.equal(servesHome(app, String.raw`C:\Users\me\.cod`, "win32"), false);
  assert.equal(servesHome(app, String.raw`C:\Users\me\AppData\Local\Temp\test\.codex`, "win32"), false);
  assert.equal(servesHome(app.replace("app-server", "exec-server"), String.raw`C:\Users\me\.codex`, "win32"), false);
  assert.equal(servesHome(String.raw`C:\npm\codex.exe app-server C:\Users\me\.codex`, String.raw`C:\Users\me\.codex`, "win32"), false);
  assert.equal(servesHome("/Applications/Codex.app/Contents/Resources/codex app-server --mcp-launch-cwd x /Users/me/.codex", "/Users/me/.codex", "darwin"), true);
});

test("a large tool result cannot make an active two-hour turn look idle", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cross-agent-rollout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "rollout.jsonl");
  const line = (type, text = "") => JSON.stringify({ type: "event_msg", payload: { type, text } }) + "\n";
  writeFileSync(file, line("task_complete") + line("task_started") + line("agent_message", line("task_complete") + "a".repeat(2_000_000)));
  assert.equal(rolloutState(file), "busy");
  appendFileSync(file, line("turn_aborted"));
  assert.equal(rolloutState(file), "idle");
  // Split the marker across a block boundary.
  writeFileSync(file, line("task_started").padEnd(512 * 1024 + 20, " "));
  assert.equal(rolloutState(file), "busy");
});
