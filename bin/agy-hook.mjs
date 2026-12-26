#!/usr/bin/env node
import { closeSync, openSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { notice } from "./work-notice.mjs";

const root = join(homedir(), ".cross-agent");

async function reservationOrder(files) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(root, "ledger.sqlite"), { readOnly: true, timeout: 500 });
  try {
    const ids = files.map((name) => name.slice(0, -4));
    const rows = db.prepare("SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(JSON.stringify(ids));
    return rows.map(({ id }) => id + ".txt");
  } finally {
    db.close();
  }
}

async function inOrder(dir, files) {
  if (files.length < 2) return files;
  const ordered = await reservationOrder(files).catch(() => []);
  if (ordered.length === files.length) return ordered;
  const times = new Map(files.map((name) => [name, statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0]));
  files.sort((a, b) => times.get(a) - times.get(b));
  const reserved = new Set(ordered);
  let next = 0;
  return files.map((name) => reserved.has(name) ? ordered[next++] : name);
}

async function answer(event, id) {
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return {};
  const dir = join(root, "agy", "inbox", id);
  const files = readdirSync(dir).filter((name) => name.endsWith(".txt"));
  if (!files.length) return {};
  if (event === "stop") return { decision: "continue", reason: "A message arrived through cross-agent." };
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
  const id = JSON.parse(readFileSync(0, "utf8") || "{}").conversationId;
  const event = process.argv[2];
  reply = await answer(event, id).catch(() => ({}));
  if (event === "pre" && !reply.injectSteps) {
    const systemMessage = await notice("agy", id);
    if (systemMessage) reply = { injectSteps: [{ systemMessage: { systemMessage } }] };
  }
} catch {}
process.stdout.write(JSON.stringify(reply));
