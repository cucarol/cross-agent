import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeProgram } from "./fake-program.mjs";

const windows = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "ca install "));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
const repo = join(root, "repo"), home = join(root, "home"), programs = join(root, "programs"), log = join(root, "log");
const holds = (name) => process.env.PATH.split(delimiter).find((dir) => dir && existsSync(join(dir, name + (windows ? ".exe" : ""))));

test("an install reaches each host in its own profile, with none of the caller's sign-ins", () => {
  // The installer takes only committed files, so it gets a repository of its own.
  mkdirSync(repo);
  for (const part of ["scripts", "src", "package.json", ".claude-plugin"]) cpSync(fileURLToPath(new URL("../" + part, import.meta.url)), join(repo, part), { recursive: true });
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "x"]]) execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  mkdirSync(programs);
  for (const host of ["claude", "codex", "agy"]) fakeProgram(programs, host, `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const { env } = process, args = process.argv.slice(2), dir = env.CLAUDE_CONFIG_DIR ?? join(env.HOME, ".claude");
const leaked = Object.keys(env).filter((k) => env[k] === "SECRET");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ host: "${host}", did: args.slice(0, 2).join(" "), profile: "${host}" === "claude" ? basename(dir) : undefined, leaked }) + "\\n");
if (args[1] === "update") {
  const { version } = JSON.parse(readFileSync(join(env.HOME, ".cross-agent", "plugin", "package.json"), "utf8"));
  writeFileSync(join(dir, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { [args[2]]: [{ scope: "user", version }] } }));
}`);
  for (const profile of [".claude", ".claude-two"]) {
    mkdirSync(join(home, profile, "plugins"), { recursive: true });
    writeFileSync(join(home, profile, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "cross-agent@cross-agent": [{ scope: "user", version: "0" }] } }));
  }
  for (const dir of [".claude-without", ".codex", ".gemini"]) mkdirSync(join(home, dir));
  writeFileSync(join(home, ".codex", "config.toml"), "");
  const secrets = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_CHILD_SESSION", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY"];
  const r = spawnSync(process.execPath, [join(repo, "scripts", "install-local.mjs")], { encoding: "utf8", windowsHide: true, env: {
    PATH: [programs, holds("git"), holds("tar")].join(delimiter), HOME: home, USERPROFILE: home, TEMP: root, TMP: root, CLAUDE_CONFIG_DIR: join(home, ".claude-two"),
    ...(windows && { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT }),
    ...Object.fromEntries(secrets.map((name) => [name, "SECRET"])),
  } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls.filter((c) => c.leaked.length), []);
  assert.deepEqual(calls.map((c) => [c.host, c.profile, c.did].filter(Boolean).join(" ")), [
    ...[".claude", ".claude-two"].flatMap((p) => ["plugin marketplace", "plugin update"].map((did) => `claude ${p} ${did}`)),
    "codex plugin marketplace", "codex plugin add", "agy plugin install",
  ]);
});
