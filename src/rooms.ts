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
  // The round this one was written to correct, and the round whose words count now.
  supersedes?: number;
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
  // Add the words to the room without asking anyone.
  record?: boolean;
  // Make a new room this session's current one, or require that it still is.
  follow?: boolean;
  following?: boolean;
};

export type Delivery = {
  resolve: (id: string) => Session;
  inspect: (messageId: string) => Step | undefined;
  send: (member: Member, messageId: string, text: string, files: string[]) => Promise<void>;
  wait: (messageId: string, until: number) => Promise<Step>;
};

function decode(row: Record<string, unknown>): Round {
  return { ...JSON.parse(String(row.data)), roomId: row.room, number: row.number, id: row.id, created: row.created };
}

// Check the session as well as its host. The caller cannot supply either as a flag.
const hasMember = `EXISTS (SELECT 1 FROM json_each(data, '$.members')
  WHERE value ->> '$.id' = ? AND value ->> '$.host' = ?)`;

// Each corrected round, with the round whose words count now. A correction can only name a round that
// is still current, so every chain is a single line and its end does not depend on who asks.
export function replacements(roomId: string): Map<number, number> {
  const current = new Map<number, number>();
  const rows = database().prepare(`SELECT number, data ->> '$.supersedes' AS old FROM room_rounds
    WHERE room = ? AND data ->> '$.supersedes' IS NOT NULL ORDER BY number DESC`).all(roomId);
  for (const { number, old } of rows) current.set(Number(old), current.get(Number(number)) ?? Number(number));
  return current;
}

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
      topic: String(preview.get(roomId, replacements(roomId).get(first) ?? first)?.text),
      number: Number(r.number), question: String(r.question), at: new Date(Number(r.created)).toISOString(),
    };
  });
}

export function readRoom(me: Member, roomId: string, which?: number | "all"): Round[] {
  const number = typeof which === "number" ? which : null;
  const rows = database().prepare(`SELECT * FROM room_rounds
    WHERE room = ? AND ${hasMember} AND (? IS NULL OR number = ?) ORDER BY number DESC LIMIT ?`)
    .all(roomId, me.id, me.host, number, number, which === undefined ? 3 : -1);
  if (!rows.length) throw new Error("No such room or round for this session in the last seven days.");
  const current = replacements(roomId);
  return rows.reverse().map((row) => {
    const round = decode(row);
    const supersededBy = current.get(round.number);
    return supersededBy === undefined ? round : { ...round, supersededBy };
  });
}

// Lines this session has already been shown by a command, so a later question does not repeat them.
// Losing this only costs a repeat, so a store that cannot be written does not fail the read.
export function markRead(me: Member, roomId: string, lines: string[]): void {
  try {
    const add = database().prepare("INSERT OR IGNORE INTO room_read (room, session, line, at) SELECT ?, ?, value, ? FROM json_each(?)");
    add.run(roomId, me.id, Date.now(), JSON.stringify(lines));
  } catch { /* The next question quotes them again. */ }
}

const host = { "claude-code": "Claude Code", codex: "Codex", agy: "Antigravity", dsh: "DeepSeek Harness" };

function speaker(members: Member[], id: string): string {
  const member = members.find((m) => m.id === id)!;
  return host[member.host] + (members.some((m) => m !== member && m.host === member.host) ? " " + id : "");
}

type Line = { id: string; round: Round; author?: string; text: string };
type History = { selected: string[]; quoted: string[]; corrected: string[]; omitted?: number };

// A reply may appear after several later questions. Remember which individual
// messages travelled to each member, never a high-water mark for the room.
// A corrected round stays readable but is never quoted: a late answer to it is not a current opinion.
function context(rounds: Round[], recipients: Member[], inspect: Delivery["inspect"]) {
  const known = new Map(recipients.map((m) => [m.id, new Set<string>()]));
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
      const seen = known.get(to);
      // The user can still edit or delete a queued question, so only a turn that took it counts.
      if (seen && o && (o.answer || ["delivered", "started", "done"].includes(o.state))) {
        seen.add(id);
        for (const key of included) seen.add(key);
      }
    }
  }
  const byNumber = new Map(rounds.map((r) => [r.number, r]));
  return (to: string): History => {
    const seen = known.get(to)!;
    // Corrections to words this member was given and has not been told about. Their new words go first.
    const corrected = rounds.filter((r) => {
      const now = r.supersededBy === undefined ? undefined : byNumber.get(r.supersededBy);
      return now && !seen.has(now.id) &&
        (r.requests.some((q) => q.to === to) || lines.some((l) => l.round === r && (l.author === to || seen.has(l.id))));
    });
    const urgent = new Set(corrected.map((r) => byNumber.get(r.supersededBy!)!.id));
    const unread = lines.filter((l) => l.round.supersededBy === undefined && l.author !== to && !seen.has(l.id)).reverse();
    const quoted = new Map<string, string>();
    let remaining = 3600;
    let omitted: number | undefined;
    for (const line of [...unread.filter((l) => urgent.has(l.id)), ...unread.filter((l) => !urgent.has(l.id))]) {
      const { number, supersedes } = line.round;
      const who = line.author ? speaker(rounds[0].members, line.author) : "User";
      let block = `#${number} ${who}${supersedes && !line.author ? ` (replaces #${supersedes})` : ""}\n> ${line.text.replaceAll("\n", "\n> ")}`;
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

function prompt(r: Round, history: History, replaced: number[]) {
  const lines = [
    `Shared discussion ${r.roomId} · #${r.number} via ${speaker(r.members, r.from)}`,
    r.members.map((m) => speaker(r.members, m.id)).join(" · "),
    "Give one public answer to the user's question. Do not forward it, start another round or change files.",
  ];
  if (history.corrected.length) lines.push("", `The user has since replaced ${history.corrected.join(", ")}.`);
  if (history.quoted.length) lines.push("", "Earlier comments, for context only:", ...history.quoted);
  if (history.omitted) lines.push(`Some context shortened. If needed, use cross-agent room read ${r.roomId} --round ${history.omitted}.`);
  lines.push("", `User · #${r.number}${replaced.length ? ` (replaces ${replaced.map((n) => "#" + n).join(", ")})` : ""}`, r.question);
  return lines.join("\n");
}

function targets(me: Member, selectors: string[], members: Member[] | undefined, find: Delivery["resolve"]) {
  const selected = new Map<string, Member>();
  for (const prefix of new Set(selectors)) {
    if (prefix === me.id) continue;
    const matches = members ? members.filter((m) => m.id.startsWith(prefix)) : [find(prefix)];
    if (matches.length !== 1) throw new Error(`${prefix} must identify one member of this room.`);
    const { id, host } = matches[0];
    if (host === "dsh") throw new Error("Rooms support Claude Code, Codex and Antigravity.");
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
    const target = rounds.find((r) => r.number === supersedes);
    // The words being replaced, including any that the target itself had replaced.
    const replaced = target ? rounds.filter((r) => r === target || r.supersededBy === target.number) : [];
    const group = rounds[0]?.members;
    const peers = input.record ? [] : targets(me, input.to, group, io.resolve);
    if (!peers.length && !(group && (own || input.record)))
      throw new Error("Choose another session with --to. To add the user's words without asking anyone, use room note.");
    const members = group ?? [me, ...peers];
    const roomId = input.roomId ?? randomUUID();
    const forMember = context(rounds.map((r) => (replaced.includes(r) ? { ...r, supersededBy: number } : r)), peers, io.inspect);
    const tasks = peers.map((peer) => ({ peer, messageId: randomUUID(), history: forMember(peer.id) }));
    const result = change((db) => {
      const concurrent = existing();
      if (concurrent) return concurrent;
      const now = db.prepare("SELECT max(number) AS last FROM room_rounds WHERE room=?").get(roomId)?.last;
      if (input.roomId && !now) throw new Error("This discussion expired.");
      if (input.following) requireFollowing(me, roomId);
      // Someone else spoke or corrected a round while the quotes were being collected.
      if (Number(now ?? 0) !== (last ?? 0)) return undefined;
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
      if (input.follow) followRoom(me, roomId);
      return { round: { id, roomId, number, created, ...data } as Round, reused: false };
    });
    if (!result) continue;
    if (!result.reused) {
      const numbers = replaced.map((r) => r.number);
      await Promise.all(tasks.map(({ peer, messageId, history }) => io.send(peer, messageId, prompt(result.round, history, numbers), files)));
    }
    return result;
  }
}
