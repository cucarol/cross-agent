import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export const storeRoot = join(homedir(), ".cross-agent", "messages");
const keepMs = 48 * 3600 * 1000;

export function messageDir(msgId: string): string {
  const d = join(storeRoot, msgId);
  mkdirSync(d, { recursive: true });
  return d;
}

export function copyAttachments(dir: string, files: string[]): string[] {
  const out: string[] = [];
  files.forEach((f, i) => {
    const src = resolve(f);
    if (!existsSync(src) || !statSync(src).isFile()) throw new Error(`No such file: ${src}`);
    const dst = join(dir, `${i + 1}-${basename(src)}`);
    copyFileSync(src, dst);
    out.push(dst);
  });
  return out;
}

export function writeJson(file: string, value: object): void {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

export function removeMessage(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// A watcher that died leaves its copies behind; they go two days later.
export function sweep(): void {
  const now = Date.now();
  if (!existsSync(storeRoot)) return;
  for (const d of readdirSync(storeRoot)) {
    const p = join(storeRoot, d);
    try {
      if (now - statSync(p).mtimeMs > keepMs) rmSync(p, { recursive: true, force: true });
    } catch {}
  }
}
