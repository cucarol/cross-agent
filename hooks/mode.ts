import type { EngineInterface } from "claude-code";

// Tells the cross-agent this session runs next which permission mode the session is in. The transcript has it only
// for turns a prompt or a message opened, and not when it changes later. The session id is there because programs the
// session starts, another Claude Code among them, get the variable too.
export async function stateMode($: EngineInterface) {
  const { value } = await $.state.get({ plugin: "engine", key: "mode" });
  await $.env.set("CROSS_AGENT_CLAUDE_MODE", value && (await $.session.id()) + " " + value);
}
