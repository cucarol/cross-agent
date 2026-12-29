import { askHost, hostLabels, type Options, openClaude, openCodex, printed, readHostArgs, type Running, type SignIn, signInNote, text, Unanswered, unclear } from "./models.ts";
import type { Host } from "./types.ts";

export type Window = {
  // The length in words, or the host's own name for it.
  window: string;
  minutes?: number;
  // The model or group of models it counts. Absent when it counts them all.
  appliesTo?: string;
  // Absent when the host gives no figure, or gives one for a window that has since reset.
  remainingPercent?: number;
  // Absent when the host does not say, as for a window nobody has used yet.
  resetsAt?: string;
};

type Read = {
  state: "read";
  plan?: string;
  // When the host says its figures are from. Absent when it does not say.
  asOf?: string;
  // Whether the host refuses ordinary use now. Absent when it does not say; full windows do not prove it.
  blocked?: boolean;
  windows: Window[];
  limits: string[];
};
// no-limits: this sign-in has no plan limits to read, as with an API key.
type Unread = { state: "signed-out" | "no-limits" | Unanswered["state"]; detail: string };
type Answer = (Read | Unread) & Pick<SignIn, "credential">;
export type HostQuota = { host: Host; source: string; profiles?: string[] } & SignIn & (Read | Unread);

const signedOut: Unread = { state: "signed-out", detail: "Nobody is signed in to the host's command line." };
const noLimits: Unread = { state: "no-limits", detail: "The host reports no plan limits for this sign-in, as with an API key." };
const notCounted = "Credits, extra usage and workspace spending limits are not included.";

// Hosts write "no reset yet" as a date at or before 1970.
function date(v: unknown): string | undefined {
  const at = typeof v === "number" ? v * 1000 : typeof v === "string" ? Date.parse(v) : NaN;
  return at > 0 && at < 8.64e15 ? new Date(at).toISOString() : undefined;
}

function span(minutes: number): string {
  const [n, unit] = minutes % 1440 === 0 ? [minutes / 1440, "day"] : minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function windowOf(length: unknown, remaining: unknown, reset: unknown, appliesTo?: string): Window {
  const minutes = typeof length === "number" && length > 0 ? length : undefined;
  const resetsAt = date(reset);
  const known = typeof remaining === "number" && remaining <= 100 && !(resetsAt && Date.parse(resetsAt) <= Date.now());
  return {
    window: minutes ? span(minutes) : text(length) ?? "window of unstated length", minutes, appliesTo,
    remainingPercent: known ? Math.round(Math.max(0, remaining) * 10) / 10 : undefined, resetsAt,
  };
}
const unused = (percent: unknown) => (typeof percent === "number" ? 100 - percent : undefined);

async function askCodex(running: Running): Promise<Answer> {
  const { call, signedIn, credential, accountType } = await openCodex(running);
  if (signedIn === false) return { ...signedOut, credential };
  if (typeof accountType === "string" && accountType !== "chatgpt") return { ...noLimits, credential };
  const { rateLimits, rateLimitsByLimitId, ordinaryUsageAllowed } = (await call("account/rateLimits/read")) ?? {};
  const buckets = Object.entries<any>(rateLimitsByLimitId ?? {});
  if (!buckets.length && rateLimits) buckets.push([rateLimits.limitId ?? "codex", rateLimits]);
  const windows = buckets.flatMap(([id, bucket]) => [bucket?.primary, bucket?.secondary].filter(Boolean).map((w) =>
    windowOf(w.windowDurationMins, unused(w.usedPercent), w.resetsAt, id === "codex" ? undefined : text(bucket.limitName) ?? text(id))));
  const reached = (rateLimits ?? rateLimitsByLimitId?.codex)?.rateLimitReachedType;
  return {
    state: "read", credential, plan: text(rateLimits?.planType), windows,
    blocked: typeof ordinaryUsageAllowed === "boolean" ? !ordinaryUsageAllowed : reached ? true : undefined,
    limits: ["Codex asks its service each time and does not date the figures.", "It covers the CLI's sign-in. The Codex app can use another.", notCounted],
  };
}

async function askClaude(running: Running): Promise<Answer> {
  const { call, signedIn, credential } = await openClaude(running);
  if (signedIn === false) return signedOut;
  // Without skip_behaviors the CLI reads a week of transcripts first.
  const usage = await call({ subtype: "get_usage", skip_behaviors: true });
  if (usage.rate_limits_available === false) return { ...noLimits, credential };
  const plan = usage.rate_limits;
  // The CLI's own request can fail with nothing earlier to repeat.
  if (!plan) throw new Unanswered("no-answer", "The host could not read its quota this time.");
  const perModel = Array.isArray(plan.model_scoped);
  const scoped = perModel ? plan.model_scoped : [["Opus", plan.seven_day_opus], ["Sonnet", plan.seven_day_sonnet]].map(([display_name, w]) => w && { ...w, display_name });
  // utilization, not utilization_precise: a blocked account can read just under 100 in the precise one.
  const read = (minutes: number, w: any, model?: string) => windowOf(minutes, unused(w.utilization), w.resets_at, model);
  return {
    state: "read", credential, plan: text(usage.subscription_type), asOf: date(plan.seven_day_breakdown?.as_of),
    windows: [
      ...(plan.five_hour ? [read(300, plan.five_hour)] : []),
      ...(plan.seven_day ? [read(10080, plan.seven_day)] : []),
      ...scoped.filter(Boolean).map((w: any) => read(10080, w, text(w.display_name) ?? "one model")),
    ],
    limits: [
      "Claude Code can repeat an earlier answer, so check the time of the figures.",
      ...(perModel ? [] : ["This answer does not say whether other models have a weekly limit of their own."]),
      "It covers one Claude profile. Another one needs its own --profile.", notCounted,
    ],
  };
}

const agyWindows: Record<string, number> = { "5h": 300, weekly: 10080 };

async function askAgy(running: Running): Promise<Answer> {
  const answer = await printed(running);
  let body;
  try { body = JSON.parse(answer); } catch { throw unclear(); }
  if (body?.status === "ERROR") throw new Unanswered("failed", "The host answered with an error.");
  const groups = body?.command?.data?.groups;
  if (body?.command?.name !== "usage" || !Array.isArray(groups)) throw unclear();
  return {
    state: "read",
    windows: groups.flatMap((g: any) => (Array.isArray(g?.buckets) ? g.buckets : []).filter(Boolean).map((b: any) =>
      windowOf(agyWindows[b.window] ?? b.window, typeof b.remaining_fraction === "number" ? b.remaining_fraction * 100 : undefined, b.reset_time, text(g.name)))),
    limits: ["agy asks its service each time and does not date the figures, or say which account they belong to.", notCounted],
  };
}

const hosts: Record<Host, { source: string; ask: (host: Running) => Promise<Answer> }> = {
  codex: { source: "codex app-server account/rateLimits/read", ask: askCodex },
  "claude-code": { source: "claude stream-json get_usage", ask: askClaude },
  agy: { source: "agy usage", ask: askAgy },
};

// Never throws for a host that gives no figures.
export async function readQuota(host: Host, options: Options = {}): Promise<HostQuota> {
  const { source, ask } = hosts[host];
  try {
    const answer = await askHost(host, ["usage", "--json"], ask, options);
    if (answer.state === "read" && !answer.windows.length) throw new Unanswered("no-answer", "The host named no quota window.");
    return { host, source, ...answer };
  } catch (e) {
    if (!(e instanceof Unanswered)) throw e;
    return { host, source, ...(options.profile && { profile: options.profile }), state: e.state, detail: e.message };
  }
}

export const quotaUsage = `  cross-agent quota [codex|claude-code|agy] [--profile <Claude profile>] [--json]
      What each installed host says is left of its plan limits, and when they reset. Sends no prompt.
      Exits 0 when every installed host answered, 1 when one did not, is signed out or none is installed, 2 for wrong usage.`;

const local = (iso: string) => new Date(iso).toLocaleString("sv-SE").slice(0, 16);

function print(r: HostQuota) {
  const label = [hostLabels[r.host], r.profile && "profile " + r.profile].filter(Boolean).join(" · ");
  if (r.state !== "read") console.log(`${label} · ${r.state} · ${r.detail}`);
  else {
    console.log([label, r.plan && "plan " + r.plan, r.blocked && "ordinary use is blocked now", r.asOf ? "figures from " + local(r.asOf) : "figures not dated", "from " + r.source].filter(Boolean).join(" · "));
    for (const w of r.windows) {
      const passed = w.resetsAt && Date.parse(w.resetsAt) <= Date.now();
      console.log("  " + [
        w.window, w.appliesTo, w.remainingPercent === undefined ? "amount left unknown" : w.remainingPercent + "% left",
        w.resetsAt ? (passed ? "reset passed " : "resets ") + local(w.resetsAt) : "reset not stated",
      ].filter(Boolean).join(" · "));
    }
    for (const limit of r.limits) console.log("  " + limit);
  }
  const note = signInNote(r);
  if (note) console.log("  " + note);
  if (r.profiles?.length) console.log(`  Local Claude profiles: ${r.profiles.join(", ")}`);
}

export async function quotaCommand(args: string[], read: typeof readQuota = readQuota): Promise<number> {
  const request = readHostArgs(args, quotaUsage);
  if (typeof request === "number") return request;
  const { asked, profile, json } = request;
  const results = await Promise.all(asked.map((host) => read(host, { profile })));
  if (json) console.log(JSON.stringify({ at: new Date().toISOString(), hosts: results }));
  else results.forEach(print);
  const installed = results.filter((r) => r.state !== "not-installed");
  return installed.length && installed.every((r) => r.state === "read" || r.state === "no-limits") ? 0 : 1;
}
