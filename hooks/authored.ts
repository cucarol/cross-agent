import type { PromptSubmitInput } from "claude-code";

const wrapper = /^\s*<(system-reminder|ide_selection|ide_opened_file)>[^]*?<\/\1>\n*/;
const anyWrapper = /<\/?(system-reminder|ide_selection|ide_opened_file)\b/;

export type Authored = { text: string } | { local: string };

// The engine stamps `origin`. Anything it does not call the person's own Enter stays in this chat,
// so a kind added later is not sent either. The words keep their spaces and line breaks.
export function authored(
  e: Pick<PromptSubmitInput, "text" | "origin" | "isMeta" | "command" | "attachments">,
): Authored | undefined {
  if (e.origin.kind !== "composer" || e.isMeta || e.command) return undefined;
  // Desktop and VS Code put their own notes and the open file's code before the typed words.
  let text = e.text;
  while (wrapper.test(text)) text = text.replace(wrapper, "");
  if (anyWrapper.test(text)) return { local: "it contains text that the app may have added" };
  if (/^\s*\/[\w:-]+(\s|$)/.test(text)) return { local: "it looks like a command that did not run" };
  if (e.attachments?.length) return { local: "it has an attachment" };
  return text.trim() ? { text } : undefined;
}
