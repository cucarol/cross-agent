// Loads the DSH plugin the way a DSH host does, with stand-ins for the host's services, and prints
// one JSON line for each message the plugin hands to a session. Run with HOME and USERPROFILE set
// to a test folder, since the plugin writes its inbox record under the home folder.
const plugin = await import("../dsh/index.js");

const say = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const tools = new Map();
const cleanups = [];
const agent = (id) => ({ id, status: "idle", steer: (message) => say({ event: "steer", session: id, message }) });

plugin.apply({
  agents: { get: (id) => (id.startsWith("session-") ? agent(id) : undefined) },
  tools: { register: (tool) => tools.set(tool.name, tool) },
  effect: (fn) => cleanups.push(fn()),
  get: () => {
    throw new Error("no such service");
  },
  logger: { warn: (msg) => say({ event: "warn", msg }) },
});

say({ event: "tools", names: [...tools.keys()] });
try {
  const out = await tools.get("cross_agent_list").execute({}, { agent: { id: process.argv[2] } });
  say({ event: "list", ok: true, out });
} catch (e) {
  say({ event: "list", ok: false, error: String(e?.message ?? e) });
}

// The test ends the host by closing its stdin.
process.stdin.resume();
process.stdin.on("end", () => {
  for (const fn of cleanups) fn?.();
  process.exit(0);
});
