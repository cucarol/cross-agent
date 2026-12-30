import type { Host } from "./types.ts";

// What belongs to the calling session: its ids, its inbox, its permission mode and its account. With CLAUDE_CODE_CHILD_SESSION a Claude
// counts as part of the caller, which can leave its transcript unsaved. ELECTRON_RUN_AS_NODE comes from a host that
// runs cross-agent with its own Electron binary. An agent would pass it on, and every Electron app the agent then
// opens would start as bare Node, with no window.
const caller = /^(ELECTRON_RUN_AS_NODE|CROSS_AGENT_CLAUDE_MODE|CLAUDECODE|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|MESSAGING_\w+|ACCOUNT_\w+|ORGANIZATION_UUID|USER_EMAIL|SDK_HAS_\w+)|CODEX_(THREAD_ID|INTERNAL_ORIGINATOR_OVERRIDE)|ANTIGRAVITY_(CONVERSATION_ID|PROJECT_ID|LS_ADDRESS|CSRF_TOKEN))$/i;

// The variables that sign one agent in, send its requests to another account or service, or choose a model there.
// Cloud credentials such as AWS_* and GOOGLE_APPLICATION_CREDENTIALS serve several agents, so they stay.
const accounts: Record<Host, RegExp> = {
  "claude-code": /^(ANTHROPIC_|CLAUDE_CODE_(OAUTH_|API_KEY_|PROVIDER_MANAGED_|USE_(BEDROCK|VERTEX|FOUNDRY|MANTLE|GATEWAY|ANTHROPIC_)|SKIP_\w+_AUTH$|SUBAGENT_MODEL$|EFFORT_LEVEL$))/i,
  codex: /^(OPENAI_|CODEX_(API_KEY|ACCESS_TOKEN)$)/i,
  agy: /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL|AGY_ADC_AUTH)$/i,
};

// Of those, the ones Claude Code takes before the login in its config folder.
const beforeLogin = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|PROFILE)|CLAUDE_CODE_(OAUTH_TOKEN|USE_(BEDROCK|VERTEX|FOUNDRY|MANTLE|GATEWAY|ANTHROPIC_)\w*))$/i;
export const callerSignsInToClaude = () => Object.entries(process.env).some(([name, value]) => value && !/^(0|false)$/i.test(value) && beforeLogin.test(name));

// The environment every agent program starts in. It is a session of its own and gets nothing of another host's account.
// callerAccount: whether the caller's account for this host counts.
export function agentEnv(host: Host, callerAccount = true): NodeJS.ProcessEnv {
  const left = [caller, ...(Object.keys(accounts) as Host[]).filter((h) => h !== host || !callerAccount).map((h) => accounts[h])];
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !left.some((names) => names.test(name))));
}
