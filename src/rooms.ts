import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { followRoom, requireFollowing } from "./room-focus.ts";
import { audienceFor, requireChannels } from "./room-channels.ts";
import { catalogMember, roomInfo } from "./room-names.ts";
import { withdraw } from "./receipts.ts";
import { workResults } from "./receipt-facts.ts";
import { change, database, outcomeKeepMs, readOutcome, reserveMessage, type Step } from "./store.ts";
import { Refused, type Session } from "./types.ts";

export { roomInfo } from "./room-names.ts";

export type Member = Pick<Session, "id" | "host">;
type Request = { to: string; messageId: string; included: string[] };
export type Round = {
  id: string;
  roomId: string;
  number: number;
  created: number;
  members: Member[];
  audience?: Member[];
  from: string;
  question: string;
  own?: string;
  requests: Request[];
  fingerprint: string;
  supersedes?: number;
  // Derived on read: every earlier round these words replace, and the round whose words count now.
  replaces?: number[];
  supersededBy?: number;
  movedTo?: RoundRef;
  record?: boolean;
  reports?: Record<string, WorkReport>;
};

export type RoundRef = { roomId: string; number: number };
export type WorkReport = { state: string; at: string; note?: string };
export const historical = (r: Round) => !!(r.supersededBy || r.movedTo);
export const scopeOf = (r: Round) => r.audience && r.audience.length < r.members.length
  ? { audience: r.audience.map(m => m.id) } : {};
export function reportLine(id: string, from: string, { state, at, note }: WorkReport) {
  const revision = createHash("sha256").update(JSON.stringify([state, at, note])).digest("hex");
  return id + "/work/" + from + "/" + revision;
}

export type Ask = {
  roomId?: string;
  id?: string;
  to: string[];
  only?: string[];
  question: string;
  own?: string;
  files: string[];
  supersedes?: number;
  record?: boolean;
  follow?: boolean;
  following?: boolean;
  opinions?: "none" | number;
  meshLease?: number;
  channelRevision?: number;
};

export type Delivery = {
  resolve: (id: string) => Session;
  inspect: (messageId: string) => Step | undefined;
  send: (member: Member, messageId: string, text: string, files: string[]) => Promise<void>;
  wait: (messageId: string, until: number) => Promise<Step>;
};

// In Mesh the roster belongs to the group. The recipients of a particular line are fixed at
// send time. Clients that only recognize "members" cannot read or re-quote those lines.
const visible = `EXISTS (SELECT 1 FROM json_each(coalesce(data -> '$.audience',data -> '$.members'))
  WHERE value ->> '$.id' = ? AND value ->> '$.host' = ?)`;

function decode(row: Record<string, unknown>, members: Member[]): Round {
  const { was, ...data } = JSON.parse(String(row.data));
  return { ...data, ...was, members, roomId: row.room, number: row.number, id: row.id, created: row.created };
}

// A correction can only name a round that is still current, so every chain is a single line.
export function corrections(me: Member, roomId: string) {
  const replaces = new Map<number, number[]>();
  const supersededBy = new Map<number, number>();
  const rows = database().prepare(`SELECT number, data ->> '$.supersedes' AS old FROM room_rounds
    WHERE room = ? AND data ->> '$.supersedes' IS NOT NULL AND ${visible} ORDER BY number`).all(roomId, me.id, me.host);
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
function retire({ id, question, own, requests }: Round, by: number | RoundRef) {
  const ref = typeof by === "number" ? "#" + by : by.roomId + " #" + by.number;
  const moved = { ...(typeof by !== "number" && { movedTo: by }), question: "(Replaced by " + ref + ".)", own: null, requests: [], was: { question, own, requests } };
  database().prepare("UPDATE room_rounds SET data=json_patch(data, ?) WHERE id=?").run(JSON.stringify(moved), id);
}

// No host calls under the ledger lock. The runner covers a handoff that wins
// the race with retirement. A host may also decline withdrawal or already be running.
async function withdrawReplaced(round: Round) {
  await Promise.allSettled(round.requests.map(async ({ messageId }) => {
    const o = readOutcome(messageId);
    if (o?.queue || o?.host === "agy") await withdraw(o);
  }));
}

// Link one question only. The larger audience never inherits text or membership from the old room.
export async function replaceAcrossRooms(me: Member, old: RoundRef, next: RoundRef) {
  const replaced = change((db) => {
    if (old.roomId === next.roomId) throw new Refused("Use --supersedes within one room.", "room-usage");
    const [a] = readRoom(me, old.roomId, old.number);
    const [b] = readRoom(me, next.roomId, next.number);
    if (a.movedTo?.roomId === next.roomId && a.movedTo.number === next.number) return;
    if (historical(a) || historical(b)) throw new Refused("Read the current round before replacing it.", "round-replaced");
    if (!db.prepare("SELECT 1 FROM room_rounds a, room_rounds b WHERE a.id=? AND b.id=? AND a.rowid < b.rowid").get(a.id,b.id))
      throw new Refused("A replacement must be newer.", "room-order");
    if (!(a.audience ?? a.members).every(x => (b.audience ?? b.members).some(y => x.id === y.id && x.host === y.host)))
      throw new Refused("The new question must be visible to every original recipient.", "room-audience");
    retire(a, { roomId: next.roomId, number: next.number });
    return a;
  });
  if (replaced) await withdrawReplaced(replaced);
}

export function reportWork(me: Member, ref: RoundRef, state: string, note?: string) {
  if (!["working", "verifying", ...workResults].includes(state) || (note !== undefined && (!note.trim() || note.length > 240)))
    throw new Refused("Choose working, verifying, completed, partial, blocked or declined. Optional public note up to 240 characters.", "room-usage");
  return change((db) => {
    const [r] = readRoom(me, ref.roomId, ref.number);
    if (historical(r)) throw new Refused("Cannot report on a replaced round.", "round-replaced");
    const report = { state, at: new Date().toISOString(), note };
    const reports = { ...r.reports, [me.id]: report };
    db.prepare("UPDATE room_rounds SET data=json_set(data,'$.reports',json(?)) WHERE id=?").run(JSON.stringify(reports),r.id);
    return report;
  });
}

export const numbers = (list: number[]) => list.map((n) => "#" + n).join(", ");

export function listRooms(me: Member) {
  const db = database();
  const preview = db.prepare("SELECT substr(data ->> 'question', 1, 120) AS text FROM room_rounds WHERE room=? AND number=?");
  const latest = db.prepare(`SELECT number, created, substr(data ->> 'question',1,120) AS question FROM room_rounds
    WHERE room=? AND ${visible} ORDER BY number DESC LIMIT 1`);
  const rows = db.prepare(`
    SELECT room, name, members, (SELECT created FROM room_names WHERE room = r.room) AS started,
      (SELECT min(first.number) FROM room_rounds first WHERE first.room = r.room) AS first
    FROM room_catalog r WHERE activity > ? AND ${catalogMember}`).all(Date.now() - outcomeKeepMs, me.id, me.host);
  return rows.map((r) => {
    const roomId = String(r.room);
    const first = Number(r.first);
    const name = r.name === null ? undefined : String(r.name);
    const last = latest.get(roomId, me.id, me.host);
    return {
      roomId, members: JSON.parse(String(r.members)) as Member[],
      ...(name !== undefined && { name }),
      topic: name ?? String(preview.get(roomId, corrections(me,roomId).supersededBy.get(first) ?? first)?.text),
      number: Number(last?.number ?? 0), question: String(last?.question ?? ""), at: new Date(Number(last?.created ?? r.started)).toISOString(),
    };
  }).sort((a,b) => b.at.localeCompare(a.at));
}

export function readRoom(me: Member, roomId: string, which?: number | "all"): Round[] {
  const group = roomInfo(me,roomId);
  const number = typeof which === "number" ? which : null;
  const rows = database().prepare(`SELECT * FROM room_rounds
    WHERE room=? AND ${visible} AND (? IS NULL OR number=?) ORDER BY number DESC LIMIT ?`)
    .all(roomId, me.id, me.host, number, number, which === undefined ? 3 : -1);
  if (!rows.length && number !== null) throw new Refused("No such room or round for this session in the last seven days.", "room-not-found");
  const { replaces, supersededBy } = corrections(me,roomId);
  return rows.reverse().map(row => decode(row, group.members))
    .map(r => ({ ...r, replaces: replaces.get(r.number), supersededBy: supersededBy.get(r.number) }));
}

// A host lookup may take long enough for a question to be replaced. Both progress
// views join receipts to the current rounds, without locking the ledger during I/O.
export function inspectRoom(me: Member, roomId: string, inspect: Delivery["inspect"], skip?: (id: string) => boolean) {
  const rounds = readRoom(me, roomId, "all");
  const results = new Map<string, Step>();
  for (const r of rounds) {
    if (historical(r)) continue;
    for (const { messageId } of r.requests)
      if (!skip?.(messageId)) results.set(messageId, inspect(messageId) ?? { state: "unknown" });
  }
  return { rounds: results.size ? readRoom(me, roomId, "all") : rounds, results };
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
type History = { selected: string[]; quoted: string[]; corrected: string[]; restricted: number[]; omitted?: number };

// A reply may appear after several later questions. Remember which individual
// messages travelled to each member, never a high-water mark for the room.
// A corrected round stays readable but is never quoted: a late answer to it is not a current opinion.
function context(rounds: Round[], recipients: Member[], inspect: Delivery["inspect"], input: Ask, audience?: Member[]) {
  const direct = input.meshLease !== undefined;
  const opinions = direct ? "none" : input.opinions;
  // A wider audience cannot inherit the text. The original recipients still
  // need to hear that an earlier instruction no longer applies to them.
  const shared = new Set(rounds.filter(r => !r.audience || audience?.every(m => r.audience!.some(a => a.id === m.id && a.host === m.host))));
  if (typeof opinions === "number" && !rounds.some(r => r.number === opinions && shared.has(r)))
    throw new Refused("That round was not shared with this audience. Nothing sent.", "room-audience");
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
      // Direct text already has its own place in the recipient’s queue. Never quote it again
      // or inspect earlier answers on that path. Corrections and new notes still travel.
      const o = direct || (!shared.has(r) && !known.has(to)) ? undefined : inspect(messageId);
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
    const canRead = (r: Round) => !r.audience || r.audience.some(m => m.id === to);
    const seen = known.get(to)!;
    const old = new Set([...seen, ...sent.get(to)!]);
    const skip = direct ? old : seen;
    // Corrections to words this member has or will read, and has not been told about. Their new words go first.
    const corrected = rounds.filter((r) => {
      const now = r.supersededBy === undefined ? undefined : byNumber.get(r.supersededBy);
      return now && canRead(r) && canRead(now) && !skip.has(now.id) &&
        (shared.has(now) || !skip.has(now.id + "/reference")) &&
        lines.some((l) => l.round === r && (l.author === to || old.has(l.id)));
    });
    const urgent = new Set(corrected.map((r) => byNumber.get(r.supersededBy!)!.id));
    const unread = lines.filter((l) =>
      shared.has(l.round) && canRead(l.round) && !historical(l.round) && l.author !== to && !skip.has(l.id) &&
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
    const restricted = rounds.filter(r => canRead(r) && !shared.has(r) && !historical(r) && !skip.has(r.id + "/reference"));
    return {
      selected: [...selected, ...restricted.map(r => r.id + "/reference")], omitted,
      restricted: restricted.map(r => r.number),
      quoted: selected.map((id) => quoted.get(id)!),
      corrected: corrected.map((r) => `#${r.number} by #${r.supersededBy}`),
    };
  };
}

function prompt(r: Round, history: History, name?: string) {
  const lines = [
    `Shared discussion ${r.roomId} · #${r.number} via ${speaker(r.members, r.from)}`,
    name ? `Mesh · ${name} · ${r.audience?.length ?? r.members.length}/${r.members.length} peers including initiator` : r.members.map((m) => speaker(r.members, m.id)).join(" · "),
    ...(r.audience && r.audience.length < r.members.length
      ? ["Only this round's audience: " + r.audience.map(m => speaker(r.members, m.id)).join(", ") + "."]
      : []),
    "Give one public answer to the user's question. Do not forward it, start another round or change files.",
  ];
  if (history.corrected.length) lines.push("", `The user has since replaced ${history.corrected.join(", ")}.`);
  if (history.restricted.length) lines.push("", `Keep earlier exchanges with a different audience out of this reply (${numbers(history.restricted)}). Check any correction separately with room read.`);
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
  if (input.only) identity.push({ only: [...new Set(input.only)].sort() });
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
    const info = input.roomId ? roomInfo(me, input.roomId) : undefined;
    const rounds = input.roomId ? readRoom(me, input.roomId, "all") : [];
    const last = info?.number ?? 0;
    const number = last + 1;
    if (typeof input.opinions === "number") {
      const source = rounds.find((r) => r.number === input.opinions);
      if (!source) throw new Refused(`Round #${input.opinions} is not in this room.`, "round-not-found");
      if (historical(source) || source.number === supersedes)
        throw new Refused(`Cannot quote opinions on replaced round #${source.number}.`, "round-replaced");
    }
    const target = rounds.find((r) => r.number === supersedes);
    const replaces = target && [...(target.replaces ?? []), target.number];
    const members = info?.members;
    if (input.only && !info?.name)
      throw new Refused("A one-round audience requires a named Mesh. Nothing sent.", "room-unnamed");
    const routing = info?.name ? audienceFor(me, info, target?.audience, input.channelRevision, input.only) : undefined;
    const audience = routing?.audience;
    const peers = input.record ? [] : targets(me, input.to, input.to.length ? members : audience ?? members, io.resolve);
    if (audience && peers.some(p => !audience.some(m => m.id === p.id)))
      throw new Refused("That session is outside this message's audience. Nothing sent.", "room-channel-off");
    if (!peers.length && !(members && (own || input.record)))
      throw new Error("Choose another session with --to. To add the user's words without asking anyone, use room note.");
    const roster = members ?? [me, ...peers];
    const roomId = input.roomId ?? randomUUID();
    const forMember = context(rounds.map((r) => (replaces?.includes(r.number) ? { ...r, supersededBy: number } : r)), peers, io.inspect, input, audience);
    const tasks = peers.map((peer) => ({ peer, messageId: randomUUID(), history: forMember(peer.id) }));
    const currentIds = new Set(rounds.filter(r => !historical(r)).map(r => r.id));
    const result = change((db) => {
      const concurrent = existing();
      if (concurrent) return concurrent;
      const latest = input.roomId ? roomInfo(me, roomId).number : 0;
      const moved = db.prepare("SELECT id FROM room_rounds WHERE room=? AND data ->> '$.movedTo' IS NOT NULL").all(roomId);
      if (latest !== last || moved.some(row => currentIds.has(String(row.id)))) return "quotes are out of date";
      if (routing) requireChannels(me,roomId,routing.revision);
      if (input.meshLease !== undefined) {
        const active = db.prepare("UPDATE mesh_windows SET updated=? WHERE host=? AND session=? AND active=1 AND lease=?")
          .run(Date.now(), me.host, me.id, input.meshLease);
        if (!active.changes) throw new Refused("You left that room. Nothing was sent.", "mesh-left");
      }
      if (input.following) requireFollowing(me, roomId);
      if (supersedes !== undefined && !target) throw new Refused(`Round #${supersedes} is not in this room.`, "round-not-found");
      if (target?.movedTo) throw new Refused("That question was replaced in " + target.movedTo.roomId + ".", "round-replaced");
      if (target?.supersededBy !== undefined)
        throw new Refused(`Round #${supersedes} was already replaced by #${target.supersededBy}. Read that round before correcting it. Nothing was sent.`, "round-replaced");
      const created = Date.now();
      const requests = tasks.map(({ peer, messageId, history }) => {
        if (!reserveMessage(messageId, { state: "pending", to: peer.id, host: peer.host, pid: process.pid, sender: true, direct: true }))
          throw new Error("Message id already reserved.");
        return { to: peer.id, messageId, included: history.selected };
      });
      const data = { from: me.id, question, own, ...(input.record && { record: true }), ...(audience ? { audience } : { members: roster }), requests, fingerprint, supersedes };
      db.prepare("INSERT INTO room_rounds (id,room,number,created,data) VALUES (?,?,?,?,?)").run(id, roomId, number, created, JSON.stringify(data));
      if (target) retire(target, number);
      if (input.follow) followRoom(me, roomId);
      return { round: { id, roomId, number, created, ...data, members: roster, replaces } as Round, reused: false };
    });
    if (typeof result === "string") continue;
    if (!result.reused) {
      await Promise.all([
        target && withdrawReplaced(target),
        ...tasks.map(({ peer, messageId, history }) => io.send(peer, messageId, prompt(result.round, history, info?.name), files)),
      ]);
    }
    return result;
  }
}
