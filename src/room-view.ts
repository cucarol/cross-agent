import { channels } from "./room-channels.ts";
import type { Focus } from "./room-focus.ts";
import { listRooms, type Delivery, type Member } from "./rooms.ts";
import { database, outcomeKeepMs } from "./store.ts";
import { Refused, type Session } from "./types.ts";

type Peer = Member & {
  // Tells the peers of this group apart. The id is what commands take.
  label: string;
  name?: string;
  // This session's own switch, always on in an unnamed room. It says nothing about whether the peer is there.
  enabled: boolean;
  // found: its host still lists it. Only a send shows whether it takes a message.
  // unclear: the lookup failed or gave another session.
  lookup: "found" | "archived" | "missing" | "unclear" | "unchecked";
  state?: Session["state"];
};

export type Audience = {
  // What a person types in this window. A Mesh window that closed without leaving looks the same as an open
  // one here, so sharing is never confirmed, only ruled out.
  typed: { shared: false } | { shared: "unconfirmed"; lastSeen: string };
  // What `room ask --following` would do. Following is a saved choice, not a request to speak.
  ask: "open" | "paused" | "all-off";
  // The latest round this session can read, or number 0 and the time the group was made.
  last: { number: number; at: string; ago: string };
  peers: Peer[];
};

const hostLabel = { "claude-code": "Claude Code", codex: "Codex", agy: "Antigravity" } as const;

function ago(at: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(at)) / 60_000);
  if (minutes < 1) return "just now";
  const [n, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

function look(member: Member, resolve?: Delivery["resolve"]): Pick<Peer, "name" | "lookup" | "state"> {
  if (!resolve) return { lookup: "unchecked" };
  try {
    const s = resolve(member.id);
    if (s.id !== member.id || s.host !== member.host) return { lookup: "unclear" };
    const name = s.name?.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 30).toWellFormed().trim();
    return { ...(name && { name }), lookup: "found", state: s.state };
  } catch (e) {
    const reason = e instanceof Refused ? e.reason : undefined;
    return { lookup: reason === "archived" ? "archived" : reason === "no-session" ? "missing" : "unclear" };
  }
}

// The group this session follows, with who could hear it from here. Without `resolve` no peer is looked up.
export function focusReport(me: Member, focus: Focus | undefined, resolve?: Delivery["resolve"]) {
  const room = focus && listRooms(me).find((r) => r.roomId === focus.roomId);
  if (!room) return undefined;
  const outbound = room.name ? channels(me, room).channels : undefined;
  const found = room.members.filter((m) => m.id !== me.id).map(({ id, host }) => ({
    id, host, enabled: outbound?.find((c) => c.id === id)?.enabled ?? true, ...look({ id, host }, resolve),
  }));
  const peers = found.map(({ id, host, name, ...rest }): Peer => {
    const twin = found.some((p) => p.id !== id && p.host === host && p.name === name);
    const which = [name && JSON.stringify(name), (!name || twin) && "…" + id.slice(-8)].filter(Boolean).join(" ");
    return { id, host, label: `${hostLabel[host]} ${which}`, ...(name && { name }), ...rest };
  });
  const ask = focus.paused ? "paused" : peers.some((p) => p.enabled) ? "open" : "all-off";
  // Mesh sends typed text only for a named group, and only with this row active.
  const mesh = room.name && ask === "open" && database()
    .prepare("SELECT updated FROM mesh_windows WHERE host=? AND session=? AND active=1 AND updated>?")
    .get(me.host, me.id, Date.now() - outcomeKeepMs);
  const audience: Audience = {
    typed: mesh ? { shared: "unconfirmed", lastSeen: new Date(Number(mesh.updated)).toISOString() } : { shared: false },
    ask,
    last: { number: room.number, at: room.at, ago: ago(room.at) },
    peers,
  };
  return { ...room, paused: focus.paused, ...(outbound && { channels: outbound }), audience };
}

const lookupText = { archived: "archived, cannot receive", missing: "not found", unclear: "could not be checked", unchecked: "not checked" } as const;
const stateText = { busy: "busy", waiting: "needs you", idle: "idle", alive: "open", stopped: "not running", gone: "history missing" } as const;

export function printFocus(view: ReturnType<typeof focusReport>): void {
  if (!view) {
    console.log("This session follows no room.");
    return;
  }
  const { typed, ask, last, peers } = view.audience;
  const on = peers.filter((p) => p.enabled).length;
  const latest = last.number ? `last round #${last.number}, ${last.ago}` : `made ${last.ago}, no rounds this session can read`;
  console.log(`${view.paused ? "Paused" : "Following"} ${view.roomId} · ${view.topic.replace(/\s+/g, " ")} · ${latest}`);
  console.log(typed.shared
    ? `Typed text: Mesh was on in this window, last seen ${ago(typed.lastSeen)}. If it still is, your words go out to the peers marked On.`
    : "Typed text: stays here.");
  console.log(ask === "paused" ? "Room questions: paused. Nothing goes out with --following."
    : ask === "all-off" ? "Room questions: every peer is switched off. Nothing goes out."
    : `Room questions: only when you run room ask, addressed to ${on} of ${peers.length} peers.`);
  for (const p of peers)
    console.log(`  ${p.enabled ? "On " : "Off"}  ${p.label} · ${p.lookup === "found" ? stateText[p.state!] : lookupText[p.lookup]} · ${p.id}`);
}
