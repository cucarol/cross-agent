import { execFileSync } from "node:child_process";
import { readRecords } from "./claude.ts";
import { findThread } from "./codex.ts";
import { findDsh } from "./dsh.ts";
import type { Sender } from "./types.ts";

type Proc = { pid: number; ppid: number; name: string; cmd: string };

// Empty when the sender's sandbox does not let it start PowerShell.
function ancestry(): Proc[] {
  let out: string;
  try {
    out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$($_.CommandLine)\" }"],
      { encoding: "utf8", windowsHide: true },
    );
  } catch {
    return [];
  }
  const byPid = new Map<number, Proc>();
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^(\d+)\t(\d+)\t([^\t]*)\t(.*)$/);
    if (m) byPid.set(+m[1], { pid: +m[1], ppid: +m[2], name: m[3].toLowerCase(), cmd: m[4] });
  }
  const chain: Proc[] = [];
  let p = byPid.get(process.ppid);
  while (p && chain.length < 64 && !chain.includes(p)) {
    chain.push(p);
    p = byPid.get(p.ppid);
  }
  return chain;
}

function claudeSender(pid?: number): Sender | undefined {
  const records = readRecords();
  const r =
    (pid !== undefined && records.find((x) => x.pid === pid)) ||
    records.find((x) => x.messagingSocketPath === process.env.CLAUDE_CODE_MESSAGING_SOCKET);
  if (!r) return undefined;
  return { id: r.sessionId, host: "claude-code", name: r.name || "Claude Code session", claudeSocket: r.messagingSocketPath };
}

function codexSender(): Sender | undefined {
  const id = process.env.CODEX_THREAD_ID;
  if (!id) return undefined;
  const t = findThread(id);
  return { id, host: "codex", name: t?.session.name ?? "Codex thread" };
}

function dshSender(): Sender | undefined {
  const id = process.env.DSH_SESSION_ID;
  if (!id) return undefined;
  return { id, host: "dsh", name: findDsh(id)[0]?.name ?? "DeepSeek Harness session" };
}

// DSH runs on Node, so its host process is told apart by its command line.
const isDsh = (p: Proc) => p.name === "deepseek harness.exe" || /@deepseek-ai[\\/]|[\\/]dsh[\\/]lib[\\/]/i.test(p.cmd);

// Env vars leak from parent to child across hosts, so when several are set the nearest ancestor decides.
export function detectSender(nameOverride?: string): Sender {
  const inClaude = !!process.env.CLAUDE_CODE_MESSAGING_SOCKET;
  const inCodex = !!process.env.CODEX_THREAD_ID;
  const inDsh = !!process.env.DSH_SESSION_ID;
  let s: Sender | undefined;
  if (+inClaude + +inCodex + +inDsh > 1) {
    for (const p of ancestry()) {
      if (inClaude && p.name === "claude.exe") {
        s = claudeSender(p.pid);
        if (s) break;
      }
      if (inCodex && p.name === "codex.exe") {
        s = codexSender();
        break;
      }
      if (inDsh && isDsh(p)) {
        s = dshSender();
        break;
      }
    }
  }
  // One variable set, or no ancestor told them apart: DSH and Codex set theirs in the shells they
  // start, so the one set is most likely the nearest.
  s ??= (inDsh ? dshSender() : undefined) ?? (inCodex ? codexSender() : undefined) ?? (inClaude ? claudeSender() : undefined);
  s ??= { name: "cross-agent" };
  if (nameOverride) s.name = nameOverride;
  return s;
}
