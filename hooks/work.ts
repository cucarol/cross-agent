import type { EngineInterface, PromptSubmitInput } from "claude-code";

export async function workNotice($: EngineInterface, e: PromptSubmitInput) {
  if (e.origin.kind !== "composer" || e.isMeta || e.command) return;
  const id = await $.session.id();
  if (!/^[0-9a-f-]{36}$/.test(id)) return;
  const home = (await $.env.get("USERPROFILE")) ?? (await $.env.get("HOME"));
  if (!home || !(await $.fs.exists(home + "/.cross-agent/claude-work/" + id))) return;
  const result = await $.process.run(
    ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/bin/work-notice.mjs", id],
    { timeoutMs: 1500 },
  );
  if (result.exitCode === 0 && !result.isStdoutTruncated) return result.stdout;
}
