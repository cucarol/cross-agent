import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { callerProfile, profileHome } from "./claude.ts";
import { parseClaudeEffort, parseClaudeModel } from "./claude-settings.ts";
import { allSeats, type HostModels, hostLabels, listModels, type Seat, seatName } from "./models.ts";
import { replaceFile, writeJson } from "./store.ts";
import { type Host, Refused } from "./types.ts";

export const defaultsUsage = `  cross-agent defaults [--json]
      The model and effort the person saved for new conversations. A host with none uses its own settings.
  cross-agent defaults <codex|agy|claude-code --profile <Claude profile>> [--model <id>] [--effort <level>] [--unlisted]
      Save the choice for one host or Claude profile, replacing the earlier one. It must list the choice now.
      --unlisted saves an exact choice the person gave that is not listed.
  cross-agent defaults <codex|agy|claude-code --profile <Claude profile>> --clear
      Forget the choice.`;

export type Choice = { model?: string; effort?: string };

// One file for each, so two saved at once cannot undo each other.
const root = join(homedir(), ".cross-agent", "defaults");
const fileOf = ({ host, profile }: Seat) => join(root, host + (profile ? "." + profile : "") + ".json");

export function checkChoice(host: Host, { model, effort }: Choice): void {
  if (model !== undefined && !parseClaudeModel(model)) throw new Refused("Supply a model id, not a display name.", "invalid-start");
  if (effort !== undefined && (host === "claude-code" ? !parseClaudeEffort(effort) : !/^[a-z][a-z0-9_-]*$/.test(effort)))
    throw new Refused("Invalid effort. See cross-agent models.", "invalid-start");
}

export function readDefault(seat: Seat): Choice {
  try {
    const { model, effort } = JSON.parse(readFileSync(fileOf(seat), "utf8"));
    checkChoice(seat.host, { model, effort });
    return { model, effort };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Refused(`Cannot read the saved default for ${seatName(seat)}. Save it again, or run cross-agent defaults ${seat.host}${seat.profile ? " --profile " + seat.profile : ""} --clear.`, "invalid-defaults");
  }
}

// A model chosen for this start leaves the saved effort out too. That effort was chosen for another model.
// A Claude run that no profile's login signs in has no saved choice, because each was made for one profile.
export function withDefault({ host, profile }: Seat, asked: Choice): Choice {
  const claude = host === "claude-code";
  if (claude) profile ??= callerProfile();
  if (asked.model !== undefined || (claude && !profile)) return asked;
  const saved = readDefault({ host, profile });
  return { model: saved.model, effort: asked.effort ?? saved.effort };
}

function unconfirmed(r: HostModels, label: string, { model, effort }: Choice): string | undefined {
  if (r.state !== "listed") return `${label} gave no model list. ${r.detail}`;
  const rows = r.models.filter((m) => model === undefined || m.id === model || m.resolvesTo === model);
  if (!rows.length) return `${label} does not list the model ${model}.`;
  if (effort !== undefined && !rows.some((m) => m.efforts?.includes(effort))) return `${label} does not list the effort ${effort}${model ? " for " + model : ""}.`;
}

const line = ({ model, effort, ...seat }: Seat & Choice) =>
  `${seatName(seat)} · ${model || effort ? `${model ?? "host model"} / ${effort ?? "host effort"}` : "host's own settings"}`;

export async function defaultsCommand(args: string[], list: typeof listModels = listModels): Promise<number> {
  if (args.length === 1 && args[0] === "--help") { console.log(defaultsUsage); return 0; }
  const on = { type: "boolean" } as const, str = { type: "string" } as const;
  let seat: Seat | undefined, choice: Choice, flags: { clear?: boolean; unlisted?: boolean; json?: boolean };
  try {
    const { values: { model, effort, profile, ...rest }, positionals } = parseArgs({ args, allowPositionals: true, options: { model: str, effort: str, profile: str, clear: on, unlisted: on, json: on } });
    if (positionals.length > 1 || (positionals.length && !Object.hasOwn(hostLabels, positionals[0]))) throw new Error("Choose claude-code, codex or agy.");
    const host = positionals[0] as Host | undefined;
    if ((host === "claude-code") !== (profile !== undefined)) throw new Error("Name the Claude profile with --profile. Each has its own choice, and other hosts have no profiles.");
    if (profile !== undefined) profileHome(profile);
    seat = host && { host, profile };
    choice = { model, effort };
    flags = rest;
    const chosen = model !== undefined || effort !== undefined;
    if (host ? chosen === !!flags.clear || (flags.unlisted && !chosen) : chosen || flags.clear || flags.unlisted) throw new Error(defaultsUsage);
    if (host) checkChoice(host, choice);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  if (seat && flags.clear) rmSync(fileOf(seat), { force: true });
  else if (seat) {
    const problem = flags.unlisted ? undefined : unconfirmed(await list(seat.host, { profile: seat.profile }), seatName(seat), choice);
    if (problem) {
      console.error(problem + " Nothing was saved.");
      return 1;
    }
    mkdirSync(root, { recursive: true });
    const draft = `${fileOf(seat)}.${process.pid}`;
    writeJson(draft, choice);
    replaceFile(draft, fileOf(seat));
  }
  const shown = (seat ? [seat] : allSeats()).map((s) => ({ ...s, ...readDefault(s) }));
  console.log(flags.json ? JSON.stringify({ defaults: shown }) : shown.map(line).join("\n"));
  return 0;
}
