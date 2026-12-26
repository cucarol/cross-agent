import type { Member } from "./rooms.ts";
import { roomInfo } from "./room-names.ts";
import { currentRoom } from "./room-focus.ts";
import { change, database } from "./store.ts";
import { Refused } from "./types.ts";

type Group = ReturnType<typeof roomInfo>;
type Edit = { on?: string[]; off?: string[]; only?: string[]; all?: boolean; none?: boolean };

function saved(me: Member, room: string) {
  return database()
    .prepare("SELECT revision, closed FROM room_channels WHERE host=? AND session=? AND room=?")
    .get(me.host, me.id, room);
}

// A channel is outbound and belongs to one session in one group. Never change the roster.
export function channels(me: Member, group: Group) {
  if (!group.name) throw new Refused("Choose a named Mesh group.", "room-unnamed");
  const previous = saved(me, group.roomId);
  const closed = new Set<string>(previous ? JSON.parse(String(previous.closed)) : []);
  const peers = group.members.filter((m) => m.id !== me.id);
  const channels = peers.map(({ id, host }) => ({ id, host, enabled: !closed.has(id) }));
  return { room: group.roomId, name: group.name, revision: Number(previous?.revision ?? 0), channels };
}

export function audienceFor(me: Member, group: Group, original?: Member[], expected?: number, only?: string[]) {
  const { revision, channels: outbound } = channels(me, group);
  if (expected !== undefined && expected !== revision)
    throw new Refused("Recipients changed. Nothing sent.", "room-channels-changed");
  const enabled = new Set([me.id, ...outbound.filter((c) => c.enabled).map((c) => c.id)]);
  if (original?.some((m) => !enabled.has(m.id)))
    throw new Refused("A recipient of the original message is switched off. Nothing sent.", "room-channel-off");
  let audience = original ?? group.members.filter((m) => enabled.has(m.id));
  if (only) {
    const selected = new Set(only);
    if (!selected.size || [...selected].some(id => !outbound.some(c => c.id === id)))
      throw new Refused("For this round use the full session ids of other Mesh members.", "room-usage");
    if (only.some(id => !enabled.has(id)))
      throw new Refused("A selected session is switched off. Nothing sent.", "room-channel-off");
    selected.add(me.id);
    if (original && (original.length !== selected.size || original.some(m => !selected.has(m.id))))
      throw new Refused("A correction must keep the original audience. Nothing sent.", "room-audience");
    audience = group.members.filter(m => selected.has(m.id));
  }
  if (audience.length < 2) throw new Refused("All channels are off. This message stays here.", "room-channel-off");
  return { revision, audience };
}

export function requireChannels(me: Member, room: string, revision: number) {
  if (revision !== Number(saved(me, room)?.revision ?? 0))
    throw new Refused("Recipients changed. Nothing sent.", "room-channels-changed");
}

export function editChannels(me: Member, room: string, edit: Edit, window?: { lease: number; revision: number }) {
  return change((db) => {
    const group = roomInfo(me, room);
    const before = channels(me, group);
    if (window) {
      const focus = currentRoom(me);
      if (
        focus?.roomId !== room ||
        focus.paused ||
        !db
          .prepare("SELECT 1 FROM mesh_windows WHERE host=? AND session=? AND active=1 AND lease=?")
          .get(me.host, me.id, window.lease)
      )
        throw new Refused("Mesh selection changed.", "mesh-stale");
      requireChannels(me, room, window.revision);
    }
    const modes = [edit.on, edit.off, edit.only, edit.all, edit.none].filter(Boolean);
    if (!modes.length) return before;
    if (modes.length !== 1) throw new Refused("Choose one channel action.", "room-usage");
    const ids = edit.on ?? edit.off ?? edit.only;
    if (ids && (!ids.length || ids.some((id) => !before.channels.some((c) => c.id === id))))
      throw new Refused("Use the full session id of another member of this group.", "room-usage");
    const next = before.channels.map((c) => {
      if (edit.all || edit.none) return !!edit.all;
      if (edit.only) return edit.only.includes(c.id);
      return ids!.includes(c.id) ? !!edit.on : c.enabled;
    });
    if (next.every((v, i) => v === before.channels[i].enabled)) return before;
    const closed = before.channels.filter((_, i) => !next[i]).map((c) => c.id);
    db.prepare(
      `INSERT INTO room_channels(host,session,room,revision,closed) VALUES(?,?,?,1,?)
      ON CONFLICT(host,session,room) DO UPDATE SET revision=revision+1, closed=excluded.closed`,
    ).run(me.host, me.id, room, JSON.stringify(closed));
    return channels(me, group);
  });
}
