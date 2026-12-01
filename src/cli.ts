import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgyJob, deliverAgyHeadless, findAgy, listAgy, noteAgyShell, sendAgy } from "./agy.ts";
import { type ClaudeJob, claudeExe, claudeLoggedIn, deliverClaudeHeadless, findClaude, listClaude, readRecord, sendClaude } from "./claude.ts";
import { type CodexJob, deliverCodex, findThreads, listCodex } from "./codex.ts";
import { dshTurnEnded, findDsh, listDsh, sendDsh } from "./dsh.ts";
import { detectSender } from "./sender.ts";
import { copyAttachments, messageDir, removeMessage, sweep, writeJson } from "./store.ts";
import type { Outgoing, Sender, Session } from "./types.ts";

const usage = `cross-agent: send a message into another Agent session on this machine.

  cross-agent list [--folder <path>] [--all] [--json]
      Running Claude Code sessions, then recent stopped ones, Codex threads, DeepSeek Harness sessions
      and Antigravity conversations:
      id, host, state, last active, name, folder.
      --folder keeps the sessions working in that folder or below it.

  cross-agent send <session id> [--file <path>]... [--from-name <name> | --as <name>] [--reply <line> | --no-reply] <text>
      Delivers <text> into that one session's conversation; an idle session starts a turn on it.
      Use - as <text> to read it from stdin. A unique id prefix is enough.
      The sender is the session that runs the command; --from-name renames it, --as <name> sends as
      a program of that name instead, with no session.
      The message ends with a line saying how to answer through cross-agent; --reply replaces it, --no-reply leaves it out.

  cross-agent self [--json]
      The session this command runs in: id, host, name. Exits 1 outside any session.`;

const hostLabel = { "claude-code": "Claude Code", codex: "Codex", dsh: "DeepSeek Harness", agy: "Antigravity" } as const;
const binPath = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));

function parse(args: string[]) {
  const flags: Record<string, string[]> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--all" || a === "--json" || a === "--no-reply") flags[a] = ["1"];
    else if (a === "--file" || a === "--from-name" || a === "--as" || a === "--folder" || a === "--reply") (flags[a] ??= []).push(args[++i] ?? "");
    else rest.push(a);
  }
  return { flags, rest };
}

function resolveTarget(id: string): Session {
  const all = [...findClaude(id), ...findThreads(id).map((t) => t.session), ...findDsh(id), ...findAgy(id)];
  if (all.length === 1) return all[0];
  if (all.length === 0) throw new Error(`No session ${id}. Run: cross-agent list --all`);
  throw new Error(`${id} matches ${all.length} sessions; give more of the id.`);
}

// A message that reaches a session as a plain user prompt names its sender in a first line.
function composeBody(text: string, from: Sender, header: boolean, files: string[], reply: string | null): string {
  const parts: string[] = [];
  if (header) {
    const who = from.id ? `${from.name} (${hostLabel[from.host!]} session ${from.id})` : from.name;
    parts.push(`Message from ${who}, sent with cross-agent:`, "");
  }
  parts.push(text.trim());
  if (files.length) {
    parts.push("", "Attached files (open them by path; they are removed once this turn ends):");
    for (const f of files) parts.push(`- ${f}`);
  }
  if (reply) parts.push("", reply);
  return parts.join("\n");
}

async function waitForStatus(file: string, timeoutMs: number): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(file)) {
      try {
        const s = JSON.parse(readFileSync(file, "utf8"));
        if (s.state !== "launching") return s;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { state: "unknown" };
}

function detach(args: string[], log: string): void {
  const child = spawn(process.execPath, [binPath, ...args], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, CROSS_AGENT_LOG: log },
  });
  child.unref();
}

async function send(args: string[]): Promise<number> {
  const { flags, rest } = parse(args);
  const [id, ...words] = rest;
  if (!id || words.length === 0) {
    console.error(usage);
    return 2;
  }
  if (flags["--as"] && flags["--from-name"]) throw new Error("--as and --from-name both name the sender; give one.");
  let text = words.join(" ");
  if (text === "-") text = readFileSync(0, "utf8");
  const to = resolveTarget(id);
  const from: Sender = flags["--as"] ? { name: flags["--as"][0] || "cross-agent" } : detectSender(flags["--from-name"]?.[0]);
  if (from.id === to.id) throw new Error("That is this session; pick another one.");
  // A stopped session is listed from its transcript; one whose process runs is reached through its inbox.
  const headless = to.host === "claude-code" && "transcript" in to.native;
  const configDir = headless ? (to.native as { configDir: string }).configDir : "";
  if (headless) {
    const exe = claudeExe();
    const why = !exe ? "the Claude CLI is not installed" : !claudeLoggedIn(exe, configDir) ? "the Claude CLI is not logged in" : "";
    if (why) throw new Error(`Claude Code session ${to.id} is not running and ${why}, so the message was not delivered.`);
  }
  const msgId = randomUUID();
  const attach = flags["--file"] ?? [];
  // Only attachments and headless runs need the store; a sandboxed sender may not be able to write it.
  const dir = attach.length || to.host === "codex" || to.host === "agy" || headless ? messageDir(msgId) : "";
  const files = copyAttachments(dir, attach);
  // A DSH session's shell cannot reach the inboxes, so it answers with the plugin's tool.
  const reply = flags["--no-reply"]
    ? null
    : flags["--reply"]?.[0] ??
      (!from.id ? null : to.host === "dsh" ? `To reply: call cross_agent_send with to "${from.id}".` : `To reply: node "${binPath.replaceAll("\\", "/")}" send ${from.id} "<text>"`);
  const o: Outgoing = { to, from, body: composeBody(text, from, to.host !== "claude-code" || headless, files, reply), files, msgId };
  const log = join(dir, "log.txt");
  const statusFile = join(dir, "status.json");

  if (headless) {
    const n = to.native as { permissionMode?: string };
    const job: ClaudeJob = { sessionId: to.id, text: o.body, cwd: to.folder, configDir, permissionMode: n.permissionMode, statusFile };
    writeJson(join(dir, "job.json"), job);
    writeJson(statusFile, { state: "launching" });
    detach(["_claude-run", dir], log);
    const s = await waitForStatus(statusFile, 90_000);
    if (s.state === "failed" || s.state === "unknown") {
      console.error(`Not delivered to Claude Code ${to.name ?? "(untitled)"} (${to.id}): ${s.error ?? "no answer from claude"}. Log: ${log}`);
      return 1;
    }
    console.log(`Sent to ${to.name ?? "(untitled)"} (Claude Code ${to.id}): ${s.detail}.`);
    return 0;
  }

  if (to.host === "claude-code") {
    const sentAt = Date.now();
    const r = await sendClaude(o).catch((e) => {
      if (dir) removeMessage(dir);
      throw e;
    });
    if (files.length) {
      writeJson(join(dir, "watch.json"), { sessionId: to.id, sentAt });
      detach(["_claude-watch", dir], log);
    }
    console.log(`Sent to ${to.name ?? "(untitled)"} (Claude Code ${to.id}): ${r.note}.`);
    return 0;
  }

  if (to.host === "dsh") {
    const sentAt = Date.now();
    const r = await sendDsh(o).catch((e) => {
      if (dir) removeMessage(dir);
      throw e;
    });
    if (files.length) {
      writeJson(join(dir, "watch.json"), { sessionId: to.id, sentAt });
      detach(["_dsh-watch", dir], log);
    }
    console.log(`Sent to ${to.name ?? "(untitled)"} (DeepSeek Harness ${to.id}): ${r.note}.`);
    return 0;
  }

  if (to.host === "agy") {
    const r = await sendAgy(o).catch((e) => {
      removeMessage(dir);
      throw e;
    });
    if (r !== "headless") {
      if (!files.length) removeMessage(dir);
      console.log(`Sent to ${to.name ?? "(untitled)"} (Antigravity ${to.id}): ${r.note}.`);
      return 0;
    }
    const job: AgyJob = { conversationId: to.id, text: o.body, cwd: to.folder, msgId, statusFile };
    writeJson(join(dir, "job.json"), job);
    writeJson(statusFile, { state: "launching" });
    detach(["_agy-run", dir], log);
    const s = await waitForStatus(statusFile, 90_000);
    if (s.state === "failed" || s.state === "unknown") {
      console.error(`Not delivered to Antigravity ${to.name ?? "(untitled)"} (${to.id}): ${s.error ?? "no answer from agy"}. Log: ${log}`);
      return 1;
    }
    console.log(`Sent to ${to.name ?? "(untitled)"} (Antigravity ${to.id}): ${s.detail}.`);
    return 0;
  }

  const job: CodexJob = { threadId: to.id, text: o.body, images: files.filter(isImage), statusFile };
  writeJson(join(dir, "job.json"), job);
  writeJson(statusFile, { state: "launching" });
  detach(["_codex-run", dir], log);
  const s = await waitForStatus(statusFile, 90_000);
  if (s.state === "failed" || s.state === "unknown") {
    console.error(`Not delivered to Codex ${to.name ?? "(untitled)"} (${to.id}): ${s.error ?? "no answer from codex"}. Log: ${log}`);
    return 1;
  }
  console.log(`Sent to ${to.name ?? "(untitled)"} (Codex ${to.id}): ${s.detail}.`);
  return 0;
}

const isImage = (f: string) => /\.(png|jpe?g|gif|webp)$/i.test(f);

function logger(): (s: string) => void {
  const file = process.env.CROSS_AGENT_LOG;
  return (s) => {
    if (file) appendFileSync(file, `${new Date().toISOString()} ${s}\n`);
  };
}

async function claudeRun(dir: string): Promise<number> {
  const log = logger();
  const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as ClaudeJob;
  const status = (s: object) => {
    writeJson(job.statusFile, s);
    log(JSON.stringify(s));
  };
  try {
    await deliverClaudeHeadless(job, status, log);
    removeMessage(dir);
    return 0;
  } catch (e) {
    status({ state: "failed", error: (e as Error).message });
    return 1;
  }
}

async function codexRun(dir: string): Promise<number> {
  const log = logger();
  const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as CodexJob;
  const status = (s: object) => {
    writeJson(job.statusFile, s);
    log(JSON.stringify(s));
  };
  try {
    await deliverCodex(job, status, log);
    removeMessage(dir);
    return 0;
  } catch (e) {
    status({ state: "failed", error: (e as Error).message });
    return 1;
  }
}

async function agyRun(dir: string): Promise<number> {
  const log = logger();
  const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8")) as AgyJob;
  const status = (s: object) => {
    writeJson(job.statusFile, s);
    log(JSON.stringify(s));
  };
  try {
    // A message left in the inbox may name attachments in this folder; the sweep takes them later.
    if ((await deliverAgyHeadless(job, status, log)) === "ran") removeMessage(dir);
    return 0;
  } catch (e) {
    status({ state: "failed", error: (e as Error).message });
    return 1;
  }
}

// The receiver reads attachments during the turn the message starts; once it is idle again they can go.
async function claudeWatch(dir: string): Promise<number> {
  const { sessionId, sentAt } = JSON.parse(readFileSync(join(dir, "watch.json"), "utf8"));
  const deadline = sentAt + 24 * 3600 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const r = readRecord(sessionId);
    if (!r) break;
    if (r.status === "idle" && (r.statusUpdatedAt ?? 0) > sentAt + 1000) break;
  }
  removeMessage(dir);
  return 0;
}

async function dshWatch(dir: string): Promise<number> {
  const { sessionId, sentAt } = JSON.parse(readFileSync(join(dir, "watch.json"), "utf8"));
  const deadline = sentAt + 24 * 3600 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    if (dshTurnEnded(sessionId, sentAt)) break;
  }
  removeMessage(dir);
  return 0;
}

async function list(args: string[]): Promise<number> {
  const { flags } = parse(args);
  const root = flags["--folder"]?.[0];
  // Windows paths compare without case; macOS and Linux paths compare as written.
  const norm = (p: string) => {
    const r = resolve(p).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const inFolder = root === undefined ? () => true : (f: string) => {
    const a = norm(f), b = norm(root);
    return a === b || a.startsWith(b + sep);
  };
  const limit = flags["--all"] ? 500 : 15;
  const sessions = [...listClaude(limit, inFolder), ...listCodex(limit, inFolder), ...listDsh(limit, inFolder), ...(await listAgy(limit, inFolder))];
  if (flags["--json"]) {
    console.log(JSON.stringify(sessions, null, 2));
    return 0;
  }
  for (const s of sessions)
    console.log(`${s.id}  ${s.host.padEnd(11)}  ${s.state.padEnd(5)}  ${(s.lastActive ?? "-").slice(0, 16)}  ${s.name ?? "(untitled)"}  [${s.folder}]`);
  return 0;
}

function self(args: string[]): number {
  const s = detectSender();
  if (!s.id) return 1;
  const out = { id: s.id, host: s.host, name: s.name };
  console.log(parse(args).flags["--json"] ? JSON.stringify(out) : `${out.id}  ${out.host}  ${out.name}`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  try {
    if (cmd === "_codex-run") return await codexRun(args[0]);
    if (cmd === "_claude-run") return await claudeRun(args[0]);
    if (cmd === "_claude-watch") return await claudeWatch(args[0]);
    if (cmd === "_dsh-watch") return await dshWatch(args[0]);
    if (cmd === "_agy-run") return await agyRun(args[0]);
    sweep();
    noteAgyShell();
    if (cmd === "list") return await list(args);
    if (cmd === "self") return self(args);
    if (cmd === "send") return await send(args);
    console.log(usage);
    return cmd ? 2 : 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}
