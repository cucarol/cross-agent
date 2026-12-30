import { expect, test, mock } from "claude-code/testing";

for (const surface of ["desktop", "terminal"] as const) {
  test("Mesh names, choice and exit on " + surface, async ($, on) => {
    const groups = [
      { room: "a", name: "Design" },
      { room: "b", name: "Film" },
    ];
    const calls: string[] = [];
    const channels = [
      { host: "codex", id: "co", enabled: true },
      { host: "agy", id: "gem", enabled: true },
    ];
    let revision = 0;
    mock.clock(on);
    on("env.set", () => ({ value: {} }));
    on("session.id", () => ({ value: "example" }));
    on("process.run", (_, e) => {
      const kind = e.argv.at(-1)!;
      calls.push(kind);
      const data = JSON.parse(String(e.init?.stdin));
      const selection = groups.find((g) => g.room === data.choice || g.name === data.name);
      if (kind === "channel") {
        expect(data.room).toBe("b");
        expect(data.peer).toBe("gem");
        expect(data.revision).toBe(revision);
        channels[1].enabled = data.enabled;
        revision++;
      }
      const r =
        kind === "channel"
          ? { ...groups[1], channels, revision }
          : kind === "enter"
            ? selection
              ? {
                  ...selection,
                  channels: selection.room === "b" ? channels : [channels[0]],
                  revision: selection.room === "b" ? revision : 0,
                }
              : { choices: groups, notice: "Choose a group." }
            : {};
      return {
        value: { exitCode: 0, stdout: JSON.stringify(r), stderr: "", isStdoutTruncated: false, isStderrTruncated: false },
      };
    });
    const command = (args: string) =>
      $.command.run({
        command: "mesh",
        args,
        origin: { kind: "composer" },
        presentation: { columns: 120, isFullscreen: false },
      });
    const ui = await $.ui.mount({
      plugin: "cross-agent",
      surface,
      component: "AbovePrompt",
      props: {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        maxRows: 12,
        bodyColumns: 64,
        scroll: { offset: 0, bodyRows: 12 },
        view: {},
      },
    });
    expect((await ui.findAll({ type: "Button" })).length).toBe(0);
    const r = await command("");
    expect(r.text).toBe("Choose a group.\nDesign\nFilm");
    expect((await ui.findAll({ type: "Button" })).map((c) => c.text)).toEqual(["Design", "Film", "Cancel"]);
    await ui.press({ key: "mesh-b" });
    expect((await ui.find({ key: "mesh-group" }))?.text).toBe("Film");
    expect((await ui.findAll({ text: "Gemini" })).length).toBe(0);
    await ui.press({ key: "mesh-group" });
    expect((await ui.find({ key: "mesh-peer-gem" }))?.text).toBe("Gemini · On");
    await ui.press({ key: "mesh-peer-gem" });
    expect((await ui.find({ key: "mesh-group" }))?.text).toBe("Film · 2/3");
    expect((await ui.find({ key: "mesh-peer-gem" }))?.text).toBe("Gemini · Off");
    await ui.press({ key: "mesh-group" });
    expect((await ui.findAll({ text: "Gemini" })).length).toBe(0);
    await ui.press({ key: "mesh-group" });
    await ui.press({ key: "mesh-switch" });
    await ui.press({ key: "mesh-a" });
    expect((await ui.find({ key: "mesh-group" }))?.text).toBe("Design");
    await ui.press({ key: "mesh-exit" });
    expect((await ui.findAll({ type: "Button" })).length).toBe(0);
    const back = await command("Film");
    expect(back.text).toBe("Mesh · Film · 2/3");
    await ui.press({ key: "mesh-group" });
    await ui.press({ key: "mesh-peer-gem" });
    expect((await ui.find({ key: "mesh-group" }))?.text).toBe("Film");
    await command("leave");
    expect(calls).toEqual(["enter", "enter", "channel", "enter", "enter", "leave", "enter", "channel", "leave"]);
    await ui.unmount();
  });
}

test("Only accepted composer text travels, and the group shown controls each message", async ($, on) => {
  mock.clock(on);
  on("env.set", () => ({ value: {} }));
  mock.env(on, { CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
  const sent: string[] = [];
  const notices: string[] = [];
  const all = { room: "abc", name: "Design", revision: 0, channels: [{ id: "co", host: "codex", enabled: true }] };
  let group: typeof all | undefined = all;
  let self = "source";
  on("session.id", () => ({ value: self }));
  on("ui.toast", (_, e) => {
    notices.push(e.text);
    return { value: undefined };
  });
  on("prompt.submit", (_, e) =>
    e.text === "rejected" ? { drop: "test" } : { text: e.text === "masked" ? "***" : e.text, context: e.context },
  );
  on("turn.complete", (_, e) => ({ text: e.answer }));
  on("process.run", (_, e) => {
    const kind = e.argv.at(-1);
    const input = JSON.parse(String(e.init?.stdin));
    if (kind === "say") sent.push(input.room + "/" + input.text);
    return {
      value: {
        exitCode: 0,
        stderr: "",
        isStderrTruncated: false,
        isStdoutTruncated: false,
        stdout: JSON.stringify(group ?? { off: true }),
      },
    };
  });

  const enter = (kind: "composer" | "peer") =>
    $.command.run({
      command: "mesh",
      args: "Design",
      origin: { kind },
      presentation: { columns: 60, isFullscreen: false },
    });
  const submit = (text: string, kind: "composer" | "peer" | "sdk" | "scheduled-trigger" = "composer", turnId?: string) =>
    $.prompt.submit({ text, origin: { kind }, wait: false, turnId });
  const finish = (agentId?: string) =>
    $.turn.complete({
      answer: "Private draft",
      durationMs: 123,
      isAborted: false,
      turnId: "turn",
      reason: "answer",
      agentId,
    });
  await enter("peer");
  await submit("private");
  await enter("composer");
  await submit("not from the user", "peer");
  await submit("not from the user", "scheduled-trigger");
  await submit("not from the user", "sdk");
  await submit("rejected");
  await submit("masked");
  await submit("  Same\nline  ");
  await submit("  Same\nline  ");
  await submit("behind a possible leave", "composer", "active");
  expect(notices.some((n) => n.includes("Not sent"))).toBe(true);
  group = { ...all, room: "two", name: "Side" };
  await finish("child");
  await submit("before the main turn ends");
  await finish();
  await submit("side only");
  group = undefined;
  await finish();
  await submit("after natural leave");
  group = all;
  await enter("composer");
  self = "other session";
  await submit("different window");
  expect(sent).toEqual(["abc/  Same\nline  ", "abc/  Same\nline  ", "abc/before the main turn ends", "two/side only"]);
});

test("two Codex recipients with the same session prefix can be told apart", async ($, on) => {
  mock.clock(on);
  on("env.set", () => ({ value: {} }));
  const channels = [
    { host: "codex", id: "01a289cc-aaaa1111", enabled: true },
    { host: "codex", id: "01a289cc-bbbb2222", enabled: true },
  ];
  const room = { room: "a", name: "Studio", revision: 0, channels };
  let lookups = 0;
  on("session.id", () => ({ value: "source" }));
  on("process.run", (_, e) => {
    const data = JSON.parse(String(e.init?.stdin));
    if (data.details) lookups++;
    return {
      value: {
        exitCode: 0,
        stdout: JSON.stringify(data.details ? { ...room, names: { [channels[0].id]: "Review" } } : room),
        stderr: "",
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  const ui = await $.ui.mount({
    plugin: "cross-agent",
    surface: "desktop",
    component: "AbovePrompt",
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      maxRows: 12,
      bodyColumns: 64,
      scroll: { offset: 0, bodyRows: 12 },
      view: {},
    },
  });
  await $.command.run({
    command: "mesh",
    args: "Studio",
    origin: { kind: "composer" },
    presentation: { columns: 64, isFullscreen: false },
  });
  expect(lookups).toBe(0);
  await ui.press({ key: "mesh-group" });
  expect(lookups).toBe(1);
  expect((await ui.find({ key: "mesh-peer-" + channels[0].id }))?.text).toBe("Codex · Review · On");
  expect((await ui.find({ key: "mesh-peer-" + channels[1].id }))?.text).toBe("Codex · bbbb2222 · On");
  await ui.unmount();
});

test("Mesh never collects private work updates or forwards them with the user's words", async ($, on) => {
  const session = "11111111-1111-4111-8111-111111111111";
  const sent: string[] = [];
  const calls: string[] = [];
  const group = { name: "Review", room: "a", revision: 0, channels: [{ id: "co", host: "codex", enabled: true }] };
  mock.clock(on);
  on("env.set", () => ({ value: {} }));
  on("session.id", () => ({ value: session }));
  on("process.run", (_, e) => {
    const action = String(e.argv.at(-1));
    calls.push(action);
    if (action === "say") sent.push(JSON.parse(String(e.init?.stdin)).text);
    return { value: { exitCode: 0, stdout: JSON.stringify(group), stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
  });
  on("prompt.submit", (_, e) => ({ text: e.text, context: e.context }));
  await $.command.run({ command: "mesh", args: "Review", origin: { kind: "composer" }, presentation: { columns: 80, isFullscreen: false } });
  await $.prompt.submit({ text: "hello", origin: { kind: "composer" }, wait: false });
  expect(sent).toEqual(["hello"]);
  expect(calls).toEqual(["enter", "say"]);
});
