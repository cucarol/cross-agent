import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";

// A running session can merge several incoming messages into one turn. Only take the
// text it explicitly addressed to this request. The cursor begins before delivery.
export type ClaudeOwner = { pid: number; configDir: string; startedAt?: number; procStart?: string; entrypoint?: string };
export type TranscriptCursor = {
  file: string;
  offset: number;
  owner?: ClaudeOwner;
  anchor?: { uuid?: string; entrypoint?: string };
};
export type Receipt = TranscriptCursor & { key: string };

export function receipt(file: string): Receipt {
  return { file, offset: statSync(file, { throwIfNoEntry: false })?.size ?? 0, key: randomUUID() };
}

export function instruction(r?: Receipt): string {
  const common = "cross-agent returns your answer directly. Do not send a separate reply or use a tool to reply.";
  return r ? common + ` Wrap just your answer to this question in <answer-${r.key}> and </answer-${r.key}> in your final text.` : common;
}

function markedText(text: string, key: string): string | undefined {
  const start = `<answer-${key}>`;
  const i = text.indexOf(start);
  if (i < 0) return;
  const end = text.indexOf(`</answer-${key}>`, i + start.length);
  if (end >= 0) return text.slice(i + start.length, end).trim() || undefined;
}

function answerIn(line: string, { key }: Receipt): string | undefined {
  const start = `<answer-${key}>`;
  if (!line.includes(start)) return;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  return answerFromEntry(entry, key);
}

export function answerFromEntry(entry: any, key: string): string | undefined {
  if (entry.type === "PLANNER_RESPONSE" && entry.source === "MODEL" && entry.status === "DONE" && typeof entry.content === "string")
    return markedText(entry.content, key);
  const message =
    entry.type === "assistant" && !entry.isSidechain
      ? entry.message
      : entry.type === "response_item" && entry.payload?.type === "message"
        ? entry.payload
        : null;
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
  const text = message.content
    .filter((b: { type: string }) => b?.type === "text" || b?.type === "output_text")
    .map((b: { text: string }) => b.text)
    .join("");
  return markedText(text, key);
}

export function readAnswer(r: Receipt): string | undefined {
  return advanceThroughCompleteLines(r, (line) => answerIn(line, r));
}

export function advanceThroughCompleteLines<T>(r: TranscriptCursor, match: (line: string) => T | undefined): T | undefined {
  const size = statSync(r.file, { throwIfNoEntry: false })?.size ?? 0;
  if (size <= r.offset) return;
  const fd = openSync(r.file, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(65536, size - r.offset));
    let pos = r.offset;
    let tail = Buffer.alloc(0);
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!n) break;
      pos += n;
      const data = Buffer.concat([tail, buf.subarray(0, n)]);
      let first = 0;
      for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, first)) {
        const value = match(data.toString("utf8", first, i));
        if (value !== undefined) {
          r.offset = pos - (data.length - i - 1);
          return value;
        }
        first = i + 1;
      }
      r.offset = pos - (data.length - first);
      tail = data.subarray(first);
    }
  } finally {
    closeSync(fd);
  }
}

const blockBytes = 1024 * 1024;

// A file's whole lines a block at a time from its end, for a search that goes back as far as it must.
export function* blocksFromEnd(fd: number, size: number): Generator<string> {
  let rest: Buffer[] = [];
  for (let end = size; end > 0; ) {
    const start = Math.max(0, end - blockBytes);
    const block = Buffer.allocUnsafe(end - start);
    readSync(fd, block, 0, block.length, start);
    end = start;
    // The block's first line can begin in the block before it.
    const whole = start === 0 ? 0 : block.indexOf(10) + 1;
    if (start > 0 && whole === 0) {
      rest.unshift(block);
      continue;
    }
    yield Buffer.concat([block.subarray(whole), ...rest]).toString("utf8");
    rest = [block.subarray(0, whole)];
  }
}
