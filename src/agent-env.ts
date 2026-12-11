// A host that runs cross-agent with its own Electron binary as Node sets ELECTRON_RUN_AS_NODE. An agent
// started with it passes it on, and every Electron app the agent then opens starts as bare Node, with no window.
export function agentEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
