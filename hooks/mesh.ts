import type { EngineInterface, Register } from "claude-code";
import { authored } from "./authored.ts";
import { stateMode } from "./mode.ts";
import { workNotice } from "./work.ts";

type Choice = { name: string; room: string };
type Channel = { id: string; host: string; enabled: boolean };
type Group = Choice & { revision: number; channels: Channel[] };
type Window = { session: string; lease: number; group?: Group };
type Reply = Partial<Group> & {
  names?: Record<string, string>;
  empty?: boolean;
  off?: boolean;
  choices?: Choice[];
  notice?: string;
  sent?: boolean;
};
let active: Window | undefined;
let choices: Choice[] = [];
let note = "";
let details = false;
let names: Record<string, string> = {};
let editing = false;
let change = 0;
let lease = 0;
let last: Promise<unknown> = Promise.resolve();

async function host(
  $: EngineInterface,
  action: "enter" | "leave" | "show" | "say" | "channel",
  data: object,
): Promise<Reply> {
  await stateMode($);
  const ran = await $.process.run(["node", $.plugin.root + "/bin/cross-agent.mjs", "mesh-host", action], {
    stdin: JSON.stringify({ host: "claude-code", ...data }),
    timeoutMs: 5000,
  });
  if (ran.exitCode || ran.isStdoutTruncated) throw new Error("No reply from cross-agent.");
  return JSON.parse(ran.stdout);
}

function redraw($: EngineInterface, status = "") {
  note = status;
  $.ui.invalidate("ui.render");
}

// Disarm before the first await. A late click, reply or send cannot undo a later leave.
async function choose($: EngineInterface, name = "", choice?: string) {
  const mine = ++change;
  names = {};
  details = editing = false;
  active = undefined;
  choices = [];
  redraw($);
  const session = await $.session.id();
  const now = await $.clock.now();
  if (mine !== change) return "Mesh selection changed.";
  const request = { session, lease: (lease = Math.max(lease + 1, now)) };
  if (name === "leave") {
    await host($, "leave", request).catch(() => {});
    return "Mesh is off. Messages stay here.";
  }
  const r = await host($, "enter", { ...request, name, choice }).catch((): Reply => ({}));
  if (mine !== change) return "Mesh selection changed.";
  const group = selected(r);
  if (group) active = { ...request, group };
  else if (r.empty) active = request;
  else choices = r.choices ?? [];
  redraw($);
  if (active) return active.group ? "Mesh · " + title(active.group) : "Mesh · Tell Claude who to invite.";
  return [r.notice ?? "Mesh is off. Could not reach cross-agent.", ...choices.map((c) => c.name)].join("\n");
}

function selected(r: Reply): Group | undefined {
  if (!r.room || !r.name || r.revision === undefined || !r.channels?.length) return;
  return { room: r.room, name: r.name, channels: r.channels, revision: r.revision };
}

function title(group: Group) {
  const open = group.channels.filter((c) => c.enabled).length;
  return open === group.channels.length ? group.name : group.name + " · " + (open + 1) + "/" + (group.channels.length + 1);
}

function update($: EngineInterface, at: Window, r: Reply) {
  if (at !== active) return;
  const group = selected(r);
  if (r.off || (at.group && r.empty)) {
    change++;
    details = false;
    active = undefined;
  } else if (group && (at.group?.room !== group.room || at.group.revision !== group.revision)) {
    change++;
    if (at.group?.room !== group.room) {
      details = false;
      names = {};
    }
    active = { session: at.session, lease: at.lease, group };
  }
  redraw($, r.sent ? "" : r.notice);
  if (r.notice) void $.ui.toast(r.notice);
}

async function toggle($: EngineInterface, at: Window, peer: Channel) {
  if (at !== active || !at.group || editing) return;
  editing = true;
  redraw($, "Updating…");
  const group = at.group;
  const r = await host($, "channel", {
    session: at.session,
    lease: at.lease,
    room: group.room,
    revision: group.revision,
    peer: peer.id,
    enabled: !peer.enabled,
  }).catch((): Reply => ({ off: true, notice: "Mesh is off. Check recipients before rejoining." }));
  if (at !== active) return;
  editing = false;
  update($, at, r);
}

function peerLabel(m: Channel, peers: Channel[]) {
  const label = m.host === "claude-code" ? "Claude Code" : m.host === "agy" ? "Gemini" : "Codex";
  const others = peers.filter((p) => p.host === m.host && p.id !== m.id);
  const name = names[m.id];
  const which = name && !others.some((c) => names[c.id] === name) ? name : m.id.slice(-8);
  return label + (others.length ? " · " + which : "") + (m.enabled ? " · On" : " · Off");
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    change++;
    active = undefined;
    choices = [];
    details = editing = false;
    note = "";
    names = {};
    await $.command.register({
      name: "mesh",
      immediate: true,
      argumentHint: "[name | leave]",
      description: "Share your next messages with a group. /mesh leave stops sharing.",
    });
    return next(e);
  });

  on("tool.call", { tool: ["Bash", "PowerShell", "Monitor"] }, async ($, e, next) => {
    await stateMode($);
    return next(e);
  });

  on("command.run", { command: "mesh" }, async ($, e) => {
    if (e.origin.kind !== "composer") return { text: "Use /mesh from the message box." };
    return { text: await choose($, e.args.trim()) };
  });

  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    if (e.props.hasSurvey || (!active && !choices.length)) return next(e);
    const { Box, Button, Text } = $.ui.resolve(e);
    const stamp = change;
    const pick = (label: string, key: string, name: string, room?: string) =>
      Button({
        key,
        label,
        onPress: async () => {
          if (change !== stamp) return;
          const text = await choose($, name, room);
          if (!active && !choices.length) void $.ui.toast(text);
        },
      });
    const exit = pick(active ? "Leave" : "Cancel", "mesh-exit", "leave");
    if (!active)
      return Box({
        flexDirection: "column",
        children: [...choices.map((c) => pick(c.name, "mesh-" + c.room, "", c.room)), exit],
      });
    const at = active,
      group = at.group;
    const top = Box({
      flexDirection: "row",
      gap: 1,
      children: [
        Text({ children: "Mesh" }),
        group
          ? Button({
              key: "mesh-group",
              label: title(group),
              onPress: async () => {
                if (at !== active || editing) return;
                details = !details;
                $.ui.invalidate("ui.render");
                if (!details || new Set(group.channels.map((c) => c.host)).size === group.channels.length) return;
                const r = await host($, "show", {
                  session: at.session,
                  lease: at.lease,
                  room: group.room,
                  details: true,
                }).catch(() => undefined);
                if (at !== active || !details || !r?.names || r.room !== group.room) return;
                names = r.names;
                $.ui.invalidate("ui.render");
              },
            })
          : Text({ children: "Waiting for a group" }),
        exit,
        ...(note ? [Text({ dimColor: true, children: note })] : []),
      ],
    });
    if (!details || !group) return top;
    return Box({
      flexDirection: "column",
      children: [
        top,
        ...group.channels.map((c) =>
          Button({
            key: "mesh-peer-" + c.id,
            label: peerLabel(c, group.channels),
            onPress: () => toggle($, at, c),
          }),
        ),
        pick("Switch group", "mesh-switch", ""),
      ],
    });
  });

  // A group the person asked Claude to create or follow becomes visible here.
  on("turn.complete", async ($, e, next) => {
    const at = active;
    if (at && !e.agentId) {
      const r = await host($, "show", { session: at.session, lease: at.lease }).catch(
        (): Reply => ({ off: true, notice: "Mesh is off. Could not verify the group." }),
      );
      if (!editing && (r.off || r.room !== at.group?.room || r.revision !== at.group?.revision)) update($, at, r);
    }
    return next(e);
  });

  on("prompt.submit", async ($, e, next) => {
    const at = active;
    if (!at) {
      const note = await workNotice($, e).catch(() => undefined);
      return next(note ? { ...e, context: [...(e.context ?? []), note] } : e);
    }
    const words = authored(e);
    if (!words) return next(e);
    const adjusting = editing;
    const prior = last;
    let done = () => {};
    last = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      if (at.session !== (await $.session.id())) {
        if (active === at) {
          active = undefined;
          redraw($);
        }
        return next(e);
      }
      // A desktop tool can consume later text before a queued /mesh leave runs.
      const busy = e.turnId && (await $.env.get("CLAUDE_CODE_ENTRYPOINT")) !== "cli";
      const quiet = at.group?.channels.every((c) => !c.enabled);
      const local =
        "local" in words
          ? words.local
          : adjusting
            ? "Recipients are changing."
            : busy
              ? "Wait until Claude finishes."
              : quiet
                ? "All channels are off."
                : undefined;
      const context = local
        ? "This line is local. Do not forward it. Use cross-agent for requested channel changes."
        : !at.group
          ? "Mesh is waiting for a group. Use cross-agent to create the requested group, then ask the opening question once if there is one. Clarify unknown recipients first."
          : "Mesh delivers this line. Do not resend. For a requested audience change, use cross-agent room channels first. Pause for a private chat here.";
      const entered = await next({ ...e, context: [...(e.context ?? []), context] });
      await prior;
      if (entered.drop !== undefined) return entered;
      if (at !== active) {
        void $.ui.toast("Not sent. Mesh changed.");
        return entered;
      }
      if (local || !("text" in words) || entered.text !== e.text) {
        if (/^\s*\/(?:[\w-]+:)?mesh\b/.test(e.text)) void $.ui.toast(await choose($, "leave"));
        else update($, at, { notice: "Not sent. " + (local ?? "The input changed.") });
        return entered;
      }
      if (!at.group) return entered;
      const result = await host($, "say", {
        session: at.session,
        lease: at.lease,
        room: at.group.room,
        revision: at.group.revision,
        text: words.text,
      }).catch((): Reply => ({ notice: "Delivery unconfirmed. Check the group before repeating." }));
      update($, at, result);
      return entered;
    } finally {
      done();
    }
  });
};
