import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { withEntry, withoutEntry } from "../src/codex-messages.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ca codex messages ")));
after(() => rmSync(root, { recursive: true, force: true }));
const bin = fileURLToPath(new URL("../bin/cross-agent.mjs", import.meta.url));

// A home of its own for each case. Without `set`, the Codex folder is the default one in it.
let made = 0;
function computer(files = {}, { set, folder = true } = {}) {
  const home = join(root, String(++made)), codex = set ? join(home, "codex elsewhere") : join(home, ".codex");
  mkdirSync(folder ? codex : home, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(codex, name), bytes);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CODEX|CLAUDE|ANTIGRAVITY)_/i.test(k)));
  Object.assign(env, { HOME: home, USERPROFILE: home, ...(set && { CODEX_HOME: codex }) });
  const run = (action, more = {}, args = ["--json"]) => new Promise((resolve) =>
    execFile(process.execPath, [bin, "setup", "--codex-messages", action, ...args], { env: { ...env, ...more }, windowsHide: true }, (e, stdout, stderr) =>
      resolve({ code: e ? e.code : 0, stdout, stderr, ...(args.includes("--json") && stdout && JSON.parse(stdout)) })));
  // As an agent does it: show, then the change the person agreed to.
  const change = async (action) => run(action, {}, ["--preview", (await run("show")).preview, "--json"]);
  return { codex, run, change, bytes: (name) => readFileSync(join(codex, name)), names: () => readdirSync(codex).sort() };
}
const { sentence } = await computer().run("show");

test("showing the Codex permission changes nothing", async () => {
  const c = computer({ "AGENTS.md": "# Mine\n" });
  const r = await c.run("show");
  const file = join(c.codex, "AGENTS.md");
  assert.deepEqual([r.code, r.file, r.state, r.allow, r.remove], [0, file, "absent", [file], []]);
  assert.equal(r.sentence, "Until I revoke this permission, I authorize Codex to use send_message_to_thread between any of my Codex sessions without asking me again.");
  assert.equal(c.bytes("AGENTS.md").toString(), "# Mine\n");
  assert.deepEqual(c.names(), ["AGENTS.md"]);
});

test("allow adds one sentence, and remove gives back the same bytes", async () => {
  const kept = "<!-- begin managed -->\r\n- keep\r\n<!-- end managed -->\r\n";
  const before = "\ufeff# 我的\r\n" + kept, expected = `\ufeff# 我的\r\n${kept}\r\n${sentence}\r\n`;
  for (const [name, text, after] of [
    ["BOM, CRLF and a managed section", before, expected],
    ["empty", "", `${sentence}\n`],
    ["LF", "# Mine\n\nUse pnpm.\n", `# Mine\n\nUse pnpm.\n\n${sentence}\n`],
    ["no last newline", "# Mine", `# Mine\n\n${sentence}`],
    ["blank lines at the end", "# Mine\n\n\n", `# Mine\n\n\n\n${sentence}\n`],
  ]) {
    assert.equal(withEntry(text), after, name);
    assert.equal(withoutEntry(after), text, name);
  }

  const c = computer({ "AGENTS.md": before, "config.toml": "model = 'x'\n" }, { set: true });
  const added = await c.change("allow");
  assert.deepEqual([added.code, added.result, added.state, added.changed], [0, "done", "allowed", [join(c.codex, "AGENTS.md")]]);
  assert.equal((await c.change("allow")).result, "unchanged");
  assert.equal(c.bytes("AGENTS.md").toString(), expected);
  assert.equal((await c.change("remove")).result, "done");
  assert.equal((await c.change("remove")).result, "unchanged");
  assert.deepEqual(c.bytes("AGENTS.md"), Buffer.from(before));
  assert.deepEqual(c.names(), ["AGENTS.md", "config.toml"]);
  assert.equal(c.bytes("config.toml").toString(), "model = 'x'\n");
});

test("allow creates the file when Codex has none", async () => {
  const c = computer();
  assert.equal((await c.change("allow")).result, "done");
  assert.equal(c.bytes("AGENTS.md").toString(), sentence + "\n");
});

test("remove takes only the sentence out of what the person wrote around it since", async () => {
  const c = computer({ "AGENTS.md": `# Rules\n${sentence}\nUse pnpm.\n\n${sentence}\n\nBe brief.\n` });
  assert.equal((await c.change("remove")).state, "absent");
  assert.equal(c.bytes("AGENTS.md").toString(), "# Rules\nUse pnpm.\n\nBe brief.\n");
});

test("the permission goes where Codex reads it, and leaves both files", async () => {
  const c = computer({ "AGENTS.md": `Base\n\n${sentence}\n`, "AGENTS.override.md": "Override\n" });
  const seen = await c.run("show");
  const [override, base] = [join(c.codex, "AGENTS.override.md"), join(c.codex, "AGENTS.md")];
  assert.deepEqual([seen.file, seen.state, seen.ignored, seen.allow, seen.remove], [override, "absent", base, [override], [base]]);
  await c.change("allow");
  assert.equal(c.bytes("AGENTS.override.md").toString(), `Override\n\n${sentence}\n`);
  assert.deepEqual((await c.run("show")).remove, [override, base]);
  assert.deepEqual((await c.change("remove")).changed, [override, base]);
  assert.equal(c.bytes("AGENTS.override.md").toString(), "Override\n");
  assert.equal(c.bytes("AGENTS.md").toString(), "Base\n");

  const blank = computer({ "AGENTS.md": "Base\n", "AGENTS.override.md": " \n" });
  assert.equal((await blank.run("show")).file, join(blank.codex, "AGENTS.md"));
});

test("the person's own words about the tool are shown and left alone", async () => {
  const own = "Never use send_message_to_thread.";
  const c = computer({ "AGENTS.md": own + "\n" });
  const r = await c.change("allow");
  assert.deepEqual([r.code, r.result, r.state], [1, "refused", "other-wording"]);
  assert.deepEqual(r.other, [{ file: join(c.codex, "AGENTS.md"), text: own }]);
  const edited = sentence.replace("any of my", "my two");
  const d = computer({ "AGENTS.md": edited + "\n" });
  assert.equal((await d.change("remove")).result, "unchanged");
  assert.equal(d.bytes("AGENTS.md").toString(), edited + "\n");
  assert.equal(c.bytes("AGENTS.md").toString(), own + "\n");
});

test("a change after the preview is not made", async () => {
  for (const [name, text] of [["AGENTS.md", "# Mine\n\nNew.\n"], ["AGENTS.override.md", "Override\n"]]) {
    const c = computer({ "AGENTS.md": "# Mine\n" });
    const { preview } = await c.run("show");
    writeFileSync(join(c.codex, name), text);
    const r = await c.run("allow", {}, ["--preview", preview, "--json"]);
    assert.deepEqual([r.code, r.result], [1, "refused"], name);
    assert.notEqual(r.preview, preview, name);
    assert.equal(c.bytes(name).toString(), text, name);
    assert.ok(!c.bytes("AGENTS.md").toString().includes(sentence), name);
  }
});

test("nothing is written where the place or the text is not certain", async () => {
  const c = computer({ "AGENTS.md": Buffer.from([0xff, 0xfe, 0x41, 0x00]) });
  const args = ["--preview", "x", "--json"];
  const r = await c.run("allow", {}, args);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not UTF-8/);
  assert.deepEqual(c.bytes("AGENTS.md"), Buffer.from([0xff, 0xfe, 0x41, 0x00]));
  assert.match((await c.run("allow", { CODEX_HOME: "codex" }, args)).stderr, /not an absolute path/);
  const none = computer({}, { folder: false });
  assert.match((await none.run("allow", {}, args)).stderr, /no folder/);
  assert.equal(existsSync(none.codex), false);
});

test("a file shared with another place is left alone", async () => {
  for (const [how, link] of [["hard link", linkSync], ["symbolic link", symlinkSync]]) {
    const c = computer({ "shared.md": "# Shared\n" });
    try {
      link(join(c.codex, "shared.md"), join(c.codex, "AGENTS.md"));
    } catch (e) {
      if (e.code === "EPERM") continue; // Windows lets only some accounts make symbolic links.
      throw e;
    }
    const r = await c.run("show");
    assert.equal(r.code, 1, how);
    assert.match(r.stderr, /is a link or is shared/, how);
    assert.equal(c.bytes("shared.md").toString(), "# Shared\n", how);
  }
});

test("the permission is not mixed with other setup options", async () => {
  const c = computer({ "AGENTS.md": "# Mine\n" });
  for (const args of [["codex"], ["--install"], ["--prefer", "x"], ["--profile", "default"], ["--codex-messages", "show"]])
    assert.equal((await c.run("allow", {}, ["--preview", "x", ...args])).code, 2, args.join(" "));
  for (const [action, args] of [["yes", []], ["allow", []], ["remove", []], ["show", ["--preview", "x"]]])
    assert.equal((await c.run(action, {}, args)).code, 2, action);
  assert.equal(c.bytes("AGENTS.md").toString(), "# Mine\n");
  assert.match((await c.run("show", {}, [])).stdout, /AGENTS\.md · absent\n.*send_message_to_thread.*\nallow would change .*AGENTS\.md\nremove would change nothing\npreview /);
});
