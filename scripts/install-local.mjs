// Installs the committed version into this machine's Claude Code profiles, Codex and Antigravity.
// The hosts copy the whole folder they install from, so they get a clean export, not this checkout.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const plugin = "cross-agent@cross-agent";
const out = join(homedir(), ".cross-agent", "plugin");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

if (git("status", "--porcelain", "--untracked-files=no").trim()) throw new Error("Commit the change first. Only committed files are installed.");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
git("archive", "--format=tar", "-o", join(out, "export.tar"), "HEAD");
execFileSync("tar", ["-xf", "export.tar"], { cwd: out });
rmSync(join(out, "export.tar"));
const { version } = JSON.parse(readFileSync(join(out, "package.json"), "utf8"));

let failed = false;
// The hosts' commands are .cmd files on Windows, which need a shell.
function run(name, env, ...commands) {
  for (const command of commands) {
    const r = spawnSync(command, { shell: true, encoding: "utf8", windowsHide: true, env: { ...process.env, ...env } });
    if (r.status === 0) continue;
    failed = true;
    console.log(`${name}: "${command}" failed.\n${(r.stdout + r.stderr).trim()}`);
    return;
  }
  console.log(`${name}: ${version}`);
}

for (const profile of readdirSync(homedir()).filter((n) => /^\.claude(-|$)/.test(n))) {
  const dir = join(homedir(), profile);
  const installed = join(dir, "plugins", "installed_plugins.json");
  if (!existsSync(installed) || !JSON.parse(readFileSync(installed, "utf8")).plugins?.[plugin]) continue;
  // The default profile keeps part of its settings beside the folder, so it is not named.
  run(profile, { CLAUDE_CONFIG_DIR: profile === ".claude" ? undefined : dir },
    `claude plugin marketplace add "${out}"`, `claude plugin update ${plugin}`);
}
const codex = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
if (existsSync(codex)) {
  const known = readFileSync(codex, "utf8").includes("[marketplaces.cross-agent]");
  run("Codex", {}, ...(known ? ["codex plugin marketplace remove cross-agent"] : []),
    `codex plugin marketplace add "${out}"`, `codex plugin add ${plugin}`);
}
if (existsSync(join(homedir(), ".gemini"))) run("Antigravity", {}, `agy plugin install "${out}"`);
process.exitCode = failed ? 1 : 0;
