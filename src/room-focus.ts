import type { Member } from "./rooms.ts";
import { database, outcomeKeepMs } from "./store.ts";
import { Refused } from "./types.ts";

// The room a person explicitly chose for one session. Only the functions here write it, so reading
// a room or answering a question in it never does. `expires` comes from a round that exists when the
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
    SELECT ?, ?, room, 0, created + ? FROM room_rounds
      WHERE room = ? AND created > ? AND EXISTS (SELECT 1 FROM json_each(data, '$.members')
        WHERE value ->> '$.host' = ? AND value ->> '$.id' = ?)
      ORDER BY number DESC LIMIT 1
    ON CONFLICT(host, session) DO UPDATE SET room=excluded.room, paused=0, expires=excluded.expires
    RETURNING room, paused`)
    .get(me.host, me.id, outcomeKeepMs, roomId, Date.now() - outcomeKeepMs, me.host, me.id));
  if (!chosen) throw new Refused("No such room for this session in the last seven days.", "room-not-found");
  return chosen;
}

export function pauseRoom(me: Member): Focus | undefined {
  return focus(database().prepare("UPDATE room_focus SET paused=1 WHERE host=? AND session=? AND expires > ? RETURNING room, paused")
    .get(me.host, me.id, Date.now()));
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
