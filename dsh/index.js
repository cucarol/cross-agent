// cross-agent's inbox inside a DeepSeek Harness host. DSH runs each session's agent inside
// the host process and lets only that process write it, so a message from outside has to be
// handed to the host. This plugin gives the host an inbox, a named pipe on Windows and a Unix
// socket elsewhere, and gives each message to the session as a user message. It resumes a
// session that is not open, with the calls the host's own prompt API makes. It also gives the
// agents cross-agent as tools, because their shell sandbox refuses the connections every send
// goes through. Plain JS with no DSH imports, so it loads in place from this checkout.
// Nothing here may throw out of a callback: in DSH a stray throw or rejection ends the app.
//
// One host may load several copies of this plugin: cross-agent's own, and the ones other plugins
// carry. DSH refuses a tool name twice, and every copy in a process writes the same record, so the
// copies share a slot on globalThis: one copy at a time owns the tools and the inbox, the others
// wait, and when the owner unloads the next one takes over. The slot is the only thing copies of
// different versions share: { owner, waiting }, each copy an object whose open() returns its close
// function, or nothing when it could not open.
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Windows refuses to replace a file that another process has open, as a sender reading the record
// does for a moment. graceful-fs retries its async rename the same way.
function replaceFile(from, to) {
  const until = Date.now() + 2000;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      return renameSync(from, to);
    } catch (err) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(err?.code) || Date.now() >= until) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

export const name = 'cross-agent';
export const inject = ['agents', 'tools'];

const DIR = join(homedir(), '.cross-agent', 'dsh');
const MAX_LINE = 4 * 1024 * 1024;
const BIN = fileURLToPath(new URL('../bin/cross-agent.mjs', import.meta.url));
const slot = (globalThis[Symbol.for('cross-agent.dsh-inbox')] ??= { owner: undefined, waiting: [] });

function take(copy) {
  const close = copy.open();
  if (!close) return;
  copy.close = close;
  slot.owner = copy;
}

function leave(copy) {
  const i = slot.waiting.indexOf(copy);
  if (i >= 0) slot.waiting.splice(i, 1);
  if (slot.owner !== copy) return;
  slot.owner = undefined;
  copy.close();
  while (!slot.owner && slot.waiting.length) take(slot.waiting.shift());
}

// The CLI runs as a child of the host, outside the sandbox, as the calling session.
function runCli(session, args) {
  const env = { ...process.env, DSH_SESSION_ID: session };
  delete env.CLAUDE_CODE_MESSAGING_SOCKET;
  delete env.CODEX_THREAD_ID;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [BIN, ...args], { env, windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      // Exit code 3: a runner still starts the session and runs the message, as the output says.
      if (err && err.code !== 3) reject(new Error((stderr || stdout || err.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

const str = (description) => ({ type: 'string', description });
const textOutput = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };

function tools() {
  const caller = (exec) => {
    const session = exec?.agent?.id;
    if (!session) throw new Error('cross-agent: this tool needs the calling agent session');
    return session;
  };
  return [
    {
      name: 'cross_agent_list',
      description: 'List the Agent sessions on this machine that cross_agent_send can reach: Claude Code sessions, Codex threads and DeepSeek Harness sessions, with id, host, state, last activity, name and working folder.',
      parameters: { type: 'object', properties: { folder: str('Optional: keep only sessions working in this folder or below it.'), all: { type: 'boolean', description: 'Include older Codex and DeepSeek Harness sessions.' } } },
      output: textOutput,
      execute: (a, exec) => runCli(caller(exec), ['list', ...(a.folder ? ['--folder', a.folder] : []), ...(a.all ? ['--all'] : [])]),
    },
    {
      name: 'cross_agent_send',
      description: "Send a message, with files if needed, into one other Agent session on this machine, where an idle session starts a turn on it and a busy one reads it at its next step. The message names you as its sender and says how to answer you.",
      parameters: {
        type: 'object',
        properties: {
          to: str('The receiving session id from cross_agent_list; a unique prefix is enough.'),
          text: str('The message.'),
          files: { type: 'array', items: { type: 'string' }, description: 'Optional: absolute paths of files to attach; the receiver gets copies.' },
          reply: str('Optional: the line that ends the message, telling the receiver how to answer, in place of the default one.'),
          noReply: { type: 'boolean', description: 'End the message without any line on how to answer.' },
        },
        required: ['to', 'text'],
      },
      output: textOutput,
      execute: (a, exec) =>
        runCli(caller(exec), [
          'send',
          a.to,
          ...(a.files ?? []).flatMap((f) => ['--file', f]),
          ...(a.noReply ? ['--no-reply'] : a.reply ? ['--reply', a.reply] : []),
          a.text,
        ]),
    },
  ];
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

// What DSH's createUserMessage() builds: an identified, frozen user message.
function userMessage(text) {
  return deepFreeze({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'cross-agent' }, id: randomUUID() });
}

export function apply(ctx) {
  const warn = (msg) => {
    try {
      ctx.logger?.warn ? ctx.logger.warn(msg) : console.warn(msg);
    } catch {}
  };
  const service = (key) => {
    try {
      return ctx.get(key);
    } catch {
      return undefined;
    }
  };

  async function deliver(sessionId, text) {
    let agent = ctx.agents.get(sessionId);
    let how = 'live';
    if (!agent) {
      const controller = service('sessionController');
      if (!controller) return { ok: false, code: 'host/no-resume', error: 'this DSH host runs only the sessions open in it' };
      const found = await controller.resolveAgent(sessionId);
      if (!found || 'error' in found) {
        const e = found?.error;
        return { ok: false, code: e?.code ?? 'session/not-found', error: e?.message ?? `session ${sessionId} not found` };
      }
      agent = found.agent;
      how = 'resumed';
    }
    // steer: a running turn reads it at its next step, as a busy Claude Code session reads a
    // message between tool calls; an idle agent starts a turn on it, as with followup.
    const busy = agent.status === 'running';
    agent.steer(userMessage(text));
    return { ok: true, how: busy ? 'busy' : how };
  }

  // Registers the tools and opens the inbox. A copy outside the slot (one built before it) may
  // hold the tool names already; then this copy stays off.
  function open() {
    const undo = [];
    const close = () => {
      for (const fn of undo.splice(0).reverse()) {
        try {
          fn();
        } catch {}
      }
    };
    try {
      for (const tool of tools()) undo.push(ctx.tools.register(tool));
      undo.push(ctx.effect(inbox));
      return close;
    } catch (err) {
      close();
      warn(`cross-agent: this copy's inbox stays off: ${err?.message ?? err}`);
      return undefined;
    }
  }

  const copy = { open };
  ctx.effect(() => {
    if (slot.owner) slot.waiting.push(copy);
    else take(copy);
    return () => leave(copy);
  });

  function inbox() {
    const token = randomBytes(32).toString('base64url');
    const name = `${process.pid}-${randomBytes(6).toString('hex')}`;
    // A Unix socket path must stay short (about 104 bytes on macOS), so it sits beside the record.
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\cross-agent-dsh-${name}` : join(DIR, `${name}.sock`);
    const record = join(DIR, `${process.pid}.json`);
    const server = createServer((sock) => {
      let buf = '';
      let taken = false;
      const answer = (reply) => {
        taken = true;
        try {
          sock.end(JSON.stringify(reply) + '\n');
        } catch {}
      };
      sock.on('error', () => {});
      sock.on('data', (chunk) => {
        if (taken) return;
        buf += chunk;
        if (buf.length > MAX_LINE) return answer({ ok: false, code: 'request/too-large', error: 'message too large' });
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        taken = true;
        let req;
        try {
          req = JSON.parse(buf.slice(0, nl));
        } catch {
          return answer({ ok: false, code: 'request/invalid', error: 'not JSON' });
        }
        if (req.token !== token) return answer({ ok: false, code: 'request/unauthorized', error: 'wrong token' });
        if (typeof req.session !== 'string' || typeof req.text !== 'string')
          return answer({ ok: false, code: 'request/invalid', error: 'session and text are required' });
        deliver(req.session, req.text)
          .then(answer)
          .catch((err) => answer({ ok: false, code: 'host/failed', error: String(err?.message ?? err) }));
      });
    });
    server.on('error', (err) => warn(`cross-agent: inbox failed: ${err?.message ?? err}`));
    try {
      mkdirSync(DIR, { recursive: true, mode: 0o700 });
    } catch (err) {
      warn(`cross-agent: could not create ${DIR}: ${err?.message ?? err}`);
    }
    let closed = false;
    server.listen(pipe, () => {
      if (closed) return;
      try {
        // A copy taking over rewrites the record while senders may read it, so it lands whole.
        writeFileSync(`${record}.tmp`, JSON.stringify({ pid: process.pid, pipe, token, startedAt: Date.now() }), { mode: 0o600 });
        replaceFile(`${record}.tmp`, record);
      } catch (err) {
        warn(`cross-agent: could not write ${record}: ${err?.message ?? err}`);
      }
    });
    return () => {
      closed = true;
      try {
        server.close();
        rmSync(record, { force: true });
        if (process.platform !== 'win32') rmSync(pipe, { force: true });
      } catch {}
    };
  }
}
