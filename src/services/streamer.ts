/**
 * Live Telegram Streaming & Message Consumer.
 * Handles progressive Telegram message edits, live tool status updates,
 * reaction dispatching, sticker handling, and chunked delivery.
 */

import type { TelegramClient } from "../bot/telegram-client";
import type {
  ProgressMode,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramReactionType,
  TurnStatus,
} from "../core/types";
import { extractArtifactDirectives, type ArtifactRequest } from "./file-delivery";
import {
  extractReactions,
  extractStickers,
  escapeHtml,
  mdToRichHtml,
  mdToTelegramHtml,
  splitTelegramText,
  stripCustomEmoji,
  stripDeliveryTags,
  stripThinkTags,
} from "./formatter";

/** Maximum number of activity emojis shown on the top line. */
const MAX_VISIBLE_BLOCKS = 10;
/** Recent blocks rendered in the progress view (latest expanded + previous collapsible). */
const RECENT_BLOCK_WINDOW = 4;
/** Maximum characters of a thinking block shown in the progress view. */
const MAX_THINKING_CHARS = 1800;
/** Maximum characters of the latest code block shown in the progress view. */
const MAX_LATEST_CODE_CHARS = 1600;
/** Bot API rich messages allow up to 32768 chars; keep a safety margin. */
const RICH_SINGLE_MESSAGE_CHAR_LIMIT = 32000;
/** Standard HTML page target length (Telegram hard limit: 4096 chars/message). */
const STANDARD_PAGE_CHAR_LIMIT = 3400;
/** Single standard HTML message threshold before switching to the paged view. */
const STANDARD_SINGLE_MESSAGE_LIMIT = 3900;
/** Markdown source budget per page slice. */
const PAGE_MARKDOWN_BUDGET = 2400;

export interface StreamerOptions {
  chatId: number;
  messageThreadId?: number;
  replyToMessageId?: number;
  client: TelegramClient;
  enableStreaming?: boolean;
  enableReactions?: boolean;
  enableStickers?: boolean;
  debounceMs?: number;
  /** Private chat: progress streams via sendMessageDraft (native animated draft + Stop button). */
  isPrivateChat?: boolean;
  /** Allow draft streaming in private chats (requires enableStreaming). */
  useDrafts?: boolean;
  /** Deliver the final private-chat answer via sendRichMessage (native tables, details). */
  useRichMessages?: boolean;
  /** Progress verbosity; default full preserves the existing block view. */
  progressMode?: ProgressMode;
  /** Heartbeat interval for elapsed-time repaints (ms). */
  heartbeatMs?: number;
  /** Deterministic status reactions (👀 accepted, 👍 done, 👎 error). */
  statusReactions?: boolean;
  /** Parse explicit [SEND_FILE:path|caption] directives and expose artifacts. */
  parseArtifacts?: boolean;
  /** Optional inline keyboard attached to the final answer. */
  finalReplyMarkup?: TelegramInlineKeyboardMarkup;
  /** Register paged HTML output; returns an id for `pgm:<id>:<page>` callbacks. */
  registerPagedMessage?: (pages: string[]) => string;
}

const STOP_MARKUP: TelegramInlineKeyboardMarkup = {
  inline_keyboard: [[{ text: "⏹ Стоп", callback_data: "cmd_cancel", style: "danger" }]],
};

interface ActivityBlock {
  emoji: string;
  kind: "thinking" | "code" | "tool";
  content: string;
  language?: string;
  codeIndex?: number;
  done: boolean;
}

interface ParsedCodeBlock {
  lang: string;
  code: string;
  complete: boolean;
}

/** Parse fenced code blocks (including an unclosed trailing block while streaming). */
function parseFencedBlocks(text: string): ParsedCodeBlock[] {
  const blocks: ParsedCodeBlock[] = [];
  const re = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)(```|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    blocks.push({ lang: match[1] || "", code: match[2], complete: match[3] === "```" });
    if (match[3] === "") break;
  }
  return blocks;
}

/** Remove fenced code blocks from text (they are rendered as blocks in the progress view). */
function stripFencedBlocks(text: string): string {
  return text.replace(/```[a-zA-Z0-9_-]*\n[\s\S]*?(```|$)/g, "").replace(/\n{3,}/g, "\n\n");
}

export interface TurnFooterMeta {
  durationMs: number;
  tokens?: number;
  cost?: number;
  model?: string;
  /** Resolved thinking level (off/minimal/low/medium/high/xhigh/max). */
  thinking?: string;
  /** True when the level was resolved from the `auto` selector. */
  thinkingAuto?: boolean;
  /** Terminal turn state; absent means done. */
  status?: TurnStatus;
  /** Short user-facing reason for non-done terminal states. */
  statusMessage?: string;
}

const STATUS_REACTION_BY_TYPE: Record<TurnStatus, string> = {
  done: "👍",
  stopped: "🤔",
  error: "👎",
  blocked: "🤔",
  truncated: "🤔",
};

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  return `${mins}m ${String(seconds % 60).padStart(2, "0")}s`;
}

// Same minimalistic thinking-level glyphs as oh-my-pi's unicode theme
// (fire for max comes from its nerd-font theme).
const THINKING_GLYPHS: Record<string, { glyph: string; label: string }> = {
  off: { glyph: "○", label: "off" },
  minimal: { glyph: "○", label: "min" },
  low: { glyph: "◔", label: "low" },
  medium: { glyph: "◑", label: "med" },
  high: { glyph: "◒", label: "high" },
  xhigh: { glyph: "◕", label: "xhigh" },
  max: { glyph: "🔥", label: "max" },
};

function formatThinkingLevel(level: string, auto: boolean): string {
  const known = THINKING_GLYPHS[level.toLowerCase()];
  const text = known ? `${known.glyph} ${known.label}` : level;
  return auto ? `${text} (auto)` : text;
}

/** One advisor note from omp's advisor runtime (custom message `advisor`). */
export interface AdvisorNote {
  note: string;
  severity?: "nit" | "concern" | "blocker";
  advisor?: string;
}

function advisorSeverityBadge(severity: AdvisorNote["severity"]): string {
  return severity === "blocker" ? "⛔" : severity === "concern" ? "⚠️" : "👀";
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(2)}M`;
}

function shortModelName(selector: string): string {
  const parts = selector.split("/");
  return parts[parts.length - 1] || selector;
}

function advisorNoteKey(note: AdvisorNote): string {
  return `${note.severity ?? "nit"}|${note.advisor ?? ""}|${note.note.trim()}`;
}

/** Two-button scroll keyboard (◀ / ▶) for a paged agent reply. */
export function buildPagedReplyMarkup(
  id: string,
  page: number,
  totalPages: number,
): TelegramInlineKeyboardMarkup {
  const prev: TelegramInlineKeyboardButton =
    page > 0
      ? { text: "◀", callback_data: `pgm:${id}:${page - 1}` }
      : { text: "◀", disabled: {} };
  const next: TelegramInlineKeyboardButton =
    page < totalPages - 1
      ? { text: "▶", callback_data: `pgm:${id}:${page + 1}` }
      : { text: "▶", disabled: {} };
  return { inline_keyboard: [[prev, next]] };
}

/** Split markdown into semantic units: headings and paragraphs (code fences stay intact). */
function splitSemanticUnits(source: string): string[] {
  const lines = source.split("\n");
  const units: string[] = [];
  let current: string[] = [];
  let inFence = false;
  const flush = () => {
    const unit = current.join("\n").trim();
    if (unit) units.push(unit);
    current = [];
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence) {
      if (trimmed === "") {
        flush();
        continue;
      }
      if (/^#{1,6}\s/.test(trimmed) && current.length > 0) {
        flush();
      }
    }
    current.push(line);
  }
  flush();
  return units;
}

/** Split an oversized unit, preferring line breaks, then falling back to mid-paragraph cuts. */
function splitOversizedUnit(unit: string, budget: number): string[] {
  if (unit.length <= budget) return [unit];
  const parts: string[] = [];
  const lines = unit.split("\n");
  if (lines.length > 1) {
    let current = "";
    const flush = () => {
      if (current) parts.push(current);
      current = "";
    };
    for (const line of lines) {
      if (line.length > budget) {
        flush();
        for (let i = 0; i < line.length; i += budget) parts.push(line.slice(i, i + budget));
        continue;
      }
      if (!current) {
        current = line;
      } else if (current.length + 1 + line.length <= budget) {
        current += `\n${line}`;
      } else {
        flush();
        current = line;
      }
    }
    flush();
    return parts;
  }
  for (let i = 0; i < unit.length; i += budget) parts.push(unit.slice(i, i + budget));
  return parts;
}

/** Build semantic markdown pages: break at headers/paragraphs, mid-paragraph as a last resort. */
function splitMarkdownPages(source: string, budget = PAGE_MARKDOWN_BUDGET): string[] {
  const units = splitSemanticUnits(source);
  const pages: string[] = [];
  let current = "";
  const flushPage = () => {
    if (current.trim()) pages.push(current.trim());
    current = "";
  };
  for (const unit of units) {
    // Prefer starting a page at a heading once the current page has substance.
    if (/^#{1,6}\s/.test(unit.trimStart()) && current.trim().length >= budget * 0.4) {
      flushPage();
    }
    for (const piece of splitOversizedUnit(unit, budget)) {
      if (!current) {
        current = piece;
      } else if (current.length + 2 + piece.length <= budget) {
        current += `\n\n${piece}`;
      } else {
        flushPage();
        current = piece;
      }
    }
  }
  flushPage();
  if (pages.length === 0) pages.push("");
  return pages;
}

export class TelegramStreamConsumer {
  private readonly chatId: number;
  private readonly messageThreadId?: number;
  private readonly replyToMessageId?: number;
  private readonly client: TelegramClient;
  private readonly enableStreaming: boolean;
  private readonly enableReactions: boolean;
  private readonly enableStickers: boolean;
  private readonly debounceMs: number;
  private readonly draftMode: boolean;
  private readonly draftId: number;
  private readonly useRichMessages: boolean;
  private readonly progressMode: ProgressMode;
  private readonly heartbeatMs: number;
  private readonly statusReactions: boolean;
  private readonly parseArtifacts: boolean;
  private readonly finalReplyMarkup?: TelegramInlineKeyboardMarkup;
  private readonly registerPagedMessage?: (pages: string[]) => string;
  private readonly startedAt = Date.now();
  private draftSendFailed = false;
  private richDraftFailed = false;

  private activeToolName: string | null = null;
  private activeToolIntent: string | null = null;
  /** Activity blocks in chronological order (thinking, code, tool calls). */
  private blocks: ActivityBlock[] = [];
  /** Advisor notes delivered by omp's advisor runtime during this turn. */
  private advisorNotes: AdvisorNote[] = [];
  private lastCodeFenceCount = 0;
  private accumulatedText = "";
   private sentMessage: TelegramMessage | null = null;
   private editTimer: Timer | null = null;
   private typingTimer: Timer | null = null;
   private heartbeatTimer: Timer | null = null;
   private isFinalized = false;
   private lastRenderedHtml = "";
   private footerMeta?: TurnFooterMeta;
   private toolCallCount = 0;
   private artifactRequests: ArtifactRequest[] = [];
   private abortController = new AbortController();
   private static globalMessageCounter = 0;

  constructor(options: StreamerOptions) {
    this.chatId = options.chatId;
    this.messageThreadId = options.messageThreadId;
    this.replyToMessageId = options.replyToMessageId;
    this.client = options.client;
    this.enableStreaming = options.enableStreaming ?? true;
    this.enableReactions = options.enableReactions ?? true;
    this.enableStickers = options.enableStickers ?? true;
    this.debounceMs = options.debounceMs ?? 1200;
    this.draftMode =
      options.isPrivateChat === true && options.useDrafts !== false && this.enableStreaming;
    this.draftId = (Date.now() % 1_000_000_000) + Math.floor(Math.random() * 1_000_000) + 1;
    this.useRichMessages = options.useRichMessages !== false;
    this.progressMode = options.progressMode ?? "full";
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.statusReactions = options.statusReactions === true;
    this.parseArtifacts = options.parseArtifacts === true;
    this.finalReplyMarkup = options.finalReplyMarkup;
    this.registerPagedMessage = options.registerPagedMessage;
  }

  async start(): Promise<void> {
    this.startTypingLoop();
    if (this.enableStreaming) this.startHeartbeatLoop();
    if (this.statusReactions && this.replyToMessageId) {
      void this.client
        .setMessageReaction(this.chatId, this.replyToMessageId, [{ type: "emoji", emoji: "👀" }])
        .catch(() => false);
    }

    if (this.draftMode) {
      try {
        await this.client.sendMessageDraft(
          this.chatId,
          this.draftId,
          this.progressMode === "minimal" ? "⏳ Работаю…" : "",
          {
            message_thread_id: this.messageThreadId,
            can_stop: true,
            keep_on_stop: true,
          },
          this.abortController.signal,
        );
      } catch {
        // Drafts are optional; progress falls back to invisible until content arrives.
      }
      return;
    }

    if (this.enableStreaming) {
      try {
        this.sentMessage = await this.client.sendMessage(
          this.chatId,
          this.progressMode === "minimal" ? "⏳ Работаю…" : "⚡ <i>Thinking...</i>",
          {
            message_thread_id: this.messageThreadId,
            reply_to_message_id: this.replyToMessageId,
            parse_mode: "HTML",
            reply_markup: STOP_MARKUP,
          },
          this.abortController.signal,
        );
      } catch {
        // Ignored, will retry on first content push
      }
    }
  }

  private startTypingLoop(): void {
    const sendTyping = () => {
      if (this.isFinalized) return;
      void this.client.sendChatAction(
        this.chatId,
        "typing",
        { message_thread_id: this.messageThreadId },
        this.abortController.signal,
      );
    };

    sendTyping();
    this.typingTimer = setInterval(sendTyping, 4500);
  }

  private stopTypingLoop(): void {
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
  }

  private startHeartbeatLoop(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.isFinalized) return;
      void this.renderProgress();
    }, Math.max(10, this.heartbeatMs));
  }

  private stopHeartbeatLoop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  onTurnStart(): void {
    this.scheduleRender();
  }

  onToolStart(toolName: string, args: Record<string, unknown>, intent?: string): void {
    this.toolCallCount++;
    this.activeToolName = toolName;
    this.activeToolIntent = intent || this.formatToolIntent(toolName, args);
    this.recordBlock(this.toolEmoji(toolName));
    this.scheduleRender();
  }

  onToolEnd(_toolName: string, _result?: unknown, _isError?: boolean): void {
    this.activeToolName = null;
    this.activeToolIntent = null;
    this.scheduleRender();
  }

  /** Begin a new thinking block (streamed via thinking_start / thinking_delta / thinking_end). */
  onThinkingStart(): void {
    this.blocks.push({ emoji: "🧠", kind: "thinking", content: "", done: false });
    this.scheduleRender();
  }

  onThinkingDelta(delta: string): void {
    if (!delta) return;
    const block = this.blocks[this.blocks.length - 1];
    if (block && block.kind === "thinking" && !block.done) {
      block.content += delta;
      this.scheduleRender();
    }
  }

  onThinkingEnd(): void {
    const block = this.blocks[this.blocks.length - 1];
    if (block && block.kind === "thinking") {
      block.done = true;
      this.scheduleRender();
    }
  }

  onTextDelta(delta: string): void {
    this.accumulatedText += delta;

    // Register fenced code blocks opened in the streamed answer as content blocks.
    const fences = (this.accumulatedText.match(/```/g) || []).length;
    const opened = Math.ceil(fences / 2);
    const previouslyOpened = Math.ceil(this.lastCodeFenceCount / 2);
    if (opened > previouslyOpened) {
      for (let i = previouslyOpened; i < opened; i++) {
        this.blocks.push({
          emoji: "📄",
          kind: "code",
          content: "",
          codeIndex: i,
          done: false,
        });
      }
      this.scheduleRender();
    }
    this.lastCodeFenceCount = fences;

    this.scheduleRender();
  }

  /** Record a collapsed block marker (tool call or other activity). */
  recordBlock(emoji: string): void {
    if (!emoji) return;
    this.blocks.push({ emoji, kind: "tool", content: "", done: true });
    this.scheduleRender();
  }

  /** Collect advisor notes (from omp `message_end` custom `advisor` messages). */
  onAdvisorNotes(notes: AdvisorNote[]): void {
    let changed = false;
    for (const note of notes) {
      const text = typeof note?.note === "string" ? note.note.trim() : "";
      if (!text) continue;
      const key = `${note.severity ?? "nit"}|${note.advisor ?? ""}|${text}`;
      if (this.advisorNotes.some((existing) => advisorNoteKey(existing) === key)) continue;
      this.advisorNotes.push({
        note: text,
        severity:
          note.severity === "nit" || note.severity === "concern" || note.severity === "blocker"
            ? note.severity
            : undefined,
        advisor: typeof note.advisor === "string" && note.advisor.trim() ? note.advisor.trim() : undefined,
      });
      changed = true;
    }
    if (changed) this.scheduleRender();
  }

  /** Advisor notes collected during the current (or last) turn. */
  getAdvisorNotes(): AdvisorNote[] {
    return this.advisorNotes.map((note) => ({ ...note }));
  }

  /** Explicit file-send directives stripped from the final answer. */
  getArtifacts(): ArtifactRequest[] {
    return this.artifactRequests.map((artifact) => ({ ...artifact }));
  }

  private toolEmoji(toolName: string): string {
    const name = toolName.toLowerCase();
    if (name === "bash" || name.includes("shell")) return "💻";
    if (name === "read") return "📖";
    if (name === "edit") return "✏️";
    if (name === "write") return "📝";
    if (name.includes("grep") || name.includes("glob") || name === "ast_grep") return "🔍";
    if (name.includes("web") || name.includes("fetch")) return "🌐";
    if (name === "task") return "🤖";
    if (name.includes("todo")) return "✅";
    return "🔧";
  }

  /** Refresh code block contents from the streamed answer text. */
  private syncCodeBlocks(): void {
    const parsed = parseFencedBlocks(this.accumulatedText);
    for (const block of this.blocks) {
      if (block.kind === "code" && block.codeIndex !== undefined) {
        const info = parsed[block.codeIndex];
        if (info) {
          block.content = info.code;
          block.language = info.lang;
          block.done = info.complete;
        }
      }
    }
  }

  /** Activity strip: latest 10 emojis of the given blocks, with [+N] hidden prefix. */
  private formatBlockStrip(blocks: ActivityBlock[] = this.blocks): string {
    if (blocks.length === 0) return "";
    const visible = blocks.slice(-MAX_VISIBLE_BLOCKS);
    const hidden = blocks.length - visible.length;
    return `${hidden > 0 ? `[+${hidden}] ` : ""}${visible.map((block) => block.emoji).join("")}`;
  }

  private activityCountLabel(count: number): string {
    const mod10 = count % 10;
    const mod100 = count % 100;
    const word =
      mod10 === 1 && mod100 !== 11
        ? "шаг"
        : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
          ? "шага"
          : "шагов";
    return `${count} ${word}`;
  }

  /** Collapsed activity drawer above the answer: details in rich messages, expandable quote in standard HTML. */
  private renderActivityBlock(blocks: ActivityBlock[] = this.blocks, rich = false): string {
    if (blocks.length === 0) return "";
    const strip = escapeHtml(this.formatBlockStrip(blocks));
    const count = this.activityCountLabel(blocks.length);
    if (rich) {
      return `<details><summary>⚙️ Ход работы · ${count}</summary>${strip}</details>`;
    }
    return `<blockquote expandable>⚙️ <b>Ход работы</b> · ${count}\n${strip}</blockquote>`;
  }

  /** Attach minimalistic turn metadata shown as a footer on the final reply. */
  setFooterMeta(meta: TurnFooterMeta): void {
    this.footerMeta = meta;
  }

  private footerParts(): string[] {
    const meta = this.footerMeta;
    if (!meta) return [];
    const parts: string[] = [`⏱ ${formatDuration(meta.durationMs)}`];
    if (meta.tokens && meta.tokens > 0) parts.push(`🎫 ${formatTokens(meta.tokens)} tok`);
    if (meta.cost && meta.cost >= 0.0001) parts.push(`💵 $${meta.cost.toFixed(4)}`);
    if (meta.model) parts.push(`⚡ ${escapeHtml(shortModelName(meta.model))}`);
    if (meta.thinking) {
      parts.push(escapeHtml(formatThinkingLevel(meta.thinking, meta.thinkingAuto === true)));
    }
    return parts;
  }

  /** Footer markup: native rich-message <footer> block, or italic line in standard HTML. */
  private renderFooterHtml(rich = false): string {
    const parts = this.footerParts();
    if (parts.length === 0) return "";
    return rich ? `<footer>${parts.join(" · ")}</footer>` : `<i>${parts.join(" · ")}</i>`;
  }

  private renderFooterPlain(): string {
    return this.footerParts().join(" · ");
  }

  /** Terminal status block rendered outside the answer body. */
  private renderStatusHtml(rich = false): string {
    const status = this.footerMeta?.status;
    if (!status || status === "done") return "";
    const label =
      status === "stopped"
        ? "⏹ <b>Остановлено пользователем.</b>"
        : status === "blocked"
          ? "⛔ <b>Выполнение заблокировано.</b>"
          : status === "truncated"
            ? "✂️ <b>Ответ обрезан.</b>"
            : "❌ <b>Ошибка выполнения.</b>";
    const message = this.footerMeta?.statusMessage
      ? `${rich ? "<br>" : "\n"}${escapeHtml(this.footerMeta.statusMessage)}`
      : "";
    return `<blockquote>${label}${message}</blockquote>`;
  }

  private renderStatusPlain(): string {
    const status = this.footerMeta?.status;
    if (!status || status === "done") return "";
    const label =
      status === "stopped"
        ? "Остановлено пользователем."
        : status === "blocked"
          ? "Выполнение заблокировано."
          : status === "truncated"
            ? "Ответ обрезан."
            : "Ошибка выполнения.";
    return this.footerMeta?.statusMessage ? `${label} ${this.footerMeta.statusMessage}` : label;
  }

  /** Render one advisor note as a colored note block (blockquote + cite in rich mode). */
  private renderAdvisorNote(note: AdvisorNote, rich: boolean): string {
    const severity = note.severity ?? "nit";
    const badge = advisorSeverityBadge(note.severity);
    const source = note.advisor ? `${escapeHtml(note.advisor)} · ${severity}` : severity;
    const text = escapeHtml(note.note);
    if (rich) {
      return `<blockquote>${badge} <b>Advisor · ${source}</b><br>${text}<cite>${badge} ${source}</cite></blockquote>`;
    }
    return `<blockquote>${badge} <b>Advisor · ${source}</b>\n${text}</blockquote>`;
  }

  private renderAdvisorNotesHtml(rich: boolean): string {
    return this.advisorNotes.map((note) => this.renderAdvisorNote(note, rich)).join("\n");
  }

  private renderAdvisorNotesPlain(): string {
    return this.advisorNotes
      .map((note) => {
        const severity = note.severity ?? "nit";
        const badge = advisorSeverityBadge(note.severity);
        const who = note.advisor ? `${note.advisor} · ` : "";
        return `${badge} Advisor (${who}${severity}): ${note.note}`;
      })
      .join("\n");
  }

  private formatToolIntent(name: string, args: Record<string, unknown>): string {
    switch (name) {
      case "bash":
        return `bash: ${String(args.command || "").slice(0, 40)}`;
      case "read":
        return `read: ${String(args.path || "").slice(0, 35)}`;
      case "edit":
        return "edit file";
      case "write":
        return `write: ${String(args.path || "").slice(0, 35)}`;
      case "grep":
        return `grep: ${String(args.pattern || "").slice(0, 30)}`;
      case "glob":
        return `glob: ${String(args.path || "").slice(0, 30)}`;
      case "web_search":
        return `search: ${String(args.query || "").slice(0, 30)}`;
      case "task":
        return "running subagents";
      default:
        return name;
    }
  }

  private scheduleRender(): void {
    if (!this.enableStreaming || this.isFinalized) return;
    if (this.editTimer) return;

    this.editTimer = setTimeout(() => {
      this.editTimer = null;
      void this.renderProgress();
    }, this.debounceMs);
  }

  /** Render a single block: thinking text or fenced code. */
  private renderBlock(block: ActivityBlock, expanded: boolean, rich = false): string {
    if (block.kind === "thinking") {
      const text = block.content.trim();
      if (!text) return `${block.emoji} <i>думает…</i>`;
      const clipped =
        text.length > MAX_THINKING_CHARS ? `…${text.slice(-MAX_THINKING_CHARS)}` : text;
      const content = escapeHtml(clipped).replace(/\r?\n/g, rich ? "<br>" : "\n");
      return `${block.emoji} <blockquote>${content}</blockquote>`;
    }
    if (block.kind === "code") {
      const code = block.content.replace(/\n$/, "");
      const langAttr = block.language ? ` class="language-${escapeHtml(block.language)}"` : "";
      const clipped =
        expanded && code.length > MAX_LATEST_CODE_CHARS
          ? `${code.slice(0, MAX_LATEST_CODE_CHARS)}…`
          : code;
      return `${block.emoji} <pre><code${langAttr}>${escapeHtml(clipped)}</code></pre>`;
    }
    return block.emoji;
  }

  /**
   * Progress view: older blocks collapse to emojis, previous recent blocks go
   * into a collapsible note, and the latest block is shown expanded.
   */
  private buildProgressHtml(rich = false): string {
    this.syncCodeBlocks();
    const elapsed = formatElapsed(Date.now() - this.startedAt);

    if (this.progressMode === "minimal") {
      return "⏳ Работаю…";
    }

    if (this.progressMode === "compact") {
      const parts = [
        `⏳ <b>Работаю…</b> · ${elapsed}${this.toolCallCount > 0 ? ` · 🛠 ${this.toolCallCount}` : ""}`,
      ];
      if (this.activeToolName && this.activeToolIntent) {
        parts.push(`⚙️ <code>${escapeHtml(this.activeToolIntent)}</code>`);
      }
      const cleanText = stripThinkTags(this.accumulatedText);
      const bodySource = stripFencedBlocks(cleanText).trim();
      const bodyHtml = rich ? mdToRichHtml(bodySource) : mdToTelegramHtml(bodySource);
      if (bodyHtml) parts.push("", bodyHtml);
      return parts.join("\n");
    }

    const parts: string[] = [];
    const olderCount = Math.max(0, this.blocks.length - RECENT_BLOCK_WINDOW);
    const older = this.blocks.slice(0, olderCount);
    const recent = this.blocks.slice(olderCount);
    const previous = recent.slice(0, -1);
    const latest = recent[recent.length - 1];

    if (older.length > 0) {
      const strip = this.formatBlockStrip(older);
      parts.push(rich ? `<p>${strip}</p>` : strip);
    }

    if (previous.length > 0) {
      const rendered = previous
        .map((block) => this.renderBlock(block, false, rich))
        .filter(Boolean)
        .join("\n");
      const summary = `${previous.map((block) => block.emoji).join("")} Предыдущие блоки (${previous.length})`;
      if (rich) {
        parts.push(`<details><summary>${summary}</summary>${rendered}</details>`);
      } else {
        parts.push(`<blockquote expandable>${summary}\n${rendered}</blockquote>`);
      }
    }

    if (latest) {
      const rendered = this.renderBlock(latest, true, rich);
      if (rendered) parts.push(rendered);
    }

    if (this.activeToolName && this.activeToolIntent) {
      const running = `⚙️ <b>Работаю:</b> <code>${escapeHtml(this.activeToolIntent)}</code> · ${elapsed}`;
      parts.push(rich ? `<p>${running}</p>` : running);
    }

    // Answer text without fenced code blocks (code lives in the block view above).
    const cleanText = stripThinkTags(this.accumulatedText);
    const bodySource = stripFencedBlocks(cleanText).trim();
    const bodyHtml = rich ? mdToRichHtml(bodySource) : mdToTelegramHtml(bodySource);

    if (bodyHtml) {
      parts.push("");
      parts.push(bodyHtml);
    } else if (parts.length === 0) {
      parts.push(rich ? "<p>⚡ <i>Thinking...</i></p>" : "⚡ <i>Thinking...</i>");
    }

    const advisorHtml = this.renderAdvisorNotesHtml(rich);
    if (advisorHtml) {
      parts.push("");
      parts.push(advisorHtml);
    }

    return parts.join("\n");
  }

  private async renderProgress(): Promise<void> {
    if (this.isFinalized) return;

    if (this.draftMode) {
      if (this.draftSendFailed) return;
      const richHtml = splitTelegramText(this.buildProgressHtml(true), 3800)[0];
      if (!richHtml || richHtml === this.lastRenderedHtml) return;
      this.lastRenderedHtml = richHtml;

      if (!this.richDraftFailed) {
        try {
          await this.client.sendRichMessageDraft(
            this.chatId,
            this.draftId,
            { html: richHtml },
            {
              message_thread_id: this.messageThreadId,
              can_stop: true,
              keep_on_stop: true,
            },
            this.abortController.signal,
          );
          return;
        } catch {
          this.richDraftFailed = true;
        }
      }

      try {
        const plainHtml = splitTelegramText(this.buildProgressHtml(false), 3800)[0];
        await this.client.sendMessageDraft(
          this.chatId,
          this.draftId,
          plainHtml,
          {
            message_thread_id: this.messageThreadId,
            parse_mode: "HTML",
            can_stop: true,
            keep_on_stop: true,
          },
          this.abortController.signal,
        );
      } catch {
        this.draftSendFailed = true;
      }
      return;
    }

    const html = this.buildProgressHtml(false);
    if (!html || html === this.lastRenderedHtml) return;

    // Keep under limit for progressive rendering
    const chunk = splitTelegramText(html, 3800)[0];
    this.lastRenderedHtml = chunk;

    try {
      if (!this.sentMessage) {
        this.sentMessage = await this.client.sendMessage(
          this.chatId,
          chunk,
          {
            message_thread_id: this.messageThreadId,
            reply_to_message_id: this.replyToMessageId,
            parse_mode: "HTML",
            reply_markup: STOP_MARKUP,
          },
          this.abortController.signal,
        );
      } else {
        await this.client.editMessageText(
          this.chatId,
          this.sentMessage.message_id,
          chunk,
          { parse_mode: "HTML", reply_markup: STOP_MARKUP },
          this.abortController.signal,
        );
      }
    } catch {
      // Ignore intermediate render errors (e.g. temporary parse errors or 429)
    }
  }

  /** Convert semantic markdown pages to HTML page bodies, reserving room for annotations. */
  private buildStandardPageBodies(cleanFinal: string, annotations: string): string[] {
    const sources = splitMarkdownPages(cleanFinal);
    let pages: string[] = [];
    for (const source of sources) {
      const html = mdToTelegramHtml(source);
      if (!html.trim()) continue;
      if (html.length <= STANDARD_PAGE_CHAR_LIMIT) {
        pages.push(html);
      } else {
        pages.push(...splitTelegramText(html, STANDARD_PAGE_CHAR_LIMIT));
      }
    }
    if (pages.length === 0) pages = ["<i>(Done)</i>"];

    if (annotations) {
      const limitForLast = Math.max(300, 3900 - annotations.length - 40);
      const last = pages[pages.length - 1];
      if (last.length > limitForLast) {
        try {
          pages.splice(pages.length - 1, 1, ...splitTelegramText(last, limitForLast));
        } catch {
          // Keep the page as-is; delivery will fall back to plain text if needed.
        }
      }
    }
    return pages;
  }

  /** Decorate page bodies: activity block on the first page, page label, notes+footer on the last. */
  private decorateStandardPages(
    pageBodies: string[],
    activityBlock: string,
    annotations: string,
  ): string[] {
    const total = pageBodies.length;
    return pageBodies.map((body, index) => {
      const parts: string[] = [];
      if (index === 0 && activityBlock) parts.push(activityBlock);
      parts.push(body);
      if (total > 1) parts.push(`<i>Стр. ${index + 1}/${total}</i>`);
      if (index === total - 1 && annotations) parts.push(annotations);
      return parts.join("\n\n");
    });
  }

  private async deliverSingleHtml(html: string): Promise<void> {
    if (this.sentMessage) {
      await this.client.editMessageText(this.chatId, this.sentMessage.message_id, html, {
        parse_mode: "HTML",
        reply_markup: this.finalReplyMarkup ?? { inline_keyboard: [] },
      });
    } else {
      await this.client.sendMessage(this.chatId, html, {
        message_thread_id: this.messageThreadId,
        reply_to_message_id: this.replyToMessageId,
        parse_mode: "HTML",
        ...(this.finalReplyMarkup ? { reply_markup: this.finalReplyMarkup } : {}),
      });
    }
  }

  /** Standard HTML delivery: one message when it fits, otherwise a two-button paged view. */
  private async deliverStandardHtml(
    cleanFinal: string,
    activityBlock: string,
    footerHtml: string,
    advisorStandard: string,
    statusHtml: string,
  ): Promise<void> {
    const annotations = [advisorStandard, statusHtml, footerHtml].filter(Boolean).join("\n\n");
    const failed = this.footerMeta?.status !== undefined && this.footerMeta.status !== "done";
    const bodyHtml = mdToTelegramHtml(cleanFinal) || (failed ? "" : "<i>(Done)</i>");
    const singleHtml = [activityBlock, bodyHtml, annotations].filter(Boolean).join("\n\n");

    if (singleHtml.length <= STANDARD_SINGLE_MESSAGE_LIMIT) {
      await this.deliverSingleHtml(singleHtml);
      return;
    }

    const pageBodies = this.buildStandardPageBodies(cleanFinal, annotations);
    const pages = this.decorateStandardPages(pageBodies, activityBlock, annotations);

    if (pages.length <= 1) {
      await this.deliverSingleHtml(pages[0] ?? "<i>(Done)</i>");
      return;
    }

    const pagedId = this.registerPagedMessage?.(pages);
    if (!pagedId) {
      // No page registry available: legacy chunked delivery.
      const chunks = splitTelegramText(singleHtml, 3800);
      if (this.sentMessage) {
        await this.client.editMessageText(this.chatId, this.sentMessage.message_id, chunks[0] || "<i>(Done)</i>", {
          parse_mode: "HTML",
          reply_markup: this.finalReplyMarkup ?? { inline_keyboard: [] },
        });
        for (let i = 1; i < chunks.length; i++) {
          await this.client.sendMessage(this.chatId, chunks[i], {
            message_thread_id: this.messageThreadId,
            reply_to_message_id: this.sentMessage.message_id,
            parse_mode: "HTML",
          });
        }
      } else {
        for (let i = 0; i < chunks.length; i++) {
          await this.client.sendMessage(this.chatId, chunks[i], {
            message_thread_id: this.messageThreadId,
            reply_to_message_id: this.replyToMessageId,
            parse_mode: "HTML",
            ...(i === 0 && this.finalReplyMarkup ? { reply_markup: this.finalReplyMarkup } : {}),
          });
        }
      }
      return;
    }

    const markup = buildPagedReplyMarkup(pagedId, 0, pages.length);
    if (this.sentMessage) {
      await this.client.editMessageText(this.chatId, this.sentMessage.message_id, pages[0], {
        parse_mode: "HTML",
        reply_markup: markup,
      });
    } else {
      await this.client.sendMessage(this.chatId, pages[0], {
        message_thread_id: this.messageThreadId,
        reply_to_message_id: this.replyToMessageId,
        parse_mode: "HTML",
        reply_markup: markup,
      });
    }
  }

  private async deliverPlainFallback(cleanFinal: string, blockStrip: string): Promise<void> {
    const footerPlain = this.renderFooterPlain();
    const advisorPlain = this.renderAdvisorNotesPlain();
    const statusPlain = this.renderStatusPlain();
    const failed = this.footerMeta?.status !== undefined && this.footerMeta.status !== "done";
    const plainSource = stripCustomEmoji(cleanFinal || (failed ? "" : "(No output)"));
    const characters = Array.from(
      [blockStrip, plainSource, advisorPlain, statusPlain, footerPlain].filter(Boolean).join("\n\n"),
    );
    const plainChunks: string[] = [];
    for (let i = 0; i < characters.length; i += 3800) {
      plainChunks.push(characters.slice(i, i + 3800).join(""));
    }
    if (this.sentMessage) {
      await this.client.editMessageText(this.chatId, this.sentMessage.message_id, plainChunks[0], {
        reply_markup: this.finalReplyMarkup ?? { inline_keyboard: [] },
      });
      for (let i = 1; i < plainChunks.length; i++) {
        await this.client.sendMessage(this.chatId, plainChunks[i], {
          message_thread_id: this.messageThreadId,
          reply_to_message_id: this.sentMessage.message_id,
        });
      }
    } else {
      for (const plainChunk of plainChunks) {
        await this.client.sendMessage(this.chatId, plainChunk, {
          message_thread_id: this.messageThreadId,
          reply_to_message_id: this.replyToMessageId,
        });
      }
    }
  }

  async finalize(): Promise<void> {
    if (this.isFinalized) return;
    this.isFinalized = true;

    this.stopTypingLoop();
    this.stopHeartbeatLoop();
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }

    const parsed = this.parseArtifacts
      ? extractArtifactDirectives(this.accumulatedText)
      : { cleanText: this.accumulatedText, artifacts: [] as ArtifactRequest[] };
    this.artifactRequests = parsed.artifacts;
    const rawText = parsed.cleanText;

    if (this.statusReactions && this.replyToMessageId) {
      const status = this.footerMeta?.status ?? "done";
      void this.client
        .setMessageReaction(this.chatId, this.replyToMessageId, [
          { type: "emoji", emoji: STATUS_REACTION_BY_TYPE[status] },
        ])
        .catch(() => false);
    }

    // 1. Extract and dispatch reactions (strictly 1 in 10 messages, and only ❤, 👍, 🔥, 👎)
    TelegramStreamConsumer.globalMessageCounter++;
    if (this.enableReactions && this.replyToMessageId && !this.statusReactions) {
      const reactions = extractReactions(rawText);
      if (reactions.length > 0 && TelegramStreamConsumer.globalMessageCounter % 10 === 0) {
        const reactionObjs: TelegramReactionType[] = reactions.slice(0, 1).map((emoji) => ({
          type: "emoji",
          emoji,
        }));
        void this.client
          .setMessageReaction(this.chatId, this.replyToMessageId, reactionObjs)
          .catch(() => false);
      }
    }

    // 2. Extract and dispatch stickers
    if (this.enableStickers) {
      const stickers = extractStickers(rawText);
      for (const sticker of stickers.slice(0, 2)) {
        void this.client
          .sendSticker(this.chatId, sticker, {
            message_thread_id: this.messageThreadId,
            reply_to_message_id: this.replyToMessageId,
          })
          .catch(() => undefined);
      }
    }

    // 3. Prepare final text without control tags
    const cleanRaw = stripDeliveryTags(rawText);
    const cleanFinal = stripThinkTags(cleanRaw);
    const showActivity = this.progressMode !== "minimal" && this.blocks.length > 0;
    const blockStrip = showActivity ? this.formatBlockStrip() : "";

    const footerRich = this.renderFooterHtml(true);
    const footerHtml = this.renderFooterHtml(false);
    const statusRich = this.renderStatusHtml(true);
    const statusHtml = this.renderStatusHtml(false);

    // 3a. Private chats with drafts: one rich message (rich limit: 32768 chars / 500 blocks).
    if (this.draftMode && this.useRichMessages) {
      const failed = this.footerMeta?.status !== undefined && this.footerMeta.status !== "done";
      const activityRich = showActivity ? this.renderActivityBlock(this.blocks, true) : "";
      const bodyRich = mdToRichHtml(
        cleanFinal || (failed || showActivity ? "" : "(Готово)"),
      );
      const richHtml = [activityRich, bodyRich, this.renderAdvisorNotesHtml(true), statusRich, footerRich]
        .filter(Boolean)
        .join("\n\n");
      if (richHtml && richHtml.length <= RICH_SINGLE_MESSAGE_CHAR_LIMIT) {
        try {
          await this.client.sendRichMessage(
            this.chatId,
            { html: richHtml },
            {
              message_thread_id: this.messageThreadId,
              ...(this.replyToMessageId ? { reply_parameters: { message_id: this.replyToMessageId } } : {}),
              ...(this.finalReplyMarkup ? { reply_markup: this.finalReplyMarkup } : {}),
            },
          );
          return;
        } catch {
          // Rich message delivery failed (or too many blocks); fall back to standard/paged HTML.
        }
      }
    }

    // 3b. Standard HTML: single message when it fits, otherwise a two-button paged view.
    try {
      const activityStandard = showActivity ? this.renderActivityBlock(this.blocks, false) : "";
      await this.deliverStandardHtml(
        cleanFinal,
        activityStandard,
        footerHtml,
        this.renderAdvisorNotesHtml(false),
        statusHtml,
      );
    } catch {
      // Fallback: send as unformatted plain text if HTML was somehow rejected
      await this.deliverPlainFallback(cleanFinal, blockStrip);
    }
  }

  abort(): void {
    this.isFinalized = true;
    this.stopTypingLoop();
    this.stopHeartbeatLoop();
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }
    this.abortController.abort();
  }
}
