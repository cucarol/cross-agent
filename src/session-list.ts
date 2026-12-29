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
