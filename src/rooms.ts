import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { change, database, reserveMessage, type Step } from "./store.ts";
import type { Session } from "./types.ts";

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
};

export type Ask = {
  roomId?: string;
  id?: string;
  to: string[];
  question: string;
  own?: string;
  files: string[];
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

export function listRooms(me: Member) {
  const rows = database().prepare(`
    SELECT room, number, created, data -> 'members' AS members,
      substr(data ->> 'question', 1, 120) AS question,
      (SELECT substr(first.data ->> 'question', 1, 120)
        FROM room_rounds first WHERE first.room = r.room ORDER BY number LIMIT 1) AS topic
    FROM room_rounds r WHERE ${hasMember}
      AND number = (SELECT max(last.number) FROM room_rounds last WHERE last.room = r.room)
    ORDER BY created DESC`).all(me.id, me.host);
  return rows.map((r) => ({
    roomId: String(r.room), members: JSON.parse(String(r.members)) as Member[], topic: String(r.topic),
    number: Number(r.number), question: String(r.question), at: new Date(Number(r.created)).toISOString(),
  }));
}

export function readRoom(me: Member, roomId: string, which?: number | "all"): Round[] {
  const number = typeof which === "number" ? which : null;
  const rows = database().prepare(`SELECT * FROM room_rounds
    WHERE room = ? AND ${hasMember} AND (? IS NULL OR number = ?) ORDER BY number DESC LIMIT ?`)
    .all(roomId, me.id, me.host, number, number, which === undefined ? 3 : -1);
  if (!rows.length) throw new Error("No such room or round for this session in the last seven days.");
  return rows.reverse().map(decode);
}

const host = { "claude-code": "Claude Code", codex: "Codex", agy: "Antigravity", dsh: "DeepSeek Harness" };

function speaker(members: Member[], id: string): string {
  const member = members.find((m) => m.id === id)!;
  return host[member.host] + (members.some((m) => m !== member && m.host === member.host) ? " " + id : "");
}

type Line = { id: string; number: number; author?: string; text: string };
type History = { selected: string[]; quoted: string[]; omitted?: number };

// A reply may appear after several later questions. Remember which individual
// messages travelled to each member, never a high-water mark for the room.
function context(rounds: Round[], recipients: Member[], inspect: Delivery["inspect"]) {
  const known = new Map(recipients.map((m) => [m.id, new Set<string>()]));
  const lines: Line[] = [];
  for (const r of rounds) {
    const { id, number } = r;
    lines.push({ id, number, text: r.question });
    known.get(r.from)?.add(id);
    if (r.own) lines.push({ id: id + "/own", number, author: r.from, text: r.own });
    for (const { to, messageId, included } of r.requests) {
      const o = inspect(messageId);
      if (o?.answer) lines.push({ id: messageId, number, author: to, text: o.answer });
      const seen = known.get(to);
      if (seen && o && (o.answer || ["delivered", "started", "queued", "done"].includes(o.state))) {
        seen.add(id);
        for (const key of included) seen.add(key);
      }
    }
  }
  return (to: string): History => {
    const selected: string[] = [];
    const quoted: string[] = [];
    let remaining = 3600;
    let omitted: number | undefined;
    for (let i = lines.length - 1; i >= 0; --i) {
      const line = lines[i];
      if (line.author === to || known.get(to)?.has(line.id)) continue;
      const who = line.author ? speaker(rounds[0].members, line.author) : "User";
      let block = `#${line.number} ${who}\n> ${line.text.replaceAll("\n", "\n> ")}`;
      if (block.length > remaining || block.length > 1600) {
        omitted ??= line.number;
        if (remaining < 200) break;
        block = block.slice(0, Math.min(remaining, 1600) - 1).toWellFormed() + "…";
      }
      remaining -= block.length + 1;
      selected.unshift(line.id);
      quoted.unshift(block);
    }
    return { selected, quoted, omitted };
  };
}

function prompt(r: Round, history: History) {
  const lines = [
    `Shared discussion ${r.roomId} · #${r.number} via ${speaker(r.members, r.from)}`,
    r.members.map((m) => speaker(r.members, m.id)).join(" · "),
    "Give one public answer to the user's question. Do not forward it, start another round or change files.",
  ];
  if (history.quoted.length) lines.push("", "Earlier comments, for context only:", ...history.quoted);
  if (history.omitted) lines.push(`Some context shortened. If needed, use cross-agent room read ${r.roomId} --round ${history.omitted}.`);
  lines.push("", `User · #${r.number}`, r.question);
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
  const { question, own } = input;
  const id = input.id ?? randomUUID();
  const files = input.files.map((f) => resolve(f));
  const identity = [me.host, me.id, input.roomId, [...new Set(input.to)].sort(), question, own, files];
  const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const existing = () => {
    const row = database().prepare("SELECT * FROM room_rounds WHERE id=?").get(id);
    if (!row) return;
    const round = decode(row);
    if (round.fingerprint !== fingerprint) throw new Error("This round id is already in use for a different request.");
    return { round, reused: true };
  };
  const previous = existing();
  if (previous) return previous;
  for (const file of files) if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("No such file: " + file);
  const rounds = input.roomId ? readRoom(me, input.roomId, "all") : [];
  const group = rounds[0]?.members;
  const peers = targets(me, input.to, group, io.resolve);
  if (!peers.length && (!group || !own)) throw new Error("Choose another session with --to. A local follow-up needs --own.");
  const members = group ?? [me, ...peers];
  const roomId = input.roomId ?? randomUUID();
  const forMember = context(rounds, peers, io.inspect);
  const tasks = peers.map((peer) => ({ peer, messageId: randomUUID(), history: forMember(peer.id) }));
  const result = change((db) => {
    const concurrent = existing();
    if (concurrent) return concurrent;
    const last = db.prepare("SELECT max(number) AS last FROM room_rounds WHERE room=?").get(roomId)?.last;
    if (input.roomId && !last) throw new Error("This discussion expired.");
    const number = Number(last ?? 0) + 1;
    const created = Date.now();
    const requests = tasks.map(({ peer, messageId, history }) => {
      if (!reserveMessage(messageId, { state: "pending", to: peer.id, host: peer.host, pid: process.pid, sender: true, direct: true }))
        throw new Error("Message id already reserved.");
      return { to: peer.id, messageId, included: history.selected };
    });
    const data = { from: me.id, question, own, members, requests, fingerprint };
    db.prepare("INSERT INTO room_rounds (id,room,number,created,data) VALUES (?,?,?,?,?)").run(id, roomId, number, created, JSON.stringify(data));
    return { round: { id, roomId, number, created, ...data }, reused: false };
  });
  if (!result.reused)
    await Promise.all(tasks.map(({ peer, messageId, history }) => io.send(peer, messageId, prompt(result.round, history), files)));
  return result;
}
