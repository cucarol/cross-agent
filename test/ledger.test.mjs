import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const store = new URL("../src/store.ts", import.meta.url).href;

// Start with no database. Four producers and four receivers visit the same
// addresses in opposite orders, with no host or network involved. They go in waves,
// because SQLite does not share a lock out evenly: a writer that never pauses can keep
// it until its last write, and on a slow disk the others then wait out their time.
const writer = `
  import { existsSync, realpathSync, writeFileSync } from "node:fs";
  import { homedir } from "node:os";
  import { setTimeout as delay } from "node:timers/promises";
  const [module, i] = process.argv.slice(1);
  if (realpathSync(homedir()) !== realpathSync(process.cwd())) throw Error("test home is not isolated");
  const { reserveEvent, beginHandoff, recordOutcome } = await import(module);
  const together = async (wave) => {
    writeFileSync("ready-" + wave + "-" + i, "");
    const deadline = Date.now() + 15000;
    for (let j = 0; j < 8; j++) {
      while (!existsSync("ready-" + wave + "-" + j)) {
        if (Date.now() > deadline) throw Error("a writer did not reach wave " + wave);
        await delay(10);
      }
    }
  };
  const handoffs = [];
  const routes = ["claude-code", "codex", "agy"];
  const receiver = Number(i) >= 4;
  for (let j = 0; j < 150; j++) {
    if (j % 15 === 0) await together(j / 15);
    const n = Number(i) % 2 ? j - (j % 15) + 14 - (j % 15) : j;
    if (receiver && n % 3 === 2) continue;
    const key = {host: routes[n % 3], to: "session-" + (n % 5), program: "program-" + (n % 2), event: "event-" + Math.floor(n / 30)};
    const {created, outcome} = reserveEvent(key, receiver);
    if (!receiver && created && beginHandoff(outcome.messageId)) {
      handoffs.push(outcome.messageId);
      recordOutcome(outcome.messageId, {state: "delivered"});
    }
  }
  console.log(JSON.stringify(handoffs));
`;

test("a first-use burst keeps every receipt and hands off each outstanding event once", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "cross-agent-ledger-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) =>
      exec(process.execPath, ["--input-type=module", "-e", writer, store, String(i)], {
        cwd: home,
        windowsHide: true,
        timeout: 60000,
        env: { ...process.env, USERPROFILE: home, HOME: home },
      }),
    ),
  );
  const deliveries = results.flatMap((result) => {
    if (result.status === "rejected") throw result.reason;
    return JSON.parse(result.value.stdout);
  });
  const handed = new Set(deliveries);
  assert.equal(handed.size, deliveries.length);
  const db = new DatabaseSync(join(home, ".cross-agent", "ledger.sqlite"), { readOnly: true });
  try {
    const messages = db
      .prepare("SELECT data FROM messages")
      .all()
      .map((row) => JSON.parse(row.data));
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(messages.length, 150);
    assert.equal(messages.filter((o) => o.handledAt).length, 100);
    for (const o of messages) {
      if (o.host === "agy") {
        assert.equal(o.handledAt, undefined);
        assert.equal(o.state, "delivered");
      }
      assert.equal(o.state, handed.has(o.messageId) ? "delivered" : "done");
    }
  } finally {
    db.close();
  }
});
