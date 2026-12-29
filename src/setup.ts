import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { agentEnv } from "./agent-env.ts";
import { agyAppRunning } from "./agy.ts";
import { claudeEnv, profileHome } from "./claude.ts";
import { allSeats, askHost, hostCommand, type HostModels, listModels, printed, hostOptions, selectedHosts, type Seat, seatName, text, unclear, Unanswered } from "./models.ts";
import { preferences, preferenceState, preferenceText, setPreference } from "./preferences.ts";
import type { Host } from "./types.ts";

export const setupUsage = `  cross-agent setup [codex|claude-code|agy] [--profile <Claude profile>] [--json]
      Plugin installation, current model menu and preferences by host and Claude profile.
  cross-agent setup <host> [--profile <Claude profile>] --prefer <model> [--effort <level>] [--json]
  cross-agent setup <host> [--profile <Claude profile>] --clear-preference [--json]
      Save or clear a suggestion for new tasks. Nothing is passed to a session.
  cross-agent setup <host> [--profile <Claude profile>] --install [--from <published|folder>] [--json]
      Run those commands for one host, once the person agreed. claude-code needs --profile.`;

const plugin = "cross-agent";
// What each source calls its marketplace. The folder's name is in this repository's own manifests.
const markets = { published: "cucai", folder: plugin };
const publishedAt = { market: "cucarol/cucai", repository: "https://github.com/cucarol/cross-agent" };

// "published", or the folder a copy was installed from.
type Source = string;
type Install = {
  id: string;
  version?: string;
  // Absent for a copy of one project. Claude Code only says so from inside that project.
  enabled?: boolean;
  scope?: string;
  project?: string;
  // Absent when the host does not say, or when the copy came from another marketplace.
  source?: Source;
};
type Next =
  | { action: "install" | "update"; from?: Source; commands: string[][] }
  | { action: "none" | "choose-source"; detail: string };
type Row = Seat & ({ state: "read"; installs: Install[] } | { state: Unanswered["state"]; detail: string });

const afterwards: Record<Host, string> = {
  codex: "New Codex conversations load it. Only the person can trust its two hooks, in Settings > Hooks or with /hooks in the CLI.",
  "claude-code": "New Claude Code sessions load it. An open session keeps its copy until it restarts.",
  agy: "Start the Antigravity app again.",
};

function folderVersion(folder: string): string | undefined {
  try {
    const { name, version } = JSON.parse(readFileSync(join(folder, ".claude-plugin", "plugin.json"), "utf8"));
    return name === plugin ? text(version) : undefined;
  } catch { return; }
}

function sourceOf(id: string, folder: unknown): Source | undefined {
  if (id === `${plugin}@${markets.published}`) return folder === undefined ? "published" : undefined;
  if (id !== `${plugin}@${markets.folder}` || typeof folder !== "string") return;
  const path = folder.replace(/^\\\\\?\\/, "");
  try { return realpathSync.native(path); } catch { return path; }
}

const isFolder = (source: Source | undefined): source is string => source !== undefined && source !== "published";
const outdated = (source: Source | undefined, { version }: Install) => isFolder(source) && folderVersion(source) !== version;

const readers: Record<Host, { questions: string[][]; read: (entry: any) => Install | undefined }> = {
  codex: {
    // Without --marketplace Codex asks its remote ones too, which can take minutes.
    questions: Object.values(markets).map((m) => ["plugin", "list", "--marketplace", m, "--json"]),
    read: (p) => p.name !== plugin ? undefined : {
      id: p.pluginId, version: text(p.version), enabled: p.enabled !== false,
      source: sourceOf(p.pluginId, p.marketplaceSource?.sourceType === "local" ? p.marketplaceSource.source : undefined),
    },
  },
  "claude-code": {
    questions: [["plugin", "list", "--json"]],
    read: (p) => !p.id?.startsWith(plugin + "@") ? undefined : {
      id: p.id, version: text(p.version), scope: text(p.scope), project: text(p.projectPath),
      enabled: /^(project|local)$/.test(p.scope) ? undefined : p.enabled !== false,
      source: sourceOf(p.id, p.readFromFolder),
    },
  },
  agy: {
    questions: [["plugin", "list", "--json"]],
    read: (p) => p.name !== plugin ? undefined : { id: plugin, version: text(p.version), enabled: p.enabled !== false },
  },
};

async function readRow(seat: Seat, command: typeof hostCommand): Promise<Row> {
  const { questions, read } = readers[seat.host];
  try {
    const answers = await Promise.all(questions.map((q) => askHost(seat.host, [], async (running) => {
      const out = await printed(running);
      try {
        const answer = JSON.parse(out);
        return { installs: (answer.installed ?? answer).map(read).filter(Boolean) as Install[] };
      } catch { throw unclear(); }
    }, { profile: seat.profile, launch: command(seat.host, q) })));
    return { ...seat, state: "read", installs: answers.flatMap((a) => a.installs) };
  } catch (e) {
    if (!(e instanceof Unanswered)) throw e;
    return { ...seat, state: e.state, detail: e.message };
  }
}

// The copy setup installs and updates. Claude Code can also have copies for one project, or ones an organization manages.
const userWide = (host: Host, installs: Install[]) => installs.filter((i) => host !== "claude-code" || i.scope === "user");

function updateCommands(host: Host, { id, source }: Install): string[][] {
  const market = id.split("@")[1];
  if (host === "claude-code") return [["plugin", "marketplace", "update", market], ["plugin", "update", id, "--scope", "user"]];
  return [...(isFolder(source) ? [] : [["plugin", "marketplace", "upgrade", market]]), ["plugin", "add", id]];
}

function installCommands(host: Host, from: Source): string[][] {
  const kind = isFolder(from) ? "folder" : "published";
  if (host === "agy") return [["plugin", "install", kind === "folder" ? from : publishedAt.repository]];
  const id = `${plugin}@${markets[kind]}`;
  const add = ["plugin", "marketplace", "add", kind === "folder" ? from : publishedAt.market];
  if (host === "claude-code") return [add, ["plugin", "install", id, "--scope", "user"]];
  // Codex keeps the snapshot of a marketplace it already has.
  return [add, ...(kind === "folder" ? [] : [["plugin", "marketplace", "upgrade", markets.published]]), ["plugin", "add", id]];
}

const sourcesOf = (installs: Install[]) => [...new Set(installs.flatMap((i) => i.source ?? []))];

// The source for a host that has none. A published copy beside a local one would load cross-agent twice or
// replace a development install, so the person chooses when the other copies differ or do not say.
function commonSource(rows: Row[]): Source | undefined {
  const sources = sourcesOf(rows.flatMap((r) => r.state === "read" ? r.installs : []));
  if (sources.length) return sources.length === 1 ? sources[0] : undefined;
  return rows.some((r) => r.state === "read" ? r.installs.length : r.state !== "not-installed") ? undefined : "published";
}

function nextFor({ host, installs }: Row & { state: "read" }, from: Source | undefined, chosen: boolean): Next {
  const copies = userWide(host, installs);
  const enabled = copies.filter((i) => i.enabled);
  if (copies.length && !enabled.length) return { action: "none", detail: "The plugin is turned off in this host. It stays off until the person turns it on there." };
  if (enabled.length && host !== "agy") {
    const known = enabled.filter((i) => i.source);
    const due = known.filter((i) => !isFolder(i.source) || outdated(i.source, i));
    if (due.length) return { action: "update", from: due[0].source, commands: due.flatMap((i) => updateCommands(host, i)) };
    return { action: "none", detail: known.length ? "Matches the folder it was installed from." : "It came from a marketplace that setup does not know. Update it the way it was installed." };
  }
  if (enabled.length && isFolder(from) && !outdated(from, enabled[0])) return { action: "none", detail: `Matches ${from}.` };
  if (enabled.length && !chosen) return { action: "choose-source", detail: "Antigravity does not say where its copy came from." + (from ? ` The other hosts use ${from}.` : "") };
  if (!from) return { action: "choose-source", detail: "The copies on this computer do not settle which source to use." };
  return { action: enabled.length ? "update" : "install", from, commands: installCommands(host, from) };
}

const programs: Record<Host, string> = { codex: "codex", "claude-code": "claude", agy: "agy" };
const quoted = (a: string) => /\s/.test(a) ? `"${a}"` : a;
const shown = ({ host, profile }: Seat, args: string[]) =>
  [...(profile && profile !== "default" ? ["CLAUDE_CONFIG_DIR=" + quoted(profileHome(profile))] : []), programs[host], ...args.map(quoted)].join(" ");

// The host's own words go to stderr. The person needs them when an install fails.
function runCommands(seat: Seat, commands: string[][], command: typeof hostCommand): string | undefined {
  const { host, profile } = seat;
  const env = host === "claude-code" ? claudeEnv(profileHome(profile), true) : agentEnv(host, false);
  for (const args of commands) {
    const [file, all] = command(host, args)!;
    const r = spawnSync(file, all, { cwd: homedir(), env, windowsHide: true, timeout: 300_000, stdio: ["ignore", 2, 2] });
    if (r.status !== 0) return `"${shown(seat, args)}" did not finish. Later commands were not run.`;
  }
}

function print(row: Row, next?: Next, menu?: HostModels, saved?: ReturnType<typeof preferences>) {
  if (row.state !== "read") console.log(`${seatName(row)} · ${row.state} · ${row.detail}`);
  else {
    const scope = userWide(row.host, row.installs).length ? "installed" : row.installs.length ? "not installed for every project" : "missing";
    console.log(`${seatName(row)} · ${scope}`);
    for (const i of row.installs)
      console.log("  " + [i.id, i.version ?? "version not stated", i.source ?? "source not stated", i.scope, i.project, i.enabled === false && "turned off"].filter(Boolean).join(" · "));
  }
  if (saved?.preference) console.log("  " + preferenceText(saved.preference, saved.preferenceState));
  if (menu?.state === "listed") console.log(`  ${menu.models.length} models · ` + menu.models.map(m => m.id).join(", "));
  else if (menu && menu.state !== "not-installed") console.log("  Models unavailable: " + menu.detail);
  if (!next) return;
  if ("detail" in next) return console.log("  " + next.detail);
  console.log(`  To ${next.action}${next.from ? ` from ${next.from}` : ""}:`);
  for (const c of next.commands) console.log("    " + shown(row, c));
}

function parseSetup(args: string[]) {
  const str = { type: "string" } as const, flag = { type: "boolean" } as const;
  const { positionals, values, tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    ...hostOptions, install: flag, from: str, prefer: str, effort: str, "clear-preference": flag,
  } });
  const keys = tokens.filter(t => t.kind === "option").map(t => t.name);
  if (new Set(keys).size !== keys.length) throw new Error(setupUsage);
  return { asked: selectedHosts(positionals, values.profile), ...values };
}

export async function setupCommand(args: string[], command = hostCommand, models = listModels): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(setupUsage); return 0; }
  let parsed;
  try { parsed = parseSetup(args); } catch { console.error(setupUsage); return 2; }
  const { install, prefer, effort, "clear-preference": clear, json, asked, profile } = parsed;
  let { from } = parsed;
  const choosing = clear || prefer !== undefined;
  if ((from !== undefined && (!from || !install)) || (install && choosing) || (clear && prefer !== undefined) ||
      (effort !== undefined && (!prefer || !effort)) || (prefer !== undefined && !prefer) ||
      ((install || choosing) && (asked.length !== 1 || (asked[0] === "claude-code" && !profile)))) {
    console.error(setupUsage);
    return 2;
  }
  if (choosing) {
    const seat = { host: asked[0], profile };
    const preference = prefer ? { model: prefer, effort } : undefined;
    if (preference) {
      const menu = await models(seat.host, { profile });
      if (preferenceState(preference, menu) !== "listed") {
        console.error(`${seatName(seat)} could not confirm this model and effort. Nothing was saved.`);
        return 1;
      }
    }
    setPreference(seat, preference);
    console.log(json ? JSON.stringify({ ...seat, preference: preference ?? null }) :
      seatName(seat) + " · " + (preference ? preferenceText(preference) : "preference cleared"));
    return 0;
  }
  if (isFolder(from)) {
    if (!folderVersion(from)) { console.error("--from needs published or a folder that holds the cross-agent plugin."); return 2; }
    from = realpathSync.native(from);
  }

  const seats = allSeats();
  const wanted = (s: Seat) => asked.includes(s.host) && (!profile || s.profile === profile);
  const readAll = (some: Seat[]) => Promise.all(some.map((seat) => readRow(seat, command)));
  const rows = await readAll(seats.filter(wanted));
  // Only a host without a known source needs to know what the others use.
  const settled = from || rows.every((r) => r.state !== "read" || userWide(r.host, r.installs).some((i) => i.source));
  const source = from ?? (settled ? undefined : commonSource([...rows, ...await readAll(seats.filter((s) => !wanted(s)))]));
  const planned = rows.map((row) => ({ row, next: row.state === "read" ? nextFor(row, source, from !== undefined) : undefined }));

  if (!install) {
    const inventory = await Promise.all(planned.map(async ({ row, next }) => {
      const menu = row.state === "not-installed" ? undefined : await models(row.host, { profile: row.profile });
      return { row, next, menu, saved: preferences(row, menu) };
    }));
    if (json) console.log(JSON.stringify({ hosts: inventory.map(({ row, next, menu, saved }) =>
      ({ ...row, menu, ...saved, next: next && "commands" in next ? { ...next, commands: next.commands.map((c) => shown(row, c)) } : next })) }));
    else for (const { row, next, menu, saved } of inventory) print(row, next, menu, saved);
    return rows.every((r) => r.state === "read" || r.state === "not-installed") ? 0 : 1;
  }

  const [{ row, next }] = planned;
  const finish = (state: "done" | "unchanged" | "failed", detail: string, now: Row = row) => {
    if (json) console.log(JSON.stringify({ ...now, result: state, detail }));
    else { print(now); console.log(`${state} · ${detail}`); }
    return state === "failed" ? 1 : 0;
  };
  if (row.state !== "read" || !next) return finish("failed", "The host did not say what is installed. Nothing was changed.");
  const own = sourcesOf(userWide(row.host, row.installs));
  if (from && own.length && !own.includes(from)) return finish("failed", `This host installs from ${own.join(", ")}. Setup does not switch sources. Nothing was changed.`);
  if ("detail" in next) return next.action === "none" ? finish("unchanged", next.detail) : finish("failed", next.detail + " Nothing was changed.");
  if (row.host === "agy" && await agyAppRunning()) return finish("failed", "Quit the Antigravity app first, in the notification area too. Nothing was changed.");
  const problem = runCommands(row, next.commands, command);
  const now = await readRow(row, command);
  if (problem) return finish("failed", problem, now);
  const kept = now.state === "read" ? userWide(now.host, now.installs).filter((i) => i.enabled) : [];
  if (!kept.length || kept.some((i) => outdated(i.source ?? next.from, i))) return finish("failed", "The commands ran, but the host does not show the expected version.", now);
  const versions = (r: Row) => JSON.stringify(r.state === "read" && r.installs.map((i) => i.version));
  if (next.action === "update" && versions(now) === versions(row)) return finish("unchanged", "The host found nothing newer.", now);
  return finish("done", afterwards[row.host], now);
}
