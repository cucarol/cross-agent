import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { messageIdPattern } from "./receipts.ts";
import { ask, listRooms, readRoom, type Delivery, type Round } from "./rooms.ts";
import { detectSender } from "./sender.ts";
import { Refused } from "./types.ts";

export const roomUsage = `  cross-agent room start --to <session id> [--to <session id>]... [options] <text>
  cross-agent room ask <room id> [--to <member id>]... [options] <text>
      Ask in the original conversations. Includes this session without waking it.
      Options: --own <your public view>, --file <path>..., --wait <seconds>, --id <uuid>, --json.
      A follow-up asks the other members by default. --to selects speakers. All members can read it.
  cross-agent room list [--json]
  cross-agent room read <room id> [--round <number> | --all] [--wait <seconds>] [--json]
      Read the last three rounds by default. A wait follows the newest selected round.`;

const invalid = (message: string): never => { throw new Refused(message, "room-usage"); };

function parseRoom(args: string[]) {
  const [action, ...rest] = args;
  const asking = action === "start" || action === "ask";
  const reading = action === "read";
  if (!asking && !reading && action !== "list") invalid(roomUsage);
  const parsed = parseArgs({
    args: rest,
    options: {
      json: { type: "boolean" },
      wait: { type: "string" },
      all: { type: "boolean" },
      round: { type: "string" },
      id: { type: "string" },
      own: { type: "string" },
      to: { type: "string", multiple: true },
      file: { type: "string", multiple: true },
    },
    allowPositionals: true,
    tokens: true,
  });
  const allowed = new Set(["json", ...(asking ? ["to", "file", "id", "own", "wait"] : reading ? ["round", "all", "wait"] : [])]);
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (!allowed.has(token.name)) invalid(`Unexpected option ${token.rawName} for room ${action}.`);
    if (token.name !== "to" && token.name !== "file") allowed.delete(token.name);
  }
  const { values, positionals } = parsed;
  const roomId = action === "ask" || reading ? positionals.shift() : undefined;
  if ((reading || action === "ask") && !messageIdPattern.test(roomId ?? "")) invalid("Provide the full room id from room list.");
  if (positionals.length !== Number(asking)) invalid(roomUsage);
  const wait = values.wait ?? "0";
  const until = Date.now() + Number(wait) * 1000;
  if (!/^\d+$/.test(wait) || !Number.isSafeInteger(until)) invalid("--wait takes a non-negative integer in seconds.");
  if (values.round !== undefined && (values.all || !/^[1-9]\d*$/.test(values.round) || !Number.isSafeInteger(Number(values.round))))
    invalid("Choose --all or --round followed by a positive number.");
  if (values.id !== undefined && !messageIdPattern.test(values.id)) invalid("--id takes a lowercase UUID.");
  if (values.to?.some((s) => !s.trim()) || (values.own !== undefined && !values.own.trim())) invalid("Do not leave --to or --own empty.");
  const question = positionals[0] === "-" ? readFileSync(0, "utf8") : positionals[0];
  if (asking && !question.trim()) invalid("A discussion needs a question.");
  return { action, roomId, question, until, ...values };
}

async function report(round: Round, io: Delivery, until: number) {
  const replies = await Promise.all(round.requests.map(async ({ to, messageId }) => {
    const result = await io.wait(messageId, until);
    const { state, detail, error, reason, answer } = result;
    return { to, messageId, state, answer, detail: error ?? detail, reason };
  }));
  const { id, number, created, from, question, own } = round;
  return { id, number, at: new Date(created).toISOString(), from, question, own, replies };
}

export async function roomCommand(args: string[], io: Delivery) {
  try {
    const p = parseRoom(args);
    const { id, host } = detectSender();
    if (!id || !host || host === "dsh") throw new Error("Run room from a Claude Code, Codex or Antigravity session.");
    const me = { id, host };
    if (p.action === "list") {
      const list = listRooms(me);
      if (p.json) console.log(JSON.stringify(list));
      else for (const r of list) console.log(`${r.roomId}  #${r.number}  ${r.members.map((m) => m.host).join(", ")}  ${r.topic.replace(/\s+/g, " ")}`);
      return 0;
    }
    let selected: Round[];
    let reused = false;
    if (p.action === "read") {
      selected = readRoom(me, p.roomId!, p.all ? "all" : p.round ? Number(p.round) : undefined);
    } else {
      const result = await ask(me, { id: p.id, roomId: p.roomId, question: p.question, files: p.file ?? [], to: p.to ?? [], own: p.own }, io);
      selected = [result.round];
      reused = result.reused;
    }
    const { roomId, members } = selected[0];
    const rounds = await Promise.all(selected.map((r, i) => report(r, io, i === selected.length - 1 ? p.until : 0)));
    if (p.json) console.log(JSON.stringify({ roomId, members, rounds, reused }));
    else {
      const label = (who: string) => members.find((m) => m.id === who)!.host + " " + who;
      console.log(`Room ${roomId}${reused ? " (already asked)" : ""}`);
      for (const r of rounds) {
        console.log(`#${r.number} via ${label(r.from)}\n${r.question}`);
        if (r.own) console.log(`${label(r.from)}  ${r.own}`);
        for (const reply of r.replies) console.log(`${label(reply.to)}  ${reply.answer ?? [reply.state, reply.detail].filter(Boolean).join(" · ")}`);
      }
    }
    if (p.action === "read") return 0;
    const missing = rounds[0].replies.filter((r) => !r.answer);
    if (missing.some((r) => ["failed", "aborted", "held"].includes(r.state))) return 1;
    return missing.length ? 3 : 0;
  } catch (e) {
    const detail = (e as Error).message;
    if (args.includes("--json")) console.log(JSON.stringify({ state: "failed", detail, ...(e instanceof Refused && { reason: e.reason }) }));
    else console.error(detail);
    const usage = (e instanceof Refused && e.reason === "room-usage") || (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS");
    return usage ? 2 : 1;
  }
}
