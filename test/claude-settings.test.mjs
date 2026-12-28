import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  claudeAssistantOptions, claudeRunArgs, claudeRunObserver,
  parseClaudeEffort, parseClaudeModel, readClaudeForegroundOptions, resolveClaudeRunOptions,
} from "../src/claude-settings.ts";

const sessionId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
function transcript(t, records) {
  const dir = mkdtempSync(join(tmpdir(), "ca-claude-settings-"));
  const file = join(dir, `${sessionId}.jsonl`);
  t.after(() => {
    unlinkSync(file);
    rmdirSync(dir);
  });
  writeFileSync(file, records.map((record) => typeof record === "string" ? record : `${JSON.stringify(record)}\n`).join(""));
  return file;
}

function foreground(record) {
  return {
    type: "assistant", sessionId, entrypoint: "claude-desktop", isSidechain: false,
    message: { model: "claude-example" }, ...record,
  };
}

function sdk(record) {
  return foreground({ entrypoint: "sdk-cli", uuid: "00000000-0000-4000-8000-000000000003", message: { id: "msg_first", model: "claude-example" }, ...record });
}

function stream(record) {
  const { uuid, message } = sdk();
  return { type: "assistant", session_id: sessionId, uuid, message, parent_tool_use_id: null, ...record };
}

test("last foreground model and per-turn effort are inherited independently", (t) => {
  const file = transcript(t, [
    foreground({ entrypoint: "cli", effort: "xhigh", perTurnEffort: "xhigh" }),
    foreground({ requestedModel: "opus", message: { model: "claude-example-2" } }),
    foreground({ entrypoint: "sdk-cli", effort: "medium", perTurnEffort: "medium", message: { model: "claude-headless" } }),
  ]);
  assert.deepEqual(readClaudeForegroundOptions(file, sessionId), { model: "opus", effort: "xhigh" });
});

test("inherited effort reflects the last session choice, not a one-off turn increase", (t) => {
  const file = transcript(t, [foreground({ effort: "medium", perTurnEffort: "xhigh" })]);
  assert.deepEqual(readClaudeForegroundOptions(file, sessionId), { model: "claude-example", effort: "medium" });
  assert.deepEqual(claudeAssistantOptions(foreground({ effort: "medium", perTurnEffort: "xhigh" })),
    { model: "claude-example", effort: "xhigh" });
});

test("inheritance accepts provider model identifiers and rejects option-like or multiword values", (t) => {
  const model = "arn:aws:bedrock:us-east-1:12345:inference-profile/us.anthropic.example-v1:0[1m]";
  const file = transcript(t, [
    foreground({ requestedModel: model }),
    foreground({ requestedModel: "--dangerously-skip-permissions", message: { model: "a second model" } }),
  ]);
  assert.deepEqual(claudeRunArgs(resolveClaudeRunOptions({}, readClaudeForegroundOptions(file, sessionId))), ["--model", model]);
  assert.equal(parseClaudeModel(model), model);
  for (const invalid of ["--model", "two words", "model\n", "model\u0000", "'model'", "<synthetic>"]) assert.equal(parseClaudeModel(invalid), undefined);
});

test("only complete main-session foreground assistant records supply arguments", (t) => {
  const file = transcript(t, [
    foreground({ effort: "high" }),
    foreground({ sessionId: otherId, perTurnEffort: "max" }),
    foreground({ isSidechain: true, perTurnEffort: "max" }),
    foreground({ isSidechain: undefined, perTurnEffort: "max" }),
    foreground({ entrypoint: "unknown", perTurnEffort: "max" }),
    foreground({ type: "user", perTurnEffort: "max" }),
    foreground({ isApiErrorMessage: true, requestedModel: "failed", perTurnEffort: "max" }),
    foreground({ message: { model: "<synthetic>" }, requestedModel: "failed", perTurnEffort: "max" }),
    "broken json line\n",
    JSON.stringify(foreground({ perTurnEffort: "max" })),
  ]);
  assert.deepEqual(readClaudeForegroundOptions(file, sessionId), { model: "claude-example", effort: "high" });
});

test("headless-only and out-of-range transcript history leave arguments unset", (t) => {
  const headless = foreground({ entrypoint: "sdk-cli", perTurnEffort: "medium" });
  const file = transcript(t, [foreground({ effort: "high" }), `${"z".repeat(9 * 1024 * 1024)}\n`, headless]);
  assert.deepEqual(readClaudeForegroundOptions(file, sessionId), {});
  assert.deepEqual(readClaudeForegroundOptions(`${file}.missing`, sessionId), {});
});

test("each explicit argument wins and keeps its origin", () => {
  const foreground = { model: "opus", effort: "xhigh" };
  const explicitEffort = resolveClaudeRunOptions({ effort: "medium" }, foreground);
  assert.deepEqual(explicitEffort, {
    model: { value: "opus", source: "foreground" }, effort: { value: "medium", source: "explicit" },
  });
  assert.deepEqual(claudeRunArgs(explicitEffort), ["--model", "opus", "--effort", "medium"]);
  assert.deepEqual(claudeRunArgs(resolveClaudeRunOptions({ model: "sonnet" }, foreground)), ["--model", "sonnet", "--effort", "xhigh"]);
  assert.deepEqual(claudeRunArgs(resolveClaudeRunOptions({}, {})), []);
  assert.deepEqual(["low", "medium", "high", "xhigh", "max", "extra", "XHIGH", null].map(parseClaudeEffort),
    ["low", "medium", "high", "xhigh", "max", undefined, undefined, undefined]);
});

test("unique Desktop choices take precedence, with historical effort limited to the same model", () => {
  const foreground = { model: "opus", effort: "high" };
  const desktop = { model: "sonnet", effort: "xhigh" };
  assert.deepEqual(resolveClaudeRunOptions({}, foreground, desktop), {
    model: { value: "sonnet", source: "desktop" }, effort: { value: "xhigh", source: "desktop" },
  });
  assert.deepEqual(resolveClaudeRunOptions({ effort: "medium" }, foreground, desktop), {
    model: { value: "sonnet", source: "desktop" }, effort: { value: "medium", source: "explicit" },
  });
  assert.deepEqual(resolveClaudeRunOptions({}, foreground, { model: "sonnet" }), { model: { value: "sonnet", source: "desktop" } });
  assert.deepEqual(resolveClaudeRunOptions({}, foreground, { model: "opus" }), {
    model: { value: "opus", source: "desktop" }, effort: { value: "high", source: "foreground" },
  });
});

test("effective values come from a matching assistant stream record", (t) => {
  const { observe } = claudeRunObserver(transcript(t, []), 0, sessionId);
  const assistant = { type: "assistant", session_id: sessionId, parent_tool_use_id: null, message: { model: "claude-actual" } };
  const changed = { ...assistant, requestedModel: "claude-requested", effort: "high", perTurnEffort: "xhigh" };
  assert.deepEqual(observe(changed), { model: "claude-actual", effort: "xhigh" });
  assert.deepEqual(observe(assistant), { model: "claude-actual" });
  assert.deepEqual(observe({ ...changed, perTurnEffort: "default" }), { model: "claude-actual" });
  for (const record of [
    { type: "system", subtype: "init", session_id: sessionId, model: "claude-requested", effort: "xhigh" },
    { ...changed, session_id: otherId },
    foreground({ effort: "max" }),
    { ...changed, parent_tool_use_id: "subagent-tool" },
    { ...changed, isSidechain: true },
    { ...changed, agent_id: "another-agent" },
    { ...changed, isReplay: true },
    { ...changed, isApiErrorMessage: true },
    { ...changed, error: "authentication_failed" },
    { ...changed, message: { model: "<synthetic>" } },
  ]) assert.equal(observe(record), undefined);
});

test("observe accepts transcript effort only after the spawn boundary and matching UUID", (t) => {
  const file = transcript(t, [sdk({ perTurnEffort: "max" })]);
  const observer = claudeRunObserver(file, statSync(file).size, sessionId);
  const own = sdk({ effort: "high", perTurnEffort: "xhigh" });
  assert.deepEqual(observer.observe(stream()), { model: "claude-example" });
  appendFileSync(file, [
    { ...own, sessionId: otherId },
    { ...own, entrypoint: "claude-desktop" },
    { ...own, isSidechain: true },
    { ...own, uuid: "00000000-0000-4000-8000-000000000004" },
    { ...own, message: { ...own.message, model: "different-model" } },
  ].map((record) => `${JSON.stringify(record)}\n`).join(""));
  assert.equal(observer.flush(), undefined);
  appendFileSync(file, JSON.stringify(own));
  assert.equal(observer.flush(), undefined, "a row being written cannot establish effort yet");
  appendFileSync(file, "\n");
  assert.deepEqual(observer.flush(), { model: "claude-example", effort: "xhigh" });
  assert.equal(observer.flush(), undefined);
});

test("observe uses provider identity only if the stream omits its UUID", (t) => {
  const file = transcript(t, ["  "]);
  const observer = claudeRunObserver(file, statSync(file).size, sessionId);
  const later = sdk({ uuid: "00000000-0000-4000-8000-000000000004", message: { id: "msg_second", model: "claude-example" } });
  appendFileSync(file, [
    sdk({ perTurnEffort: "max" }),
    { ...later, perTurnEffort: "medium" },
  ].map((record) => `${JSON.stringify(record)}\n`).join(""));
  assert.deepEqual(observer.observe(stream()), { model: "claude-example" }, "ignore the line that began before spawn");
  assert.deepEqual(observer.observe(stream({ uuid: undefined, message: later.message })), { model: "claude-example", effort: "medium" });
  assert.deepEqual(observer.observe(stream({ uuid: undefined, message: later.message, perTurnEffort: "high" })),
    { model: "claude-example", effort: "high" });
});

test("ambiguous effort across rows sharing the provider identity remains unknown", (t) => {
  const file = transcript(t, []);
  const observer = claudeRunObserver(file, 0, sessionId);
  appendFileSync(file, [
    sdk({ perTurnEffort: "medium" }),
    sdk({ uuid: "00000000-0000-4000-8000-000000000004", perTurnEffort: "xhigh" }),
  ].map((record) => `${JSON.stringify(record)}\n`).join(""));
  assert.deepEqual(observer.observe(stream({ uuid: undefined })), { model: "claude-example" });
});
