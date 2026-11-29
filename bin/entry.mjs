// Records where this copy of cross-agent is, in ~/.cross-agent/entry.json, so a program can run it
// without knowing how a host lays out its plugins. Every CLI run, the DSH plugin and the
// plugin's SessionStart hook call it. Each host keeps its own copy and updates it on its own, so an
// older copy never replaces a newer one that is still installed.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function versionOf(script) {
  try {
    return JSON.parse(readFileSync(join(dirname(script), "..", "package.json"), "utf8")).version.split(".").map(Number);
  } catch {
    return [];
  }
}

function older(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}

export function recordEntry() {
  try {
    const script = fileURLToPath(new URL("./cross-agent.mjs", import.meta.url));
    const dir = join(homedir(), ".cross-agent");
    const file = join(dir, "entry.json");
    try {
      const recorded = JSON.parse(readFileSync(file, "utf8")).script;
      if (recorded === script) return;
      if (typeof recorded === "string" && existsSync(recorded) && older(versionOf(script), versionOf(recorded))) return;
    } catch {}
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ script }) + "\n");
    renameSync(tmp, file);
  } catch {}
}
