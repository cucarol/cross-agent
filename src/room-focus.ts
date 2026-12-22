import { randomUUID } from "node:crypto";
import { catalogMember } from "./room-names.ts";
import type { Delivery, Member } from "./rooms.ts";
import { change, database, outcomeKeepMs } from "./store.ts";
import { Refused } from "./types.ts";

// The room a person explicitly chose for one session. `expires` comes from the room activity when the
// row is written: the choice ends no later than the room, and rounds by others cannot revive it.
export type Focus = { roomId: string; paused: boolean };

const focus = (row?: Record<string, unknown>): Focus | undefined =>
  row && { roomId: String(row.room), paused: row.paused === 1 };

export function currentRoom(me: Member): Focus | undefined {
  return focus(database().prepare("SELECT room, paused FROM room_focus WHERE host=? AND session=? AND expires > ?")
    .get(me.host, me.id, Date.now()));
}

// Start, switch and resume. One statement, so it is atomic alone and can also join a caller's change().
export function followRoom(me: Member, roomId: string): Focus {
  const chosen = focus(database().prepare(`
    INSERT INTO room_focus (host, session, room, paused, expires)
    SELECT ?, ?, room, 0, activity + ? FROM room_catalog
      WHERE room = ? AND activity > ? AND ${catalogMember}
    ON CONFLICT(host, session) DO UPDATE SET room=excluded.room, paused=0, expires=excluded.expires
    RETURNING room, paused`)
    .get(me.host, me.id, outcomeKeepMs, roomId, Date.now() - outcomeKeepMs, me.id, me.host));
  if (!chosen) throw new Refused("No such room for this session in the last seven days.", "room-not-found");
  return chosen;
}

export function enterRoom(me: Member, name: string, selectors: string[], find: Delivery["resolve"]): Focus {
  const display = name.normalize("NFC").trim();
  if (display === "leave") throw new Refused("Choose a different room name.", "room-usage");
  if (!display || !name.isWellFormed() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name))
    throw new Refused("Choose a room name with displayable text on one line.", "room-usage");
  const ids = [...new Set(selectors.filter((id) => id !== me.id))];
  const named = () => database().prepare(`SELECT room, members FROM room_catalog
    WHERE name=? AND activity > ? AND ${catalogMember}`)
    .get(display, Date.now() - outcomeKeepMs, me.id, me.host);
  const peers = named() ? [] : ids.map((id) => {
    const peer = id.trim() ? find(id) : undefined;
    if (peer?.id !== id || !["claude-code", "codex", "agy"].includes(peer.host))
      throw new Refused("Provide the full IDs of Claude Code, Codex or Antigravity sessions.", "room-usage");
    return { id, host: peer.host };
  });
  return change((db) => {
    const existing = named();
    if (existing) {
      const stored = (JSON.parse(String(existing.members)) as Member[]).filter((m) => m.id !== me.id);
      if (selectors.length && (ids.length !== stored.length || stored.some((m) => !ids.includes(m.id))))
        throw new Refused("This room already has a different set of members. Nothing changed.", "room-roster-mismatch");
      return followRoom(me, String(existing.room));
    }
    if (!peers.length) throw new Refused("No such named room for this session. To create one, provide the members' full session IDs.", "room-not-found");
    const members = JSON.stringify([{ id: me.id, host: me.host }, ...peers]);
    const overlapping = db.prepare(`SELECT 1 FROM room_catalog c WHERE c.name=? AND c.activity > ? AND EXISTS (
      SELECT 1 FROM json_each(c.members) old JOIN json_each(?) next
      ON old.value ->> '$.id' = next.value ->> '$.id' AND old.value ->> '$.host' = next.value ->> '$.host')`)
      .get(display, Date.now() - outcomeKeepMs, members);
    if (overlapping) throw new Refused("Cannot use this name with those members. Choose another name.", "room-name-conflict");
    const roomId = randomUUID();
    db.prepare("INSERT INTO room_names (room,name,members,created) VALUES (?,?,?,?)").run(roomId, display, members, Date.now());
    return followRoom(me, roomId);
  });
}

export function pauseRoom(me: Member): Focus | undefined {
  const pause = () => {
    database().prepare("UPDATE mesh_windows SET active=0 WHERE host=? AND session=?").run(me.host, me.id);
    return focus(database().prepare("UPDATE room_focus SET paused=1 WHERE host=? AND session=? AND expires > ? RETURNING room, paused")
      .get(me.host, me.id, Date.now()));
  };
  return database().isTransaction ? pause() : change(pause);
}

// Call inside the change() that inserts the round. The check and the round then commit together,
// and the choice lasts as long as that round.
export function requireFollowing(me: Member, roomId: string): void {
  const db = database();
  if (!db.isTransaction) throw new Error("requireFollowing must run in the transaction that inserts the round.");
  const now = Date.now();
  const { changes } = db.prepare("UPDATE room_focus SET expires=? WHERE host=? AND session=? AND room=? AND paused=0 AND expires > ?")
    .run(now + outcomeKeepMs, me.host, me.id, roomId, now);
  if (!changes) throw new Refused("This session is not following that room now. Nothing was sent.", "room-not-followed");
}
