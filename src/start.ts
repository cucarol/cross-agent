import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { agyExe } from "./agy.ts";
import { claudeExe, profileHome, newClaudeObserver } from "./claude.ts";
import { parseClaudeEffort, parseClaudeModel, streamAssistant } from "./claude-settings.ts";
import { findThread } from "./codex.ts";
import { plainPath } from "./codex-queue.ts";
import { codexCommand } from "./codex-server.ts";
import { seatEnv } from "./models.ts";
import { claimOutcome, messageIdPattern, readOutcome, recordOutcome, type Step } from "./store.ts";
import { launchSummary, receiptFacts } from "./receipt-facts.ts";
import { takeTurn } from "./turns.ts";
import { type Host, Refused } from "./types.ts";

export const startUsage = `  cross-agent start <claude-code|codex|agy> --folder <path> --via cli [--model <id>] [--effort <level>]
      [--profile <Claude profile>] [--name <Claude name>] [--id <uuid>] [--wait <seconds>] [--json] <brief|->
      Starts one new background conversation. Use status with the message id, send with the session id.
      Pass a model or effort for this task only. The host chooses any omitted setting.
      Without --wait, return when the host names the session. --wait 0 returns immediately.`;

type Launch = NonNullable<Step["launch"]>;
type Job = { host: Host; launch: Launch; text: string };
type Program = { file: string; args: string[]; input: string; env: NodeJS.ProcessEnv };
const bad = (s: string): never => { throw new Refused(s, "invalid-start"); };

export function parseStart(args: string[]): Job & { id: string; wait?: number } {
  const str = { type: "string" } as const;
  const { values: v, positionals, tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    folder: str, via: str, model: str, effort: str, profile: str, name: str, id: str, wait: str, json: { type: "boolean" },
  } });
  const names = tokens.filter(t => t.kind === "option").map(t => t.name);
  if (new Set(names).size !== names.length) bad("Give each option once.");
  const [host, ...words] = positionals;
  if (host !== "claude-code" && host !== "codex" && host !== "agy") return bad("Choose claude-code, codex or agy.");
  if (v.via !== "cli") throw new Refused("Use --via cli for a background task. For a GUI session use the native desktop action. Nothing started.", "surface-required");
  if (!v.folder?.trim()) return bad("Choose a project with --folder.");
  const folder = realpathSync.native(v.folder);
  if (!statSync(folder).isDirectory()) bad("--folder needs a directory.");
  if (v.id !== undefined && !messageIdPattern.test(v.id)) bad("--id needs a lowercase UUID.");
  if (v.wait !== undefined && (!/^\d+$/.test(v.wait) || +v.wait > 86400)) bad("--wait needs 0 to 86400 seconds.");
  const { model, effort, profile, name } = v;
  if (model !== undefined && !parseClaudeModel(model)) return bad("Supply a model id, not a display name.");
  if (effort !== undefined && (host === "claude-code" ? !parseClaudeEffort(effort) : !/^[a-z][a-z0-9_-]*$/.test(effort)))
    return bad("Invalid effort. See cross-agent models.");
  if (host !== "claude-code" && (profile !== undefined || name !== undefined)) bad("--profile and --name apply to Claude Code only.");
  if (name !== undefined && (!name.trim() || /^-|[\p{Cc}]/u.test(name))) bad("Give a nonempty session name.");
  if (profile !== undefined) profileHome(profile);
  const text = words.length === 1 && words[0] === "-" ? readFileSync(0, "utf8") : words.join(" ");
  if (!text.trim()) bad("Give the new session a brief.");
  return { host, launch: { via: "cli", folder, model, effort, profile, name }, text,
    id: v.id ?? randomUUID(), wait: v.wait === undefined ? undefined : Number(v.wait) };
}

export function planStart({ host, launch: { model, effort, profile, name }, text }: Job): Program {
  const modelArgs = model ? ["--model", model] : [];
  const flags = [...modelArgs, ...effort ? ["--effort", effort] : []];
  const env = seatEnv({ host, profile });
  if (host === "codex") {
    const [file, args] = codexCommand(["exec", "--json", "--skip-git-repo-check", ...modelArgs,
      ...effort ? ["-c", 'model_reasoning_effort="' + effort + '"'] : [], "-"]);
    return { file, args, input: text, env };
  }
  if (host === "claude-code") {
    const file = claudeExe();
    if (!file) throw new Refused("Claude Code CLI is not installed.", "not-installed");
    if (model) delete env.ANTHROPIC_MODEL;
    if (effort) delete env.CLAUDE_CODE_EFFORT_LEVEL;
    return { file, args: ["-p", "--verbose", "--output-format", "stream-json", ...flags, ...name ? ["--name", name] : []], input: text, env };
  }
  const file = agyExe();
  if (!file) throw new Refused("Antigravity CLI is not installed.", "not-installed");
  return { file, args: ["--input-format", "stream-json", "--output-format", "stream-json", ...flags],
    input: JSON.stringify({ event: "user", message: { content: text } }) + "\n", env };
}

export function firstTurn(host: Host) {
  let id: string | undefined, answer: string | undefined, model: string | undefined, effort: string | undefined;
  let lastAssistant: unknown;
  let started = false, ended = false, failed = false, conflict = false;
  return {
    get id() { return conflict ? undefined : id; },
    get started() { return started; },
    get effective() { return model || effort ? { model, effort } : undefined; },
    confirmClaude(configDir: string) {
      if (!id || conflict || !lastAssistant || effort) return;
      const evidence = newClaudeObserver(configDir, id)?.observe(lastAssistant);
      if (evidence?.model === model) effort = evidence?.effort;
    },
    read(line: string) {
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (!e || typeof e !== "object" || e.parent_tool_use_id) return;
      let native;
      if (host === "codex" && e.type === "thread.started") native = e.thread_id;
      if (host === "claude-code" && typeof e.session_id === "string" &&
          ((e.type === "system" && e.subtype === "init") || streamAssistant(e, e.session_id) || e.type === "result"))
        native = e.session_id;
      if (host === "agy") {
        if (e.event === "init") native = e.conversation_id;
        if (e.event === "step_update") native = e.step_update?.conversation_id;
        if (e.event === "result") native = e.result?.conversation_id;
      }
      if (native != null) {
        if (typeof native !== "string" || !messageIdPattern.test(native) || (id && id !== native)) { conflict = true; return; }
        id = native;
      }
      if (!id || conflict) return;
      if (host === "codex") {
        if (e.type === "turn.started") started = true;
        if (e.type === "item.completed" && e.item?.type === "agent_message" &&
            (e.item.phase == null || e.item.phase === "final_answer") && typeof e.item.text === "string") answer = e.item.text;
        if (e.type === "turn.completed") ended = true;
        if (e.type === "turn.failed") failed = true;
      } else if (host === "claude-code") {
        if (streamAssistant(e, id)) {
          started = true;
          lastAssistant = e;
          model = parseClaudeModel(e.message?.model);
          effort = parseClaudeEffort(e.perTurnEffort ?? e.effort);
        }
        if (e.type === "result" && e.session_id === id) {
          ended = e.subtype === "success" && !e.is_error;
          failed = !ended;
          if (ended && typeof e.result === "string") answer = e.result;
        }
      } else {
        if (e.event === "step_update" && e.step_update?.conversation_id === id) started = true;
        if (e.event === "result" && e.result?.conversation_id === id) {
          ended = e.result.status === "SUCCESS";
          failed = !ended;
          if (ended && typeof e.result.response === "string") answer = e.result.response;
        }
      }
    },
    result(code: number | null): Step {
      if (conflict || !id) return { state: "unknown", detail: "The host did not confirm one session id. Check the host before trying again." };
      if (failed) return { state: "aborted", detail: "The new session reported an unsuccessful first turn." };
      if (!ended || code !== 0) return { state: "unknown", detail: "The process ended without confirming a successful first turn. Do not repeat the task." };
      return { state: "done", answer, detail: "The first turn ended. Check the result before treating the work as complete." };
    },
  };
}

// Codex names no settings on stdout. Its rollout records them as each turn begins, before the model is asked, so they
// say what ran only once the turn has completed. This turn is the thread's first.
async function codexFirstTurn(threadId: string) {
  const thread = findThread(threadId);
  if (!thread) return;
  const rollout = await open(plainPath(thread.rollout_path));
  try {
    let turn: string | undefined;
    for await (const line of rollout.readLines({ autoClose: false })) {
      if (!line.includes('"task_started"') && !line.includes('"turn_context"')) continue;
      const { type, payload } = JSON.parse(line);
      if (type === "event_msg" && payload.type === "task_started") {
        if (turn) return;
        turn = payload.turn_id;
      }
      if (type === "turn_context" && turn && payload.turn_id === turn && typeof payload.model === "string")
        return { model: payload.model, effort: typeof payload.effort === "string" ? payload.effort : undefined };
    }
  } finally {
    await rollout.close();
  }
}

export async function runFirstTurn(job: Job, update: (s: Step & { to?: string }) => void, program = planStart(job)) {
  const { host, launch } = job;
  const turn = firstTurn(host);
  const child = spawn(program.file, program.args, {
    cwd: launch.folder, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: program.env,
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(program.input);
  let release: (() => void) | undefined;
  let opened: string | undefined;
  let observed = "";
  let startedAt: string | undefined;
  try {
    const input = createInterface({ input: child.stdout });
    const read = async () => {
      for await (const line of input) {
        turn.read(line);
        if (!turn.id) continue;
        if (!opened) {
          opened = turn.id;
          release = await takeTurn(opened, () => {});
        }
        const next = JSON.stringify([turn.started, turn.effective]);
        if (observed === next) continue;
        if (turn.started) startedAt ??= new Date().toISOString();
        try {
          update({
            state: turn.started ? "started" : "pending", to: opened, pid: process.pid,
            launch: { ...launch, effective: turn.effective },
            progress: startedAt ? { turn: { startedAt } } : undefined,
            detail: turn.started ? "First turn running in the CLI." : "Session id received. Waiting for the first turn.",
          });
          observed = next;
        } catch { /* Keep the writer's turn and drain the stream. The final receipt is mandatory. */ }
      }
    };
    const [exit, stream] = await Promise.allSettled([exited, read().catch(error => {
      child.stdout.resume();
      throw error;
    })]);
    if (exit.status === "rejected") throw exit.reason;
    if (stream.status === "rejected") throw stream.reason;
    const code = exit.value;
    const result = turn.result(code);
    if (host === "claude-code") turn.confirmClaude(profileHome(launch.profile));
    // The answer stands without this evidence.
    const effective = host === "codex" && turn.id && result.state === "done" ? await codexFirstTurn(turn.id).catch(() => undefined) : turn.effective;
    const ended = result.state === "done" || result.state === "aborted";
    const times = ended ? { startedAt, endedAt: new Date().toISOString(), ...(result.state === "aborted" && { aborted: true as const }) } : undefined;
    update({ ...result, to: turn.id ?? "", launch: { ...launch, effective },
      ...(times && { progress: { turn: times } }) });
  } finally {
    release?.();
  }
}

const digest = (host: Host, launch: Launch, text: string) =>
  createHash("sha256").update(JSON.stringify([host, launch, text])).digest("hex");

export async function startRunner(id: string): Promise<number> {
  if (!messageIdPattern.test(id)) return 2;
  const saved = readOutcome(id);
  if (!saved?.launch || !saved.host || !saved.sender || saved.pid !== process.ppid) return 2;
  try {
    process.stdin.setEncoding("utf8");
    let text = "";
    for await (const part of process.stdin) text += part;
    if (saved.startDigest !== digest(saved.host, saved.launch, text)) throw new Error("Incomplete brief.");
    recordOutcome(id, { state: "pending", pid: process.pid, detail: "Waiting for a native session id." });
    await runFirstTurn({ host: saved.host, launch: saved.launch, text }, step => { recordOutcome(id, step); });
    return 0;
  } catch (e) {
    const missing = e instanceof Refused || (e as NodeJS.ErrnoException).code === "ENOENT";
    recordOutcome(id, missing ? { state: "failed", error: "Cannot start the requested host or profile." }
      : { state: "unknown", detail: "Start was interrupted. Check the host before trying again." });
    return 1;
  }
}

export async function startCommand(args: string[], binPath: string): Promise<number> {
  const json = args.includes("--json");
  if (args.length === 1 && args[0] === "--help") { console.log(startUsage); return 0; }
  let request: string | undefined;
  try {
    const { id, host, launch, text, wait } = parseStart(args);
    const key = digest(host, launch, text);
    const fresh = claimOutcome(id, { host, launch, startDigest: key, state: "pending", pid: process.pid, sender: true, detail: "Starting a CLI session." });
    if (!fresh && readOutcome(id)?.startDigest !== key)
      throw new Refused("That id belongs to a different request. Nothing new started.", "id-in-use");
    request = id;
    if (!json) console.error("message " + id);
    if (fresh) {
      const worker = spawn(process.execPath, [binPath, "_start", id], {
        detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
      });
      try {
        await new Promise<void>((resolve, reject) => {
          worker.once("error", reject);
          worker.stdin.on("error", reject);
          worker.once("spawn", () => worker.stdin.end(text, resolve));
        });
        const handoff = Date.now() + 15_000;
        while (readOutcome(id)?.sender) {
          if (worker.exitCode !== null || worker.signalCode || Date.now() >= handoff) throw new Error("Runner unavailable.");
          await sleep(50);
        }
      } finally { worker.unref(); }
    }
    const until = Date.now() + (wait ?? 20) * 1000;
    let o = readOutcome(id)!;
    while (["started", "pending"].includes(o.state) && Date.now() < until && (wait !== undefined || !o.to)) {
      await sleep(200);
      o = readOutcome(id)!;
    }
    const { pid, sender, startDigest, progress, ...record } = o;
    console.log(json ? JSON.stringify({ ...record, ...progress, receipt: receiptFacts(o) })
      : [host + " cli · " + o.state, o.to && "session " + o.to, "message " + id, launchSummary(o.launch), o.error || o.detail, o.answer].filter(Boolean).join("\n"));
    if (o.state === "done") return 0;
    if (o.state === "failed" || o.state === "aborted") return 1;
    return wait === undefined && o.to && o.state !== "unknown" ? 0 : 3;
  } catch (error) {
    if (request) {
      const detail = "Could not verify the start. Check status with this message id. Do not repeat it.";
      if (json) console.log(JSON.stringify({ state: "unknown", messageId: request, detail }));
      else console.error(detail);
      return 3;
    }
    const reason = error instanceof Refused ? error.reason : "invalid-start";
    const detail = (error as Error).message;
    if (json) console.log(JSON.stringify({ state: "failed", reason, detail }));
    else console.error(detail);
    return 2;
  }
}
