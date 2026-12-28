import assert from "node:assert/strict";
import { test } from "node:test";
import { listModels, modelsCommand } from "../src/models.ts";

// A made-up host: `answer` gets each JSON line and returns the lines to print.
const speaks = (answer) => [process.execPath, ["-e", `
  const answer = ${answer};
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    for (const m of answer(JSON.parse(line)) ?? []) console.log(typeof m === "string" ? m : JSON.stringify(m));
  });`]];
const runs = (code) => [process.execPath, ["-e", code]];
const ask = (host, launch, timeoutMs = 20_000) => listModels(host, { launch, timeoutMs });

const codex = (account, pages) => speaks(`(m) => {
  if (m.method === "initialize") return ["not json", { method: "note", params: {} }, { id: m.id, result: {} }];
  if (m.method === "account/read") return [${account}];
  if (m.method === "model/list") return [{ id: m.id, method: "server/asks" }, (${pages})(m)];
}`);
const signedIn = `{ id: m.id, result: { account: { type: "x", email: "SECRET@example.com" }, requiresOpenaiAuth: true } }`;
const signedOut = `{ id: m.id, result: { account: null, requiresOpenaiAuth: true } }`;

test("Codex: every page, with only the efforts each model states", async () => {
  const r = await ask("codex", codex(signedIn, `(m) => ({ id: m.id, result: m.params.cursor === "2"
    ? { data: [{ id: "three" }], nextCursor: null }
    : { data: [
        { id: "row", model: "one", displayName: "One\\u001b[31m\\n", isDefault: true, defaultReasoningEffort: "low",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "new-level" }] },
        { id: "two", supportedReasoningEfforts: [] }, { id: "has space" }, null,
      ], nextCursor: "2" } })`));
  assert.equal(r.state, "listed");
  assert.equal(r.signedIn, true);
  assert.deepEqual(JSON.parse(JSON.stringify(r.models)), [
    { id: "one", name: "One [31m", efforts: ["low", "new-level"], defaultEffort: "low", catalogDefault: true },
    { id: "two", efforts: [] },
    { id: "three" },
  ]);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
});

test("Codex: a list for a signed-out person says so, and an unknown account stays unknown", async () => {
  const list = `(m) => ({ id: m.id, result: { data: [{ id: "one" }] } })`;
  assert.equal((await ask("codex", codex(signedOut, list))).signedIn, false);
  const old = await ask("codex", codex(`{ id: m.id, error: { code: -32601, message: "no" } }`, list));
  assert.deepEqual([old.state, old.signedIn], ["listed", undefined]);
  const other = await ask("codex", codex(`{ id: m.id, result: { account: null, requiresOpenaiAuth: false } }`, list));
  assert.equal(other.signedIn, undefined);
});

test("Codex: no such method, a refusal, a repeated page and a strange answer are told apart", async () => {
  const state = async (page) => {
    const r = await ask("codex", codex(signedIn, page));
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
    assert.equal("models" in r, false);
    return r.state;
  };
  assert.equal(await state(`(m) => ({ id: m.id, error: { code: -32601, message: "SECRET" } })`), "unsupported");
  assert.equal(await state(`(m) => ({ id: m.id, error: { code: -32600, message: "Invalid request: unknown variant SECRET" } })`), "unsupported");
  assert.equal(await state(`(m) => ({ id: m.id, error: { code: -32000, message: "SECRET" } })`), "failed");
  assert.equal(await state(`(m) => ({ id: m.id, result: { data: [{ id: "one" }], nextCursor: "again" } })`), "no-answer");
  assert.equal(await state(`(m) => ({ id: m.id, result: { models: "SECRET" } })`), "no-answer");
});

const claude = (response) => speaks(`(m) => m.type === "control_request" && m.request.subtype === "initialize"
  ? [{ type: "system" }, { type: "control_response", response: { request_id: "other", subtype: "success", response: {} } },
     { type: "control_response", response: { request_id: m.request_id, ...${JSON.stringify(response)} } }] : []`);
const initialized = (response) => claude({ subtype: "success", response });

test("Claude: aliases, unstated efforts and the sign-in, without the account", async () => {
  const models = [
    { value: "default", resolvedModel: "claude-x-1", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "max"] },
    { value: "claude-x-1", resolvedModel: "claude-x-1", displayName: "X" },
    { value: "claude-y", supportsEffort: false },
  ];
  const r = await ask("claude-code", initialized({ models, account: { email: "SECRET@example.com", apiProvider: "firstParty" } }));
  assert.equal(r.signedIn, true);
  assert.deepEqual(JSON.parse(JSON.stringify(r.models)), [
    { id: "default", name: "Default", resolvesTo: "claude-x-1", efforts: ["low", "max"], catalogDefault: true },
    { id: "claude-x-1", name: "X" },
    { id: "claude-y", efforts: [] },
  ]);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  const signed = async (account) => (await ask("claude-code", initialized({ models, account }))).signedIn;
  assert.equal(await signed({ tokenSource: "none", apiProvider: "firstParty" }), false);
  assert.equal(await signed({ tokenSource: "none", apiProvider: "bedrock" }), undefined);
});

test("Claude: an older CLI is unsupported, a refusal is a failure", async () => {
  assert.equal((await ask("claude-code", claude({ subtype: "error", error: "x", error_code: "unsupported_request" }))).state, "unsupported");
  assert.equal((await ask("claude-code", initialized({}))).state, "unsupported");
  assert.equal((await ask("claude-code", claude({ subtype: "error", error: "SECRET" }))).state, "failed");
  assert.equal((await ask("claude-code", runs(`console.error("error: unknown option '--safe-mode'"); process.exit(1)`))).state, "unsupported");
});

test("agy: ids and names only, never an effort read out of a name", async () => {
  const r = await ask("agy", runs(`console.log("Fetching available models...\\nmodel-a-high\\tModel A (High)\\r\\nmodel-b\\tB")`));
  assert.deepEqual(r.models, [{ id: "model-a-high", name: "Model A (High)" }, { id: "model-b", name: "B" }]);
  assert.equal("signedIn" in r, false);
  assert.equal((await ask("agy", runs(`console.log("Please sign in")`))).state, "no-answer");
  const failed = await ask("agy", runs(`console.log("model-a\\tA"); console.error("SECRET"); process.exit(4)`));
  assert.deepEqual([failed.state, failed.detail], ["no-answer", "The host exited without an answer (code 4)."]);
});

test("a silent, closing or missing host is never an empty list", async () => {
  for (const host of ["codex", "claude-code", "agy"]) {
    const started = Date.now();
    const silent = await ask(host, runs("setInterval(() => {}, 1000)"), 1000);
    assert.equal(silent.state, "no-answer");
    assert.ok(Date.now() - started < 8000);
    assert.equal((await ask(host, runs("process.exit(3)"))).state, "no-answer");
    assert.equal((await ask(host, ["cross-agent-no-such-command", []])).state, "not-installed");
  }
});

async function command(args, states = {}) {
  const asked = [];
  const out = [];
  const { log, error } = console;
  console.log = console.error = (line) => out.push(line);
  try {
    const code = await modelsCommand(args, async (host) => {
      asked.push(host);
      const state = states[host] ?? "listed";
      return { host, source: "s", state, ...(state === "listed" ? { models: [{ id: "m", efforts: [] }, { id: "n" }], limits: ["L"] } : { detail: "D" }) };
    });
    return { code, asked, out: out.join("\n") };
  } finally {
    Object.assign(console, { log, error });
  }
}

test("the command asks one host or all, and its exit code leaves out hosts that are not installed", async () => {
  const all = await command(["--json"], { agy: "not-installed" });
  assert.equal(all.code, 0);
  assert.deepEqual(JSON.parse(all.out).hosts.map((h) => [h.host, h.state]), [["codex", "listed"], ["claude-code", "listed"], ["agy", "not-installed"]]);
  const one = await command(["agy"]);
  assert.deepEqual([one.code, one.asked], [0, ["agy"]]);
  assert.match(one.out, /sign-in unknown[\s\S]*m · no effort levels[\s\S]*n · effort not stated/);
  assert.equal((await command([], { codex: "no-answer" })).code, 1);
  assert.equal((await command(["agy"], { agy: "not-installed" })).code, 1);
  assert.equal((await command(["claude-code", "--profile", "default"])).code, 0);
  for (const wrong of [["toString"], ["codex", "agy"], ["--all"], ["--json", "--json"], ["agy", "--profile", "default"], ["claude-code","--profile","../../other"]]) {
    const r = await command(wrong);
    assert.deepEqual([r.code, r.asked], [2, []]);
  }
});
