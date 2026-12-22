import type { Member } from "./rooms.ts";
import { database, outcomeKeepMs } from "./store.ts";
import { Refused } from "./types.ts";

export const catalogMember = `EXISTS (SELECT 1 FROM json_each(members)
  WHERE value ->> '$.id' = ? AND value ->> '$.host' = ?)`;

export function roomInfo(me: Member, roomId: string) {
  const row = database()
    .prepare(
      `SELECT name, members, number FROM room_catalog
    WHERE room=? AND activity > ? AND ${catalogMember}`,
    )
    .get(roomId, Date.now() - outcomeKeepMs, me.id, me.host);
  if (!row) throw new Refused("No such room for this session in the last seven days.", "room-not-found");
  return {
    roomId,
    members: JSON.parse(String(row.members)) as Member[],
    number: Number(row.number),
    ...(row.name !== null && { name: String(row.name) }),
  };
}
