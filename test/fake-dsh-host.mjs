// Loads copies of the DSH plugin the way a DSH host does, with stand-ins for the host's services,
// and prints one JSON line for each event. Run with HOME and USERPROFILE set to a test folder,
// since the plugin writes its inbox record under the home folder.
//   node fake-dsh-host.mjs <session> [<plugin file>...]
// loads each plugin file (by default this checkout's dsh/index.js) in a scope of its own, then
// runs cross_agent_list as <session>. Lines on stdin: "unload <n>" unloads the nth plugin loaded,
// "list" runs cross_agent_list again. Closing stdin unloads every plugin and ends the host.
// As in DSH, a tool name registers once per host, and each scope's effects end when it unloads.
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline";

const say = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const tools = new Map();
const agent = (id) => ({ id, status: "idle", steer: (message) => say({ event: "steer", session: id, message }) });

function scope(n) {
  const disposers = [];
  const effect = (fn) => {
    let done = false;
    const cleanup = fn();
    const dispose = () => {
      if (done) return;
      done = true;
      disposers.splice(disposers.indexOf(dispose), 1);
      if (typeof cleanup === "function") cleanup();
    };
    disposers.push(dispose);
    return dispose;
  };
  const ctx = {
    agents: { get: (id) => (id.startsWith("session-") ? agent(id) : undefined) },
    tools: {
      register: (tool) => {
        if (tools.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`);
        return effect(() => {
          tools.set(tool.name, { tool, copy: n });
          return () => tools.delete(tool.name);
        });
      },
    },
    effect,
    get: () => {
      throw new Error("no such service");
    },
    logger: { warn: (msg) => say({ event: "warn", copy: n, msg }) },
  };
  // DSH disposes a scope's effects last first.
  return { ctx, unload: () => { for (const d of disposers.slice().reverse()) d(); } };
}

const toolsEvent = () => say({ event: "tools", tools: Object.fromEntries([...tools].map(([name, t]) => [name, t.copy])) });

async function list() {
  try {
    const out = await tools.get("cross_agent_list").tool.execute({}, { agent: { id: process.argv[2] } });
    say({ event: "list", ok: true, out });
  } catch (e) {
    say({ event: "list", ok: false, error: String(e?.message ?? e) });
  }
}

const files = process.argv.slice(3);
const scopes = [];
for (const [n, file] of (files.length ? files.map((f) => pathToFileURL(f).href) : [new URL("../dsh/index.js", import.meta.url).href]).entries()) {
  const s = scope(n);
  scopes.push(s);
  try {
    (await import(file)).apply(s.ctx);
    say({ event: "loaded", copy: n });
  } catch (e) {
    say({ event: "threw", copy: n, error: String(e?.message ?? e) });
  }
}
toolsEvent();
await list();

createInterface({ input: process.stdin }).on("line", async (line) => {
  const [cmd, arg] = line.trim().split(" ");
  if (cmd === "unload") {
    scopes[Number(arg)].unload();
    say({ event: "unloaded", copy: Number(arg) });
    toolsEvent();
  } else if (cmd === "list") await list();
});
process.stdin.on("end", () => {
  for (const s of scopes) s.unload();
  process.exit(0);
});
