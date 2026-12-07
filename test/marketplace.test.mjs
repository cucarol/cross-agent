// Checks the repository's marketplace files and manifests, without the Claude, Codex or agy CLI.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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

test("the manifests agree on the name and the version", () => {
  const manifests = [
    json("package.json"),
    json(".claude-plugin", "plugin.json"),
    json(".codex-plugin", "plugin.json"),
    json(".antigravity-plugin", "plugin.json"),
  ];
  assert.deepEqual([...new Set(manifests.map((m) => m.name))], ["cross-agent"]);
  const versions = [...manifests, json("dsh", "package.json")].map((m) => m.version);
  assert.equal(new Set(versions).size, 1, versions.join(", "));
});
