import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { messageIdPattern } from "./receipts.ts";
import { currentRoom, enterRoom, followRoom, pauseRoom } from "./room-focus.ts";
import { focusReport, printFocus } from "./room-view.ts";
import { catchup, printCatchup } from "./room-catchup.ts";
import { evidence, printStatus, roomStatus } from "./room-status.ts";
import { historical, replaceAcrossRooms, reportLine, reportWork, ask, listRooms, roomInfo, markRead, numbers, readRoom, type Delivery, type Round } from "./rooms.ts";
import { editChannels } from "./room-channels.ts";
import { detectSender } from "./sender.ts";
import { Refused } from "./types.ts";

export const roomUsage = `  cross-agent room create <name> --to <session id> [--to <session id>]... [--json]
      Choose a named group without sending a question. This session joins automatically.
  cross-agent room channels <room id> [--off <id> | --on <id> | --only <id>... | --all | --none] [--json]
      Choose who receives future messages from this session in this named group. Use full member ids.
  cross-agent room start --to <session id> [--to <session id>]... [options] <text>
  cross-agent room ask <room id> [--only <member id>]... [--to <member id>]... [options] <text>
      Ask in the original conversations. Includes this session without waking it.
      Options: --own <your public view>, --file <path>..., --wait <seconds>, --id <uuid>, --json.
      A follow-up asks the other members by default. --to selects speakers within the audience. It does not change who can read the question.
      In a named Mesh, --only limits this round to you and the listed enabled sessions. Saved channels stay as they were.
      On a follow-up, --opinions none or --opinions <round> limits which replies travel with the question.
      --supersedes <round> replaces the user's words in that round. The old round stays readable.
  cross-agent room note <room id> [--only <member id>]... [--supersedes <round>] [--own <your public view>] [--id <uuid>] [--json] <text>
      Record the user's words without asking anyone. Later questions can quote them within this audience.
  cross-agent room follow <room id> [--json]
  cross-agent room current [--json]
  cross-agent room pause [--json]
      The room the user chose for this session. start --follow chooses the new room. With --following,
      ask and note are refused unless this session still follows that room.
  cross-agent room list [--json]
  cross-agent room catchup [<room id>] [--peek] [--json]
      Preview new words, corrections and reports plus open items. Defaults to the followed room.
      --peek leaves previews unseen. A preview never marks the full text read.
  cross-agent room status <room id> [--json]
  cross-agent room replace <old room id> --round <number> --with <new room id>:<number> [--json]
  cross-agent room report <room id> --round <number> [--note <text>] [--json] <working|verifying|blocked|partial|declined|completed>
  cross-agent room read <room id> [--round <number> | --all] [--wait <seconds>] [--json]
      Read the last three rounds by default. A wait follows the newest selected round.`;

const invalid = (message: string): never => { throw new Refused(message, "room-usage"); };

function parseRoom(args: string[]) {
  const [action, ...rest] = args;
  const creating = action === "create";
  const asking = action === "start" || action === "ask";
  const noting = action === "note";
  const reading = action === "read";
  const routing = action === "channels";
  const replacing = action === "replace";
  const reporting = action === "report";
  const overview = action === "status";
  const catching = action === "catchup";
  if (!catching && !overview && !replacing && !reporting && !creating && !asking && !noting && !reading && !routing && !["list", "follow", "current", "pause"].includes(action)) invalid(roomUsage);
  const parsed = parseArgs({
    args: rest,
    options: {
      json: { type: "boolean" },
      peek: { type: "boolean" },
      wait: { type: "string" },
      all: { type: "boolean" },
      none: { type: "boolean" },
      on: { type: "string", multiple: true },
      off: { type: "string", multiple: true },
      only: { type: "string", multiple: true },
      round: { type: "string" },
      id: { type: "string" },
      own: { type: "string" },
      to: { type: "string", multiple: true },
      file: { type: "string", multiple: true },
      with: { type: "string" },
      note: { type: "string" },
      supersedes: { type: "string" },
      opinions: { type: "string" },
      follow: { type: "boolean" },
      following: { type: "boolean" },
    },
    allowPositionals: true,
    tokens: true,
  });
  const allowed = new Set(["json",
    ...(catching ? ["peek"] : []),
    ...(replacing ? ["round", "with"] : reporting ? ["round", "note"] : []),
    ...(routing ? ["on", "off", "only", "all", "none"] : creating ? ["to"] : asking ? ["to", "file", "id", "own", "wait"] : noting ? ["id", "own"] : reading ? ["round", "all", "wait"] : []),
    ...(action === "ask" ? ["opinions"] : []),
    ...(action === "start" ? ["follow"] : action === "ask" || noting ? ["supersedes", "following", "only"] : [])]);
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (!allowed.has(token.name)) invalid(`Unexpected option ${token.rawName} for room ${action}.`);
    if (!["to", "file", "on", "off", "only"].includes(token.name)) allowed.delete(token.name);
  }
  const { values, positionals } = parsed;
  const named = replacing || reporting || overview || action === "ask" || noting || reading || routing || action === "follow";
  const roomId = named || catching ? positionals.shift() : undefined;
  if ((named || roomId !== undefined) && !messageIdPattern.test(roomId ?? "")) invalid("Provide the full room id from room list.");
  if (positionals.length !== Number(creating || asking || noting || reporting) || (creating && !values.to?.length)) invalid(roomUsage);
  const wait = values.wait ?? "0";
  const until = Date.now() + Number(wait) * 1000;
  if (!/^\d+$/.test(wait) || !Number.isSafeInteger(until)) invalid("--wait takes a non-negative integer in seconds.");
  const isRound = (n: string) => /^[1-9]\d*$/.test(n) && Number.isSafeInteger(Number(n));
  if ((replacing || reporting) && !values.round) invalid("Provide --round <number>.");
  const [destination, number, extra] = (values.with ?? "").split(":");
  if (replacing && (!messageIdPattern.test(destination) || !isRound(number) || extra !== undefined))
    invalid("Provide --with <room-id>:<round>.");
  if (values.round !== undefined && (values.all || !isRound(values.round))) invalid("Choose --all or --round followed by a positive number.");
  if (values.opinions !== undefined && values.opinions !== "none" && !isRound(values.opinions))
    invalid("--opinions takes none or a positive round number.");
  if (values.supersedes !== undefined && !isRound(values.supersedes)) invalid("--supersedes takes the number of the round to replace.");
  if (values.id !== undefined && !messageIdPattern.test(values.id)) invalid("--id takes a lowercase UUID.");
  if (values.to?.some((s) => !s.trim()) || (values.own !== undefined && !values.own.trim())) invalid("Do not leave --to or --own empty.");
  const question = !creating && positionals[0] === "-" ? readFileSync(0, "utf8") : positionals[0];
  if ((asking || noting) && !question.trim()) invalid("A discussion needs a question.");
  const opinions = values.opinions === undefined || values.opinions === "none" ? values.opinions : Number(values.opinions);
  return { ...values, destination, number, action, roomId, question, until, opinions, supersedes: values.supersedes === undefined ? undefined : Number(values.supersedes) } as const;
}

async function report(round: Round, io: Delivery, until: number) {
  const replies = await Promise.all(round.requests.map(async ({ to, messageId }) => {
    const result = await io.wait(messageId, historical(round) ? 0 : until);
    const { state, detail, error, reason, answer } = result;
    return { to, messageId, state, ...evidence(result), answer, detail: error ?? detail, reason };
  }));
  const { id, number, created, from, question, own, supersedes, replaces } = round;
  return { id, number, reports: round.reports, movedTo: round.movedTo, at: new Date(created).toISOString(), from, question, own, ...(round.audience && {audience: round.audience}), supersedes, replaces, supersededBy: undefined as number | undefined, replies };
}

export async function roomCommand(args: string[], io: Delivery) {
  try {
    const p = parseRoom(args);
    const { id, host } = detectSender();
    if (!id || !host) throw new Error("Run room from a Claude Code, Codex or Antigravity session.");
    const me = { id, host };
    if (p.action === "catchup") {
      const followed = () => {
        const f = currentRoom(me);
        if (f && !f.paused) return f.roomId;
      };
      const roomId = p.roomId ?? followed();
      if (!roomId) throw new Refused("No active room. Provide a room id from room list.", "room-not-followed");
      const page = catchup(me, roomId, io.inspect);
      if (!p.roomId && followed() !== roomId) throw new Refused("Room selection changed. Check room current.", "room-not-followed");
      if (p.json) console.log(JSON.stringify(page.summary));
      else printCatchup(page);
      if (!p.peek && page.lines.length) markRead(me, roomId, page.lines);
      return 0;
    }
    if (p.action === "status") {
      const summary = roomStatus(me, p.roomId!, io.inspect);
      if (p.json) console.log(JSON.stringify(summary));
      else printStatus(summary);
      return 0;
    }
    if (p.action === "replace" || p.action === "report") {
      const ref = { roomId: p.roomId!, number: Number(p.round) };
      if (p.action === "replace") {
        const movedTo = { roomId: p.destination, number: Number(p.number) };
        await replaceAcrossRooms(me, ref, movedTo);
        console.log(p.json ? JSON.stringify({ ...ref, movedTo }) : `#${ref.number} replaced by ${movedTo.roomId} #${movedTo.number}`);
      } else {
        const work = reportWork(me, ref, p.question, p.note);
        console.log(p.json ? JSON.stringify({ ...ref, me, work }) : `Reported ${work.state} for #${ref.number}`);
      }
      return 0;
    }
    if (p.action === "channels") {
      const result = editChannels(me,p.roomId!,p);
      if (p.json) console.log(JSON.stringify(result));
      else for (const c of result.channels) console.log(`${c.enabled ? "On" : "Off"}  ${c.host} ${c.id}`);
      return 0;
    }
    if (p.action === "list") {
      const list = listRooms(me);
      if (p.json) console.log(JSON.stringify(list));
      else for (const r of list) console.log(`${r.roomId}  #${r.number}  ${r.members.map((m) => m.host).join(", ")}  ${r.topic.replace(/\s+/g, " ")}`);
      return 0;
    }
    if (p.action === "create" || p.action === "follow" || p.action === "pause" || p.action === "current") {
      const focus = p.action === "create" ? enterRoom(me, p.question, p.to!, io.resolve)
        : p.action === "follow" ? followRoom(me, p.roomId!) : p.action === "pause" ? pauseRoom(me) : currentRoom(me);
      const room = focusReport(me, focus, p.action === "current" || p.action === "follow" ? io.resolve : undefined);
      if (p.json) console.log(JSON.stringify(room ?? null));
      else printFocus(room);
      return 0;
    }
    let selected: Round[];
    let reused = false;
    if (p.action === "read") {
      selected = readRoom(me, p.roomId!, p.all ? "all" : p.round ? Number(p.round) : undefined);
    } else {
      const result = await ask(me, { id: p.id, roomId: p.roomId, question: p.question, files: p.file ?? [], to: p.to ?? [], own: p.own,
        only: p.only, record: p.action === "note", opinions: p.opinions, supersedes: p.supersedes, follow: p.follow, following: p.following }, io);
      selected = [result.round];
      reused = result.reused;
    }
    const { roomId, members } = selected[0] ?? roomInfo(me, p.roomId!);
    const rounds = await Promise.all(selected.map((r, i) => report(r, io, i === selected.length - 1 ? p.until : 0)));
    const fresh = new Map(readRoom(me, roomId, "all").map(r => [r.id, r]));
    for (const r of rounds) {
      const now = fresh.get(r.id);
      if (!now) throw new Refused("Round expired while waiting.", "room-not-found");
      r.supersededBy = now.supersededBy;
      r.movedTo = now.movedTo;
      r.reports = now.reports;
    }
    if (p.json) console.log(JSON.stringify({ roomId, memberCount: members.length, members, rounds, reused }));
    else {
      const label = (who: string) => members.find((m) => m.id === who)!.host + " " + who;
      console.log(`Room ${roomId} · ${members.length} peers${reused ? " (already asked)" : ""}`);
      for (const r of rounds) {
        const link = r.movedTo ? ` (replaced by ${r.movedTo.roomId} #${r.movedTo.number})` : r.supersededBy ? ` (replaced by #${r.supersededBy})` : r.replaces ? ` (replaces ${numbers(r.replaces)})` : "";
        const scope = r.audience && r.audience.length < members.length ? " [only " + r.audience.map(m => label(m.id)).join(", ") + "]" : "";
        console.log(`#${r.number} via ${label(r.from)}${link}${scope}\n${r.question}`);
        if (r.own) console.log(`${label(r.from)}  (own) ${r.own}`);
        for (const [who, work] of Object.entries(r.reports ?? {}))
          console.log(`${label(who)}  reported ${work.state} at ${work.at}${work.note ? " — " + work.note : ""}`);
        for (const reply of r.replies) console.log(`${label(reply.to)}  ${reply.answer ?? [reply.receipt.delivery, "turn " + reply.receipt.turn, reply.receipt.handling, reply.detail].filter(Boolean).join(" · ")}`);
      }
    }
    markRead(me, roomId, rounds.flatMap((r) => [
      r.id, r.id + "/own", ...(r.movedTo ? [r.id + "/moved"] : []),
      ...r.replies.filter((x) => x.answer).map((x) => x.messageId),
      ...Object.entries(r.reports ?? {}).map(([who, work]) => reportLine(r.id, who, work)),
    ]));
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
