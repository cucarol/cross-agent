import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HostModels, Seat } from "./models.ts";
import { replaceFile, writeJson } from "./store.ts";

export type Preference = { model: string; effort?: string };

const root = join(homedir(), ".cross-agent", "preferences");
const file = ({ host, profile }: Seat) => join(root, [host, profile, "json"].filter(Boolean).join("."));

function preferenceFor(seat: Seat): Preference | undefined {
  if (seat.host === "claude-code" && !seat.profile) return;
  try {
    const { model, effort } = JSON.parse(readFileSync(file(seat), "utf8"));
    if (typeof model === "string" && (effort === undefined || typeof effort === "string")) return { model, effort };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
  }
  throw new Error(`Cannot read the preference in ${file(seat)}. Use setup to replace or clear it.`);
}

export function setPreference(seat: Seat, preference?: Preference) {
  const target = file(seat);
  if (!preference) return rmSync(target, { force: true });
  mkdirSync(root, { recursive: true });
  const draft = target + "." + process.pid;
  writeJson(draft, preference);
  replaceFile(draft, target);
}

export function preferenceState(choice: Preference, menu?: HostModels) {
  if (menu?.state !== "listed") return "unknown";
  return menu.models.some(m => (m.id === choice.model || m.resolvesTo === choice.model) &&
    (!choice.effort || m.efforts?.includes(choice.effort))) ? "listed" : "unlisted";
}

export function preferences(seat: Seat, menu?: HostModels) {
  const preference = preferenceFor(seat);
  return { preference, preferenceState: preference && preferenceState(preference, menu) } as const;
}

export function preferenceText(choice: Preference, state: ReturnType<typeof preferenceState> = "listed") {
  const detail = { listed: "", unlisted: " (no longer listed)", unknown: " (menu unavailable)" };
  return "Preferred for new work · " + [choice.model, choice.effort].filter(Boolean).join(" / ") + detail[state];
}
