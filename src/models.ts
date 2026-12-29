import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { agentEnv } from "./agent-env.ts";
import { agyExe } from "./agy.ts";
import { callerProfile, claudeEnv, claudeExe, localProfiles, profileHome } from "./claude.ts";
import { codexCommand } from "./codex-server.ts";
import { preferences, preferenceText } from "./preferences.ts";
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

export type SignIn = {
  // The Claude profile whose login answered. Without a chosen one, absent when a credential took its place.
  profile?: string;
  // What signed the host in when it was not its own login, such as ANTHROPIC_API_KEY. Never the value.
  credential?: string;
};

export type HostModels = { host: Host; source: string; profiles?: string[] } & SignIn & (
  | {
      state: "listed";
      // Hosts list models to a signed-out person too. Absent when the host does not say.
      signedIn?: boolean;
      models: Model[];
      limits: string[];
    }
  // unsupported: this version of the host has no such list. no-answer: it did not give one this time.
  | { state: Unanswered["state"]; detail: string }
);

type Listed = Pick<Extract<HostModels, { state: "listed" }>, "signedIn" | "credential" | "models">;
type Launch = [command: string, args: string[]];
export type Options = { timeoutMs?: number; launch?: Launch; profile?: string };

// Details never repeat the host's own words, which can hold private paths or an account.
export class Unanswered extends Error {
  state: "not-installed" | "unsupported" | "no-answer" | "failed";
  constructor(state: Unanswered["state"], detail: string) {
    super(detail);
    this.state = state;
  }
}

export const text = (v: unknown) => (typeof v === "string" && v.replace(/[\s\p{Cc}]+/gu, " ").trim()) || undefined;
const isId = (v: unknown): v is string => typeof v === "string" && /^[^\s\p{Cc}]+$/u.test(v);
export const unclear = () => new Unanswered("no-answer", "The answer was not in a form cross-agent understands.");

function rows(v: unknown, read: (row: any) => Model | undefined): Model[] {
  if (!Array.isArray(v)) throw unclear();
  const models = v.map((row) => (row ? read(row) : undefined)).filter((m) => m !== undefined);
  if (v.length && !models.length) throw unclear();
  return models;
}

export type Running = {
  child: ChildProcessWithoutNullStreams;
  // Why the host stopped without an answer.
  stopped: () => Promise<Unanswered>;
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
      ? refused(true)
      : new Unanswered("no-answer", `The host exited without an answer${code === null ? "" : ` (code ${code})`}.`);
  };
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<never>((_, reject) => {
    child.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" ? new Unanswered("not-installed", "The host's command line is not installed.") : new Unanswered("failed", `The host could not be started (${e.code ?? "unknown error"}).`)));
    timer = setTimeout(() => reject(new Unanswered("no-answer", `The host did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs);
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
  unsupported ? new Unanswered("unsupported", "This version of the host cannot answer this.") : new Unanswered("failed", "The host answered with an error.");

// Codex's app-server after its greeting, with what it says about the sign-in.
export async function openCodex(running: Running) {
  const ask = asker(running);
  let id = 0;
  const call = async (method: string, params?: object) => {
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
  // Codex does not say which sign-in it took. This variable comes before its own login.
  const credential = process.env.CODEX_ACCESS_TOKEN ? "CODEX_ACCESS_TOKEN" : undefined;
  return { call, signedIn, credential, accountType: who?.account?.type as unknown };
}

async function askCodex(running: Running): Promise<Listed> {
  const { call, signedIn, credential } = await openCodex(running);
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
    if (!cursor) return { signedIn, credential, models };
    if (seen.has(cursor)) throw unclear();
    seen.add(cursor);
  }
}

// The Agent SDK's control requests. The CLI answers them before any prompt, so no model runs.
export async function openClaude(running: Running) {
  const ask = asker(running);
  const call = async (request: { subtype: string; [option: string]: unknown }) => {
    const request_id = "cross-agent-" + request.subtype;
    const { response } = await ask({ type: "control_request", request_id, request }, (m) => m.type === "control_response" && m.response?.request_id === request_id);
    if (response.subtype !== "success") throw refused(response.error_code === "unsupported_request" || /^unsupported control request/i.test(response.error));
    return response.response ?? {};
  };
  const { models, account } = await call({ subtype: "initialize" });
  const signedIn = account?.email || account?.subscriptionType ? true : account?.tokenSource === "none" && account.apiProvider === "firstParty" ? false : undefined;
  const credential = [account?.tokenSource, account?.apiKeySource, account?.apiProvider].map(text).find((v) => v && !["none", "claude.ai", "firstParty"].includes(v));
  return { call, signedIn, credential, models };
}

async function askClaude(running: Running): Promise<Listed> {
  const { models, signedIn, credential } = await openClaude(running);
  if (models === undefined) throw refused(true);
  return {
    signedIn, credential,
    models: rows(models, (r) => isId(r.value) ? {
      id: r.value, name: text(r.displayName),
      ...(isId(r.resolvedModel) && r.resolvedModel !== r.value && { resolvesTo: r.resolvedModel }),
      efforts: Array.isArray(r.supportedEffortLevels) ? r.supportedEffortLevels.filter(isId) : r.supportsEffort === false ? [] : undefined,
      ...(r.value === "default" && { catalogDefault: true }),
    } : undefined),
  };
}

// A command that prints its answer and exits.
export async function printed({ child, stopped, exit }: Running): Promise<string> {
  child.stdin.end();
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
  if (await exit) throw await stopped();
  return out;
}

// `agy models` prints one id, a tab and a name on each line.
async function askAgy(running: Running): Promise<Listed> {
  const models = (await printed(running)).split(/\r?\n/).flatMap((line) => {
    const [, id, name] = /^(\S+)\t(.*)$/.exec(line) ?? [];
    return isId(id) ? [{ id, name: text(name) }] : [];
  });
  if (!models.length) throw unclear();
  return { models };
}

const menu = "This is the host's own menu. It does not show that a model will run, or how much quota is left.";
export const hostLabels: Record<Host, string> = { codex: "Codex", "claude-code": "Claude Code", agy: "Antigravity" };
export const allHosts = Object.keys(hostLabels) as Host[];

// What keeps a login, settings and plugins of its own: a host, and for Claude Code each profile.
export type Seat = { host: Host; profile?: string };
export const seatName = ({ host, profile }: Seat) => hostLabels[host] + (profile ? ` (${profile})` : "");
// A profile with no sessions yet is not among the local ones.
export const allSeats = () => allHosts.flatMap((host): Seat[] => host !== "claude-code" ? [{ host }]
  : [...new Set(["default", ...localProfiles().map((p) => p.name)])].map((profile) => ({ host, profile })));

// A named Claude profile answers with its own login. Without one the host signs in as it would for the caller.
export const seatEnv = ({ host, profile }: Seat) => host === "claude-code" ? claudeEnv(profileHome(profile), profile !== undefined) : agentEnv(host);

export function signInNote({ credential, profile, profiles }: SignIn & { profiles?: string[] }): string | undefined {
  if (credential) return `signed in by ${credential}, not its own login${profiles && !profile ? ". Use --profile default to ask with that login" : ""}`;
}

export function hostCommand(host: Host, args: string[]): Launch | undefined {
  if (host === "codex") return codexCommand(args);
  const exe = host === "agy" ? agyExe() : claudeExe();
  return exe ? [exe, args] : undefined;
}

// How each host's command line is started for questions. agy takes the question as its command.
const launchFor = (host: Host, agyArgs: string[]) => hostCommand(host, {
  codex: ["app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "apps"],
  "claude-code": ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"],
  agy: agyArgs,
}[host]);

// Asks the installed host itself, without a prompt. Throws Unanswered when it gives no answer.
export async function askHost<T extends object & { credential?: string }>(host: Host, agyArgs: string[], ask: (host: Running) => Promise<T>, { timeoutMs = 30_000, launch, profile }: Options) {
  const command = launch ?? launchFor(host, agyArgs);
  if (!command) throw new Unanswered("not-installed", "The host's command line is not installed.");
  const answer = await withHost(command, seatEnv({ host, profile }), timeoutMs, ask);
  if (host !== "claude-code") return answer;
  return { ...answer, profiles: localProfiles().map(p => p.name), profile: profile ?? (answer.credential ? undefined : callerProfile()) };
}

const hosts: Record<Host, { source: string; limits: string[]; ask: (host: Running) => Promise<Listed> }> = {
  codex: {
    source: "codex app-server model/list",
    limits: [menu, "Codex settings can choose another model or effort than the catalog's default."],
    ask: askCodex,
  },
  "claude-code": {
    source: "claude stream-json initialize",
    limits: [
      menu,
      "The list depends on the CLI's version. A full model name it leaves out can still work.",
      "It covers the config folder cross-agent runs with. Another Claude account can differ.",
    ],
    ask: askClaude,
  },
  agy: {
    source: "agy models",
    limits: [menu, "agy does not say which effort levels a model takes, or whether anyone is signed in."],
    ask: askAgy,
  },
};

// Never throws for a host that gives no list.
export async function listModels(host: Host, options: Options = {}): Promise<HostModels> {
  const { source, limits, ask } = hosts[host];
  try {
    return { host, source, state: "listed", ...(await askHost(host, ["models"], ask, options)), limits };
  } catch (e) {
    if (!(e instanceof Unanswered)) throw e;
    return { host, source, state: e.state, detail: e.message };
  }
}

export const modelsUsage = `  cross-agent models [codex|claude-code|agy] [--profile <Claude profile>] [--json]
      Models and effort levels each installed host lists now. Sends no prompt.
      Exits 0 when every installed host gave its list, 1 when one did not or none is installed, 2 for wrong usage.`;

function print(r: HostModels & ReturnType<typeof preferences>) {
  const label = hostLabels[r.host];
  if (r.preference) console.log(label + " · " + preferenceText(r.preference, r.preferenceState));
  if (r.state !== "listed") return console.log(`${label} · ${r.state} · ${r.detail}`);
  const signedIn = r.signedIn === undefined ? "sign-in unknown" : r.signedIn ? "signed in" : "not signed in";
  console.log(`${label} · ${r.models.length} listed · ${signedIn} · from ${r.source}`);
  const note = signInNote(r);
  if (note) console.log("  " + note);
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

export const hostOptions = { profile: { type: "string" }, json: { type: "boolean" } } as const;

export function selectedHosts(names: string[], profile?: string): Host[] {
  if (names.length > 1 || (names.length && !Object.hasOwn(hosts, names[0])) ||
      (profile !== undefined && (!profile || names[0] !== "claude-code"))) throw new Error("Invalid host or profile.");
  if (profile) profileHome(profile);
  return names.length ? names as Host[] : allHosts;
}

export function readHostArgs(args: string[], usage: string) {
  if (args.length === 1 && args[0] === "--help") { console.log(usage); return 0; }
  try {
    const { positionals, values: { profile, json }, tokens } = parseArgs({ args, options: hostOptions, allowPositionals: true, tokens: true });
    const names = tokens.filter(t => t.kind === "option").map(t => t.name);
    if (new Set(names).size === names.length) return { asked: selectedHosts(positionals, profile), profile, json };
  } catch {}
  console.error(usage);
  return 2;
}

export async function modelsCommand(args: string[], list: typeof listModels = listModels): Promise<number> {
  const read = readHostArgs(args, modelsUsage);
  if (typeof read === "number") return read;
  const { asked, profile, json } = read;
  const results = await Promise.all(asked.map(async (host) => {
    const menu = await list(host, { profile });
    return { ...menu, ...preferences({ host, profile: profile ?? menu.profile }, menu) };
  }));
  if (json) console.log(JSON.stringify({ at: new Date().toISOString(), hosts: results }));
  else results.forEach(print);
  const installed = results.filter((r) => r.state !== "not-installed");
  return installed.length && installed.every((r) => r.state === "listed") ? 0 : 1;
}
