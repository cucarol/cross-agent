#!/usr/bin/env node
import { closeSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const root = join(homedir(), ".cross-agent");

// Reservations are inserted once. Later receipts update the same row, even when
// several messages share a timestamp. Files can outlive the seven-day ledger.
async function inOrder(dir, files) {
  if (files.length < 2) return files;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(root, "ledger.sqlite"), { readOnly: true, timeout: 500 });
    try {
      const ids = files.map((name) => name.slice(0, -4));
      const rows = db.prepare("SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(JSON.stringify(ids));
      if (rows.length === files.length) return rows.map(({ id }) => id + ".txt");
    } finally {
      db.close();
    }
  } catch {}
  const times = new Map(files.map((name) => [name, statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0]));
  return files.sort((a, b) => times.get(a) - times.get(b));
}

async function answer(event, id) {
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return {};
  const dir = join(root, "agy", "inbox", id);
  const files = readdirSync(dir).filter((name) => name.endsWith(".txt"));
  if (!files.length) return {};
  if (event === "stop") return { decision: "continue", reason: "A message arrived through cross-agent." };
  // Plugin copies must not split a batch. Acknowledgements still claim one file.
  const batch = join(dir, ".drain.claim");
  if (event !== "pre" || !take(batch)) return {};
  const steps = [];
  try {
    for (const name of await inOrder(dir, files)) {
      const file = join(dir, name);
      const claim = file + ".claim";
      if (!take(claim)) break;
      try {
        const text = readFileSync(file, "utf8");
        rmSync(file);
        steps.push({ userMessage: text });
      } catch (e) {
        if (e.code !== "ENOENT") break;
      } finally {
        rmSync(claim, { force: true });
      }
    }
  } finally {
    rmSync(batch, { force: true });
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
  reply = await answer(process.argv[2], JSON.parse(readFileSync(0, "utf8") || "{}").conversationId);
} catch {}
process.stdout.write(JSON.stringify(reply));
