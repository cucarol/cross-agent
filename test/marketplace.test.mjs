// Checks the repository's marketplace files and manifests, without the Claude, Codex or agy CLI.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const json = (...p) => JSON.parse(readFileSync(join(root, ...p), "utf8"));

test("both marketplaces list cross-agent from the repository root", () => {
  const claude = json(".claude-plugin", "marketplace.json");
  assert.deepEqual(claude.plugins.map((p) => [p.name, p.source]), [["cross-agent", "./"]]);
  assert.ok(claude.plugins[0].description);
  const codex = json(".agents", "plugins", "marketplace.json");
  assert.deepEqual(codex.plugins.map((p) => [p.name, p.source]), [["cross-agent", { source: "local", path: "./" }]]);
  // Codex drops an entry it cannot use without an error, so the shape is checked here.
  assert.equal(codex.plugins[0].policy?.installation, "AVAILABLE");
  assert.ok(codex.plugins[0].category);
  assert.ok(existsSync(join(root, json(".codex-plugin", "plugin.json").skills)));
});

test("the plugin exposes one skill and bundles its guides", () => {
  const dir = join(root, json(".codex-plugin", "plugin.json").skills);
  const skills = readdirSync(dir, { recursive: true }).filter((file) => file.endsWith("SKILL.md"));
  assert.deepEqual(skills, [join("cross-agent", "SKILL.md")]);
  const skill = readFileSync(join(dir, skills[0]), "utf8");
  assert.match(skill, /^name: cross-agent\r?$/m);
  for (const guide of ["start", "messages", "rooms"]) {
    const path = `references/${guide}.md`;
    assert.ok(skill.includes(`](${path})`));
    assert.ok(existsSync(join(dir, "cross-agent", path)));
  }
});

test("the Codex plugin declares its two passive, bounded inbox hooks", () => {
  const manifest = json(".codex-plugin", "plugin.json");
  const { hooks } = json(manifest.hooks);
  assert.deepEqual(Object.keys(hooks).sort(), ["PostToolUse", "UserPromptSubmit"]);
  for (const [group] of Object.values(hooks)) {
    const [handler] = group.hooks;
    assert.equal(handler.type, "command");
    assert.match(handler.command, /PLUGIN_ROOT.*codex-hook\.mjs/);
    assert.ok(handler.timeout > 0 && handler.timeout < 5);
  }
  assert.ok(existsSync(join(root, "bin", "codex-hook.mjs")));
});

test("the manifests agree on the name and the version", () => {
  const manifests = [
    json("package.json"),
    json(".claude-plugin", "plugin.json"),
    json(".codex-plugin", "plugin.json"),
    json(".antigravity-plugin", "plugin.json"),
  ];
  assert.deepEqual([...new Set(manifests.map((m) => m.name))], ["cross-agent"]);
  const versions = manifests.map((m) => m.version);
  assert.equal(new Set(versions).size, 1, versions.join(", "));
});
