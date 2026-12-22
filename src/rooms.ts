import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { followRoom, requireFollowing } from "./room-focus.ts";
import { change, database, reserveMessage, type Step } from "./store.ts";
import { Refused, type Session } from "./types.ts";

export type Member = Pick<Session, "id" | "host">;
type Request = { to: string; messageId: string; included: string[] };
export type Round = {
  id: string;
  roomId: string;
  number: number;
  created: number;
  members: Member[];
  from: string;
  question: string;
  own?: string;
  requests: Request[];
  fingerprint: string;
  supersedes?: number;
  // Derived on read: every earlier round these words replace, and the round whose words count now.
  replaces?: number[];
  supersededBy?: number;
};

export type Ask = {
  roomId?: string;
  id?: string;
  to: string[];
  question: string;
  own?: string;
  files: string[];
  supersedes?: number;
  record?: boolean;
  follow?: boolean;
  following?: boolean;
  opinions?: "none" | number;
};

export type Delivery = {
  resolve: (id: string) => Session;
  inspect: (messageId: string) => Step | undefined;
  send: (member: Member, messageId: string, text: string, files: string[]) => Promise<void>;
  wait: (messageId: string, until: number) => Promise<Step>;
};

function decode(row: Record<string, unknown>): Round {
  const { was, ...data } = JSON.parse(String(row.data));
  return { ...data, ...was, roomId: row.room, number: row.number, id: row.id, created: row.created };
}

// Check the session as well as its host. The caller cannot supply either as a flag.
const hasMember = `EXISTS (SELECT 1 FROM json_each(data, '$.members')
  WHERE value ->> '$.id' = ? AND value ->> '$.host' = ?)`;

// A correction can only name a round that is still current, so every chain is a single line.
export function corrections(roomId: string) {
  const replaces = new Map<number, number[]>();
  const supersededBy = new Map<number, number>();
  const rows = database().prepare(`SELECT number, data ->> '$.supersedes' AS old FROM room_rounds
    WHERE room = ? AND data ->> '$.supersedes' IS NOT NULL ORDER BY number`).all(roomId);
  for (const row of rows) {
    const old = Number(row.old);
    const chain = [...(replaces.get(old) ?? []), old];
    replaces.set(Number(row.number), chain);
    for (const n of chain) supersededBy.set(n, Number(row.number));
  }
  return { replaces, supersededBy };
}

// Sessions keep running the plugin version they started with, and versions before 0.8 quote every round as
// current. Moving the old words and requests under `was` leaves those versions only the pointer to quote.
function retire({ id, question, own, requests }: Round, by: number) {
  const moved = { question: `(Replaced by #${by}.)`, own: null, requests: [], was: { question, own, requests } };
  database().prepare("UPDATE room_rounds SET data=json_patch(data, ?) WHERE id=?").run(JSON.stringify(moved), id);
}

export const numbers = (list: number[]) => list.map((n) => "#" + n).join(", ");

export function listRooms(me: Member) {
  const preview = database().prepare("SELECT substr(data ->> 'question', 1, 120) AS text FROM room_rounds WHERE room=? AND number=?");
  const rows = database().prepare(`
    SELECT room, number, created, data -> 'members' AS members,
      substr(data ->> 'question', 1, 120) AS question,
      (SELECT min(first.number) FROM room_rounds first WHERE first.room = r.room) AS first
    FROM room_rounds r WHERE ${hasMember}
      AND number = (SELECT max(last.number) FROM room_rounds last WHERE last.room = r.room)
    ORDER BY created DESC`).all(me.id, me.host);
  return rows.map((r) => {
    const roomId = String(r.room);
    const first = Number(r.first);
    return {
      roomId, members: JSON.parse(String(r.members)) as Member[],
      topic: String(preview.get(roomId, corrections(roomId).supersededBy.get(first) ?? first)?.text),
      number: Number(r.number), question: String(r.question), at: new Date(Number(r.created)).toISOString(),
    };
  });
}

export function readRoom(me: Member, roomId: string, which?: number | "all"): Round[] {
  const number = typeof which === "number" ? which : null;
  const rows = database().prepare(`SELECT * FROM room_rounds
    WHERE room = ? AND ${hasMember} AND (? IS NULL OR number = ?) ORDER BY number DESC LIMIT ?`)
    .all(roomId, me.id, me.host, number, number, which === undefined ? 3 : -1);
  if (!rows.length) throw new Refused("No such room or round for this session in the last seven days.", "room-not-found");
  const { replaces, supersededBy } = corrections(roomId);
  return rows.reverse().map(decode).map((r) => ({ ...r, replaces: replaces.get(r.number), supersededBy: supersededBy.get(r.number) }));
}

// Lines this session has already been shown by a command, so a later question does not repeat them.
// Losing this only costs a repeat, so a store that cannot be written does not fail the read.
export function markRead(me: Member, roomId: string, lines: string[]): void {
  try {
    const add = database().prepare("INSERT OR IGNORE INTO room_read (room, session, line, at) SELECT ?, ?, value, ? FROM json_each(?)");
    add.run(roomId, me.id, Date.now(), JSON.stringify(lines));
  } catch {}
}

const host = { "claude-code": "Claude Code", codex: "Codex", agy: "Antigravity" };

function speaker(members: Member[], id: string): string {
  const member = members.find((m) => m.id === id)!;
  return host[member.host] + (members.some((m) => m !== member && m.host === member.host) ? " " + id : "");
}

type Line = { id: string; round: Round; author?: string; text: string };
type History = { selected: string[]; quoted: string[]; corrected: string[]; omitted?: number };

// A reply may appear after several later questions. Remember which individual
// messages travelled to each member, never a high-water mark for the room.
// A corrected round stays readable but is never quoted: a late answer to it is not a current opinion.
function context(rounds: Round[], recipients: Member[], inspect: Delivery["inspect"], opinions: Ask["opinions"]) {
  const known = new Map(recipients.map((m) => [m.id, new Set<string>()]));
  // Everything addressed to a member, even if it still waits in a queue and may be read later.
  const sent = new Map(recipients.map((m) => [m.id, new Set<string>()]));
  if (rounds.length)
    for (const { session, line } of database().prepare("SELECT session, line FROM room_read WHERE room=?").all(rounds[0].roomId))
      known.get(String(session))?.add(String(line));
  const lines: Line[] = [];
  for (const r of rounds) {
    const { id } = r;
    lines.push({ id, round: r, text: r.question });
    known.get(r.from)?.add(id);
    if (r.own) lines.push({ id: id + "/own", round: r, author: r.from, text: r.own });
    for (const { to, messageId, included } of r.requests) {
      const o = inspect(messageId);
      if (o?.answer) lines.push({ id: messageId, round: r, author: to, text: o.answer });
      for (const key of [id, ...included]) sent.get(to)?.add(key);
      const seen = known.get(to);
      // The user can still edit or delete a queued question, so it is not received yet.
      if (seen && o && (o.answer || ["delivered", "started", "done"].includes(o.state))) {
        seen.add(id);
        for (const key of included) seen.add(key);
      }
    }
  }
  const byNumber = new Map(rounds.map((r) => [r.number, r]));
  return (to: string): History => {
    const seen = known.get(to)!;
    const old = new Set([...seen, ...sent.get(to)!]);
    // Corrections to words this member has or will read, and has not been told about. Their new words go first.
    const corrected = rounds.filter((r) => {
      const now = r.supersededBy === undefined ? undefined : byNumber.get(r.supersededBy);
      return now && !seen.has(now.id) && lines.some((l) => l.round === r && (l.author === to || old.has(l.id)));
    });
    const urgent = new Set(corrected.map((r) => byNumber.get(r.supersededBy!)!.id));
    const unread = lines.filter((l) =>
      l.round.supersededBy === undefined && l.author !== to && !seen.has(l.id) &&
      (!l.author || opinions === undefined || opinions === l.round.number)
    ).reverse();
    const quoted = new Map<string, string>();
    let remaining = 3600;
    let omitted: number | undefined;
    for (const line of [...unread.filter((l) => urgent.has(l.id)), ...unread.filter((l) => !urgent.has(l.id))]) {
      const { number, replaces } = line.round;
      const who = line.author ? speaker(rounds[0].members, line.author) : "User";
      let block = `#${number} ${who}${replaces && !line.author ? ` (replaces ${numbers(replaces)})` : ""}\n> ${line.text.replaceAll("\n", "\n> ")}`;
      if (block.length > remaining || block.length > 1600) {
        omitted ??= number;
        if (remaining < 200) break;
        block = block.slice(0, Math.min(remaining, 1600) - 1).toWellFormed() + "…";
      }
      remaining -= block.length + 1;
      quoted.set(line.id, block);
    }
    const selected = lines.filter((l) => quoted.has(l.id)).map((l) => l.id);
    return {
      selected, omitted,
      quoted: selected.map((id) => quoted.get(id)!),
      corrected: corrected.map((r) => `#${r.number} by #${r.supersededBy}`),
    };
  };
}

function prompt(r: Round, history: History) {
  const lines = [
    `Shared discussion ${r.roomId} · #${r.number} via ${speaker(r.members, r.from)}`,
    r.members.map((m) => speaker(r.members, m.id)).join(" · "),
    "Give one public answer to the user's question. Do not forward it, start another round or change files.",
  ];
  if (history.corrected.length) lines.push("", `The user has since replaced ${history.corrected.join(", ")}.`);
  if (history.quoted.length) lines.push("", "Earlier comments, for context only:", ...history.quoted);
  if (history.omitted) lines.push(`Some context shortened. If needed, use cross-agent room read ${r.roomId} --round ${history.omitted}.`);
  lines.push("", `User · #${r.number}${r.replaces ? ` (replaces ${numbers(r.replaces)})` : ""}`, r.question);
  return lines.join("\n");
}

function targets(me: Member, selectors: string[], members: Member[] | undefined, find: Delivery["resolve"]) {
  const selected = new Map<string, Member>();
  for (const prefix of new Set(selectors)) {
    if (prefix === me.id) continue;
    const matches = members ? members.filter((m) => m.id.startsWith(prefix)) : [find(prefix)];
    if (matches.length !== 1) throw new Error(`${prefix} must identify one member of this room.`);
    const { id, host } = matches[0];
    if (id !== me.id) selected.set(id, { id, host });
  }
  if (!selectors.length && members) return members.filter((m) => m.id !== me.id);
  return [...selected.values()];
}

export async function ask(me: Member, input: Ask, io: Delivery) {
  const { question, own, supersedes } = input;
  if (supersedes !== undefined && !input.roomId) throw new Error("A correction names a round of an existing room.");
  const id = input.id ?? randomUUID();
  const files = input.files.map((f) => resolve(f));
  const identity: unknown[] = [me.host, me.id, input.roomId, [...new Set(input.to)].sort(), question, own, files];
  if (supersedes !== undefined) identity.push({ supersedes });
  if (input.record) identity.push("record");
  if (input.opinions !== undefined) identity.push({ opinions: input.opinions });
  const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const existing = () => {
    const row = database().prepare("SELECT * FROM room_rounds WHERE id=?").get(id);
    if (!row) return;
    const [round] = readRoom(me, String(row.room), Number(row.number));
    if (round.fingerprint !== fingerprint) throw new Error("This round id is already in use for a different request.");
    return { round, reused: true };
  };
  const previous = existing();
  if (previous) return previous;
  for (const file of files) if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("No such file: " + file);
  for (;;) {
    const rounds = input.roomId ? readRoom(me, input.roomId, "all") : [];
    const last = rounds.at(-1)?.number;
    const number = (last ?? 0) + 1;
    if (typeof input.opinions === "number") {
      const source = rounds.find((r) => r.number === input.opinions);
      if (!source) throw new Refused(`Round #${input.opinions} is not in this room.`, "round-not-found");
      if (source.supersededBy || source.number === supersedes)
        throw new Refused(`Cannot quote opinions on replaced round #${source.number}.`, "round-replaced");
    }
    const target = rounds.find((r) => r.number === supersedes);
    const replaces = target && [...(target.replaces ?? []), target.number];
    const group = rounds[0]?.members;
    const peers = input.record ? [] : targets(me, input.to, group, io.resolve);
    if (!peers.length && !(group && (own || input.record)))
      throw new Error("Choose another session with --to. To add the user's words without asking anyone, use room note.");
    const members = group ?? [me, ...peers];
    const roomId = input.roomId ?? randomUUID();
    const forMember = context(rounds.map((r) => (replaces?.includes(r.number) ? { ...r, supersededBy: number } : r)), peers, io.inspect, input.opinions);
    const tasks = peers.map((peer) => ({ peer, messageId: randomUUID(), history: forMember(peer.id) }));
    const result = change((db) => {
      const concurrent = existing();
      if (concurrent) return concurrent;
      const now = db.prepare("SELECT max(number) AS last FROM room_rounds WHERE room=?").get(roomId)?.last;
      if (input.roomId && !now) throw new Error("This discussion expired.");
      if (input.following) requireFollowing(me, roomId);
      if (Number(now ?? 0) !== (last ?? 0)) return "quotes are out of date";
      if (supersedes !== undefined && !target) throw new Refused(`Round #${supersedes} is not in this room.`, "round-not-found");
      if (target?.supersededBy !== undefined)
        throw new Refused(`Round #${supersedes} was already replaced by #${target.supersededBy}. Read that round before correcting it. Nothing was sent.`, "round-replaced");
      const created = Date.now();
      const requests = tasks.map(({ peer, messageId, history }) => {
        if (!reserveMessage(messageId, { state: "pending", to: peer.id, host: peer.host, pid: process.pid, sender: true, direct: true }))
          throw new Error("Message id already reserved.");
        return { to: peer.id, messageId, included: history.selected };
      });
      const data = { from: me.id, question, own, members, requests, fingerprint, supersedes };
      db.prepare("INSERT INTO room_rounds (id,room,number,created,data) VALUES (?,?,?,?,?)").run(id, roomId, number, created, JSON.stringify(data));
      if (target) retire(target, number);
      if (input.follow) followRoom(me, roomId);
      return { round: { id, roomId, number, created, ...data, replaces } as Round, reused: false };
    });
    if (typeof result === "string") continue;
    if (!result.reused)
      await Promise.all(tasks.map(({ peer, messageId, history }) => io.send(peer, messageId, prompt(result.round, history), files)));
    return result;
  }
}
