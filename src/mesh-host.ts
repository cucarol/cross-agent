import { readFileSync } from "node:fs";
import { change, database, outcomeKeepMs } from "./store.ts";
import { ask, type Member, type Delivery } from "./rooms.ts";
import { currentRoom, followRoom, pauseRoom } from "./room-focus.ts";
import { channels, editChannels } from "./room-channels.ts";
import { catalogMember, roomInfo } from "./room-names.ts";
import { readRecord } from "./claude.ts";
import { detectSender } from "./sender.ts";
import { Refused } from "./types.ts";

type HostInput = {
  host: string;
  session: string;
  lease: number;
  name?: string;
  choice?: string;
  details?: boolean;
  revision?: number;
  peer?: string;
  enabled?: boolean;
  text?: string;
  room?: string;
};

type Group = { room: string; name: string };

function choose(me: Member, i: HostInput, leave: boolean) {
  return change((db) => {
    const all = leave
      ? []
      : (db
          .prepare(
            `SELECT room, name FROM room_catalog
      WHERE name IS NOT NULL AND activity > ? AND ${catalogMember} ORDER BY name`,
          )
          .all(Date.now() - outcomeKeepMs, me.id, me.host) as Group[]);
    const name = i.name?.trim().normalize("NFC");
    const matching = i.choice ? all.filter((g) => g.room === i.choice) : name ? all.filter((g) => g.name === name) : all;
    const selected = matching.length === 1 ? matching[0] : undefined;
    const empty = !leave && !name && !i.choice && !all.length;
    const row = db
      .prepare(
        `INSERT INTO mesh_windows(host,session,active,lease,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(host,session) DO UPDATE SET active=excluded.active, lease=excluded.lease, updated=excluded.updated
      WHERE excluded.lease > mesh_windows.lease RETURNING lease`,
      )
      .get(me.host, me.id, selected || empty ? 1 : 0, i.lease, Date.now());
    if (!row) throw new Refused("A later room choice is already in effect.", "mesh-stale");
    if (selected) followRoom(me, selected.room);
    else if (empty) db.prepare("DELETE FROM room_focus WHERE host=? AND session=?").run(me.host, me.id);
    else pauseRoom(me);
    return { selected, all, empty };
  });
}

export async function onHost(me: Member, action: string, i: HostInput, io: Delivery) {
  if (me.host !== "claude-code" || me.id !== i.session || me.host !== i.host)
    throw new Refused("Use the original Claude window.", "wrong-host");
  if (!Number.isSafeInteger(i.lease) || i.lease <= 0) throw new Refused("Missing room entry.", "invalid-entry");
  if (action === "enter" || action === "leave") {
    const { selected, all, empty } = choose(me, i, action === "leave");
    if (action === "leave") return {};
    if (selected) return channels(me, roomInfo(me, selected.room));
    if (empty) return { empty: true };
    const notice = i.name || i.choice ? "Group not found. Mesh is off." : "Choose a group.";
    return { choices: all, notice };
  }
  const live = database()
    .prepare("SELECT 1 FROM mesh_windows WHERE host=? AND session=? AND active=1 AND lease=? AND updated>?")
    .get(me.host, me.id, i.lease, Date.now() - outcomeKeepMs);
  const current = currentRoom(me);
  if (live && !current && action === "show") return { empty: true };
  const info = live && current && !current.paused && roomInfo(me, current.roomId);
  if (!info || !info.name)
    return { sent: false, off: true, notice: action === "show" ? "Mesh is off." : "Not sent. Mesh is off." };
  const group = channels(me, info);
  if (action === "show") {
    if (!i.details || i.room !== group.room) return group;
    const names: Record<string, string> = {};
    for (const c of group.channels) {
      if (!group.channels.some((other) => other.host === c.host && other.id !== c.id)) continue;
      try {
        const session = io.resolve(c.id);
        const name = session.name?.replace(/\s+/g, " ").trim();
        if (name && session.host === c.host && session.id === c.id) names[c.id] = name.slice(0, 30).toWellFormed();
      } catch {
        /* A missing session keeps its short ID so it can still be turned off. */
      }
    }
    return { ...group, names };
  }
  if (action === "channel") {
    if (i.room !== group.room || !i.peer || typeof i.enabled !== "boolean" || i.revision === undefined)
      throw new Refused("Check the group and recipients first.", "mesh-stale");
    return editChannels(me, group.room, i.enabled ? { on: [i.peer] } : { off: [i.peer] }, {
      lease: i.lease,
      revision: i.revision,
    });
  }
  if (action !== "say" || typeof i.text !== "string" || !i.text.trim())
    throw new Refused("Invalid room input.", "room-usage");
  if (i.room !== group.room || (i.revision ?? 0) !== group.revision)
    return { ...group, sent: false, notice: "Recipients changed. Nothing sent." };
  if (group.channels.every((channel) => !channel.enabled))
    return { ...group, sent: false, notice: "All channels are off. This message stays here." };
  try {
    const { round } = await ask(
      me,
      {
        roomId: group.room,
        following: true,
        meshLease: i.lease,
        channelRevision: group.revision,
        files: [],
        to: [],
        question: i.text,
      },
      io,
    );
    const pending = new Map<string, number>();
    const statuses = round.requests.map(({ messageId }) => {
      const state = io.inspect(messageId)?.state ?? "unknown";
      if (!["done", "delivered", "started"].includes(state)) pending.set(state, (pending.get(state) ?? 0) + 1);
      return state;
    });
    const notice = Array.from(pending, ([status, count]) => count + " " + status).join(" · ") || undefined;
    const sent = statuses.some((state) => !["failed", "held", "aborted", "unknown"].includes(state));
    return { ...group, sent, id: round.id, round: round.number, statuses, notice };
  } catch (e) {
    if (e instanceof Refused) return { sent: false, off: true, notice: e.message };
    throw e;
  }
}

export async function hostAction(args: string[], io: Delivery) {
  const sender = detectSender();
  if (args.length !== 1 || !sender.id || sender.host !== "claude-code" || readRecord(sender.id)?.pid !== process.ppid)
    throw new Refused("Use /mesh from Claude Code.", "wrong-host");
  const input = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(await onHost({ host: sender.host, id: sender.id }, args[0], input, io)));
  return 0;
}
