import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseClaudeEffort, parseClaudeModel } from "./claude-settings.ts";
import { allHosts, type HostModels, hostLabels, listModels } from "./models.ts";
import { replaceFile, writeJson } from "./store.ts";
import { type Host, Refused } from "./types.ts";

export const defaultsUsage = `  cross-agent defaults [--json]
      The model and effort the person saved for new conversations. A host with none uses its own settings.
  cross-agent defaults <claude-code|codex|agy> [--model <id>] [--effort <level>] [--unlisted]
      Save the choice for one host, replacing the earlier one. The host must list it now.
      --unlisted saves an exact choice the person gave that the host does not list.
  cross-agent defaults <claude-code|codex|agy> --clear
      Forget the choice.`;

export type Choice = { model?: string; effort?: string };

// One file for each host, so two hosts saved at once cannot undo each other.
const root = join(homedir(), ".cross-agent", "defaults");
const fileOf = (host: Host) => join(root, host + ".json");

export function checkChoice(host: Host, { model, effort }: Choice): void {
  if (model !== undefined && !parseClaudeModel(model)) throw new Refused("Supply a model id, not a display name.", "invalid-start");
  if (effort !== undefined && (host === "claude-code" ? !parseClaudeEffort(effort) : !/^[a-z][a-z0-9_-]*$/.test(effort)))
    throw new Refused("Invalid effort. See cross-agent models.", "invalid-start");
}

export function readDefault(host: Host): Choice {
  try {
    const { model, effort } = JSON.parse(readFileSync(fileOf(host), "utf8"));
    checkChoice(host, { model, effort });
    return { model, effort };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Refused(`Cannot read the saved default for ${hostLabels[host]}. Save it again, or run cross-agent defaults ${host} --clear.`, "invalid-defaults");
  }
}

// A model chosen for this start leaves the saved effort out too. That effort was chosen for another model.
export function withDefault(host: Host, asked: Choice): Choice {
  if (asked.model !== undefined) return asked;
  const saved = readDefault(host);
  return { model: saved.model, effort: asked.effort ?? saved.effort };
}

function unconfirmed(r: HostModels, { model, effort }: Choice): string | undefined {
  const label = hostLabels[r.host];
  if (r.state !== "listed") return `${label} gave no model list. ${r.detail}`;
  const rows = r.models.filter((m) => model === undefined || m.id === model || m.resolvesTo === model);
  if (!rows.length) return `${label} does not list the model ${model}.`;
  if (effort !== undefined && !rows.some((m) => m.efforts?.includes(effort))) return `${label} does not list the effort ${effort}${model ? " for " + model : ""}.`;
}

const line = (host: Host, { model, effort }: Choice) =>
  `${hostLabels[host]} · ${model || effort ? `${model ?? "host model"} / ${effort ?? "host effort"}` : "host's own settings"}`;

export async function defaultsCommand(args: string[], list: typeof listModels = listModels): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(defaultsUsage); return 0; }
  const on = { type: "boolean" } as const, str = { type: "string" } as const;
  let host: Host | undefined, choice: Choice, flags: { clear?: boolean; unlisted?: boolean; json?: boolean };
  try {
    const { values: { model, effort, ...rest }, positionals } = parseArgs({ args, allowPositionals: true, options: { model: str, effort: str, clear: on, unlisted: on, json: on } });
    if (positionals.length > 1 || (positionals.length && !Object.hasOwn(hostLabels, positionals[0]))) throw new Error("Choose claude-code, codex or agy.");
    host = positionals[0] as Host | undefined;
    choice = { model, effort };
    flags = rest;
    const chosen = model !== undefined || effort !== undefined;
    if (host ? chosen === !!flags.clear || (flags.unlisted && !chosen) : chosen || flags.clear || flags.unlisted) throw new Error(defaultsUsage);
    if (host) checkChoice(host, choice);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  if (host && flags.clear) rmSync(fileOf(host), { force: true });
  else if (host) {
    const problem = flags.unlisted ? undefined : unconfirmed(await list(host), choice);
    if (problem) {
      console.error(problem + " Nothing was saved.");
      return 1;
    }
    mkdirSync(root, { recursive: true });
    const draft = `${fileOf(host)}.${process.pid}`;
    writeJson(draft, choice);
    replaceFile(draft, fileOf(host));
  }
  const shown = (host ? [host] : allHosts).map((h) => [h, readDefault(h)] as const);
  console.log(flags.json ? JSON.stringify({ defaults: Object.fromEntries(shown) }) : shown.map(([h, c]) => line(h, c)).join("\n"));
  return 0;
}
