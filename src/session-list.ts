import { watch, type FSWatcher } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { surface } from "./route.ts";
import type { Session } from "./types.ts";

// Hosts enumerate newest first. Asking for history must keep the same current
// sessions in the same order, even when all the newest entries are archived.
export function sessionList(limit: number, includeArchived: boolean, via?: string) {
  const sessions: Session[] = [];
  let current = limit, history = includeArchived ? limit : 0;
  const spaceFor = (archived?: boolean) => (archived ? history : current) > 0;
  return {
    sessions,
    spaceFor,
    get full() { return !current && !history; },
    add(s: Session) {
      if (!spaceFor(s.archived) || (via && surface(s) !== via)) return;
      if (s.archived) history--;
      else current--;
      sessions.push(s);
    },
  };
}

export type Observe = (path: string, matches?: RegExp) => void;
type Source = (observe?: Observe) => Session[] | Promise<Session[]>;

// Each host owns its inputs. Missed file events, process exits and lock releases
// are reconciled once a minute. Only lists use these snapshots, never delivery.
export async function* sessionLists(sources: Source[], signal?: AbortSignal) {
  const hosts = sources.map(read => ({
    read, rows: [] as Session[], dirty: true, checked: 0, watchers: [] as FSWatcher[],
  }));
  try {
    do {
      let changed = false;
      for (const host of hosts) {
        if (signal?.aborted) return;
        if (!host.dirty && Date.now() - host.checked < 60_000) continue;
        host.dirty = false;
        for (const watcher of host.watchers.splice(0)) watcher.close();
        const observe: Observe = (path, matches) => {
          try {
            const watcher = watch(path, (_, file) => {
              if (!matches || !file || matches.test(file)) host.dirty = true;
            });
            watcher.on("error", () => watcher.close());
            host.watchers.push(watcher);
          } catch { /* The host may not be installed. */ }
        };
        host.rows = await host.read(signal ? observe : undefined);
        host.checked = Date.now();
        changed = true;
      }
      if (changed && !signal?.aborted) yield hosts.flatMap(host => host.rows);
      if (!signal) return;
      await wait(1200, undefined, { signal }).catch(() => {});
    } while (!signal.aborted);
  } finally {
    for (const host of hosts) for (const watcher of host.watchers) watcher.close();
  }
}
