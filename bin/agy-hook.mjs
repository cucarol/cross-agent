#!/usr/bin/env node
// The cross-agent plugin's hooks for Antigravity (agy). agy runs them before every model call and
// when a turn ends, so this file loads nothing beyond node:fs.
//
// PreInvocation hands every message waiting in the conversation's inbox to the model as a user
// message; Stop keeps the conversation going while one waits. Several copies of the plugin may run
// the same hook, so a hook first creates <message>.claim, which only one of them can do (a rename
// is not exclusive on Windows: two processes can both move the same file). The holder deletes the
// message before the claim, and a claim left by a hook that died is taken over after a minute. A
// hook that fails or prints nothing lets agy carry on as if it were not there.
import { closeSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function answer(event, id) {
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return {};
  const dir = join(homedir(), ".cross-agent", "agy", "inbox", id);
  let files;
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".txt")).sort();
  } catch {
    return {};
  }
  if (!files.length) return {};
  if (event === "stop") return { decision: "continue", reason: "A message arrived through cross-agent." };
  if (event !== "pre") return {};
  const steps = [];
  for (const f of files) {
    const file = join(dir, f);
    const claim = `${file}.claim`;
    if (!take(claim)) continue;
    try {
      const text = readFileSync(file, "utf8");
      rmSync(file);
      steps.push({ userMessage: text });
    } catch {}
    rmSync(claim, { force: true });
  }
  return steps.length ? { injectSteps: steps } : {};
}

function take(claim) {
  try {
    closeSync(openSync(claim, "wx"));
    return true;
  } catch {}
  try {
    if (Date.now() - statSync(claim).mtimeMs < 60_000) return false;
    rmSync(claim);
    closeSync(openSync(claim, "wx"));
    return true;
  } catch {
    return false;
  }
}

let reply = {};
try {
  reply = answer(process.argv[2], JSON.parse(readFileSync(0, "utf8") || "{}").conversationId);
} catch {}
process.stdout.write(JSON.stringify(reply));
