import { expect, mock, test } from "claude-code/testing";

test("a handoff notice stays in the requesting Claude window", async ($, on) => {
  const id = "11111111-1111-4111-8111-111111111111";
  const notices: string[] = [];
  let calls = 0;
  let assigned = false;
  mock.env(on, { HOME: "/test" });
  on("fs.exists", (_, e) => {
    expect(e.path.replaceAll("\\", "/").endsWith("/test/.cross-agent/claude-work/" + id)).toBe(true);
    return { value: assigned };
  });
  on("session.id", () => ({ value: id }));
  on("process.run", (_, e) => {
    expect(e.argv.at(-1)).toBe(id);
    expect(e.init?.stdin).toBe(undefined);
    calls++;
    return { value: { exitCode: 0, stdout: "Local update", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
  });
  on("prompt.submit", (_, e) => {
    notices.push(...(e.context ?? []));
    return { text: e.text, context: e.context };
  });
  const submit = (kind: "composer" | "peer" | "sdk") =>
    $.prompt.submit({ text: "private", origin: { kind }, wait: false });
  await submit("composer");
  expect(calls).toBe(0);
  assigned = true;
  await submit("peer");
  await submit("sdk");
  expect(calls).toBe(0);
  await submit("composer");
  expect(calls).toBe(1);
  expect(notices).toEqual(["Local update"]);
});
