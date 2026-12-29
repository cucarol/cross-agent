import type { Host } from "./types.ts";

// A host that runs cross-agent with its own Electron binary as Node sets ELECTRON_RUN_AS_NODE. An agent
// started with it passes it on, and every Electron app the agent then opens starts as bare Node, with no window.
export function agentEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

// The variables that sign one agent in, open its running session, or send its requests to another account or
// service. Cloud credentials such as AWS_* and GOOGLE_APPLICATION_CREDENTIALS serve several agents, so they stay.
const signIns: Record<Host, RegExp> = {
  "claude-code": /^(ANTHROPIC_(?!MODEL$|DEFAULT_|SMALL_FAST_MODEL|CUSTOM_MODEL_|BETAS$)|CLAUDE_CODE_(OAUTH_|API_KEY_|MESSAGING_|PROVIDER_MANAGED_|USE_(BEDROCK|VERTEX|FOUNDRY|MANTLE|GATEWAY|ANTHROPIC_)|SKIP_\w+_AUTH$))/i,
  codex: /^(OPENAI_|CODEX_(API_KEY|ACCESS_TOKEN)$)/i,
  agy: /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL|AGY_ADC_AUTH)$/i,
};

export function withoutSignIns(env: NodeJS.ProcessEnv, hosts: Host[]): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !hosts.some((host) => signIns[host].test(name))));
}
