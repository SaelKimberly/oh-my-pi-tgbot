/**
 * Live Telegram Streaming & Message Consumer.
 * Handles progressive Telegram message edits, live tool status updates,
 * reaction dispatching, sticker handling, and chunked delivery.
 */

import type { TelegramClient } from "../bot/telegram-client";
import type {
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramReactionType,
} from "../core/types";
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
  /** Inline keyboard attached to the final answer (e.g. retry / reply / status). */
  finalReplyMarkup?: TelegramInlineKeyboardMarkup;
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
  private readonly finalReplyMarkup?: TelegramInlineKeyboardMarkup;
  private draftSendFailed = false;
  private richDraftFailed = false;

  private activeToolName: string | null = null;
  private activeToolIntent: string | null = null;
  /** Activity blocks in chronological order (thinking, code, tool calls). */
  private blocks: ActivityBlock[] = [];
  private lastCodeFenceCount = 0;
  private accumulatedText = "";
  private sentMessage: TelegramMessage | null = null;
  private editTimer: Timer | null = null;
  private typingTimer: Timer | null = null;
  private isFinalized = false;
  private lastRenderedHtml = "";
  private footerMeta?: TurnFooterMeta;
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
    this.finalReplyMarkup = options.finalReplyMarkup;
  }

  async start(): Promise<void> {
    this.startTypingLoop();

    if (this.draftMode) {
      try {
        await this.client.sendMessageDraft(
          this.chatId,
          this.draftId,
          "",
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
          "⚡ <i>Thinking...</i>",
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

  onTurnStart(): void {
    this.scheduleRender();
  }

  onToolStart(toolName: string, args: Record<string, unknown>, intent?: string): void {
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

  /** Top-line activity strip: latest 10 emojis of the given blocks, with [+N] hidden prefix. */
  private formatBlockStrip(blocks: ActivityBlock[] = this.blocks): string {
    if (blocks.length === 0) return "";
    const visible = blocks.slice(-MAX_VISIBLE_BLOCKS);
    const hidden = blocks.length - visible.length;
    return `${hidden > 0 ? `[+${hidden}] ` : ""}${visible.map((block) => block.emoji).join("")}`;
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
  private renderBlock(block: ActivityBlock, expanded: boolean): string {
    if (block.kind === "thinking") {
      const text = block.content.trim();
      if (!text) return `${block.emoji} <i>думает…</i>`;
      const clipped =
        text.length > MAX_THINKING_CHARS ? `…${text.slice(-MAX_THINKING_CHARS)}` : text;
      return `${block.emoji} <blockquote>${escapeHtml(clipped)}</blockquote>`;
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
    const parts: string[] = [];

    const olderCount = Math.max(0, this.blocks.length - RECENT_BLOCK_WINDOW);
    const older = this.blocks.slice(0, olderCount);
    const recent = this.blocks.slice(olderCount);
    const previous = recent.slice(0, -1);
    const latest = recent[recent.length - 1];

    if (older.length > 0) {
      parts.push(this.formatBlockStrip(older));
    }

    if (previous.length > 0) {
      const rendered = previous
        .map((block) => this.renderBlock(block, false))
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
      const rendered = this.renderBlock(latest, true);
      if (rendered) parts.push(rendered);
    }

    if (this.activeToolName && this.activeToolIntent) {
      parts.push(`⚙️ <b>Running:</b> <code>${escapeHtml(this.activeToolIntent)}</code>`);
    }

    // Answer text without fenced code blocks (code lives in the block view above).
    const cleanText = stripThinkTags(this.accumulatedText);
    const bodySource = stripFencedBlocks(cleanText).trim();
    const bodyHtml = rich ? mdToRichHtml(bodySource) : mdToTelegramHtml(bodySource);

    if (bodyHtml) {
      parts.push("");
      parts.push(bodyHtml);
    } else if (parts.length === 0) {
      parts.push("⚡ <i>Thinking...</i>");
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

  async finalize(): Promise<void> {
    if (this.isFinalized) return;
    this.isFinalized = true;

    this.stopTypingLoop();
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }

    const rawText = this.accumulatedText;

    // 1. Extract and dispatch reactions (strictly 1 in 10 messages, and only ❤, 👍, 🔥, 👎)
    TelegramStreamConsumer.globalMessageCounter++;
    if (this.enableReactions && this.replyToMessageId) {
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
    const blockStrip = this.formatBlockStrip();

    const footerHtml = this.renderFooterHtml();

    // 3a. Private chats with drafts: deliver a rich message (native tables / details).
    if (this.draftMode && this.useRichMessages) {
      const richSource =
        [blockStrip, cleanFinal, this.renderFooterHtml(true)].filter(Boolean).join("\n\n") ||
        "(Готово)";
      const richHtml = mdToRichHtml(richSource);
      if (richHtml && richHtml.length <= 3900) {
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
          // Rich message delivery failed; fall back to standard HTML below.
        }
      }
    }

    let finalHtml = mdToTelegramHtml(cleanFinal);

    if (!finalHtml || finalHtml.trim() === "") {
      finalHtml = "<i>(Done)</i>";
    }

    // 4. Split into chunks if exceeds Telegram 4096 limit
    const chunks = splitTelegramText(finalHtml, 3800);
    if (blockStrip) {
      chunks[0] = `${blockStrip}\n\n${chunks[0] ?? ""}`;
    }
    if (footerHtml && chunks.length > 0) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n\n${footerHtml}`;
    }

    try {
      if (this.sentMessage) {
        // Edit first message with chunk 0 (attach the final action keyboard)
        await this.client.editMessageText(
          this.chatId,
          this.sentMessage.message_id,
          chunks[0] || "<i>(Done)</i>",
          {
            parse_mode: "HTML",
            // Always replace the progress keyboard (e.g. the Stop button) with the final one.
            reply_markup: this.finalReplyMarkup ?? { inline_keyboard: [] },
          },
        );

        // Send any overflow chunks as new messages
        for (let i = 1; i < chunks.length; i++) {
          await this.client.sendMessage(this.chatId, chunks[i], {
            message_thread_id: this.messageThreadId,
            reply_to_message_id: this.sentMessage.message_id,
            parse_mode: "HTML",
          });
        }
      } else {
        // Send all chunks
        for (let i = 0; i < chunks.length; i++) {
          await this.client.sendMessage(this.chatId, chunks[i], {
            message_thread_id: this.messageThreadId,
            reply_to_message_id: this.replyToMessageId,
            parse_mode: "HTML",
            ...(i === 0 && this.finalReplyMarkup ? { reply_markup: this.finalReplyMarkup } : {}),
          });
        }
      }
    } catch {
      // Fallback: send as unformatted plain text if HTML was somehow rejected
      const footerPlain = this.renderFooterPlain();
      const plainSource = stripCustomEmoji(cleanFinal || "(No output)");
      const characters = Array.from(
        [blockStrip, plainSource, footerPlain].filter(Boolean).join("\n\n"),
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
  }

  abort(): void {
    this.isFinalized = true;
    this.stopTypingLoop();
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }
    this.abortController.abort();
  }
}
