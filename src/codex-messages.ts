import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { codexHome } from "./codex-queue.ts";

// Codex's own send_message_to_thread needs the person's word before it writes to another session. A sentence in the
// instructions Codex reads for every project gives that word once. It has no marker: the exact sentence is the entry.
const sentence = "Until I revoke this permission, I authorize Codex to use send_message_to_thread between any of my Codex sessions without asking me again.";

export const actions = ["show", "allow", "remove"] as const;
export type Action = (typeof actions)[number];
type Instructions = { file: string; text: string };
type Answer = ReturnType<typeof look> & { result?: "done" | "unchanged" | "refused"; detail?: string; changed?: string[] };

const words = (line: string) => line.replace(/^\ufeff/, "").replace(/\r?\n$/, "");
const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const has = ({ text }: Instructions) => linesOf(text).some((l) => words(l) === sentence);

// The entry ends the way the file did, so taking it out again gives back the same bytes.
export function withEntry(text: string): string {
  const eol = /\r?\n/.exec(text)?.[0] ?? "\n";
  if (!text || text === "\ufeff") return text + sentence + eol;
  return text.endsWith("\n") ? text + eol + sentence + eol : text + eol + eol + sentence;
}

export function withoutEntry(text: string): string {
  const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
  const lines = linesOf(text.slice(bom.length));
  for (let i; (i = lines.findIndex((l) => words(l) === sentence)) >= 0; ) {
    const blankBefore = i > 0 && !words(lines[i - 1]);
    const [entry] = lines.splice(i, 1);
    if (blankBefore) lines.splice(--i, 1);
    if (!entry.endsWith("\n") && i > 0) lines[i - 1] = words(lines[i - 1]);
  }
  return bom + lines.join("");
}

function read(file: string): Instructions {
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (!found) return { file, text: "" };
  if (!found.isFile() || found.nlink > 1)
    throw new Error(`${file} is a link or is shared with another place, so a change could reach further than Codex. Nothing was changed.`);
  try {
    return { file, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file)) };
  } catch (e) {
    if (e instanceof TypeError) throw new Error(`${file} is not UTF-8 text. Nothing was changed.`);
    throw e;
  }
}

function look(files: Instructions[]) {
  // Codex reads the override alone when it has any text.
  const [, base] = files, active = files.find((f) => f.text.trim()) ?? base;
  const other = files.flatMap(({ file, text }) => linesOf(text).map(words)
    .filter((l) => l !== sentence && l.includes("send_message_to_thread")).map((text) => ({ file, text })));
  const state = has(active) ? "allowed" as const : other.some((o) => o.file === active.file) ? "other-wording" as const : "absent" as const;
  return {
    file: active.file, sentence, state,
    ...(other.length && { other }),
    ...(active !== base && base.text.trim() && { ignored: base.file }),
    // What each action would write. A sentence in the file that Codex ignores would give the permission back once
    // the override goes, so remove takes it out there too.
    allow: state === "absent" ? [active.file] : [],
    remove: files.filter(has).map((f) => f.file),
    preview: createHash("sha256").update(JSON.stringify([sentence, files])).digest("hex").slice(0, 16),
  };
}

// The person agrees to what show returned, so a change is made only while that still holds.
export function codexMessages(action: Action, preview?: string): Answer {
  if (!isAbsolute(codexHome)) throw new Error("CODEX_HOME is not an absolute path. Nothing was changed.");
  if (!existsSync(codexHome)) throw new Error(`Codex has no folder at ${codexHome}. Nothing was changed.`);
  const folder = realpathSync.native(codexHome);
  const readAll = () => ["AGENTS.override.md", "AGENTS.md"].map((name) => read(join(folder, name)));
  const files = readAll(), now = look(files);
  if (action === "show") return now;
  if (preview !== now.preview) return { ...now, result: "refused", detail: "This is not what the last preview showed. Nothing was changed. Show it to the person again." };
  if (action === "allow" && now.state === "other-wording") return { ...now, result: "refused", detail: "The file already says something else about send_message_to_thread. Nothing was changed." };
  const changed = now[action];
  for (const { file, text } of files) if (changed.includes(file)) writeFileSync(file, action === "allow" ? withEntry(text) : withoutEntry(text));
  return { ...look(readAll()), result: changed.length ? "done" : "unchanged", changed };
}
