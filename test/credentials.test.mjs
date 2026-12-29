import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

// A made-up home with two signed-in Claude profiles, set before cross-agent looks for one.
const home = realpathSync(mkdtempSync(join(tmpdir(), "ca credentials ")));
after(() => rmSync(home, { recursive: true, force: true }));
const inherited = { ...process.env };
const ours = /^(ANTHROPIC|CLAUDE|OPENAI|CODEX|GEMINI|GOOGLE|AGY)_/i;
const environment = (extra = {}) => {
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, Object.fromEntries(Object.entries(inherited).filter(([k]) => !ours.test(k))), { HOME: home, USERPROFILE: home }, extra);
};
environment();
afterEach(() => environment());
for (const [folder, used] of [[".claude", 10], [".claude-two", 20]]) {
  mkdirSync(join(home, folder, "projects"), { recursive: true });
  writeFileSync(join(home, folder, "login"), String(used));
}
const { listModels, modelsCommand } = await import("../src/models.ts");
const { quotaCommand, readQuota } = await import("../src/quota.ts");
const { parseStart, planStart } = await import("../src/start.ts");

// Stands in for each host and signs in as the real one does: Claude Code 2.1.348 and codex-cli 0.177.3 were
// asked offline with made-up credentials. It logs what it was asked and which secrets reached it.
const log = join(home, "log");
const fake = join(home, "fake.cjs");
writeFileSync(fake, `
const fs = require("node:fs"), path = require("node:path"), env = process.env, host = process.argv[2];
const note = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ host, ...o }) + "\\n");
note({ secrets: Object.keys(env).filter((k) => env[k].includes("SECRET")).map((k) => k.toUpperCase()), model: env.ANTHROPIC_MODEL, proxy: env.HTTPS_PROXY });
const say = (o) => console.log(JSON.stringify(o));
const limits = (used) => ({ five_hour: { utilization: used, resets_at: null }, model_scoped: [] });
function claude() {
  const login = Number(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME, ".claude"), "login"), "utf8"));
  if (env.CLAUDE_CODE_USE_BEDROCK) return { account: { apiProvider: "bedrock" } };
  if (env.ANTHROPIC_AUTH_TOKEN) return { account: { tokenSource: "ANTHROPIC_AUTH_TOKEN", apiProvider: "firstParty" } };
  if (env.ANTHROPIC_API_KEY) return { account: { tokenSource: "claude.ai", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" } };
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { account: { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiProvider: "firstParty" }, used: 99 };
  return { account: { email: "SECRET@example.com", subscriptionType: "Claude Max", apiProvider: "firstParty" }, used: login };
}
if (host === "agy") console.log(process.argv[3] === "models" ? "m\\tM" : JSON.stringify({ command: { name: "usage", data: { groups: [{ name: "G", buckets: [{ window: "5h", remaining_fraction: 1 }] }] } } }));
else require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  note({ asked: m.request?.subtype ?? m.method ?? "prompt" });
  if (host === "claude-code") {
    const { account, used } = claude();
    const response = m.request.subtype === "initialize" ? { models: [{ value: "default" }], account } : { rate_limits_available: used !== undefined, rate_limits: used === undefined ? null : limits(used) };
    say({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
  } else if (m.id) say({ id: m.id, result: m.method === "account/read" ? { account: { type: "chatgpt", email: "SECRET@example.com" } }
    : m.method === "model/list" ? { data: [{ id: "m" }] } : { rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300 } } } });
});
`);
const launch = (host, question) => [process.execPath, [fake, host, question]];
async function ask(kind, host, profile) {
  writeFileSync(log, "");
  const read = kind === "models" ? listModels : readQuota;
  const answer = JSON.parse(JSON.stringify(await read(host, { profile, launch: launch(host, kind) })));
  const rows = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.doesNotMatch(JSON.stringify(answer), /SECRET/);
  assert.ok(!rows.some((r) => r.asked === "prompt"));
  assert.ok(rows.flatMap((r) => r.asked ?? []).every((q) => ["initialize", "initialized", "get_usage", "account/read", "account/rateLimits/read", "model/list"].includes(q)));
  return { answer, started: rows[0] };
}
const left = (r) => r.windows?.[0].remainingPercent;

const masks = [
  ["bedrock", { CLAUDE_CODE_USE_BEDROCK: "1" }],
  ["ANTHROPIC_AUTH_TOKEN", { ANTHROPIC_AUTH_TOKEN: "SECRET", ANTHROPIC_BASE_URL: "https://SECRET.example", ANTHROPIC_CUSTOM_HEADERS: "SECRET" }],
  // Windows finds a variable whatever its case.
  ["ANTHROPIC_API_KEY", { [process.platform === "win32" ? "Anthropic_Api_Key" : "ANTHROPIC_API_KEY"]: "SECRET" }],
  ["CLAUDE_CODE_OAUTH_TOKEN", { CLAUDE_CODE_OAUTH_TOKEN: "SECRET" }],
];

test("a chosen Claude profile answers with its own login, whatever signs the caller in", async () => {
  for (const [, extra] of [["none", {}], ...masks]) {
    environment({ ...extra, ANTHROPIC_MODEL: "callers", HTTPS_PROXY: "http://kept" });
    for (const [profile, remaining] of [["default", 90], ["two", 80]]) {
      const { answer, started } = await ask("quota", "claude-code", profile);
      assert.deepEqual([answer.state, answer.profile, left(answer), "credential" in answer], ["read", profile, remaining, false]);
      assert.deepEqual(started, { host: "claude-code", secrets: [], proxy: "http://kept" });
      const { answer: models } = await ask("models", "claude-code", profile);
      assert.deepEqual([models.state, models.profile, models.signedIn, "credential" in models], ["listed", profile, true, false]);
    }
  }
});

test("without a chosen profile the caller's own sign-in still answers, and the result names it", async () => {
  for (const [credential, extra] of masks) {
    environment(extra);
    for (const kind of ["quota", "models"]) {
      const { answer } = await ask(kind, "claude-code");
      assert.deepEqual([answer.credential, "profile" in answer], [credential, false]);
    }
  }
  environment();
  const { answer } = await ask("quota", "claude-code");
  assert.deepEqual([answer.profile, left(answer), "credential" in answer], ["default", 90, false]);
  environment({ CLAUDE_CONFIG_DIR: join(home, ".claude-two") });
  const { answer: inherited } = await ask("quota", "claude-code");
  assert.deepEqual([inherited.profile, left(inherited)], ["two", 80]);
  environment({ CODEX_ACCESS_TOKEN: "SECRET" });
  for (const kind of ["quota", "models"]) assert.equal((await ask(kind, "codex")).answer.credential, "CODEX_ACCESS_TOKEN");
});

test("each host is started with its own credentials and none that belong to another", async () => {
  const own = {
    codex: ["CODEX_ACCESS_TOKEN", "CODEX_API_KEY", "OPENAI_API_KEY"],
    "claude-code": ["ANTHROPIC_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    agy: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  };
  const programs = join(home, "programs");
  mkdirSync(programs, { recursive: true });
  for (const name of ["claude", "agy"]) writeFileSync(join(programs, process.platform === "win32" ? name + ".exe" : name), "");
  // The last three are the calling session's own.
  environment({ PATH: programs, ...Object.fromEntries([...Object.values(own).flat(), "AWS_SECRET_ACCESS_KEY", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_USER_EMAIL", "ANTIGRAVITY_CSRF_TOKEN"].map((k) => [k, "SECRET"])) });
  const plan = (host, ...args) => {
    const { env } = planStart(parseStart([host, "--folder", home, "--via", "cli", ...args, "hello"]));
    return Object.keys(env).filter((k) => env[k] === "SECRET").sort();
  };
  for (const [host, names] of Object.entries(own)) {
    const expected = ["AWS_SECRET_ACCESS_KEY", ...names].sort();
    for (const kind of ["quota", "models"]) assert.deepEqual((await ask(kind, host)).started.secrets.sort(), expected, `${host} ${kind}`);
    assert.deepEqual(plan(host), expected, host + " start");
  }
  Object.assign(process.env, { ANTHROPIC_MODEL: "SECRET", ANTHROPIC_DEFAULT_OPUS_MODEL: "SECRET", CLAUDE_CODE_EFFORT_LEVEL: "SECRET" });
  for (const profile of ["default", "two"]) assert.deepEqual(plan("claude-code", "--profile", profile), ["AWS_SECRET_ACCESS_KEY"]);
});

test("the printed answer names the sign-in too", async () => {
  environment({ ANTHROPIC_API_KEY: "SECRET" });
  const out = [];
  const { log: print } = console;
  console.log = (line) => out.push(line);
  try {
    await quotaCommand(["claude-code"], (host, o) => readQuota(host, { ...o, launch: launch(host, "quota") }));
    await modelsCommand(["claude-code"], (host, o) => listModels(host, { ...o, launch: launch(host, "models") }));
  } finally {
    console.log = print;
  }
  assert.equal(out.filter((l) => /signed in by ANTHROPIC_API_KEY/.test(l)).length, 2);
  assert.equal(out.filter((l) => /--profile default/.test(l)).length, 2);
  assert.doesNotMatch(out.join("\n"), /SECRET/);
});
