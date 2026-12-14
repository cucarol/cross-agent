import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { agentEnv } from "./agent-env.ts";
import type { CodexJob } from "./codex.ts";
import type { Step } from "./store.ts";
import { UnconfirmedDelivery } from "./types.ts";

// On Windows the npm shim is a .cmd; running its JS entry with node avoids a shell, so message
// text reaches Codex unchanged. Elsewhere `codex` on PATH runs as it is. In an Electron host this
// process's executable is the host app, which runs JS only with ELECTRON_RUN_AS_NODE, a variable
// Codex would hand on to everything it runs; the node on PATH, which installed Codex, needs none.
export function codexCommand(args: string[]): [string, string[]] {
  const entry = process.platform === "win32" && process.env.APPDATA && join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  return entry && existsSync(entry) ? [process.versions.electron ? "node" : process.execPath, [entry, ...args]] : ["codex", args];
}

class Rejected extends Error {
  code: number;
  constructor(error: { message: string; code: number }) {
    super(error.message);
    this.code = error.code;
  }
}

type Rpc = {
  call: <T>(method: string, params: object) => Promise<T>;
  completed: (threadId: string, turnId: string) => Promise<Turn>;
};

type Turn = {
  id: string;
  status: string;
  items: { type: string; text?: string; phase?: string | null }[];
  error?: { message?: string };
};

// Each invocation owns its stdio connection. Only one call is outstanding at a time.
async function withServer<T>(use: (rpc: Rpc) => Promise<T>, cwd?: string): Promise<T> {
  const [cmd, args] = codexCommand([
    "app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "apps",
    ...(cwd ? ["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false", "-c", "features.goals=false"] : []),
  ]);
  const child = spawn(cmd, args, { cwd, windowsHide: true, env: agentEnv(), stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const input = lines[Symbol.asyncIterator]();
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  let failure: Error | undefined;
  const stop = (error: Error) => {
    failure = error;
    lines.close();
  };
  let timer = setTimeout(() => stop(new Error("Codex did not confirm the request.")), cwd ? 30_000 : 10_000);
  child.on("error", stop);
  child.stdin.on("error", stop);
  let sequence = 0;
  const next = async () => {
    const line = await input.next();
    if (line.done || failure) throw failure ?? new Error("Codex closed the connection before confirming the request.");
    const msg = JSON.parse(line.value);
    if (msg.method && msg.id != null) {
      send({ id: msg.id, error: { code: -32601, message: "This client cannot approve tools or answer user prompts." } });
    }
    return msg;
  };
  const call: Rpc["call"] = async (method, params) => {
    const id = ++sequence;
    send({ id, method, params });
    for (;;) {
      const reply = await next();
      if (reply.method || reply.id !== id) continue;
      if (reply.error) throw new Rejected(reply.error);
      if (!reply.result) throw new Error("Codex did not confirm " + method);
      return reply.result;
    }
  };
  const completed: Rpc["completed"] = async (threadId, turnId) => {
    clearTimeout(timer);
    timer = setTimeout(() => stop(new Error("The private Codex turn timed out.")), 10 * 60_000);
    for (;;) {
      const { method, params } = await next();
      if (method === "turn/completed" && params.threadId === threadId && params.turn?.id === turnId) return params.turn;
    }
  };
  try {
    await call("initialize", { clientInfo: { name: "cross_agent", version: "1" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized" });
    return await use({ call, completed });
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    child.stdout.destroy();
    child.unref();
  }
}

// Only an explicit rejection permits another route. A lost response can mean the host already has the message.
export class UnsupportedQueue extends Error {}

type QueueReply = { deleted?: boolean; queuedSubmission?: { id: string; clientUserMessageId: string } };
export function queueCall(method: "delete", params: object): Promise<QueueReply>;
export function queueCall(method: "add", params: object, permit: () => boolean): Promise<QueueReply | null>;
export function queueCall(method: "add" | "delete", params: object, permit?: () => boolean) {
  return withServer(async ({ call }) => {
    if (permit && !permit()) return null;
    try {
      return await call<QueueReply>("thread/queue/" + method, params);
    } catch (error) {
      if (error instanceof Rejected) {
        if (error.code === -32601) throw new UnsupportedQueue(error.message);
        throw error;
      }
      throw new UnconfirmedDelivery((error as Error).message);
    }
  });
}

type Opened = {
  thread: { id: string; ephemeral: boolean; path?: string | null };
  sandbox: { type: string; networkAccess?: boolean };
};

export async function askCodex(
  job: CodexJob,
  project: { cwd: string; model?: string | null; modelProvider?: string },
  status: (s: Step) => void,
  permit: () => boolean,
): Promise<{ answer: string } | "skipped"> {
  return withServer(async ({ call, completed }) => {
    const settings = {
      ...project, ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
      config: { web_search: "disabled", mcp_servers: {} },
      developerInstructions: "This is a separate, read-only consultation. Answer only the question. Do not modify anything, contact others or claim that the original conversation will remember it." +
        (job.question === "project" ? " You have project context but no earlier chat. If the question needs it, say so." : ""),
    };
    const { thread, sandbox } = job.question === "history"
      ? await call<Opened>("thread/fork", { ...settings, threadId: job.threadId, excludeTurns: true })
      : await call<Opened>("thread/start", { ...settings, allowProviderModelFallback: false });
    if (!thread?.id || thread.id === job.threadId || thread.ephemeral !== true || thread.path || sandbox?.type !== "readOnly" || sandbox.networkAccess)
      throw new Error("Codex did not confirm a separate temporary read-only conversation. The question was not sent.");
    if (!permit()) return "skipped";
    let turn: Turn;
    try {
      const started = await call<{ turn: Turn }>("turn/start", {
        threadId: thread.id, clientUserMessageId: job.msgId,
        ...(project.model?.endsWith("-sol") && { effort: "low" }),
        input: [{ type: "text", text: job.text, text_elements: [] }, ...job.images.map(path => ({ type: "localImage", path }))],
      });
      if (!started.turn?.id) throw new Error("Missing Codex turn id.");
      status({ state: "started", detail: "Codex is answering in a temporary read-only conversation" });
      turn = await completed(thread.id, started.turn.id);
    } catch (e) {
      if (e instanceof Rejected) throw e;
      throw new UnconfirmedDelivery((e as Error).message);
    }
    if (turn.status !== "completed") throw new Error(turn.error?.message || "The private Codex turn " + turn.status + ".");
    const messages = turn.items.filter(item => item.type === "agentMessage" && item.text?.trim());
    const answer = (messages.findLast(item => item.phase === "final_answer") ?? messages.findLast(item => item.phase == null))?.text?.trim();
    if (!answer) throw new Error("Codex finished without a final answer.");
    return { answer };
  }, project.cwd);
}
