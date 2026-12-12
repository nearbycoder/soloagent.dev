import type { EntryRecord, LiveState as PiLiveState } from "@earendil-works/pi-durable";
import type { Attachment, Author, LiveState, Message, Source, ToolCallInfo, Usage } from "@soloagent/client";

/** Entry kind soloagent places inputs as, carrying who said it and where. */
export const MESSAGE_ENTRY = "solo.message";
/** Display-only notices: connector events, reminders set, delegations. */
export const EVENT_ENTRY = "solo.event";

export type MessageEntryData = { author: Author; text: string; at: number; attachments?: Attachment[] };
export type EventEntryData = { text: string; tone: "info" | "warn" | "error"; at: number };

type AnyBlock = { type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown };
type AnyMessage = {
  role: string;
  content?: string | AnyBlock[];
  timestamp?: number;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total: number } };
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
};

export function textOf(content: AnyMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (let i = 0; i < content.length; i++) {
    const block = content[i]!;
    const part = block.type === "text" ? (block.text ?? "") : block.type === "image" ? "[image]" : "";
    if (part) out = out ? `${out}\n${part}` : part;
  }
  return out;
}

/** Single-pass extraction of text, thinking, and tool calls from message content blocks. */
function extractBlocks(content: AnyMessage["content"]): { text: string; thinking: string | undefined; toolCalls: ToolCallInfo[] } {
  if (typeof content === "string") return { text: content, thinking: undefined, toolCalls: [] };
  if (!Array.isArray(content)) return { text: "", thinking: undefined, toolCalls: [] };
  let text = "";
  let thinking = "";
  const toolCalls: ToolCallInfo[] = [];
  for (let i = 0; i < content.length; i++) {
    const b = content[i]!;
    if (b.type === "text") {
      if (b.text) text = text ? `${text}\n${b.text}` : b.text;
    } else if (b.type === "image") {
      text = text ? `${text}\n[image]` : "[image]";
    } else if (b.type === "thinking") {
      if (b.thinking) thinking = thinking ? `${thinking}\n${b.thinking}` : b.thinking;
    } else if (b.type === "toolCall") {
      toolCalls.push({ id: b.id ?? "", name: b.name ?? "tool", args: b.arguments ?? {} });
    }
  }
  const trimmedThinking = thinking.trim();
  return { text, thinking: trimmedThinking || undefined, toolCalls };
}

export function usageOf(usage: AnyMessage["usage"]): Usage | undefined {
  if (!usage) return undefined;
  return {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    cost: usage.cost?.total ?? 0,
  };
}

/** Normalize one Pi Durable entry into zero or more transcript messages. */
export function toMessages(entry: EntryRecord, threadId: string, agentId: string): Message[] {
  const id = String(entry.id);
  const message = entry.model?.[0] as AnyMessage | undefined;
  const at = message?.timestamp ?? 0;
  switch (entry.kind) {
    case MESSAGE_ENTRY: {
      const data = entry.data as MessageEntryData;
      return [{ id, kind: "user", threadId, author: data.author, text: data.text, ...(data.attachments?.length ? { attachments: data.attachments } : {}), at: data.at }];
    }
    case "pi.user":
      return [{ id, kind: "user", threadId, author: { name: "You", source: "api" }, text: textOf(message?.content), at }];
    case "pi.assistant": {
      if (!message) return [];
      const extracted = extractBlocks(message.content);
      return [
        {
          id,
          kind: "assistant",
          threadId,
          agentId,
          text: extracted.text,
          thinking: extracted.thinking,
          toolCalls: extracted.toolCalls,
          model: message.provider && message.model ? `${message.provider}/${message.model}` : undefined,
          usage: usageOf(message.usage),
          stopReason: message.stopReason,
          error: message.stopReason === "error" || message.stopReason === "aborted" ? (message.errorMessage ?? message.stopReason) : undefined,
          at,
        },
      ];
    }
    case "pi.tool-result": {
      if (!message) return [];
      return [
        {
          id,
          kind: "tool",
          threadId,
          callId: message.toolCallId ?? "",
          name: message.toolName ?? "tool",
          text: textOf(message.content),
          isError: message.isError === true,
          at,
        },
      ];
    }
    case "pi.reset":
      return [{ id, kind: "event", threadId, text: "Context reset — the agent starts fresh from here.", tone: "info", at }];
    case "pi.compaction":
      return [{ id, kind: "event", threadId, text: "Earlier messages were summarized to make room.", tone: "info", at }];
    case EVENT_ENTRY: {
      const data = entry.data as EventEntryData;
      return [{ id, kind: "event", threadId, text: data.text, tone: data.tone, at: data.at }];
    }
    default:
      return [];
  }
}

export function toLive(docs: Readonly<Record<string, unknown>>): LiveState {
  const live = (docs["pi.live"] ?? {}) as PiLiveState;
  const inbox = (docs["pi.inbox"] ?? {}) as { items?: unknown[] };
  const message = live.generation?.message as AnyMessage | undefined;
  return {
    busy: live.run !== undefined,
    queued: Array.isArray(inbox.items) ? inbox.items.length : 0,
    turns: live.run?.turns ?? 0,
    partial: message ? extractBlocks(message.content) : undefined,
    tools: (live.tools ?? []).map((slot) => ({
      callId: slot.callId,
      name: slot.name,
      status: slot.status === "done" || slot.status === "pending" ? slot.status : "running",
      output: slot.output?.slice(-4000),
    })),
    retry: live.generation?.retry,
    failure: live.run === undefined && live.runFailure ? { reason: live.runFailure.reason, detail: live.runFailure.detail } : undefined,
  };
}

const RE_CODE_FENCE = /```[\s\S]*?(```|$)/g;
const RE_TABLE_RULE = /^\s*\|?\s*:?-{3,}/;
const RE_TABLE_ROW = /^\s*\|/;
const RE_PIPE = /\|/g;
const RE_IMAGE = /!\[([^\]]*)\]\([^)]*\)/g;
const RE_LINK = /\[([^\]]+)\]\([^)]*\)/g;
const RE_HEADING = /(^|\s)#{1,6}\s+/g;
const RE_QUOTE = /(^|\s)>\s+/g;
const RE_INLINE = /(\*\*|\*|`)(\S(?:.*?\S)?)\1/g;
const RE_UNDERSCORE = /(^|\s)(__|_)(\S(?:.*?\S)?)\2(?=\s|[.,!?;:]|$)/g;
const RE_WS = /\s+/g;

/**
 * One plain line from a markdown answer, for thread previews and the activity feed: no code, tables, headings,
 * emphasis, or link syntax.
 */
export function plainPreview(markdown: string, max = 140): string {
  const withoutCode = markdown.replace(RE_CODE_FENCE, " ");
  const bounded = withoutCode.length > Math.max(max * 16, 4096) ? withoutCode.slice(0, Math.max(max * 16, 4096)) : withoutCode;
  const text = bounded
    .split("\n")
    .filter((line) => !RE_TABLE_RULE.test(line))
    .map((line) => (RE_TABLE_ROW.test(line) ? line.replace(RE_PIPE, " ") : line))
    .join(" ")
    .replace(RE_IMAGE, "$1")
    .replace(RE_LINK, "$1")
    .replace(RE_HEADING, "$1")
    .replace(RE_QUOTE, "$1")
    .replace(RE_INLINE, "$2")
    // Underscore emphasis only at word edges, so snake_case names survive.
    .replace(RE_UNDERSCORE, "$1$3")
    .replace(RE_WS, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function sourceLabel(source: Source): string {
  return { web: "Web", tui: "Terminal", api: "API", slack: "Slack", discord: "Discord", telegram: "Telegram", webhook: "Webhook", schedule: "Schedule", agent: "Agent" }[source];
}
