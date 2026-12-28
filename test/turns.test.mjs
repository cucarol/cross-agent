import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a new runner cannot overtake a live ticket when the clock stands still or moves back", async () => {
  const home = mkdtempSync(join(tmpdir(), "ca-turns-"));
  process.env.HOME = process.env.USERPROFILE = home;
  const { takeTurn } = await import("../src/turns.ts");
  const { database } = await import("../src/store.ts");
  const session = randomUUID();
  const dir = join(home, ".cross-agent", "turns", session);
  mkdirSync(dir, { recursive: true });
  const head = join(dir, (Date.now() + 5000).toString().padStart(15, "0") + "-" + process.ppid);
  writeFileSync(head, "");
  let waited = false;
  try {
    const release = await takeTurn(session, () => {
      waited = true;
      rmSync(head);
    });
    release();
    assert.equal(waited, true);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    database().close();
    rmSync(home, { recursive: true, force: true });
  }
});
