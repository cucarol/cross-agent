import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { claudeExe, headlessEnv, readRecord } from "./claude.ts";
import { CodexQueue, plainPath } from "./codex-queue.ts";
import { activityAt } from "./turn-result.ts";
import { agentEnv } from "./agent-env.ts";
import { database, messageIdPattern, readOutcome } from "./store.ts";
import { hasTurn, tryTakeTurn } from "./turns.ts";
import { Refused, type Session } from "./types.ts";

export const handbackUsage = `  cross-agent handback <full session id> [--via gui|cli] [--open] [--json]
      Check whether the same conversation can be continued. No prompt is sent.
      --open requests the desktop app only. --via cli prints a terminal command.`;

type Result = {
  state: "ready" | "blocked" | "manual" | "requested" | "attached" | "unknown";
  detail: string;
  reason?: string;
  command?: string[];
};
const blocked = (reason: string, detail: string): Result => ({ state: "blocked", reason, detail });
const running = () => blocked("active", "A turn or handoff is still active. Wait for it to finish.");
const attached = (): Result => ({ state: "attached", detail: "Claude Desktop already has this session. Continue in that window." });

function claudeFinished(file: string, id: string): boolean {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 1024 * 1024));
    if (readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length) return false;
    for (const line of tail.toString("utf8").split("\n").reverse()) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row?.isSidechain || row?.parent_tool_use_id) continue;
      if (row?.type !== "assistant" && row?.type !== "user") continue;
      return row.sessionId === id && row.type === "assistant" && !row.isApiErrorMessage &&
        ["end_turn", "stop_sequence"].includes(row.message?.stop_reason);
    }
    return false;
  } finally { closeSync(fd); }
}

// A sender can reserve a message before its runner has taken the turn.
function dispatching(s: Session) {
  const rows = database().prepare(`SELECT id FROM messages WHERE json_extract(data, '$.to') = ?
    AND json_extract(data, '$.state') IN ('pending','waiting','started')`).all(s.id);
  return rows.some(row => {
    const o = readOutcome(String(row.id));
    return o && (!o.host || o.host === s.host) && o.pid;
  });
}

export function handbackPlan(s: Session, via: "gui" | "cli"): Result {
  if (!messageIdPattern.test(s.id) || s.claude || s.archived || s.deleted || s.state === "gone")
    return blocked("unavailable", "The original session is not uniquely available.");
  if (s.host === "claude-code" && s.native.entrypoint === "claude-desktop" && via === "gui") return attached();
  if (s.state === "waiting" || s.state === "busy") return running();
  if (s.host === "claude-code" && s.state !== "stopped" || s.host === "agy" && s.state === "alive")
    return blocked("owned", "A client still has this conversation. Continue there or let it close first.");
  if (s.host === "agy" && s.native.store === "app")
    return { state: "manual", detail: "Continue in the original Antigravity app chat. It is separate from the terminal store." };
  if (s.host === "codex") {
    if (new CodexQueue(s.id).pending)
      return blocked("queued", "This Codex thread still has a queued message. Nothing was moved or withdrawn.");
    const path = typeof s.native.rollout_path === "string" && plainPath(s.native.rollout_path);
    if (!path || activityAt(path, statSync(path).size) !== "idle")
      return blocked("unfinished", "Codex has no confirmed end for the last turn. Check the original client.");
  }
  if (s.host === "claude-code") {
    if (typeof s.native.transcript !== "string" || !claudeFinished(s.native.transcript, s.id))
      return blocked("unfinished", "Claude has not confirmed a finished last turn. Check the original client.");
    if (typeof s.native.configDir !== "string" || !isAbsolute(s.folder) || !statSync(s.folder, { throwIfNoEntry: false })?.isDirectory())
      return blocked("missing-context", "The original Claude profile or working folder is unavailable.");
  }
  if (via === "cli" || s.host === "agy") {
    const command = s.host === "codex" ? ["codex", "resume", s.id] :
      s.host === "agy" ? ["agy", "--conversation", s.id] : ["claude", "--resume", s.id];
    return { state: via === "cli" ? "ready" : "manual", command, detail: via === "cli"
      ? "Run in the original project and profile. No terminal was started."
      : "Antigravity has no verified desktop route for this CLI session. Continue it in a terminal." };
  }
  return { state: "ready", detail: "Ready to request the same session in Desktop. Nothing opened." };
}

export function desktopLaunch(s: Session, platform = process.platform, findClaude = claudeExe) {
  if (!messageIdPattern.test(s.id) || s.host === "agy") throw new Refused("No desktop route for this session.", "unavailable");
  const url = "codex://threads/" + s.id;
  const options = { windowsHide: true, timeout: 15_000, stdio: "ignore" as const, env: agentEnv() };
  if (s.host === "claude-code") {
    const exe = findClaude();
    if (!exe) throw new Refused("Claude CLI is not installed.", "missing-cli");
    return { exe, args: ["--desktop", "--resume", s.id], options: {
      ...options, env: headlessEnv(String(s.native.configDir)), cwd: s.folder,
    } };
  }
  if (platform === "win32") {
    const open = "if (!(Test-Path 'Registry::HKEY_CLASSES_ROOT\\codex')) { exit 1 }; " +
      "Start-Process -FilePath '" + url + "' -ErrorAction Stop";
    return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", open], options };
  }
  return { exe: platform === "darwin" ? "/usr/bin/open" : "xdg-open", args: [url], options };
}

function requestDesktop(s: Session): boolean {
  const { exe, args, options } = desktopLaunch(s);
  return spawnSync(exe, args, options).status === 0;
}

type Resolve = (id: string) => Session;
export async function handback(id: string, via: "cli" | "gui", open: boolean, resolve: Resolve, request = requestDesktop): Promise<Result> {
  if (!messageIdPattern.test(id)) return blocked("full-id", "Use the full session id from list.");
  if (open && via !== "gui") return blocked("desktop-only", "--open only requests a desktop app.");
  const release = open ? tryTakeTurn(id) : undefined;
  if (open ? !release : hasTurn(id)) return running();
  try {
    const session = resolve(id);
    if (session.id !== id || dispatching(session)) return running();
    const plan = handbackPlan(session, via);
    if (!open || plan.state !== "ready") return plan;
    if (!request(session)) return { state: "unknown", detail: "The app did not confirm the open request. Check it before retrying." };
    if (session.host === "claude-code") {
      for (let i = 0; i < 20; i++) {
        const live = readRecord(id);
        if (live?.entrypoint === "claude-desktop" && live.configDir === session.native.configDir) return attached();
        await sleep(250);
      }
    }
    return { state: "requested", detail: "Desktop open requested. The visible conversation is not verified." };
  } finally { release?.(); }
}

export async function handbackCommand(args: string[], resolve: Resolve): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(handbackUsage); return 0; }
  const json = args.includes("--json");
  let result: Result;
  let id: string | undefined;
  try {
    const { values, positionals, tokens } = parseArgs({ args, tokens: true, allowPositionals: true,
      options: { via: { type: "string", default: "gui" }, open: { type: "boolean" }, json: { type: "boolean" } } });
    if (positionals.length !== 1 || !messageIdPattern.test(positionals[0]) ||
        !["gui", "cli"].includes(values.via) || tokens.filter(t => t.kind === "option" && t.name === "via").length > 1)
      throw new Error("usage");
    id = positionals[0];
    result = await handback(id, values.via === "cli" ? "cli" : "gui", !!values.open, resolve);
  } catch (e) {
    result = e instanceof Refused ? blocked(e.reason, e.message)
      : !id ? blocked("usage", handbackUsage) : { state: "unknown", detail: "Could not verify handback. Check the original client." };
  }
  console.log(json ? JSON.stringify({ id, ...result }) : [result.state + " · " + result.detail, result.command?.join(" ")].filter(Boolean).join("\n"));
  return !id ? 2 : result.state === "blocked" ? 1 : result.state === "manual" || result.state === "unknown" ? 3 : 0;
}
