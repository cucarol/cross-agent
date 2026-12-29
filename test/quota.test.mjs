import assert from "node:assert/strict";
import { test } from "node:test";
import { quotaCommand, readQuota } from "../src/quota.ts";

// A made-up host: `answer` gets each JSON line and returns the messages to print.
const speaks = (answer) => [process.execPath, ["-e", `
  const answer = ${answer};
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    for (const m of answer(JSON.parse(line)) ?? []) console.log(JSON.stringify(m));
  });`]];
const prints = (value, code = 0) => [process.execPath, ["-e", `console.log(${JSON.stringify(typeof value === "string" ? value : JSON.stringify(value))}); process.exitCode = ${code}`]];
const ask = async (host, launch, timeoutMs = 20_000) => {
  const r = JSON.parse(JSON.stringify(await readQuota(host, { launch, timeoutMs })));
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  return r;
};
const later = new Date(Date.now() + 3600_000).toISOString();
const earlier = new Date(Date.now() - 3600_000).toISOString();
const seconds = (iso) => Math.floor(Date.parse(iso) / 1000);
const whole = (iso) => new Date(seconds(iso) * 1000).toISOString();

const chatgpt = { account: { type: "chatgpt", email: "SECRET@example.com" }, requiresOpenaiAuth: true };
const codex = (limits, account = chatgpt) => speaks(`(m) => {
  if (m.method === "initialize") return [{ id: m.id, result: {} }];
  if (m.method === "account/read") return [{ id: m.id, result: ${JSON.stringify(account)} }];
  if (m.method === "account/rateLimits/read") return [{ id: m.id, ...${JSON.stringify(limits)} }];
}`);

test("Codex: each bucket's windows, with the host's own word on whether use is blocked", async () => {
  const main = { limitId: "codex", planType: "plus", primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: seconds(later) }, secondary: { usedPercent: 104, windowDurationMins: 10080, resetsAt: null } };
  const extra = { limitId: "x", limitName: "Other model", primary: { usedPercent: 0, windowDurationMins: null, resetsAt: seconds(later) }, secondary: null };
  const r = await ask("codex", codex({ result: { accountId: "SECRET", ordinaryUsageAllowed: false, rateLimits: main, rateLimitsByLimitId: { codex: main, x: extra } } }));
  assert.deepEqual([r.state, r.plan, r.blocked, "asOf" in r], ["read", "plus", true, false]);
  assert.deepEqual(r.windows, [
    { window: "5 hours", minutes: 300, remainingPercent: 88, resetsAt: whole(later) },
    { window: "7 days", minutes: 10080, remainingPercent: 0 },
    { window: "window of unstated length", appliesTo: "Other model", remainingPercent: 100, resetsAt: whole(later) },
  ]);
  const old = await ask("codex", codex({ result: { rateLimits: main } }));
  assert.deepEqual([old.windows.length, "blocked" in old], [2, false]);
});

test("Codex: signed out, an API key, an error and an old version are told apart", async () => {
  const state = async (...a) => (await ask("codex", codex(...a))).state;
  const error = (code, message) => ({ error: { code, message: message + " SECRET" } });
  assert.equal(await state(error(-32600, "sign in"), { account: null, requiresOpenaiAuth: true }), "signed-out");
  assert.equal(await state(error(-32600, "sign in"), { account: { type: "apiKey" }, requiresOpenaiAuth: true }), "no-limits");
  assert.equal(await state(error(-32603, "network")), "failed");
  assert.equal(await state(error(-32600, "unknown variant")), "unsupported");
  assert.equal(await state({ result: { rateLimits: { primary: null, secondary: null } } }), "no-answer");
});

const signedIn = { email: "SECRET@example.com", organization: "SECRET", subscriptionType: "max", apiProvider: "firstParty" };
const claude = (usage, account = signedIn) => speaks(`(m) => [{ type: "control_response", response: { request_id: m.request_id, ...(
  m.request.subtype === "initialize" ? ${JSON.stringify({ subtype: "success", response: { models: [], account } })}
  : m.request.subtype === "get_usage" && m.request.skip_behaviors === true ? ${JSON.stringify(usage)} : { subtype: "error", error: "wrong request" }) } }]`);
const plan = (rate_limits) => ({ subtype: "success", response: { subscription_type: "max", rate_limits_available: true, rate_limits } });

test("Claude: windows, the time of the figures and a model's own week", async () => {
  const r = await ask("claude-code", claude(plan({
    five_hour: { utilization: 100, utilization_precise: 99.6, resets_at: later }, seven_day: { utilization: 27, resets_at: later },
    model_scoped: [{ display_name: "Fable", utilization: null, resets_at: null }], seven_day_opus: { utilization: 1, resets_at: later },
    seven_day_breakdown: { as_of: earlier },
  })));
  assert.deepEqual([r.state, r.plan, r.asOf], ["read", "max", earlier]);
  assert.deepEqual(r.windows, [
    { window: "5 hours", minutes: 300, remainingPercent: 0, resetsAt: later },
    { window: "7 days", minutes: 10080, remainingPercent: 73, resetsAt: later },
    { window: "7 days", minutes: 10080, appliesTo: "Fable" },
  ]);
});

test("Claude: a repeated answer keeps no figure for a window that has since reset", async () => {
  const r = await ask("claude-code", claude(plan({ five_hour: { utilization: 90, resets_at: earlier }, seven_day: null, seven_day_sonnet: { utilization: 5, resets_at: later } })));
  assert.deepEqual(r.windows, [
    { window: "5 hours", minutes: 300, resetsAt: earlier },
    { window: "7 days", minutes: 10080, appliesTo: "Sonnet", remainingPercent: 95, resetsAt: later },
  ]);
  assert.equal("asOf" in r, false);
  assert.match(r.limits.join(" "), /does not say whether other models/);
});

test("Claude: signed out, no plan limits, a failed reading and an old version are told apart", async () => {
  const none = { subtype: "success", response: { rate_limits_available: false, rate_limits: null } };
  const state = async (...a) => (await ask("claude-code", claude(...a))).state;
  assert.equal(await state(none, { tokenSource: "none", apiProvider: "firstParty" }), "signed-out");
  assert.equal(await state(none, { tokenSource: "none", apiProvider: "bedrock" }), "no-limits");
  assert.equal(await state(plan(null)), "no-answer");
  assert.equal(await state({ subtype: "error", error: "SECRET", error_code: "unsupported_request" }), "unsupported");
  assert.equal(await state({ subtype: "error", error: "SECRET" }), "failed");
});

test("agy: groups, a missing fraction and an unset reset stay as stated", async () => {
  const usage = (groups) => ({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
  const r = await ask("agy", prints(usage([
    { name: "Gemini Models", buckets: [{ id: "a", window: "weekly", remaining_fraction: 0.57, reset_time: later }, { id: "b", window: "5h", reset_time: later }] },
    { name: "Others", buckets: [{ id: "c", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }, { id: "d", window: "monthly", remaining_fraction: 0 }] },
  ])));
  assert.deepEqual(r.windows, [
    { window: "7 days", minutes: 10080, appliesTo: "Gemini Models", remainingPercent: 57, resetsAt: later },
    { window: "5 hours", minutes: 300, appliesTo: "Gemini Models", resetsAt: later },
    { window: "5 hours", minutes: 300, appliesTo: "Others", remainingPercent: 100 },
    { window: "monthly", appliesTo: "Others", remainingPercent: 0 },
  ]);
  const state = async (...a) => (await ask("agy", prints(...a))).state;
  assert.equal(await state({ status: "ERROR", error: "SECRET" }), "failed");
  assert.equal(await state("SECRET is not JSON"), "no-answer");
  assert.equal(await state({ status: "SUCCESS", response: "SECRET" }), "no-answer");
  assert.equal(await state(usage([])), "no-answer");
  assert.equal(await state(usage([]), 1), "no-answer");
});

test("a silent or missing host is never an empty quota", async () => {
  for (const host of ["codex", "claude-code", "agy"]) {
    assert.equal((await ask(host, [process.execPath, ["-e", "setInterval(() => {}, 1000)"]], 1000)).state, "no-answer");
    assert.equal((await ask(host, ["cross-agent-no-such-command", []])).state, "not-installed");
  }
});

async function command(args, states = {}) {
  const asked = [];
  const out = [];
  const { log, error } = console;
  console.log = console.error = (line) => out.push(line);
  try {
    const code = await quotaCommand(args, async (host, { profile }) => {
      asked.push([host, profile]);
      const state = states[host] ?? "read";
      const windows = [{ window: "5 hours", remainingPercent: 0, resetsAt: later }, { window: "7 days", appliesTo: "M", resetsAt: earlier }];
      return { host, source: "s", profile, state, ...(state === "read" ? { blocked: true, windows, limits: ["L"] } : { detail: "D" }) };
    });
    return { code, asked, out: out.join("\n") };
  } finally {
    Object.assign(console, { log, error });
  }
}

test("the command asks one host or all, passes the profile and fails when a host did not answer", async () => {
  const all = await command(["--json"], { agy: "not-installed", codex: "no-limits" });
  assert.deepEqual([all.code, JSON.parse(all.out).hosts.map((h) => h.state)], [0, ["no-limits", "read", "not-installed"]]);
  const one = await command(["claude-code", "--profile", "default"]);
  assert.deepEqual([one.code, one.asked], [0, [["claude-code", "default"]]]);
  assert.match(one.out, /blocked now · figures not dated[\s\S]*5 hours · 0% left · resets [\s\S]*7 days · M · amount left unknown · reset passed /);
  for (const state of ["signed-out", "no-answer", "not-installed"]) assert.equal((await command(["agy"], { agy: state })).code, 1);
  for (const wrong of [["toString"], ["codex", "agy"], ["--all"], ["codex", "--profile", "default"], ["claude-code", "--profile", "../x"]]) {
    const r = await command(wrong);
    assert.deepEqual([r.code, r.asked], [2, []]);
  }
});
