import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseClaudeEffort, parseClaudeModel, type ClaudeRunOptions } from "./claude-settings.ts";
import type { Observe } from "./session-list.ts";

const names = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

// Where the Claude desktop app keeps its data. Windows has had three places for it, and an update can leave
// an earlier one behind.
function dataFolders(): string[] {
  if (process.platform === "darwin") return [join(homedir(), "Library", "Application Support", "Claude")];
  if (process.platform !== "win32") return [join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "Claude")];
  const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const packages = join(local, "Packages");
  return [
    ...names(join(local, "Claude-Data")).map((n) => join(local, "Claude-Data", n)),
    ...names(packages).filter((n) => n.startsWith("Claude_")).map((n) => join(packages, n, "LocalCache", "Roaming", "Claude")),
    join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Claude"),
  ];
}

export type DesktopSessions = {
  archived: Map<string, boolean>;
  deletedAt: Map<string, number>;
  settings: Map<string, ClaudeRunOptions | undefined>;
  focusedAt: Map<string, number>;
};

// The Desktop file name is a different id from cliSessionId. When records
// disagree, neither a name nor a transcript date can settle the archive flag.
export function desktopSessions(observe?: Observe): DesktopSessions {
  const seen = new Map<string, Set<boolean>>();
  const deletedAt = new Map<string, number>();
  const settings: DesktopSessions["settings"] = new Map();
  const focusedAt = new Map<string, number>();
  for (const data of dataFolders()) {
    const root = join(data, "claude-code-sessions");
    for (const account of names(root)) {
      for (const org of names(join(root, account))) {
        const dir = join(root, account, org);
        observe?.(dir, /^(local_.*\.json|deleted_.+)$/);
        for (const n of names(dir)) {
          const marker = /^deleted_([a-f0-9-]{36})$/.exec(n);
          if (marker) {
            try {
              const time = readFileSync(join(dir, n), "utf8").trim();
              if (/^\d{13}$/.test(time) && Number(time) <= Date.now()) {
                deletedAt.set(marker[1], Math.max(deletedAt.get(marker[1]) ?? 0, Number(time)));
              }
            } catch { /* Missing or unreadable metadata is inconclusive. */ }
            continue;
          }
          if (!/^local_.+\.json$/.test(n)) continue;
          let r;
          try {
            r = JSON.parse(readFileSync(join(dir, n), "utf8"));
          } catch {
            continue;
          }
          if (typeof r?.cliSessionId !== "string" || typeof r.isArchived !== "boolean") continue;
          settings.set(r.cliSessionId, settings.has(r.cliSessionId) ? undefined : {
            model: parseClaudeModel(r.model),
            effort: parseClaudeEffort(r.effort),
          });
          focusedAt.set(r.cliSessionId, Math.max(focusedAt.get(r.cliSessionId) ?? 0, Number(r.lastFocusedAt) || 0));
          seen.set(r.cliSessionId, (seen.get(r.cliSessionId) ?? new Set()).add(r.isArchived));
        }
      }
    }
  }
  const archived = new Map<string, boolean>();
  for (const [id, values] of seen) {
    deletedAt.delete(id);
    if (values.size === 1) archived.set(id, values.has(true));
  }
  return { archived, deletedAt, settings, focusedAt };
}
