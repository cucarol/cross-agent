import { expect, test, mock } from "claude-code/testing";

test("Each shell command starts with the mode the session is in, even after a change or /clear", async ($, on) => {
  let mode: string | undefined = "default", id = "one";
  const env: Record<string, string | undefined> = {};
  mock.clock(on);
  on("session.id", () => ({ value: id }));
  on("state.get", { plugin: "engine", key: "mode" }, () => ({ value: { value: mode, version: 1 } }));
  on("env.set", (_, e) => {
    env[e.name] = e.value;
    return { value: {} };
  });
  const seen: unknown[] = [];
  on("tool.call", () => {
    seen.push(env.CROSS_AGENT_CLAUDE_MODE);
    return { result: "" };
  });
  await $.tool.call({ tool: "Bash", command: "true" });
  mode = "bypassPermissions";
  await $.tool.call({ tool: "PowerShell", command: "true" });
  id = "two";
  await $.tool.call({ tool: "Bash", command: "true" });
  mode = undefined;
  await $.tool.call({ tool: "Bash", command: "true" });
  expect(seen).toEqual(["one default", "one bypassPermissions", "two bypassPermissions", undefined]);
});
