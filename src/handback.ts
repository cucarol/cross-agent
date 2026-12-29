import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { claudeEnv, claudeExe, readRecord } from "./claude.ts";
import { desktopAppRunning } from "./codex.ts";
import { CodexQueue, plainPath } from "./codex-queue.ts";
import { activityAt } from "./turn-result.ts";
import { agentEnv } from "./agent-env.ts";
import { surface } from "./route.ts";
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
  // An app can show its own conversation again wherever the last turn stopped. Moving one needs a finished turn.
  const own = via === "gui" && surface(s) === "gui";
  const ready: Result = { state: "ready", detail: "Ready to request the same session in Desktop. Nothing opened." };
  if (own && s.host === "codex") return ready;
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
    if (typeof s.native.transcript !== "string" || !own && !claudeFinished(s.native.transcript, s.id))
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
  return ready;
}

// Claude Code opens Desktop only from a terminal, so it gets one that is not shown.
function inHiddenTerminal(exe: string, args: string[], platform: NodeJS.Platform) {
  const quoted = (escaped: string) => (value: string) => "'" + value.replaceAll("'", escaped) + "'";
  if (platform === "win32") {
    const quote = quoted("''");
    const run = `$p = Start-Process -FilePath ${quote(exe)} -ArgumentList ${args.map(quote).join(",")} -WindowStyle Hidden -PassThru -ErrorAction Stop; ` +
      "$null = $p.Handle; $p.WaitForExit(); exit $p.ExitCode";
    return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", run] };
  }
  return { exe: "script", args: platform === "darwin" ? ["-q", "/dev/null", exe, ...args] : ["-qec", [exe, ...args].map(quoted("'\\''")).join(" "), "/dev/null"] };
}

export function desktopLaunch(s: Session, platform = process.platform, findClaude = claudeExe) {
  if (!messageIdPattern.test(s.id) || s.host === "agy") throw new Refused("No desktop route for this session.", "unavailable");
  const options = { windowsHide: true, stdio: "ignore" as const };
  if (s.host === "claude-code") {
    const claude = findClaude();
    if (!claude) throw new Refused("The Claude CLI, which asks Desktop to open a conversation, is not installed. Nothing was sent.", "missing-cli");
    return { ...inHiddenTerminal(claude, ["--desktop", "--resume", s.id], platform), options: {
      ...options, env: claudeEnv(String(s.native.configDir), true), cwd: s.folder,
    } };
  }
  const url = "codex://threads/" + s.id, app = { ...options, env: agentEnv("codex") };
  if (platform === "win32") {
    const open = "if (!(Test-Path 'Registry::HKEY_CLASSES_ROOT\\codex')) { exit 1 }; " +
      "Start-Process -FilePath '" + url + "' -ErrorAction Stop";
    return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", open], options: app };
  }
  return { exe: platform === "darwin" ? "/usr/bin/open" : "xdg-open", args: [url], options: app };
}

// Never ended from here, however long it takes: the app it opened may be running under it.
async function requestDesktop(s: Session, until: number): Promise<boolean> {
  const { exe, args, options } = desktopLaunch(s);
  const child = spawn(exe, args, options);
  child.unref();
  const asked = await new Promise<boolean>((resolve) => child.once("error", () => resolve(false)).once("exit", (code) => resolve(code === 0)));
  if (!asked || s.host !== "codex") return asked;
  // A message can follow only once the app's server is up.
  while (!desktopAppRunning()) {
    if (Date.now() > until) return false;
    await sleep(500);
  }
  return true;
}

// Asks the app to open its conversation and waits for what a message needs there: Claude's process, or Codex's
// server. The caller holds the conversation's turn, so there is one request at a time.
async function openInApp(session: Session, until: number, request: typeof requestDesktop): Promise<Result> {
  const plan = handbackPlan(session, "gui");
  if (plan.state !== "ready") return plan;
  let accepted: boolean | undefined, refusal: unknown;
  void request(session, until).then((ok) => { accepted = ok; }, (e) => { accepted = false; refusal = e; });
  for (; accepted !== false && Date.now() < until; await sleep(250)) {
    const live = session.host === "claude-code" ? readRecord(session.id) : undefined;
    if (live?.entrypoint === "claude-desktop" && live.configDir === session.native.configDir) return attached();
    if (accepted && session.host === "codex") break;
  }
  if (refusal) throw refusal;
  return accepted ? { state: "requested", detail: "Desktop open requested. The visible conversation is not verified." }
    : { state: "unknown", detail: "The app did not confirm the open request. Check it before retrying." };
}

// For a message that waits to go there. Returns only once the app can take it.
export async function openForMessage(session: Session, until: number, request = requestDesktop): Promise<void> {
  const { state, detail, reason } = await openInApp(session, until, request);
  if (state === "blocked") throw new Refused(`${detail} Nothing was sent.`, reason!);
  if (state !== "attached" && !(state === "requested" && session.host === "codex"))
    throw new Refused(`${session.host === "codex" ? "Codex" : "Claude"} Desktop was asked to open the conversation and did not confirm it. Nothing was sent.`, "desktop-unconfirmed");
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
    return open ? await openInApp(session, Date.now() + 30_000, request) : handbackPlan(session, via);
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
