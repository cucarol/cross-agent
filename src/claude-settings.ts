import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { advanceThroughCompleteLines } from "./answers.ts";

const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffort = typeof efforts[number];
export type ClaudeRunOptions = { model?: string; effort?: ClaudeEffort };
type RunChoice<T> = { value: T; source: "explicit" | "desktop" | "foreground" };
export type ClaudeRunPlan = { model?: RunChoice<string>; effort?: RunChoice<ClaudeEffort> };

export function parseClaudeEffort(value: unknown): ClaudeEffort | undefined {
  return efforts.find((effort) => effort === value);
}

export function resolveClaudeRunOptions(
  explicit: ClaudeRunOptions, foreground: ClaudeRunOptions, desktop: ClaudeRunOptions = {},
): ClaudeRunPlan {
  const model = explicit.model ?? desktop.model ?? foreground.model;
  const foregroundEffort = desktop.model && model !== foreground.model ? undefined : foreground.effort;
  const effort = explicit.effort ?? desktop.effort ?? foregroundEffort;
  return {
    ...(model && { model: { value: model, source: explicit.model ? "explicit" : desktop.model ? "desktop" : "foreground" } }),
    ...(effort && { effort: { value: effort, source: explicit.effort ? "explicit" : desktop.effort ? "desktop" : "foreground" } }),
  };
}

export function claudeRunArgs(plan: ClaudeRunPlan): string[] {
  return [
    ...(plan.model ? ["--model", plan.model.value] : []),
    ...(plan.effort ? ["--effort", plan.effort.value] : []),
  ];
}

type AssistantMetadata = {
  type?: unknown;
  uuid?: unknown;
  sessionId?: unknown;
  session_id?: unknown;
  entrypoint?: unknown;
  isSidechain?: unknown;
  parent_tool_use_id?: unknown;
  agent_id?: unknown;
  isReplay?: unknown;
  isSynthetic?: unknown;
  isApiErrorMessage?: unknown;
  error?: unknown;
  aborted?: unknown;
  message?: { id?: unknown; model?: unknown };
  requestedModel?: unknown;
  perTurnEffort?: unknown;
  effort?: unknown;
};

export function parseClaudeModel(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9][a-z0-9._:/@[\]-]*$/i.test(value) && value === value.trim() ? value : undefined;
}

function assistantMetadata(record: unknown): AssistantMetadata | undefined {
  if (!record || typeof record !== "object") return;
  const event = record as AssistantMetadata;
  if (event.type !== "assistant" || !event.message || typeof event.message !== "object" ||
      event.isSidechain === true || event.parent_tool_use_id != null || event.agent_id != null || event.isReplay === true ||
      event.isSynthetic === true || event.isApiErrorMessage === true || event.error != null || event.aborted === true ||
      event.message.model === "<synthetic>") return;
  return event;
}

function effectiveOptions(event: AssistantMetadata): ClaudeRunOptions | undefined {
  const model = parseClaudeModel(event.message?.model);
  const effort = parseClaudeEffort(event.perTurnEffort ?? event.effort);
  if (model || effort) return { ...(model && { model }), ...(effort && { effort }) };
}

// The caller establishes which native session and turn this transcript record belongs to.
export function claudeAssistantOptions(record: unknown): ClaudeRunOptions | undefined {
  const event = assistantMetadata(record);
  if (event?.isSidechain === false) return effectiveOptions(event);
}

export function streamAssistant(record: unknown, sessionId: string): AssistantMetadata | undefined {
  const event = assistantMetadata(record);
  if (event?.session_id === sessionId && (event.sessionId == null || event.sessionId === sessionId)) return event;
}

function parseAssistantLine(line: string): AssistantMetadata | undefined {
  if (!line.includes('"assistant"')) return;
  try {
    return assistantMetadata(JSON.parse(line));
  } catch {
    // The transcript can contain a corrupt or interrupted record.
  }
}

const transcriptLookbackBytes = 8 * 1024 * 1024;

// Scan recent complete rows in reverse append order. SDK resumes and sidechains cannot establish
// foreground settings. A field with no evidence in the lookback is left to the CLI's default.
export function readClaudeForegroundOptions(transcript: string, sessionId: string): ClaudeRunOptions {
  let fd: number;
  try {
    fd = openSync(transcript, "r");
  } catch {
    return {};
  }
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - transcriptLookbackBytes);
    const tail = Buffer.allocUnsafe(size - start);
    if (readSync(fd, tail, 0, tail.length, start) !== tail.length) return {};
    const lines = tail.toString("utf8").split("\n");
    const firstComplete = start > 0 ? 1 : 0;
    const options: ClaudeRunOptions = {};
    for (let i = lines.length - 2; i >= firstComplete && !(options.model && options.effort); i--) {
      const line = lines[i];
      if (!line.includes('"claude-desktop"') && !line.includes('"cli"')) continue;
      const event = parseAssistantLine(line);
      if (!event || event.sessionId !== sessionId || event.isSidechain !== false ||
          (event.entrypoint !== "claude-desktop" && event.entrypoint !== "cli")) continue;
      const model = parseClaudeModel(event.requestedModel) ?? parseClaudeModel(event.message?.model);
      const effort = parseClaudeEffort(event.effort ?? event.perTurnEffort);
      if (model) options.model ??= model;
      if (effort) options.effort ??= effort;
    }
    return options;
  } catch {
    return {};
  } finally {
    closeSync(fd);
  }
}

function atLineStart(file: string, offset: number): boolean {
  if (offset === 0) return true;
  try {
    const fd = openSync(file, "r");
    try {
      const previous = Buffer.alloc(1);
      return readSync(fd, previous, 0, 1, offset - 1) === 1 && previous[0] === 10;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function evidenceKey(kind: "uuid" | "provider", id: unknown, model: string): string | undefined {
  if (typeof id === "string" && id) return JSON.stringify([kind, id, model]);
}

// SDK stdout can identify the response without reporting its effort. A matching transcript row
// written during the run can supply that field. Keep metadata for rows that reach disk first.
export function claudeRunObserver(transcript: string, offset: number, sessionId: string) {
  const cursor = { file: transcript, offset };
  let skipPartial = !atLineStart(transcript, offset);
  const known = new Map<string, ClaudeEffort | null>();
  let pending: { key: string; model: string } | undefined;

  function flush(): ClaudeRunOptions | undefined {
    if (!pending) return;
    try {
      advanceThroughCompleteLines(cursor, (line) => {
        if (skipPartial) {
          skipPartial = false;
          return;
        }
        if (!line.includes('"sdk-cli"')) return;
        const row = parseAssistantLine(line);
        if (!row || row.sessionId !== sessionId || row.entrypoint !== "sdk-cli" || row.isSidechain !== false) return;
        const options = effectiveOptions(row);
        if (!options?.model || !options.effort) return;
        const keys = [evidenceKey("uuid", row.uuid, options.model), evidenceKey("provider", row.message?.id, options.model)];
        for (const key of keys) {
          if (!key) continue;
          const previous = known.get(key);
          known.set(key, previous === undefined || previous === options.effort ? options.effort : null);
        }
      });
    } catch {
      // The host can be writing the file. Leave the last complete cursor available to retry.
    }
    const { key, model } = pending;
    const effort = known.get(key);
    if (!effort) return;
    pending = undefined;
    return { model, effort };
  }

  return {
    observe(record: unknown): ClaudeRunOptions | undefined {
      const event = streamAssistant(record, sessionId);
      if (!event) return;
      const options = effectiveOptions(event);
      const model = options?.model;
      pending = undefined;
      if (model && !options.effort) {
        const key = evidenceKey("uuid", event.uuid, model) ?? evidenceKey("provider", event.message?.id, model);
        if (key) pending = { key, model };
      }
      return flush() ?? options;
    },
    flush,
  };
}
