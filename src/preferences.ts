import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { replaceFile } from "./store.ts";

const root = join(homedir(), ".cross-agent");
const file = join(root, "model-preferences.md");

export function readPreferences(): string | null {
  try { return readFileSync(file, "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export function writePreferences(text: string | null) {
  if (text === null) return rmSync(file, { force: true });
  mkdirSync(root, { recursive: true });
  const draft = file + "." + process.pid;
  writeFileSync(draft, text, { mode: 0o600 });
  replaceFile(draft, file);
}
