import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { claudeBypasses, readRecords } from "./claude.ts";
import { codexBypasses, findThread } from "./codex.ts";
import { agyBypasses, agyTitle } from "./agy.ts";
import { findDsh } from "./dsh.ts";
import type { Sender } from "./types.ts";

type Proc = { pid: number; ppid: number; name: string; cmd: string };

// Every process with its parent, name and command line. Windows asks PowerShell; macOS and Linux
// ask ps. Empty when the sender's sandbox does not let it start either.
function processes(): Proc[] {
  const win = process.platform === "win32";
  let out: string;
  try {
    out = win
      ? execFileSync(
          "powershell.exe",
          ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$($_.CommandLine)\" }"],
          { encoding: "utf8", windowsHide: true },
        )
      : execFileSync("ps", ["-A", "-o", "pid=", "-o", "ppid=", "-o", "args="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const procs: Proc[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (win) {
      const m = line.match(/^(\d+)\t(\d+)\t([^\t]*)\t(.*)$/);
      if (m) procs.push({ pid: +m[1], ppid: +m[2], name: procName(m[3]), cmd: m[4] });
    } else {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (m) procs.push({ pid: +m[1], ppid: +m[2], name: procName(m[3].split(" ")[0]), cmd: m[3] });
    }
  }
  return procs;
}

// "claude.exe", "/usr/local/bin/claude" and "claude" all name the same program.
const procName = (exe: string) => basename(exe.replaceAll("\\", "/")).toLowerCase().replace(/\.exe$/, "");

let chain: Proc[] | undefined;
function ancestry(): Proc[] {
  if (chain) return chain;
  const byPid = new Map<number, Proc>();
  for (const p of processes()) byPid.set(p.pid, p);
  chain = [];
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
  return { id: r.sessionId, host: "claude-code", name: r.name || "Claude Code session", claudeSocket: r.messagingSocketPath, bypass: () => claudeBypasses(r) };
}

function codexSender(): Sender | undefined {
  const id = process.env.CODEX_THREAD_ID;
  if (!id) return undefined;
  const t = findThread(id);
  return { id, host: "codex", name: t?.session.name ?? "Codex thread", bypass: () => !!t && codexBypasses(t) };
}

function dshSender(): Sender | undefined {
  const id = process.env.DSH_SESSION_ID;
  if (!id) return undefined;
  return { id, host: "dsh", name: findDsh(id)[0]?.name ?? "DeepSeek Harness session" };
}

function agySender(): Sender | undefined {
  const id = process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (!id) return undefined;
  return { id, host: "agy", name: agyTitle(id) ?? "Antigravity conversation", bypass: agyMode };
}

function agyMode(): boolean {
  const host = ancestry().find(isAgy);
  return !!host && agyBypasses(host.name === "agy" ? host.cmd : undefined);
}

// Claude Code can also run as Node with its npm package's script.
const isClaude = (p: Proc) => p.name === "claude" || /@anthropic-ai[\\/]claude-code[\\/]/i.test(p.cmd);
// DSH runs on Node, so its host process is told apart by its command line.
// agy's terminal runs its shells itself; in the Antigravity app its language server does.
const isAgy = (p: Proc) => p.name === "agy" || p.name === "language_server";
const isDsh = (p: Proc) => p.name === "deepseek harness" || /@deepseek-ai[\\/]|[\\/]dsh[\\/]lib[\\/]|DeepSeek Harness/i.test(p.cmd);

// Env vars leak from parent to child across hosts, so when several are set the nearest ancestor decides.
export function detectSender(nameOverride?: string): Sender {
  const inClaude = !!process.env.CLAUDE_CODE_MESSAGING_SOCKET;
  const inCodex = !!process.env.CODEX_THREAD_ID;
  const inDsh = !!process.env.DSH_SESSION_ID;
  const inAgy = !!process.env.ANTIGRAVITY_CONVERSATION_ID;
  let s: Sender | undefined;
  if (+inClaude + +inCodex + +inDsh + +inAgy > 1) {
    for (const p of ancestry()) {
      if (inClaude && isClaude(p)) {
        s = claudeSender(p.pid);
        if (s) break;
      }
      if (inCodex && p.name === "codex") {
        s = codexSender();
        break;
      }
      if (inDsh && isDsh(p)) {
        s = dshSender();
        break;
      }
      if (inAgy && isAgy(p)) {
        s = agySender();
        break;
      }
    }
  }
  // One variable set, or no ancestor told them apart: agy, DSH and Codex set theirs in the shells
  // they start, so the one set is most likely the nearest.
  s ??= (inAgy ? agySender() : undefined) ?? (inDsh ? dshSender() : undefined) ?? (inCodex ? codexSender() : undefined) ?? (inClaude ? claudeSender() : undefined);
  s ??= { name: "cross-agent" };
  if (nameOverride) s.name = nameOverride;
  return s;
}
