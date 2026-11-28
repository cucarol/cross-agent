// Records where this copy of cross-agent is, in ~/.cross-agent/entry.json, so a program can run it
// without knowing how a host lays out its plugins. Every CLI run, the DSH plugin and the
// plugin's SessionStart hook call it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function recordEntry() {
  try {
    const script = fileURLToPath(new URL("./cross-agent.mjs", import.meta.url));
    const dir = join(homedir(), ".cross-agent");
    const file = join(dir, "entry.json");
    try {
      if (JSON.parse(readFileSync(file, "utf8")).script === script) return;
    } catch {}
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ script }) + "\n");
    renameSync(tmp, file);
  } catch {}
}
