import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { agentEnv } from "./agent-env.ts";
import { agyExe } from "./agy.ts";
import { claudeExe, headlessEnv, profileHome, localProfiles } from "./claude.ts";
import { codexCommand } from "./codex-server.ts";
import type { Host } from "./types.ts";

export type Model = {
  // What the host takes as its model choice.
  id: string;
  name?: string;
  // The model an alias stands for now.
  resolvesTo?: string;
  // Absent when the host does not say. Empty when it says the model has none.
  efforts?: string[];
  defaultEffort?: string;
  // The catalog's default. The person's own settings can choose another.
  catalogDefault?: true;
};

export type HostModels = { host: Host; source: string; profiles?: string[]; profile?: string } & (
  | {
      state: "listed";
      // Hosts list models to a signed-out person too. Absent when the host does not say.
      signedIn?: boolean;
      models: Model[];
      limits: string[];
    }
  // unsupported: this version of the host has no such list. no-answer: it did not give one this time.
  | { state: "not-installed" | "unsupported" | "no-answer" | "failed"; detail: string }
);

type Listed = Pick<Extract<HostModels, { state: "listed" }>, "signedIn" | "models">;
type Launch = [command: string, args: string[]];
type Options = { timeoutMs?: number; launch?: Launch; profile?: string };

// Details never repeat the host's own words, which can hold private paths or an account.
class Unlisted extends Error {
  state: Exclude<HostModels["state"], "listed">;
  constructor(state: Unlisted["state"], detail: string) {
    super(detail);
    this.state = state;
  }
}

const text = (v: unknown) => (typeof v === "string" && v.replace(/[\s\p{Cc}]+/gu, " ").trim()) || undefined;
const isId = (v: unknown): v is string => typeof v === "string" && /^[^\s\p{Cc}]+$/u.test(v);
const unclear = () => new Unlisted("no-answer", "The answer was not in a form cross-agent understands.");

function rows(v: unknown, read: (row: any) => Model | undefined): Model[] {
  if (!Array.isArray(v)) throw unclear();
  const models = v.map((row) => (row ? read(row) : undefined)).filter((m) => m !== undefined);
  if (v.length && !models.length) throw unclear();
  return models;
}

type Running = {
  child: ChildProcessWithoutNullStreams;
  // Why the host stopped without an answer.
  stopped: () => Promise<Unlisted>;
  exit: Promise<number | null>;
};

// The home folder keeps the settings of whatever project the caller is in out of the answer.
async function withHost<T>([command, args]: Launch, env: NodeJS.ProcessEnv, timeoutMs: number, use: (host: Running) => Promise<T>): Promise<T> {
  const child = spawn(command, args, { cwd: homedir(), windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d) => (err = (err + d).slice(0, 4096)));
  child.stdin.on("error", () => {}); // The host may exit before it reads the question.
  const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
  const stopped = async () => {
    const code = await exit;
    return /unknown (option|command)|unexpected argument|unrecognized subcommand/i.test(err)
      ? new Unlisted("unsupported", "This version of the host does not offer a model list.")
      : new Unlisted("no-answer", `The host exited without an answer${code === null ? "" : ` (code ${code})`}.`);
  };
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<never>((_, reject) => {
    child.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" ? new Unlisted("not-installed", "The host's command line is not installed.") : new Unlisted("failed", `The host could not be started (${e.code ?? "unknown error"}).`)));
    timer = setTimeout(() => reject(new Unlisted("no-answer", `The host did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
  });
  let answered = false;
  try {
    const answer = await Promise.race([use({ child, stopped, exit }), cut]);
    answered = true;
    return answer;
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    // A host that answered closes by itself and tidies up after its run.
    if (answered) await Promise.race([exit, new Promise((r) => (timer = setTimeout(r, 3000)))]);
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}

// One question at a time, as JSON lines. Anything but its own answer is passed over.
function asker({ child, stopped }: Running) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return async (message: object, mine: (m: any) => boolean): Promise<any> => {
    child.stdin.write(JSON.stringify(message) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw await stopped();
      try {
        const m = JSON.parse(line.value);
        if (m && mine(m)) return m;
      } catch { /* Not a message. */ }
    }
  };
}

const refused = (unsupported: boolean) =>
  unsupported ? new Unlisted("unsupported", "This version of the host does not offer a model list.") : new Unlisted("failed", "The host refused to list its models.");

async function askCodex(running: Running): Promise<Listed> {
  const ask = asker(running);
  let id = 0;
  const call = async (method: string, params: object) => {
    const mine = ++id;
    const { error, result } = await ask({ id: mine, method, params }, (m) => m.id === mine && !m.method);
    // Codex names an unknown method as an unknown variant of its request type.
    if (error) throw refused(error.code === -32601 || /unknown variant/.test(error.message));
    return result;
  };
  await call("initialize", { clientInfo: { name: "cross_agent", version: "1" } });
  running.child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
  const who = await call("account/read", {}).catch((e) => {
    if (e.state === "unsupported" || e.state === "failed") return undefined;
    throw e;
  });
  const signedIn = who?.account ? true : who?.account === null && who.requiresOpenaiAuth === true ? false : undefined;
  const models: Model[] = [];
  const seen = new Set<string>();
  for (let cursor: string | undefined; ; ) {
    const page = await call("model/list", cursor ? { cursor } : {});
    models.push(...rows(page?.data, (r) => {
      const model = isId(r.model) ? r.model : r.id;
      if (!isId(model)) return;
      const efforts = Array.isArray(r.supportedReasoningEfforts) ? r.supportedReasoningEfforts.map((e: any) => e?.reasoningEffort).filter(isId) : undefined;
      return {
        id: model, name: text(r.displayName), efforts,
        ...(isId(r.defaultReasoningEffort) && { defaultEffort: r.defaultReasoningEffort }),
        ...(r.isDefault === true && { catalogDefault: true }),
      };
    }));
    cursor = page.nextCursor || undefined;
    if (!cursor) return { signedIn, models };
    if (seen.has(cursor)) throw unclear();
    seen.add(cursor);
  }
}

// The Agent SDK's first request. The CLI answers it before any prompt, so no model runs.
async function askClaude(running: Running): Promise<Listed> {
  const request_id = "models";
  const { response } = await asker(running)(
    { type: "control_request", request_id, request: { subtype: "initialize" } },
    (m) => m.type === "control_response" && m.response?.request_id === request_id,
  );
  if (response.subtype !== "success") throw refused(response.error_code === "unsupported_request" || /^unsupported control request/i.test(response.error));
  const { models, account } = response.response ?? {};
  if (models === undefined) throw refused(true);
  return {
    signedIn: account?.email || account?.subscriptionType ? true : account?.tokenSource === "none" && account.apiProvider === "firstParty" ? false : undefined,
    models: rows(models, (r) => isId(r.value) ? {
      id: r.value, name: text(r.displayName),
      ...(isId(r.resolvedModel) && r.resolvedModel !== r.value && { resolvesTo: r.resolvedModel }),
      efforts: Array.isArray(r.supportedEffortLevels) ? r.supportedEffortLevels.filter(isId) : r.supportsEffort === false ? [] : undefined,
      ...(r.value === "default" && { catalogDefault: true }),
    } : undefined),
  };
}

// `agy models` prints one id, a tab and a name on each line.
async function askAgy({ child, stopped, exit }: Running): Promise<Listed> {
  child.stdin.end();
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  if (await exit) throw await stopped();
  const models = out.split(/\r?\n/).flatMap((line) => {
    const [, id, name] = /^(\S+)\t(.*)$/.exec(line) ?? [];
    return isId(id) ? [{ id, name: text(name) }] : [];
  });
  if (!models.length) throw unclear();
  return { models };
}

const menu = "This is the host's own menu. It does not show that a model will run, or how much quota is left.";
const hosts: Record<Host, { label: string; source: string; limits: string[]; launch: () => Launch | undefined; ask: (host: Running) => Promise<Listed> }> = {
  codex: {
    label: "Codex",
    source: "codex app-server model/list",
    limits: [menu, "Codex settings can choose another model or effort than the catalog's default."],
    launch: () => codexCommand(["app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "apps"]),
    ask: askCodex,
  },
  "claude-code": {
    label: "Claude Code",
    source: "claude stream-json initialize",
    limits: [
      menu,
      "The list depends on the CLI's version. A full model name it leaves out can still work.",
      "It covers the config folder cross-agent runs with. Another Claude account can differ.",
    ],
    launch: () => {
      const exe = claudeExe();
      return exe ? [exe, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"]] : undefined;
    },
    ask: askClaude,
  },
  agy: {
    label: "Antigravity",
    source: "agy models",
    limits: [menu, "agy does not say which effort levels a model takes, or whether anyone is signed in."],
    launch: () => {
      const exe = agyExe();
      return exe ? [exe, ["models"]] : undefined;
    },
    ask: askAgy,
  },
};

// Asks the installed host itself, without a prompt. Never throws for a host that gives no list.
export async function listModels(host: Host, { timeoutMs = 30_000, launch, profile }: Options = {}): Promise<HostModels> {
  const { source, limits, launch: installed, ask } = hosts[host];
  try {
    const command = launch ?? installed();
    if (!command) throw new Unlisted("not-installed", "The host's command line is not installed.");
    const env = host === "claude-code" ? headlessEnv(profileHome(profile)) : agentEnv();
    const choice = host === "claude-code" ? { profiles: localProfiles().map(p => p.name), profile: profile ?? (process.env.CLAUDE_CONFIG_DIR ? undefined : "default") } : {};
    return { host, source, state: "listed", ...choice, ...(await withHost(command, env, timeoutMs, ask)), limits };
  } catch (e) {
    if (!(e instanceof Unlisted)) throw e;
    return { host, source, state: e.state, detail: e.message };
  }
}

export const modelsUsage = `  cross-agent models [codex|claude-code|agy] [--profile <Claude profile>] [--json]
      Models and effort levels each installed host lists now. Sends no prompt.
      Exits 0 when every installed host gave its list, 1 when one did not or none is installed, 2 for wrong usage.`;

function print(r: HostModels) {
  const { label } = hosts[r.host];
  if (r.state !== "listed") return console.log(`${label} · ${r.state} · ${r.detail}`);
  const signedIn = r.signedIn === undefined ? "sign-in unknown" : r.signedIn ? "signed in" : "not signed in";
  console.log(`${label} · ${r.models.length} listed · ${signedIn} · from ${r.source}`);
  if (r.profiles?.length) console.log(`  Profile: ${r.profile ?? "inherited"} · local folders: ${r.profiles.join(", ")}`);
  for (const m of r.models) {
    const efforts = m.efforts?.map((e) => (e === m.defaultEffort ? e + " (default)" : e)).join(", ");
    console.log("  " + [
      m.id, m.name, m.resolvesTo && "now " + m.resolvesTo, m.catalogDefault && "catalog default",
      efforts === undefined ? "effort not stated" : efforts ? "effort " + efforts : "no effort levels",
    ].filter(Boolean).join(" · "));
  }
  for (const limit of r.limits) console.log("  " + limit);
}

export async function modelsCommand(args: string[], list: typeof listModels = listModels): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(modelsUsage); return 0; }
  const names = args.filter((a) => a !== "--json");
  const json = names.length < args.length;
  const index = names.indexOf("--profile");
  const profile = index < 0 ? undefined : names.splice(index, 2)[1];
  if (args.filter(a => a === "--json").length > 1 || names.length > 1 || (names.length && !Object.hasOwn(hosts, names[0])) ||
      (index >= 0 && (!profile || names[0] !== "claude-code"))) {
    console.error(modelsUsage);
    return 2;
  }
  if (profile) {
    try { profileHome(profile); } catch { console.error("Choose an existing Claude profile, or default."); return 2; }
  }
  const results = await Promise.all((names.length ? names : Object.keys(hosts)).map((host) => list(host as Host, { profile })));
  if (json) console.log(JSON.stringify({ at: new Date().toISOString(), hosts: results }));
  else results.forEach(print);
  const installed = results.filter((r) => r.state !== "not-installed");
  return installed.length && installed.every((r) => r.state === "listed") ? 0 : 1;
}
