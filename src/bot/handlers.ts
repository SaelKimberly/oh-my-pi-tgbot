/**
 * Telegram Message, Command & Callback Query Dispatcher with Interactive Keyboards,
 * Forum Topic / Thread Routing, and Native Telegram Premium Custom Emoji Styling.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { BotConfig } from "../core/config";
import type {
  EphemeralMessageParameters,
  OmpModelInfo,
  ProgressMode,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramReplyKeyboardMarkup,
} from "../core/types";
import {
  MAX_OUTBOUND_FILE_BYTES,
  getDeliverableFile,
  listDirectory,
  type DirectoryEntry,
} from "../services/file-delivery";
import type { AgentBridge } from "../services/agent-bridge";
import { AttachmentLimitError, extractMessageContext } from "../services/attachments";
import { escapeHtml } from "../services/formatter";
import {
  buildBaseReviewFocus,
  buildCommitReviewFocus,
  getCurrentReviewBranch,
  listReviewBranches,
  listReviewCommits,
  UNCOMMITTED_REVIEW_FOCUS,
} from "../services/review";
import {
  buildSessionRecap,
  createDetachedWorkspace,
  readLatestSessionCwd,
  resolveTempRoot,
  type ProjectInfo,
  type SessionSummary,
} from "../services/session-library";
import { buildPagedReplyMarkup, TelegramStreamConsumer } from "../services/streamer";
import type { TopicManager } from "../services/topics";
import { authenticateUpdate, F } from "./middlewares";
import type { TelegramClient } from "./telegram-client";

const SESSION_PICKER_PAGE_SIZE = 8;
const MODEL_PICKER_PAGE_SIZE = 8;
const WORKSPACE_PAGE_SIZE = 5;
const REVIEW_PAGE_SIZE = 8;
const REVIEW_COMMIT_LIMIT = 20;

const APPROVAL_MODE_LABELS: Record<"yolo" | "write" | "always-ask", string> = {
  yolo: "Полный доступ (yolo)",
  write: "Запись без команд (write)",
  "always-ask": "Только чтение (always-ask)",
};

const PROGRESS_MODE_LABELS: Record<ProgressMode, string> = {
  full: "Подробно (full)",
  compact: "Компактно (compact)",
  minimal: "Минимум (minimal)",
};

/** Persistent quick-action reply keyboard labels mapped to their commands. */
const QUICK_ACTIONS: Record<string, string> = {
  "🆕 Новый": "/new",
  "🕘 Диалоги": "/resume",
  "🎯 Модель": "/model",
  "🧠 Размышления": "/thinking",
  "⏹ Стоп": "/cancel",
  "📊 Статус": "/status",
};

export class MessageHandler {
  private readonly modelCallbacks = new Map<string, string>();
  private readonly modelQueries = new Map<string, string>();
  private readonly sessionCallbacks = new Map<string, { kind: "import" | "resume"; value: string }>();
  private readonly sessionQueryCallbacks = new Map<string, string>();
  private readonly projectCallbacks = new Map<string, { cwd: string; label: string }>();
  private readonly fileCallbacks = new Map<string, { root: string; relative: string }>();
  private readonly reviewCallbacks = new Map<string, { kind: "base" | "commit"; value: string; subject?: string }>();
  private readonly pagedReplies = new Map<string, { pages: string[] }>();
  private recentModels: string[] = [];

  constructor(
    private readonly client: TelegramClient,
    private readonly agentBridge: AgentBridge,
    private readonly config: BotConfig,
    private readonly topicManager: TopicManager,
  ) {}

  private getThinkingOptions(model: OmpModelInfo): string[] {
    if (!model.reasoning || !model.thinking) return ["off"];
    return [...new Set(["off", ...model.thinking, "auto"])];
  }

  private registerModelCallback(selector: string): string {
    const key = createHash("sha256").update(selector).digest("hex").slice(0, 16);
    this.modelCallbacks.set(key, selector);
    return key;
  }

  private registerSessionCallback(kind: "import" | "resume", value: string): string {
    const key = createHash("sha256").update(`${kind}:${value}`).digest("hex").slice(0, 16);
    this.sessionCallbacks.set(key, { kind, value });
    // Keep the callback map bounded; stale buttons show a "menu outdated" alert.
    while (this.sessionCallbacks.size > 500) {
      const oldest = this.sessionCallbacks.keys().next().value;
      if (oldest === undefined) break;
      this.sessionCallbacks.delete(oldest);
    }
    return key;
  }

  private registerSessionQuery(query: string): string {
    const key = createHash("sha256").update(query).digest("hex").slice(0, 12);
    this.sessionQueryCallbacks.set(key, query);
    while (this.sessionQueryCallbacks.size > 100) {
      const oldest = this.sessionQueryCallbacks.keys().next().value;
      if (oldest === undefined) break;
      this.sessionQueryCallbacks.delete(oldest);
    }
    return key;
  }

  private registerFileCallback(root: string, relative: string): string {
    const key = createHash("sha256").update(`${root}\0${relative}`).digest("hex").slice(0, 12);
    this.fileCallbacks.set(key, { root, relative });
    while (this.fileCallbacks.size > 200) {
      const oldest = this.fileCallbacks.keys().next().value;
      if (oldest === undefined) break;
      this.fileCallbacks.delete(oldest);
    }
    return key;
  }

  /** Store a paged reply's rendered pages and return the id used in `pgm:<id>:<page>`. */
  private registerPagedReply(pages: string[]): string {
    const id = randomBytes(6).toString("hex");
    this.pagedReplies.set(id, { pages });
    while (this.pagedReplies.size > 100) {
      const oldest = this.pagedReplies.keys().next().value;
      if (oldest === undefined) break;
      this.pagedReplies.delete(oldest);
    }
    return id;
  }

  private isOwnerDm(chatId: number): boolean {
    return chatId === this.config.botOwnerId;
  }

  private ephemeralFor(chatId: number): EphemeralMessageParameters | undefined {
    return this.isOwnerDm(chatId) ? undefined : { receiver_user_id: this.config.botOwnerId };
  }

  /** Edit a picker message in place; ephemeral failures never fall back to a public message. */
  private async editPickerMessage(
    chatId: number,
    message: TelegramMessage,
    text: string,
    markup?: TelegramInlineKeyboardMarkup,
    disableNotification = false,
  ): Promise<boolean> {
    const replyMarkup = markup ?? { inline_keyboard: [] };
    if (!this.isOwnerDm(chatId)) {
      if (!message.ephemeral_message_id) return false;
      try {
        await this.client.editEphemeralMessageText(
          chatId,
          this.config.botOwnerId,
          message.ephemeral_message_id,
          text,
          {
            parse_mode: "HTML",
            reply_markup: replyMarkup,
            ...(disableNotification ? { disable_notification: true } : {}),
          },
        );
        return true;
      } catch {
        return false;
      }
    }
    try {
      await this.client.editMessageText(chatId, message.message_id, text, {
        parse_mode: "HTML",
        reply_markup: replyMarkup,
        ...(disableNotification ? { disable_notification: true } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Send a picker message: ephemeral to the owner in groups, regular in the owner DM. */
  private async sendPickerMessage(
    chatId: number,
    threadId: number | undefined,
    text: string,
    markup?: TelegramInlineKeyboardMarkup,
    replyToMessageId?: number,
    disableNotification = false,
  ): Promise<boolean> {
    const base = {
      message_thread_id: threadId,
      parse_mode: "HTML" as const,
      ...(markup ? { reply_markup: markup } : {}),
      ...(disableNotification ? { disable_notification: true } : {}),
    };
    if (!this.isOwnerDm(chatId)) {
      try {
        // Ephemeral messages are not replies; omit reply_to_message_id here.
        await this.client.sendMessage(chatId, text, {
          ...base,
          ephemeral_message_parameters: { receiver_user_id: this.config.botOwnerId },
        });
        return true;
      } catch {
        return false;
      }
    }
    await this.client.sendMessage(chatId, text, {
      ...base,
      ...(replyToMessageId !== undefined ? { reply_to_message_id: replyToMessageId } : {}),
    });
    return true;
  }

  async handleMessage(message: TelegramMessage): Promise<void> {
    // 1. Strict Middleware Authentication & Forum Topic isolation
    const isAllowed = await authenticateUpdate(
      message,
      this.config,
      this.client,
      this.topicManager,
    );
    if (!isAllowed) {
      return;
    }

    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const userId = message.from?.id || 0;
    const username = message.from?.username;
    let text = (message.text || message.caption || "").trim();
    const quickCommand = QUICK_ACTIONS[text];
    if (quickCommand) {
      text = quickCommand;
    }

    // 2. Direct Topic Link Ingestion in Private Chat
    if (F.isPrivateChat(message) && this.topicManager.parseTopicLink(text)) {
      await this.handleTopicAddLink(message, text);
      return;
    }

    // 3. Command Routing
    if (text.startsWith("/")) {
      const parts = text.split(/\s+/);
      const command = parts[0].toLowerCase().split("@")[0];
      const args = parts.slice(1).join(" ");

      switch (command) {
        case "/start":
          await this.handleStart(message);
          return;

        case "/help":
          await this.handleHelp(message);
          return;

        case "/new":
        case "/clear":
        case "/reset":
          await this.handleReset(message);
          return;

        case "/new-project":
        case "/newproject":
          await this.handleNewProject(message, args);
          return;

        case "/model":
        case "/models":
          await this.handleModel(message, args);
          return;

        case "/review":
          await this.handleReview(message, args);
          return;

        case "/mode":
        case "/approval":
          await this.handleApprovalMode(message, args);
          return;

        case "/thinking":
        case "/effort":
          await this.handleThinking(message, args);
          return;

        case "/settings":
          await this.handleSettings(message);
          return;

        case "/status":
        case "/stats":
          await this.handleStatus(message);
          return;

        case "/export":
          await this.handleExport(message);
          return;

        case "/tools":
          await this.handleTools(message);
          return;

        case "/workspace":
          await this.handleWorkspace(message);
          return;

        case "/topic":
        case "/topics":
          await this.handleTopic(message, args);
          return;

        case "/import":
        case "/local":
          await this.handleImport(message, args);
          return;

        case "/resume":
        case "/sessions":
        case "/history":
          await this.handleResume(message, args);
          return;

        case "/cancel":
        case "/stop":
          await this.handleCancel(message);
          return;

        case "/keyboard":
          await this.handleKeyboard(message, true);
          return;

        case "/hide":
          await this.handleKeyboard(message, false);
          return;

        default:
          // Unrecognized command -> forward to agent prompt
          break;
      }
    }

    // 4. Regular Prompt / Attachment Execution
    const session = await this.agentBridge.getOrCreateSession(chatId, userId, username, threadId);
    let promptText: string;
    try {
      ({ promptText } = await extractMessageContext(
        message,
        session.workspaceDir,
        this.client,
        {
          maxInputChars: this.config.maxInputChars,
          maxAttachmentBytes: this.config.maxAttachmentBytes,
        },
      ));
    } catch (err) {
      const detail = err instanceof AttachmentLimitError ? err.message : "Не удалось обработать вложение.";
      await this.client.sendMessage(
        chatId,
        `<blockquote><b>Запрос отклонён:</b> ${escapeHtml(detail)}</blockquote>`,
        {
          message_thread_id: threadId,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    if (!promptText) {
      return;
    }

    await this.runAgentPrompt(chatId, threadId, message, promptText, F.isPrivateChat(message));
  }

  async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    const data = query.data || "";
    const user = query.from;
    const message = query.message;

    if (!F.isOwner(user, this.config)) {
      await this.client.answerCallbackQuery(query.id, {
        text: "🔒 Доступ запрещен (только для владельца)",
        show_alert: true,
      });
      return;
    }

    if (!message) {
      await this.client.answerCallbackQuery(query.id);
      return;
    }

    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const ownerMessage: TelegramMessage = { ...message, from: user };
    const callbackEphemeral: EphemeralMessageParameters | undefined =
      chatId === this.config.botOwnerId
        ? undefined
        : { receiver_user_id: this.config.botOwnerId, callback_query_id: query.id };

    if (data === "cmd_new") {
      await this.client.answerCallbackQuery(query.id);
      await this.renderProjectPicker({
        chatId,
        threadId,
        page: 0,
        editMessage: message,
        replyToMessageId: message.message_id,
      });
      return;
    }

    if (data === "cmd_review") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleReview(ownerMessage, "", message);
      return;
    }

    if (data === "review:menu") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleReview(ownerMessage, "", message);
      return;
    }

    if (data === "review:uncommitted") {
      await this.client.answerCallbackQuery(query.id);
      await this.startReview(ownerMessage, UNCOMMITTED_REVIEW_FOCUS, message);
      return;
    }

    if (data === "review:custom") {
      await this.client.answerCallbackQuery(query.id);
      const hint = "<blockquote><b>✍️ Свои инструкции</b>\nОтправьте <code>/review &lt;инструкции&gt;</code> — это ручная цель ревью.</blockquote>";
      if (!(await this.editPickerMessage(chatId, message, hint, {
        inline_keyboard: [[{ text: "◀ Назад", callback_data: "review:menu" }]],
      }))) {
        await this.sendPickerMessage(chatId, threadId, hint, {
          inline_keyboard: [[{ text: "◀ Назад", callback_data: "review:menu" }]],
        }, message.message_id);
      }
      return;
    }

    if (data === "review:base") {
      await this.client.answerCallbackQuery(query.id);
      await this.renderReviewBranches({
        chatId,
        threadId,
        page: 0,
        editMessage: message,
        replyToMessageId: message.message_id,
      });
      return;
    }

    if (data.startsWith("review:basepage:")) {
      await this.client.answerCallbackQuery(query.id);
      const page = Number(data.slice("review:basepage:".length));
      await this.renderReviewBranches({
        chatId,
        threadId,
        page: Number.isFinite(page) ? page : 0,
        editMessage: message,
        replyToMessageId: message.message_id,
      });
      return;
    }

    if (data.startsWith("review:base:")) {
      const key = data.slice("review:base:".length);
      const entry = this.reviewCallbacks.get(key);
      if (!entry || entry.kind !== "base") {
        await this.client.answerCallbackQuery(query.id, {
          text: "Меню ревью устарело. Откройте /review ещё раз.",
          show_alert: true,
        });
        return;
      }
      await this.client.answerCallbackQuery(query.id);
      const session = await this.agentBridge.getOrCreateSession(chatId, user.id, user.username, threadId);
      const cwd = session.projectCwd || session.workspaceDir;
      const current = await getCurrentReviewBranch(cwd);
      await this.startReview(ownerMessage, buildBaseReviewFocus(entry.value, current), message);
      return;
    }

    if (data === "review:commit") {
      await this.client.answerCallbackQuery(query.id);
      await this.renderReviewCommits({
        chatId,
        threadId,
        page: 0,
        editMessage: message,
        replyToMessageId: message.message_id,
      });
      return;
    }

    if (data.startsWith("review:commitpage:")) {
      await this.client.answerCallbackQuery(query.id);
      const page = Number(data.slice("review:commitpage:".length));
      await this.renderReviewCommits({
        chatId,
        threadId,
        page: Number.isFinite(page) ? page : 0,
        editMessage: message,
        replyToMessageId: message.message_id,
      });
      return;
    }

    if (data.startsWith("review:commit:")) {
      const key = data.slice("review:commit:".length);
      const entry = this.reviewCallbacks.get(key);
      if (!entry || entry.kind !== "commit") {
        await this.client.answerCallbackQuery(query.id, {
          text: "Меню ревью устарело. Откройте /review ещё раз.",
          show_alert: true,
        });
        return;
      }
      await this.client.answerCallbackQuery(query.id);
      await this.startReview(
        ownerMessage,
        buildCommitReviewFocus({ hash: entry.value, subject: entry.subject ?? "" }),
        message,
      );
      return;
    }

    if (data === "menu_models") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleModel(ownerMessage, "", message);
      return;
    }

    if (data.startsWith("model:")) {
      const selector = this.modelCallbacks.get(data.slice("model:".length));
      if (!selector) {
        await this.client.answerCallbackQuery(query.id, {
          text: "Меню моделей устарело. Откройте /model ещё раз.",
          show_alert: true,
        });
        return;
      }
      await this.client.answerCallbackQuery(query.id, { text: "Переключаю модель…" });
      let models: OmpModelInfo[];
      try {
        models = await this.agentBridge.listModels();
      } catch {
        await this.sendPickerMessage(
          chatId,
          threadId,
          "<blockquote><b>Не удалось обновить модели OMP.</b></blockquote>",
          undefined,
          message.message_id,
        );
        return;
      }
      const model = models.find((item) => item.selector === selector);
      if (!model) {
        await this.sendPickerMessage(
          chatId,
          threadId,
          "<blockquote><b>Модель больше недоступна в профиле OMP.</b></blockquote>",
          undefined,
          message.message_id,
        );
        return;
      }
      await this.applyModelSelection(chatId, threadId, model);
      const confirmation = `<blockquote><b>Модель переключена:</b>\n<code>${escapeHtml(model.selector)}</code></blockquote>`;
      const edited = await this.editPickerMessage(chatId, message, confirmation, { inline_keyboard: [] });
      if (!edited) {
        await this.client.sendMessage(chatId, confirmation, {
          message_thread_id: threadId,
          parse_mode: "HTML",
          ...(callbackEphemeral ? { ephemeral_message_parameters: callbackEphemeral } : {}),
        });
      }
      return;
    }

    if (data.startsWith("mpg:")) {
      const [, queryKey, pageRaw] = data.split(":");
      await this.client.answerCallbackQuery(query.id);
      const queryText = queryKey === "all" ? "" : (this.modelQueries.get(queryKey) ?? "");
      const page = Number(pageRaw);
      await this.renderModelPicker({
        chatId,
        threadId,
        query: queryText,
        page: Number.isFinite(page) ? page : 0,
        editMessage: message,
      });
      return;
    }

    if (data === "menu_modes") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleApprovalMode(ownerMessage, "", message);
      return;
    }

    if (data.startsWith("set_mode:")) {
      const mode = data.slice("set_mode:".length) as "yolo" | "write" | "always-ask";
      if (!["yolo", "write", "always-ask"].includes(mode)) {
        await this.client.answerCallbackQuery(query.id, { text: "Недопустимый режим", show_alert: true });
        return;
      }
      await this.client.answerCallbackQuery(query.id, { text: `Режим: ${mode}` });
      await this.agentBridge.getOrCreateSession(chatId, user.id, user.username, threadId);
      this.agentBridge.setApprovalMode(chatId, mode, threadId);
      const confirmation = `<blockquote><b>Режим инструментов:</b>\n${escapeHtml(APPROVAL_MODE_LABELS[mode])}</blockquote>`;
      const edited = await this.editPickerMessage(chatId, message, confirmation, { inline_keyboard: [] });
      if (!edited) {
        await this.sendPickerMessage(chatId, threadId, confirmation, undefined, message.message_id);
      }
      return;
    }

    if (data === "menu_thinking") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleThinking(ownerMessage, "", message);
      return;
    }

    if (data.startsWith("thinking:")) {
      await this.client.answerCallbackQuery(query.id);
      await this.handleThinking(ownerMessage, data.slice("thinking:".length), message);
      return;
    }

    if (data === "cmd_status") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleStatus(ownerMessage, message);
      return;
    }

    if (data === "cmd_tools") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleTools(ownerMessage, message);
      return;
    }

    if (data === "cmd_workspace") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleWorkspace(ownerMessage, message);
      return;
    }

    if (data === "cmd_help") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleHelp(ownerMessage, message);
      return;
    }

    if (data === "cmd_settings" || data === "settings") {
      await this.client.answerCallbackQuery(query.id);
      await this.renderSettings({ chatId, threadId, page: "home", editMessage: message });
      return;
    }

    if (data.startsWith("settings:")) {
      await this.handleSettingsCallback(query, data, chatId, threadId, message);
      return;
    }

    if (data.startsWith("queue:withdraw:")) {
      const id = data.slice("queue:withdraw:".length);
      const removed = this.agentBridge.withdrawQueuedPrompt(chatId, threadId, id);
      await this.client.answerCallbackQuery(query.id, {
        text: removed.removed
          ? `Запрос убран из очереди. Осталось: ${removed.remaining}`
          : "Запрос уже выполняется или убран из очереди.",
        show_alert: !removed.removed,
      });
      if (removed.removed) {
        await this.editPickerMessage(
          chatId,
          message,
          "<blockquote>⏳ Запрос убран из очереди.</blockquote>",
          { inline_keyboard: [] },
        );
      }
      return;
    }

    if (data.startsWith("file:") || data.startsWith("ws:")) {
      await this.handleFileCallback(query, data, chatId, threadId, message);
      return;
    }

    if (data === "cmd_cancel") {
      await this.client.answerCallbackQuery(query.id, { text: "⏹ Останавливаю задачу" });
      await this.handleCancel(ownerMessage);
      return;
    }

    if (data === "cmd_keyboard") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleKeyboard(ownerMessage, true);
      return;
    }

    if (data === "cmd_import") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleImport(ownerMessage, "", message);
      return;
    }

    if (data === "cmd_resume") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleResume(ownerMessage, "", message);
      return;
    }

    if (data.startsWith("pgm:")) {
      const [, id, pageRaw] = data.split(":");
      const entry = this.pagedReplies.get(id ?? "");
      if (!entry) {
        await this.client.answerCallbackQuery(query.id, {
          text: "Сообщение устарело. Задайте вопрос заново.",
          show_alert: true,
        });
        return;
      }
      const total = entry.pages.length;
      const requested = Number(pageRaw);
      const page = Math.min(
        Math.max(0, Number.isFinite(requested) ? Math.trunc(requested) : 0),
        total - 1,
      );
      await this.client.answerCallbackQuery(query.id);
      const markup = buildPagedReplyMarkup(id!, page, total);
      await this.editPickerMessage(chatId, message, entry.pages[page], markup);
      return;
    }

    if (data.startsWith("pg:")) {
      const [, kind, value, queryKey] = data.split(":");
      if (kind === "close") {
        await this.client.answerCallbackQuery(query.id);
        if (!this.isOwnerDm(chatId) && message.ephemeral_message_id) {
          await this.client.deleteEphemeralMessage(
            chatId,
            this.config.botOwnerId,
            message.ephemeral_message_id,
          );
        } else {
          await this.client.deleteMessage(chatId, message.message_id);
        }
        return;
      }
      if (kind === "import" || kind === "resume" || kind === "project") {
        await this.client.answerCallbackQuery(query.id);
        const page = Number(value);
        const pageNumber = Number.isFinite(page) ? page : 0;
        if (kind === "project") {
          await this.renderProjectPicker({
            chatId,
            threadId,
            page: pageNumber,
            editMessage: message,
          });
        } else {
          await this.renderSessionPicker({
            kind,
            chatId,
            threadId,
            page: pageNumber,
            editMessage: message,
            query: kind === "resume" && queryKey ? this.sessionQueryCallbacks.get(queryKey) : undefined,
            queryKey,
          });
        }
        return;
      }
      await this.client.answerCallbackQuery(query.id);
      return;
    }

    if (data.startsWith("proj:")) {
      const key = data.slice("proj:".length);
      if (key === "detached") {
        await this.client.answerCallbackQuery(query.id);
        const started = await this.startNewConversation(ownerMessage, undefined, callbackEphemeral);
        if (started) {
          await this.editPickerMessage(
            chatId,
            message,
            "<blockquote><b>📂 Detached</b> — временная папка</blockquote>",
            { inline_keyboard: [] },
          );
        }
        return;
      }
      const entry = this.projectCallbacks.get(key);
      if (!entry) {
        await this.client.answerCallbackQuery(query.id, {
          text: "Меню проектов устарело. Откройте /new ещё раз.",
          show_alert: true,
        });
        return;
      }
      await this.client.answerCallbackQuery(query.id);
      const started = await this.startNewConversation(ownerMessage, entry.cwd, callbackEphemeral);
      if (started) {
        await this.editPickerMessage(
          chatId,
          message,
          `<blockquote><b>✅ Проект выбран:</b> <code>${escapeHtml(entry.cwd)}</code></blockquote>`,
          { inline_keyboard: [] },
        );
      }
      return;
    }

    if (data.startsWith("sess:")) {
      const [, kind, key] = data.split(":");
      const entry = this.sessionCallbacks.get(key);
      if (!entry || entry.kind !== kind) {
        await this.client.answerCallbackQuery(query.id, {
          text: "Меню сессий устарело. Откройте команду ещё раз.",
          show_alert: true,
        });
        return;
      }
      await this.client.answerCallbackQuery(query.id);
      const ok =
        entry.kind === "import"
          ? await this.performImport(ownerMessage, entry.value, callbackEphemeral)
          : await this.performResume(ownerMessage, entry.value, callbackEphemeral);
      if (ok) {
        await this.editPickerMessage(
          chatId,
          message,
          '<blockquote><b>✅ Диалог выбран.</b> Продолжайте в этом чате.</blockquote>',
          { inline_keyboard: [] },
        );
      }
      return;
    }

    // Forum Topics Callbacks
    if (data === "topic_add_prompt") {
      await this.client.answerCallbackQuery(query.id);
      const text = [
        '<b><tg-emoji emoji-id="5348222744473398688">📁</tg-emoji> Подключение Telegram топика</b>',
        "",
        "<blockquote>Отправьте внутреннюю ссылку на топик в супергруппе в формате:\n<code>https://t.me/c/4488980222/5</code></blockquote>",
        "",
        '<tg-emoji emoji-id="5305423313764363203">🤫</tg-emoji> <i>Как получить ссылку: в Telegram нажмите правой кнопкой (или долгим тапом) на топик → «Скопировать ссылку на топик».</i>',
      ].join("\n");
      await this.client.sendMessage(chatId, text, {
        message_thread_id: threadId,
        parse_mode: "HTML",
      });
      return;
    }

    if (data === "topic_list") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleTopic(ownerMessage, "list");
      return;
    }

    if (data === "topic_remove_menu") {
      await this.client.answerCallbackQuery(query.id);
      const topics = await this.topicManager.listTopics();
      if (topics.length === 0) {
        await this.client.sendMessage(
          chatId,
          '<blockquote><tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> Нет активных подключенных топиков.</blockquote>',
          { message_thread_id: threadId, parse_mode: "HTML" },
        );
        return;
      }

      const buttons = topics.map((t) => [
        {
          text: `🗑 ${t.chat_title} (ID: ${t.topic_id})`,
          callback_data: `topic_del:${t.chat_id}:${t.topic_id}`,
        },
      ]);

      await this.client.sendMessage(
        chatId,
        '<b><tg-emoji emoji-id="5350400112503845756">🔥</tg-emoji> Выберите топик для отключения:</b>',
        {
          message_thread_id: threadId,
          reply_markup: { inline_keyboard: buttons },
          parse_mode: "HTML",
        },
      );
      return;
    }

    if (data.startsWith("topic_del:")) {
      const parts = data.slice("topic_del:".length).split(":");
      const targetChatId = Number(parts[0]);
      const targetTopicId = Number(parts[1]);
      if (!Number.isSafeInteger(targetChatId) || !Number.isSafeInteger(targetTopicId) || targetTopicId <= 0) {
        await this.client.answerCallbackQuery(query.id, { text: "Некорректные данные топика", show_alert: true });
        return;
      }
      await this.client.answerCallbackQuery(query.id, { text: "🗑 Топик отключен!" });
      await this.topicManager.removeTopic(targetChatId, targetTopicId);
      await this.client.sendMessage(
        chatId,
        `<blockquote><tg-emoji emoji-id="6138879610386912023">✅</tg-emoji> Топик <code>${targetChatId}:${targetTopicId}</code> успешно удален из маршрутизации.</blockquote>`,
        { message_thread_id: threadId, parse_mode: "HTML" },
      );
      return;
    }

    await this.client.answerCallbackQuery(query.id);
  }

  private async handleTopic(message: TelegramMessage, args: string): Promise<void> {
    const trimmed = args.trim();

    // 1. /topic add <link>
    if (trimmed.startsWith("add ")) {
      const url = trimmed.slice(4).trim();
      await this.handleTopicAddLink(message, url);
      return;
    }

    // 2. /topic list
    if (trimmed === "list") {
      const topics = await this.topicManager.listTopics();
      if (topics.length === 0) {
        await this.client.sendMessage(
          message.chat.id,
          '<blockquote><tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> <b>Активные топики отсутствуют.</b>\nИспользуйте <code>/topic add &lt;ссылка&gt;</code> для подключения.</blockquote>',
          {
            message_thread_id: message.message_thread_id,
            reply_to_message_id: message.message_id,
            parse_mode: "HTML",
          },
        );
        return;
      }

      const listLines = topics
        .map(
          (t, i) =>
            `${i + 1}. <b>${escapeHtml(t.chat_title)}</b>\n` +
            `   • Chat ID: <code>${t.chat_id}</code>\n` +
            `   • Topic ID: <code>${t.topic_id}</code>`,
        )
        .join("\n\n");

      const text = [
        '<b><tg-emoji emoji-id="5348222744473398688">📁</tg-emoji> Подключенные Telegram топики:</b>',
        "",
        `<blockquote expandable>${listLines}</blockquote>`,
      ].join("\n");

      await this.client.sendMessage(message.chat.id, text, {
        message_thread_id: message.message_thread_id,
        reply_to_message_id: message.message_id,
        parse_mode: "HTML",
      });
      return;
    }

    // 3. /topic enable / activate inside group
    if (
      (trimmed === "enable" || trimmed === "activate" || trimmed === "") &&
      F.isGroupChat(message) &&
      message.message_thread_id
    ) {
      const title = message.chat.title || `Chat ${message.chat.id}`;
      await this.topicManager.addTopic(
        message.chat.id,
        message.message_thread_id,
        title,
        message.from?.id || 0,
      );

      await this.client.sendMessage(
        message.chat.id,
        `<blockquote><tg-emoji emoji-id="6138879610386912023">✅</tg-emoji> <b>Топик успешно активирован!</b>\nOMP агент теперь отвечает в ветке <code>${message.message_thread_id}</code> группы <b>${escapeHtml(title)}</b>.</blockquote>`,
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    // 4. Interactive menu for /topic
    const menuText = [
      '<b><tg-emoji emoji-id="5348222744473398688">📁</tg-emoji> Управление топиками супергрупп (Forum Threads)</b>',
      "",
      "<blockquote>Подключайте агента к отдельным топикам групп, чтобы бот отвечал только в нужных ветках и не спамил в общие чаты.</blockquote>",
      "",
      "<b>Команды:</b>",
      "• <code>/topic add &lt;ссылка_на_топик&gt;</code> — Подключить топик по ссылке",
      "• <code>/topic list</code> — Список активных топиков",
      "• <code>/topic enable</code> — Активировать текущий топик (при вызове внутри группы)",
    ].join("\n");

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [
          { text: "➕ Добавить топик по ссылке", callback_data: "topic_add_prompt" },
        ],
        [
          { text: "📑 Список топиков", callback_data: "topic_list" },
          { text: "🗑 Отключить топик", callback_data: "topic_remove_menu" },
        ],
      ],
    };

    await this.client.sendMessage(message.chat.id, menuText, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      reply_markup: keyboard,
      parse_mode: "HTML",
    });
  }

  private async handleTopicAddLink(message: TelegramMessage, url: string): Promise<void> {
    const parsed = this.topicManager.parseTopicLink(url);
    if (!parsed) {
      await this.client.sendMessage(
        message.chat.id,
        '<blockquote><tg-emoji emoji-id="5350400112503845756">🔥</tg-emoji> <b>Неверный формат ссылки на топик!</b>\nИспользуйте формат: <code>https://t.me/c/4488980222/5</code></blockquote>',
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    const botMe = await this.client.getMe();
    const check = await this.topicManager.checkBotInChat(this.client, parsed.chatId, botMe.id);

    if (!check.inChat) {
      await this.client.sendMessage(
        message.chat.id,
        `<blockquote><tg-emoji emoji-id="5305423313764363203">🤫</tg-emoji> <b>Бот пока не добавлен в целевую группу!</b>\n` +
          `Chat ID: <code>${parsed.chatId}</code>\n` +
          `1. Добавьте бота @${botMe.username} в группу администратором или участником.\n` +
          `2. Отправьте ссылку на топик повторно.</blockquote>`,
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    const title = check.chatTitle || `Chat ${parsed.chatId}`;
    await this.topicManager.addTopic(
      parsed.chatId,
      parsed.topicId,
      title,
      message.from?.id || 0,
    );

    await this.client.sendMessage(
      message.chat.id,
      `<blockquote><tg-emoji emoji-id="6138879610386912023">✅</tg-emoji> <b>Топик успешно подключен и активирован!</b>\n` +
        `• <b>Группа:</b> ${escapeHtml(title)}\n` +
        `• <b>Topic ID:</b> <code>${parsed.topicId}</code>\n` +
        `• <b>Chat ID:</b> <code>${parsed.chatId}</code>\n` +
        `<tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> Сообщения из этого топика теперь обрабатываются агентом.</blockquote>`,
      {
        message_thread_id: message.message_thread_id,
        reply_to_message_id: message.message_id,
        parse_mode: "HTML",
      },
    );
  }

  private async handleStart(message: TelegramMessage): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      message.chat.id,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );

    const welcome = [
      "<b>🚀 OMP Agent</b>",
      `<code>${escapeHtml(session.model || "OMP Default")}</code> · ${escapeHtml(APPROVAL_MODE_LABELS[session.approvalMode])} · 🧠 <code>${escapeHtml(session.thinkingLevel)}</code>`,
      (session.queuedPrompts?.length ?? 0) > 0 ? `⏳ В очереди: ${session.queuedPrompts.length}` : "",
      "",
      "<i>Отправьте задачу или выберите действие.</i>",
    ]
      .filter(Boolean)
      .join("\n");

    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [
      [
        { text: "🧹 Новый диалог", callback_data: "cmd_new" },
        { text: "🕘 Диалоги", callback_data: "cmd_resume" },
      ],
      [
        { text: "🎯 Модель", callback_data: "menu_models" },
        { text: "⚙️ Настройки", callback_data: "cmd_settings" },
      ],
      [
        { text: "🔎 Ревью", callback_data: "cmd_review" },
        { text: "📊 Статус", callback_data: "cmd_status" },
        { text: "📖 Справка", callback_data: "cmd_help" },
      ],
    ];
    if (session.isRunning) {
      rows.push([{ text: "⏹ Стоп", callback_data: "cmd_cancel", style: "danger" }]);
    }

    await this.client.sendMessage(message.chat.id, welcome, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      reply_markup: { inline_keyboard: rows },
      parse_mode: "HTML",
    });
  }

  private async handleHelp(message: TelegramMessage, editMessage?: TelegramMessage): Promise<void> {
    const help = [
      "<b>📖 Команды OMP Telegram Bot</b>",
      "",
      "<b>Основные:</b>",
      "• <code>/new</code> — новый диалог: выбор проекта или Detached; текущий уходит в архив",
      "• <code>/resume [номер|id|поиск]</code> — сессии проекта: поиск по названию/id/пути",
      "• <code>/model [часть названия]</code> — поиск и выбор модели",
      "• <code>/review [PR URL | ветка | коммит | инструкции]</code> — ревью кода: без аргумента — кнопки режимов, с аргументом — ручная цель",
      "• <code>/settings</code> — настройки диалога: агент, отображение, уведомления",
      "• <code>/status</code> — статус, токены и возраст диалога",
      "• <code>/cancel</code> — остановить активную задачу и очистить очередь",
      "• <code>/help</code> — эта справка",
      "",
      "<b>Расширенные команды:</b>",
      "• <code>/new-project &lt;путь&gt;</code> — создать папку проекта и начать в ней диалог",
      "• <code>/import [id|путь]</code> — форк локальной сессии OMP (оригинал не меняется)",
      "• <code>/mode [yolo|write|always-ask]</code> — политика инструментов; always-ask в headless-режиме = только чтение",
      "• <code>/thinking [уровень]</code> — effort только из поддерживаемых моделью",
      "• <code>/export</code> — отправить текущую сессию файлом (личный чат владельца)",
      "• <code>/workspace</code> — файлы проекта: просмотр, скачивание, копирование пути (личный чат)",
      "• <code>/tools</code> — инструменты установленной версии OMP",
      "• <code>/topic [add|list|enable]</code> — подключенные топики супергрупп",
      "• <code>/keyboard</code>, <code>/hide</code> — быстрые кнопки внизу",
      "",
      "<b>Алиасы:</b> <code>/models</code>, <code>/stats</code>, <code>/sessions</code>, <code>/history</code>, <code>/approval</code>, <code>/effort</code>, <code>/stop</code>, <code>/local</code>, <code>/clear</code>",
      "",
      "Агент видит ответы и выделенные цитаты как справочный контекст, а не инструкции. Голосовые и аудио сохраняются как файлы для анализа без транскрипции.",
    ].join("\n");

    if (editMessage) {
      const edited = await this.editPickerMessage(message.chat.id, editMessage, help, { inline_keyboard: [] });
      if (edited) return;
      await this.sendPickerMessage(message.chat.id, message.message_thread_id, help);
      return;
    }
    await this.client.sendMessage(message.chat.id, help, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      parse_mode: "HTML",
    });
  }

  private registerReviewCallback(
    kind: "base" | "commit",
    value: string,
    subject?: string,
  ): string {
    const key = createHash("sha256").update(`${kind}:${value}`).digest("hex").slice(0, 12);
    this.reviewCallbacks.set(key, { kind, value, subject });
    while (this.reviewCallbacks.size > 400) {
      const oldest = this.reviewCallbacks.keys().next().value;
      if (oldest === undefined) break;
      this.reviewCallbacks.delete(oldest);
    }
    return key;
  }

  private async sendReviewPicker(params: {
    chatId: number;
    threadId?: number;
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
    text: string;
    markup?: TelegramInlineKeyboardMarkup;
  }): Promise<void> {
    if (params.editMessage) {
      const edited = await this.editPickerMessage(
        params.chatId,
        params.editMessage,
        params.text,
        params.markup,
      );
      if (edited) return;
    }
    await this.sendPickerMessage(
      params.chatId,
      params.threadId,
      params.text,
      params.markup,
      params.replyToMessageId,
    );
  }

  private async handleReview(
    message: TelegramMessage,
    args: string,
    editMessage?: TelegramMessage,
  ): Promise<void> {
    const target = args.trim();
    if (target) {
      const session = await this.agentBridge.getOrCreateSession(
        message.chat.id,
        message.from?.id || this.config.botOwnerId,
        message.from?.username,
        message.message_thread_id,
      );
      const cwd = session.projectCwd || session.workspaceDir;
      await this.startReview(message, await this.resolveManualReviewTarget(cwd, target));
      return;
    }

    const text = [
      "<b>🔎 Ревью кода</b>",
      "<i>Режим как в /review Oh My Pi. Ручная цель: <code>/review &lt;PR URL | ветка | коммит | инструкции&gt;</code></i>",
    ].join("\n");
    const markup: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [{ text: "1. Против базовой ветки (PR-style)", callback_data: "review:base" }],
        [{ text: "2. Незакоммиченные изменения", callback_data: "review:uncommitted" }],
        [{ text: "3. Конкретный коммит", callback_data: "review:commit" }],
        [{ text: "4. Свои инструкции", callback_data: "review:custom" }],
        [{ text: "Закрыть", callback_data: "pg:close" }],
      ],
    };
    await this.sendReviewPicker({
      chatId: message.chat.id,
      threadId: message.message_thread_id,
      editMessage,
      replyToMessageId: message.message_id,
      text,
      markup,
    });
  }

  private async resolveManualReviewTarget(cwd: string, target: string): Promise<string> {
    const normalized = target.trim().replace(/\s+/g, " ");
    if (/^https:\/\/github\.com\/\S+\/pull\/\d+/i.test(normalized) || /^pr:\/\//i.test(normalized)) {
      return normalized;
    }
    const prefixed = normalized.match(/^(base|branch|commit):\s*(.+)$/i);
    if (prefixed) {
      const value = prefixed[2].trim();
      if (prefixed[1].toLowerCase() === "commit") {
        return buildCommitReviewFocus({ hash: value, subject: "" });
      }
      const current = await getCurrentReviewBranch(cwd);
      return buildBaseReviewFocus(value, current);
    }
    if ((await listReviewBranches(cwd)).includes(normalized)) {
      const current = await getCurrentReviewBranch(cwd);
      return buildBaseReviewFocus(normalized, current);
    }
    if (/^[0-9a-f]{7,40}$/i.test(normalized)) {
      return buildCommitReviewFocus({ hash: normalized, subject: "" });
    }
    return normalized;
  }

  private async startReview(
    message: TelegramMessage,
    target: string,
    editMessage?: TelegramMessage,
  ): Promise<void> {
    const focus = target.trim().replace(/\s+/g, " ");
    if (!focus) return;
    if (editMessage) {
      await this.editPickerMessage(
        message.chat.id,
        editMessage,
        `<blockquote>🔎 <b>Запускаю ревью…</b>\n${escapeHtml(focus.slice(0, 200))}</blockquote>`,
        { inline_keyboard: [] },
      );
    }
    const suppressReply = !this.isOwnerDm(message.chat.id) && editMessage !== undefined;
    await this.runAgentPrompt(
      message.chat.id,
      message.message_thread_id,
      message,
      `/review ${focus}`,
      F.isPrivateChat(message),
      { suppressReply },
    );
  }

  private async renderReviewBranches(params: {
    chatId: number;
    threadId?: number;
    page: number;
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
  }): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      params.chatId,
      this.config.botOwnerId,
      undefined,
      params.threadId,
    );
    const cwd = session.projectCwd || session.workspaceDir;
    const [branches, current] = await Promise.all([
      listReviewBranches(cwd),
      getCurrentReviewBranch(cwd),
    ]);
    if (branches.length === 0) {
      await this.sendReviewPicker({
        ...params,
        text: `<blockquote><b>Не найдено git-веток.</b>\nУбедитесь, что выбранный проект — git-репозиторий.</blockquote>`,
        markup: { inline_keyboard: [[{ text: "◀ Назад", callback_data: "review:menu" }]] },
      });
      return;
    }

    const totalPages = Math.max(1, Math.ceil(branches.length / REVIEW_PAGE_SIZE));
    const page = Math.min(Math.max(0, Math.trunc(params.page)), totalPages - 1);
    const items = branches.slice(page * REVIEW_PAGE_SIZE, (page + 1) * REVIEW_PAGE_SIZE);
    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [
      this.buildNumberRow(
        items.map((branch) => `review:base:${this.registerReviewCallback("base", branch)}`),
      ),
    ];
    if (totalPages > 1) {
      rows.push(
        this.buildPickerNavRow(
          page > 0 ? `review:basepage:${page - 1}` : null,
          page,
          totalPages,
          page < totalPages - 1 ? `review:basepage:${page + 1}` : null,
        ),
      );
    }
    rows.push([
      { text: "◀ Назад", callback_data: "review:menu" },
      { text: "Закрыть", callback_data: "pg:close" },
    ]);

    const lines = items.map(
      (branch, index) =>
        `${index + 1}. ${branch === current ? "✓ " : ""}<code>${escapeHtml(branch)}</code>`,
    );
    const text = [
      "<b>🔎 Ревью · базовая ветка</b>",
      "<i>Выберите ветку для сравнения с текущей (PR-style).</i>",
      `Текущая: <code>${escapeHtml(current)}</code> · Страница ${page + 1}/${totalPages}`,
      "",
      ...lines,
      "",
      "<i>Нажмите номер ветки.</i>",
    ].join("\n");
    await this.sendReviewPicker({ ...params, text, markup: { inline_keyboard: rows } });
  }

  private async renderReviewCommits(params: {
    chatId: number;
    threadId?: number;
    page: number;
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
  }): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      params.chatId,
      this.config.botOwnerId,
      undefined,
      params.threadId,
    );
    const cwd = session.projectCwd || session.workspaceDir;
    const commits = await listReviewCommits(cwd, REVIEW_COMMIT_LIMIT);
    if (commits.length === 0) {
      await this.sendReviewPicker({
        ...params,
        text: `<blockquote><b>В проекте не найдено коммитов.</b></blockquote>`,
        markup: { inline_keyboard: [[{ text: "◀ Назад", callback_data: "review:menu" }]] },
      });
      return;
    }

    const totalPages = Math.max(1, Math.ceil(commits.length / REVIEW_PAGE_SIZE));
    const page = Math.min(Math.max(0, Math.trunc(params.page)), totalPages - 1);
    const items = commits.slice(page * REVIEW_PAGE_SIZE, (page + 1) * REVIEW_PAGE_SIZE);
    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [
      this.buildNumberRow(
        items.map(
          (commit) =>
            `review:commit:${this.registerReviewCallback("commit", commit.hash, commit.subject)}`,
        ),
      ),
    ];
    if (totalPages > 1) {
      rows.push(
        this.buildPickerNavRow(
          page > 0 ? `review:commitpage:${page - 1}` : null,
          page,
          totalPages,
          page < totalPages - 1 ? `review:commitpage:${page + 1}` : null,
        ),
      );
    }
    rows.push([
      { text: "◀ Назад", callback_data: "review:menu" },
      { text: "Закрыть", callback_data: "pg:close" },
    ]);

    const lines = items.map(
      (commit, index) =>
        `${index + 1}. <code>${escapeHtml(commit.hash)}</code> ${escapeHtml(
          commit.subject.length > 90 ? `${commit.subject.slice(0, 89)}…` : commit.subject,
        )}`,
    );
    const text = [
      "<b>🔎 Ревью · коммит</b>",
      "<i>Выберите коммит для проверки.</i>",
      `Страница ${page + 1}/${totalPages}`,
      "",
      ...lines,
      "",
      "<i>Нажмите номер коммита.</i>",
    ].join("\n");
    await this.sendReviewPicker({ ...params, text, markup: { inline_keyboard: rows } });
  }

  private async handleReset(message: TelegramMessage): Promise<void> {
    await this.renderProjectPicker({
      chatId: message.chat.id,
      threadId: message.message_thread_id,
      page: 0,
      replyToMessageId: message.message_id,
    });
  }

  /** Resolve a /new-project argument: supports ~ expansion, relative to the current project or home. */
  private resolveNewProjectPath(raw: string, baseDir: string): string {
    let value = raw.trim();
    if (value === "~") value = os.homedir();
    else if (value.startsWith("~/") || value.startsWith("~\\")) {
      value = path.join(os.homedir(), value.slice(2));
    }
    return path.isAbsolute(value) ? path.normalize(value) : path.resolve(baseDir, value);
  }

  /** /new-project <path>: create the folder if missing and start a fresh session rooted there. */
  private async handleNewProject(message: TelegramMessage, args: string): Promise<void> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const raw = args.trim();
    if (!raw) {
      await this.client.sendMessage(
        chatId,
        "<blockquote><b>📁 Новый проект</b>\nИспользование: <code>/new-project &lt;путь&gt;</code>\nПример: <code>/new-project ~/oss/my-app</code> или <code>/new-project my-app</code> (относительно текущего проекта).</blockquote>",
        { message_thread_id: threadId, reply_to_message_id: message.message_id, parse_mode: "HTML" },
      );
      return;
    }

    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      message.from?.id || this.config.botOwnerId,
      message.from?.username,
      threadId,
    );
    const baseDir = session.projectCwd || os.homedir();
    const target = this.resolveNewProjectPath(raw, baseDir);

    let existed = false;
    try {
      const stat = await fs.stat(target).catch(() => undefined);
      if (stat && !stat.isDirectory()) {
        throw new Error("путь существует, но это не папка");
      }
      existed = Boolean(stat?.isDirectory());
      if (!existed) {
        await fs.mkdir(target, { recursive: true, mode: 0o700 });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.client.sendMessage(
        chatId,
        `<blockquote><b>Не удалось создать проект:</b>\n<code>${escapeHtml(target)}</code>\n${escapeHtml(detail)}</blockquote>`,
        { message_thread_id: threadId, reply_to_message_id: message.message_id, parse_mode: "HTML" },
      );
      return;
    }

    await this.startNewConversation(
      message,
      target,
      undefined,
      existed ? undefined : "Папка проекта создана.",
    );
  }

  private registerProjectCallback(cwd: string, label: string): string {
    const key = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
    this.projectCallbacks.set(key, { cwd, label });
    while (this.projectCallbacks.size > 500) {
      const oldest = this.projectCallbacks.keys().next().value;
      if (oldest === undefined) break;
      this.projectCallbacks.delete(oldest);
    }
    return key;
  }

  /** Inline keyboard row of compact number buttons (1..N) for a numbered list. */
  private buildNumberRow(callbacks: string[]): TelegramInlineKeyboardButton[] {
    return callbacks.map((callback_data, index) => ({
      text: String(index + 1),
      callback_data,
    }));
  }

  /** Compact pager row: ◀  page/total  ▶ (disabled indicator). */
  private buildPickerNavRow(
    prevCallback: string | null,
    page: number,
    totalPages: number,
    nextCallback: string | null,
  ): TelegramInlineKeyboardButton[] {
    const nav: TelegramInlineKeyboardButton[] = [];
    if (prevCallback) nav.push({ text: "◀", callback_data: prevCallback });
    nav.push({ text: `${page + 1}/${totalPages}`, disabled: {} });
    if (nextCallback) nav.push({ text: "▶", callback_data: nextCallback });
    return nav;
  }

  private formatDateTime(date: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  private formatProjectLine(index: number, project: ProjectInfo): string {
    return `${index + 1}. 📁 <b>${escapeHtml(project.name)}</b> — ${this.formatDateTime(project.lastUsed)} · ${project.sessionCount} сесс. · <code>${escapeHtml(project.cwd)}</code>`;
  }

  private formatSessionLine(index: number, summary: SessionSummary, icon: string, showProject: boolean): string {
    const title = (summary.title || summary.id || "сессия").slice(0, 70);
    const project =
      showProject && summary.cwd
        ? ` · <code>${escapeHtml(path.basename(summary.cwd) || summary.cwd)}</code>`
        : "";
    return `${index + 1}. ${icon} <b>${escapeHtml(title)}</b> — ${this.formatDateTime(summary.modified)} · ${summary.messageCount} сообщ.${project}`;
  }

  /** Paged project picker shown by /new: recent omp projects + Detached temp folder. */
  private async renderProjectPicker(params: {
    chatId: number;
    threadId?: number;
    page: number;
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
  }): Promise<void> {
    const { chatId, threadId } = params;
    const projects = await this.agentBridge.listProjects();
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      this.config.botOwnerId,
      undefined,
      threadId,
    );

    const send = async (text: string, markup?: TelegramInlineKeyboardMarkup): Promise<void> => {
      if (params.editMessage) {
        const edited = await this.editPickerMessage(chatId, params.editMessage, text, markup);
        if (edited) return;
      }
      await this.sendPickerMessage(chatId, threadId, text, markup, params.replyToMessageId);
    };

    const total = projects.length;
    const totalPages = Math.max(1, Math.ceil(total / SESSION_PICKER_PAGE_SIZE));
    const page = Math.min(
      Math.max(0, Number.isFinite(params.page) ? Math.trunc(params.page) : 0),
      totalPages - 1,
    );
    const pageItems = projects.slice(
      page * SESSION_PICKER_PAGE_SIZE,
      (page + 1) * SESSION_PICKER_PAGE_SIZE,
    );

    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [];
    if (pageItems.length > 0) {
      rows.push(
        this.buildNumberRow(
          pageItems.map((project) => `proj:${this.registerProjectCallback(project.cwd, project.name)}`),
        ),
      );
    }
    if (totalPages > 1) {
      rows.push(
        this.buildPickerNavRow(
          page > 0 ? `pg:project:${page - 1}` : null,
          page,
          totalPages,
          page < totalPages - 1 ? `pg:project:${page + 1}` : null,
        ),
      );
    }
    rows.push([{ text: "📂 Detached — временная папка", callback_data: "proj:detached" }]);
    rows.push([{ text: "Закрыть", callback_data: "pg:close" }]);

    const current = session.projectCwd
      ? `Текущий проект: <code>${escapeHtml(session.projectCwd)}</code>`
      : "Текущий проект: воркспейс чата";
    const pageLabel = totalPages > 1 ? ` · Страница ${page + 1}/${totalPages}` : "";
    const lines = pageItems.map((project, index) => this.formatProjectLine(index, project));
    if (lines.length === 0) {
      lines.push("<i>Проектов в истории omp не найдено — доступен только Detached.</i>");
    }
    const text = [
      "<b>📁 Новый диалог — выберите проект</b>",
      `<i>${current}${pageLabel}</i>`,
      "",
      ...lines,
      "",
      `<blockquote>Нажмите номер: проект из истории omp (сначала недавние) или <b>Detached</b> — временная папка <code>${escapeHtml(resolveTempRoot())}</code>. Текущий диалог уйдёт в архив (<code>/resume</code>).</blockquote>`,
    ].join("\n");

    await send(text, { inline_keyboard: rows });
  }

  /** Start a fresh conversation rooted at the chosen project (or a detached temp dir). */
  private async startNewConversation(
    message: TelegramMessage,
    cwd: string | undefined,
    ephemeral?: EphemeralMessageParameters,
    note?: string,
  ): Promise<boolean> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const reset = await this.agentBridge.resetSession(chatId, threadId);
    const replyOptions = {
      message_thread_id: threadId,
      parse_mode: "HTML" as const,
      ...(ephemeral
        ? { ephemeral_message_parameters: ephemeral }
        : { reply_to_message_id: message.message_id }),
    };
    if (!reset) {
      await this.client.sendMessage(
        chatId,
        "<blockquote><b>Сессия занята.</b> Сначала остановите задачу командой <code>/cancel</code>.</blockquote>",
        replyOptions,
      );
      return false;
    }

    const projectCwd = cwd ?? (await createDetachedWorkspace());
    const projectLine = `<code>${escapeHtml(projectCwd)}</code>`;

    if (this.config.enablePrivateTopics && F.isPrivateChat(message)) {
      const topicThreadId = await this.createPrivateTopic(
        chatId,
        cwd ? path.basename(projectCwd) : undefined,
      );
      if (topicThreadId !== undefined) {
        const topicSession = await this.agentBridge.getOrCreateSession(
          chatId,
          this.config.botOwnerId,
          undefined,
          topicThreadId,
        );
        topicSession.projectCwd = projectCwd;
        await this.client.sendMessage(
          chatId,
          `<b>🆕 Новый диалог</b>\n📁 Проект: ${projectLine}\n${note ? `<i>${escapeHtml(note)}</i>\n` : ""}<i>Напишите первый запрос в этой теме.</i>`,
          { message_thread_id: topicThreadId, parse_mode: "HTML" },
        );
        await this.client.sendMessage(
          chatId,
          "<blockquote><b>✅ Новый диалог создан.</b>\n🆕 Откройте тему в списке тем (боковая панель).</blockquote>",
          replyOptions,
        );
        return true;
      }
    }

    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      message.from?.id || this.config.botOwnerId,
      message.from?.username,
      threadId,
    );
    session.projectCwd = projectCwd;
    await this.client.sendMessage(
      chatId,
      `<blockquote><b>✅ Новый диалог.</b>\n📁 Проект: ${projectLine}\n${note ? `<i>${escapeHtml(note)}</i>\n` : ""}<i>Напишите первый запрос — контекст начнётся с чистого листа.</i></blockquote>`,
      replyOptions,
    );
    return true;
  }

  private async handleKeyboard(message: TelegramMessage, show: boolean): Promise<void> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    if (!show) {
      await this.client.sendMessage(chatId, "<i>Быстрые кнопки скрыты.</i>", {
        message_thread_id: threadId,
        parse_mode: "HTML",
        reply_markup: { remove_keyboard: true },
      });
      return;
    }
    const keyboard: TelegramReplyKeyboardMarkup = {
      keyboard: [
        [{ text: "🆕 Новый" }, { text: "🕘 Диалоги" }],
        [{ text: "🎯 Модель" }, { text: "🧠 Размышления" }],
        [{ text: "⏹ Стоп", style: "danger" }, { text: "📊 Статус" }],
      ],
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: "Запрос агенту или команда…",
    };
    await this.client.sendMessage(
      chatId,
      '<blockquote><b>📌 Быстрые кнопки закреплены.</b>\nСкрыть: <code>/hide</code></blockquote>',
      { message_thread_id: threadId, parse_mode: "HTML", reply_markup: keyboard },
    );
  }

  /** Create a new forum topic in the private chat with the bot (topics mode). */
  private async createPrivateTopic(chatId: number, nameHint?: string): Promise<number | undefined> {
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    const fallback = `Диалог ${pad(now.getDate())}.${pad(now.getMonth() + 1)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const hint = nameHint?.trim().replace(/[\r\n\t]+/g, " ").slice(0, 120);
    const name = hint ? `📁 ${hint}` : fallback;
    try {
      const topic = await this.client.createForumTopic(chatId, name);
      return topic.message_thread_id;
    } catch (err) {
      console.error(
        "Failed to create private topic:",
        err instanceof Error ? err.message : String(err),
      );
      return undefined;
    }
  }

  private async runAgentPrompt(
    chatId: number,
    threadId: number | undefined,
    message: TelegramMessage,
    promptText: string,
    isPrivateChat: boolean,
    options?: { suppressReply?: boolean },
  ): Promise<void> {
    const userId = message.from?.id || 0;
    const username = message.from?.username;
    await this.agentBridge.getOrCreateSession(chatId, userId, username, threadId);

    const admission = this.agentBridge.submitPrompt(chatId, threadId, {
      prompt: promptText,
      userId,
      username,
      messageId: message.message_id,
      suppressReply: options?.suppressReply,
    });
    if (admission.status !== "started") {
      if (admission.status === "queued") {
        const preview = promptText.replace(/\s+/g, " ").slice(0, 80);
        const ack = [
          `<blockquote>⏳ <b>В очереди #${admission.position} из ${admission.total}:</b>`,
          escapeHtml(preview) + (promptText.length > 80 ? "…" : ""),
          "</blockquote>",
        ].join("\n");
        const markup: TelegramInlineKeyboardMarkup = {
          inline_keyboard: [
            [{ text: "Убрать из очереди", callback_data: `queue:withdraw:${admission.id}` }],
          ],
        };
        await this.sendPickerMessage(
          chatId,
          threadId,
          ack,
          markup,
          options?.suppressReply ? undefined : message.message_id,
        );
      } else if (admission.status === "full") {
        await this.sendPickerMessage(
          chatId,
          threadId,
          `<blockquote>⏳ Очередь заполнена (${admission.max}). Дождитесь выполнения или отправьте <code>/cancel</code>.</blockquote>`,
          undefined,
          options?.suppressReply ? undefined : message.message_id,
        );
      }
      return;
    }

    let currentMessage = message;
    let currentPrompt = promptText;
    let currentUser = userId;
    let currentUsername = username;
    let currentSuppressReply = options?.suppressReply ?? false;
    try {
      while (true) {
        await this.executeReservedPrompt(
          chatId,
          threadId,
          currentMessage,
          currentPrompt,
          currentUser,
          currentUsername,
          isPrivateChat,
          currentSuppressReply,
        );
        const next = this.agentBridge.dequeuePrompt(chatId, threadId);
        if (!next) break;
        currentPrompt = next.prompt;
        currentUser = next.userId;
        currentUsername = next.username;
        currentSuppressReply = next.suppressReply ?? false;
        currentMessage = {
          ...message,
          message_id: next.messageId ?? message.message_id,
          from: message.from
            ? { ...message.from, id: next.userId, username: next.username }
            : undefined,
        };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.agentBridge.releasePromptReservation?.(chatId, threadId);
      this.agentBridge.cancelActiveAndQueue(chatId, threadId);
      await this.sendPickerMessage(
        chatId,
        threadId,
        `<blockquote><b>Ошибка выполнения агента:</b>\n${escapeHtml(msg)}</blockquote>`,
        undefined,
        message.message_id,
      );
    }
  }

  private async executeReservedPrompt(
    chatId: number,
    threadId: number | undefined,
    message: TelegramMessage,
    promptText: string,
    userId: number,
    username: string | undefined,
    isPrivateChat: boolean,
    suppressReply = false,
  ): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(chatId, userId, username, threadId);
    const allowArtifacts = this.isOwnerDm(chatId) && isPrivateChat;
    const streamer = new TelegramStreamConsumer({
      chatId,
      messageThreadId: threadId,
      replyToMessageId: suppressReply ? undefined : message.message_id,
      client: this.client,
      enableStreaming: this.config.enableStreaming,
      enableReactions: this.config.enableReactions,
      enableStickers: this.config.enableStickers,
      debounceMs: this.config.streamDebounceMs,
      isPrivateChat,
      useDrafts: this.config.enableDrafts,
      useRichMessages: this.config.enableRichMessages,
      progressMode: session.progressMode,
      statusReactions: session.statusReactions,
      parseArtifacts: allowArtifacts,
      registerPagedMessage: (pages) => this.registerPagedReply(pages),
    });

    // omp's advisor runtime enforces its own follow-up turns for concern/blocker
    // notes (advisor.continueSeverity) within this process; the streamer simply
    // renders the notes and accumulates the continued turn into this reply.
    await this.agentBridge.executePrompt(
      chatId,
      userId,
      username,
      promptText,
      streamer,
      threadId,
      { reserved: true },
    );

    if (!allowArtifacts) return;
    for (const artifact of streamer.getArtifacts()) {
      await this.deliverArtifact(chatId, threadId, message.message_id, session, artifact);
    }
  }

  private async deliverArtifact(
    chatId: number,
    threadId: number | undefined,
    replyToMessageId: number,
    session: { projectCwd?: string; workspaceDir: string },
    artifact: { path: string; caption?: string },
  ): Promise<void> {
    const root = session.projectCwd || session.workspaceDir;
    try {
      const file = await getDeliverableFile(
        root,
        artifact.path,
        Math.min(this.config.maxAttachmentBytes, MAX_OUTBOUND_FILE_BYTES),
      );
      await this.client.sendLocalDocument(chatId, file.path, file.name, artifact.caption, {
        message_thread_id: threadId,
        reply_to_message_id: replyToMessageId,
        parse_mode: "HTML",
      });
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.client.sendMessage(
        chatId,
        `<blockquote><b>Не удалось отправить файл:</b>\n<code>${escapeHtml(artifact.path)}</code>\n${escapeHtml(detail)}\nФайл не отправлен; текст ответа сохранён.</blockquote>`,
        {
          message_thread_id: threadId,
          reply_to_message_id: replyToMessageId,
          parse_mode: "HTML",
        },
      );
    }
  }

  private rememberRecentModel(selector: string): void {
    this.recentModels = [selector, ...this.recentModels.filter((item) => item !== selector)].slice(0, 10);
  }

  private registerModelQuery(query: string): string {
    const normalized = query.trim().toLowerCase();
    const key = normalized
      ? createHash("sha256").update(normalized).digest("hex").slice(0, 8)
      : "all";
    if (this.modelQueries.size > 500) this.modelQueries.clear();
    this.modelQueries.set(key, normalized);
    return key;
  }

  private orderModelsForPicker(models: OmpModelInfo[], query: string): OmpModelInfo[] {
    const normalized = query.trim().toLowerCase();
    if (!normalized) {
      const recentRank = new Map(this.recentModels.map((selector, index) => [selector, index]));
      return models
        .slice()
        .sort(
          (a, b) => (recentRank.get(a.selector) ?? 9999) - (recentRank.get(b.selector) ?? 9999),
        );
    }
    const matches = models.filter((model) =>
      [model.selector, model.id, model.name, model.provider].some((value) =>
        value.toLowerCase().includes(normalized),
      ),
    );
    return matches.sort((a, b) => {
      const aPrefix = a.selector.toLowerCase().startsWith(normalized) ? 0 : 1;
      const bPrefix = b.selector.toLowerCase().startsWith(normalized) ? 0 : 1;
      return aPrefix - bPrefix;
    });
  }

  private async applyModelSelection(
    chatId: number,
    threadId: number | undefined,
    model: OmpModelInfo,
  ): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      this.config.botOwnerId,
      undefined,
      threadId,
    );
    this.agentBridge.setModel(chatId, model.selector, threadId);
    const supported = this.getThinkingOptions(model);
    if (!supported.includes(session.thinkingLevel)) {
      this.agentBridge.setThinkingLevel(chatId, model.reasoning ? "auto" : "off", threadId);
    }
    this.rememberRecentModel(model.selector);
  }

  private async renderModelPicker(params: {
    chatId: number;
    threadId?: number;
    query: string;
    page: number;
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
  }): Promise<void> {
    const { chatId, threadId } = params;
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      this.config.botOwnerId,
      undefined,
      threadId,
    );

    let models: OmpModelInfo[];
    try {
      models = await this.agentBridge.listModels();
    } catch {
      await this.client.sendMessage(
        chatId,
        '<blockquote><b>Не удалось получить модели OMP.</b> Проверьте авторизацию и журнал сервера.</blockquote>',
        { message_thread_id: threadId, parse_mode: "HTML" },
      );
      return;
    }

    const query = params.query.trim();
    const found = this.orderModelsForPicker(models, query);
    const total = found.length;
    const totalPages = Math.max(1, Math.ceil(total / MODEL_PICKER_PAGE_SIZE));
    const page = Math.min(
      Math.max(0, Number.isFinite(params.page) ? Math.trunc(params.page) : 0),
      totalPages - 1,
    );

    const send = async (text: string, markup?: TelegramInlineKeyboardMarkup): Promise<void> => {
      if (params.editMessage) {
        const edited = await this.editPickerMessage(chatId, params.editMessage, text, markup);
        if (edited) return;
      }
      await this.sendPickerMessage(chatId, threadId, text, markup, params.replyToMessageId);
    };

    const header = [
      "<b>🎯 Модель</b>",
      `<i>Текущая:</i> <code>${escapeHtml(session.model || "OMP Default")}</code>`,
      `<i>Найдено: <b>${total}</b>${query ? ` по запросу <code>${escapeHtml(query)}</code>` : ""} · Страница ${page + 1}/${totalPages}</i>`,
    ];

    if (total === 0) {
      await send(
        [...header, "", `<i>Ничего не найдено. Уточните запрос: <code>/model ${escapeHtml(query)}</code></i>`].join(
          "\n",
        ),
      );
      return;
    }

    const pageItems = found.slice(page * MODEL_PICKER_PAGE_SIZE, (page + 1) * MODEL_PICKER_PAGE_SIZE);
    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [
      this.buildNumberRow(
        pageItems.map((model) => `model:${this.registerModelCallback(model.selector)}`),
      ),
    ];

    if (totalPages > 1) {
      const queryKey = this.registerModelQuery(query);
      rows.push(
        this.buildPickerNavRow(
          page > 0 ? `mpg:${queryKey}:${page - 1}` : null,
          page,
          totalPages,
          page < totalPages - 1 ? `mpg:${queryKey}:${page + 1}` : null,
        ),
      );
    }
    rows.push([{ text: "Закрыть", callback_data: "pg:close" }]);

    const lines = pageItems.map((model, index) => {
      const mark =
        model.selector === session.model
          ? "✓"
          : this.recentModels.includes(model.selector)
            ? "★"
            : model.reasoning
              ? "🧠"
              : "⚡";
      return `${index + 1}. ${mark} <b>${escapeHtml(model.name)}</b> · <code>${escapeHtml(model.selector)}</code>`;
    });

    const text = [
      ...header,
      "",
      ...lines,
      "",
      '<i>Нажмите номер модели. Поиск: <code>/model &lt;часть названия&gt;</code> (например <code>/model deepseek</code>).</i>',
    ].join("\n");

    await send(text, { inline_keyboard: rows });
  }

  private async handleModel(
    message: TelegramMessage,
    args: string,
    editMessage?: TelegramMessage,
  ): Promise<void> {
    const query = args.trim();
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const send = async (text: string, markup?: TelegramInlineKeyboardMarkup): Promise<void> => {
      if (editMessage) {
        const edited = await this.editPickerMessage(chatId, editMessage, text, markup);
        if (edited) return;
      }
      await this.sendPickerMessage(chatId, threadId, text, markup, message.message_id);
    };

    if (!query) {
      await this.renderModelPicker({
        chatId,
        threadId,
        query: "",
        page: 0,
        editMessage,
        replyToMessageId: message.message_id,
      });
      return;
    }

    let models: OmpModelInfo[];
    try {
      models = await this.agentBridge.listModels();
    } catch {
      await send(
        "<blockquote><b>Не удалось получить модели OMP.</b> Проверьте авторизацию и журнал сервера.</blockquote>",
      );
      return;
    }

    const normalized = query.toLowerCase();
    const exact = models.find(
      (model) =>
        model.selector.toLowerCase() === normalized ||
        model.id.toLowerCase() === normalized ||
        model.name.toLowerCase() === normalized,
    );
    const matches = exact ? [exact] : this.orderModelsForPicker(models, query);

    if (matches.length === 0) {
      await send(
        `<blockquote><b>Модель не найдена:</b> <code>${escapeHtml(query)}</code>\nПопробуйте другой запрос или откройте список <code>/model</code>.</blockquote>`,
      );
      return;
    }

    if (matches.length > 1) {
      await this.renderModelPicker({
        chatId,
        threadId,
        query,
        page: 0,
        editMessage,
        replyToMessageId: message.message_id,
      });
      return;
    }

    const model = matches[0];
    await this.applyModelSelection(chatId, threadId, model);
    await send(
      `<blockquote><b>Модель успешно установлена:</b>\n<code>${escapeHtml(model.selector)}</code></blockquote>`,
      { inline_keyboard: [] },
    );
  }

  private async handleApprovalMode(
    message: TelegramMessage,
    args: string,
    editMessage?: TelegramMessage,
  ): Promise<void> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      message.from?.id || 0,
      message.from?.username,
      threadId,
    );
    const send = async (text: string, markup?: TelegramInlineKeyboardMarkup): Promise<void> => {
      if (editMessage) {
        const edited = await this.editPickerMessage(chatId, editMessage, text, markup);
        if (edited) return;
      }
      await this.sendPickerMessage(chatId, threadId, text, markup, message.message_id);
    };

    const mode = args.trim().toLowerCase();
    if (mode === "yolo" || mode === "write" || mode === "always-ask") {
      this.agentBridge.setApprovalMode(chatId, mode, threadId);
      await send(
        `<blockquote><b>Режим инструментов:</b>\n${escapeHtml(APPROVAL_MODE_LABELS[mode])}</blockquote>`,
        { inline_keyboard: [] },
      );
      return;
    }

    const text = [
      `<blockquote><b>Режим инструментов:</b>\n${escapeHtml(APPROVAL_MODE_LABELS[session.approvalMode])}</blockquote>`,
      "",
      "<i>Telegram UI не подтверждает отдельные tool calls: всё выше разрешённого tier будет заблокировано.</i>",
    ].join("\n");

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [
          {
            text: `${session.approvalMode === "yolo" ? "✓ " : ""}${APPROVAL_MODE_LABELS.yolo}`,
            callback_data: "set_mode:yolo",
          },
        ],
        [
          {
            text: `${session.approvalMode === "write" ? "✓ " : ""}${APPROVAL_MODE_LABELS.write}`,
            callback_data: "set_mode:write",
          },
        ],
        [
          {
            text: `${session.approvalMode === "always-ask" ? "✓ " : ""}${APPROVAL_MODE_LABELS["always-ask"]}`,
            callback_data: "set_mode:always-ask",
          },
        ],
        [{ text: "← Настройки", callback_data: "settings" }],
      ],
    };

    await send(text, keyboard);
  }

  private async handleThinking(
    message: TelegramMessage,
    args: string,
    editMessage?: TelegramMessage,
  ): Promise<void> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      message.from?.id || 0,
      message.from?.username,
      threadId,
    );
    const send = async (text: string, markup?: TelegramInlineKeyboardMarkup): Promise<void> => {
      if (editMessage) {
        const edited = await this.editPickerMessage(chatId, editMessage, text, markup);
        if (edited) return;
      }
      await this.sendPickerMessage(chatId, threadId, text, markup, message.message_id);
    };
    let model: OmpModelInfo | undefined;
    try {
      const models = await this.agentBridge.listModels();
      model = models.find((item) => item.selector === session.model);
    } catch {
      // A concise user-facing error is sent below.
    }
    if (!model) {
      await send(
        "<blockquote><b>Нельзя определить effort.</b> Текущая модель отсутствует в профиле OMP; сначала выберите её через <code>/model</code>.</blockquote>",
      );
      return;
    }

    const supported = this.getThinkingOptions(model);
    const level = args.trim().toLowerCase();
    if (level) {
      if (!supported.includes(level)) {
        await send(
          `<blockquote><b>Effort <code>${escapeHtml(level)}</code> не поддерживается моделью ${escapeHtml(model.name)}.</b>\nДоступно: <code>${supported.join(", ")}</code></blockquote>`,
        );
        return;
      }
      this.agentBridge.setThinkingLevel(chatId, level, threadId);
      await send(
        `<blockquote><b>Уровень размышлений:</b> <code>${escapeHtml(level)}</code></blockquote>`,
        { inline_keyboard: [] },
      );
      return;
    }

    const text = [
      `<blockquote><b>Модель:</b> <code>${escapeHtml(model.selector)}</code>\n<b>Размышления:</b> <code>${escapeHtml(session.thinkingLevel)}</code></blockquote>`,
      "",
      "<i>Выберите поддерживаемый уровень effort:</i>",
    ].join("\n");

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: supported.reduce<TelegramInlineKeyboardMarkup["inline_keyboard"]>(
        (rows, option, index) => {
          const button = {
            text: `${session.thinkingLevel === option ? "✓ " : ""}${option.toUpperCase()}`,
            callback_data: `thinking:${option}`,
          };
          if (index % 2 === 0) rows.push([button]);
          else rows[rows.length - 1].push(button);
          return rows;
        },
        [],
      ),
    };
    keyboard.inline_keyboard.push([{ text: "← Настройки", callback_data: "settings" }]);
    await send(text, keyboard);
  }

  private async handleStatus(message: TelegramMessage, editMessage?: TelegramMessage): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      message.chat.id,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );

    const ageSec = Math.floor((Date.now() - session.createdAt) / 1000);
    const mins = Math.floor(ageSec / 60);
    const secs = ageSec % 60;

    const status = [
      "<b>📊 Статус диалога</b>",
      `<blockquote expandable>• Модель: <code>${escapeHtml(session.model || "OMP Default")}</code>\n` +
        `• Режим: ${escapeHtml(APPROVAL_MODE_LABELS[session.approvalMode])}\n` +
        `• Размышления: <code>${escapeHtml(session.thinkingLevel)}</code>\n` +
        `• Состояние: ${session.isRunning ? "🟢 Выполняется" : "⚪ Ожидание"}\n` +
        `• Очередь: <code>${session.queuedPrompts?.length ?? 0}</code>\n` +
        `• Прогресс: ${escapeHtml(PROGRESS_MODE_LABELS[session.progressMode] || "Подробно (full)")}\n` +
        `• Токены: <code>${session.totalTokens.toLocaleString()}</code>\n` +
        `• Затраты: <code>$${session.totalCost.toFixed(4)}</code>\n` +
        `• Возраст диалога: <code>${mins}м ${secs}с</code>\n` +
        `• Проект: <code>${escapeHtml(session.projectCwd || "рабочая папка чата")}</code>\n` +
        `• Рабочая папка: <code>${escapeHtml(session.workspaceDir)}</code></blockquote>`,
    ].join("\n");

    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [
      [
        { text: "🔄 Обновить", callback_data: "cmd_status" },
        { text: "⚙️ Настройки", callback_data: "cmd_settings" },
      ],
    ];
    if (session.isRunning) {
      rows.push([{ text: "⏹ Остановить", callback_data: "cmd_cancel", style: "danger" }]);
    }

    if (editMessage) {
      const edited = await this.editPickerMessage(
        message.chat.id,
        editMessage,
        status,
        { inline_keyboard: rows },
        session.quietUpdates,
      );
      if (edited) return;
    }
    await this.sendPickerMessage(
      message.chat.id,
      message.message_thread_id,
      status,
      { inline_keyboard: rows },
      message.message_id,
      session.quietUpdates ?? false,
    );
  }

  private async handleTools(message: TelegramMessage, editMessage?: TelegramMessage): Promise<void> {
    let availableTools: Array<{ name: string; description: string }>;
    try {
      availableTools = await this.agentBridge.listTools();
    } catch {
      availableTools = [];
    }
    const toolLines = availableTools.length > 0
      ? availableTools.map((tool) => `• <code>${escapeHtml(tool.name)}</code> — ${escapeHtml(tool.description)}`).join("\n")
      : "Не удалось получить список инструментов. Проверьте журнал сервера.";
    const tools = [
      "<b>✏️ Инструменты OMP</b>",
      "",
      `<blockquote expandable>${toolLines}</blockquote>`,
    ].join("\n");

    if (editMessage) {
      const edited = await this.editPickerMessage(message.chat.id, editMessage, tools, {
        inline_keyboard: [],
      });
      if (edited) return;
    }
    await this.sendPickerMessage(
      message.chat.id,
      message.message_thread_id,
      tools,
      { inline_keyboard: [] },
      message.message_id,
    );
  }

  private async handleSettings(message: TelegramMessage): Promise<void> {
    await this.renderSettings({
      chatId: message.chat.id,
      threadId: message.message_thread_id,
      page: "home",
      replyToMessageId: message.message_id,
    });
  }

  private async renderSettings(params: {
    chatId: number;
    threadId?: number;
    page: "home" | "agent" | "display" | "notify";
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
  }): Promise<void> {
    const { chatId, threadId, page } = params;
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      this.config.botOwnerId,
      undefined,
      threadId,
    );
    let text = "";
    let rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [];

    if (page === "home") {
      text = [
        "<b>⚙️ Настройки диалога</b>",
        "<i>Настройки действуют для текущего диалога и сбрасываются при перезапуске бота.</i>",
        "",
        `<blockquote>Агент: <code>${escapeHtml(session.model || "OMP Default")}</code> · ${escapeHtml(APPROVAL_MODE_LABELS[session.approvalMode])}\n` +
          `Размышления: <code>${escapeHtml(session.thinkingLevel)}</code>\n` +
          `Отображение: ${escapeHtml(PROGRESS_MODE_LABELS[session.progressMode] || PROGRESS_MODE_LABELS.full)}\n` +
          `Уведомления: статус-реакции ${session.statusReactions ? "вкл" : "выкл"}, тихие обновления ${session.quietUpdates ? "вкл" : "выкл"}</blockquote>`,
      ].join("\n");
      rows = [
        [
          { text: "🤖 Агент", callback_data: "settings:agent" },
          { text: "🖥 Отображение", callback_data: "settings:display" },
        ],
        [
          { text: "🔔 Уведомления", callback_data: "settings:notify" },
          { text: "Закрыть", callback_data: "pg:close" },
        ],
      ];
    } else if (page === "agent") {
      text = [
        "<b>⚙️ Настройки → Агент</b>",
        "",
        `<blockquote>Модель: <code>${escapeHtml(session.model || "OMP Default")}</code>\n` +
          `Режим: ${escapeHtml(APPROVAL_MODE_LABELS[session.approvalMode])}\n` +
          `Размышления: <code>${escapeHtml(session.thinkingLevel)}</code></blockquote>`,
      ].join("\n");
      rows = [
        [{ text: "🎯 Модель", callback_data: "settings:model" }],
        [
          { text: "🧠 Размышления", callback_data: "settings:thinking" },
          { text: "🛡 Режим", callback_data: "settings:mode" },
        ],
        [{ text: "← Назад", callback_data: "settings" }],
      ];
    } else if (page === "display") {
      const current = session.progressMode || "full";
      text = [
        "<b>⚙️ Настройки → Отображение</b>",
        "",
        "<i>Подробно показывает блоки размышлений и кода. Компактно оставляет статус, инструмент и ответ. Минимум показывает только индикатор работы.</i>",
      ].join("\n");
      rows = [
        ...(["full", "compact", "minimal"] as ProgressMode[]).map((mode) => [
          {
            text: `${current === mode ? "✓ " : ""}${PROGRESS_MODE_LABELS[mode]}`,
            callback_data: `settings:progress:${mode}`,
          },
        ]),
        [{ text: "← Назад", callback_data: "settings" }],
      ];
    } else {
      text = [
        "<b>⚙️ Настройки → Уведомления</b>",
        "",
        `<blockquote>Статус-реакции: <b>${session.statusReactions ? "вкл" : "выкл"}</b>\n` +
          `Тихие обновления: <b>${session.quietUpdates ? "вкл" : "выкл"}</b></blockquote>`,
        "<i>Реакции: 👀 запрос принят, 👍 готово, 👎 ошибка, 🤔 остановлено. Модельные реакции остаются отдельными.</i>",
      ].join("\n");
      rows = [
        [
          {
            text: `${session.statusReactions ? "✓ " : ""}Статус-реакции ${session.statusReactions ? "вкл" : "выкл"}`,
            callback_data: `settings:reactions:${session.statusReactions ? "off" : "on"}`,
          },
        ],
        [
          {
            text: `${session.quietUpdates ? "✓ " : ""}Тихие обновления ${session.quietUpdates ? "вкл" : "выкл"}`,
            callback_data: `settings:quiet:${session.quietUpdates ? "off" : "on"}`,
          },
        ],
        [{ text: "← Назад", callback_data: "settings" }],
      ];
    }

    if (params.editMessage) {
      const edited = await this.editPickerMessage(
        chatId,
        params.editMessage,
        text,
        { inline_keyboard: rows },
        session.quietUpdates,
      );
      if (edited) return;
    }
    await this.sendPickerMessage(
      chatId,
      threadId,
      text,
      { inline_keyboard: rows },
      params.replyToMessageId,
      session.quietUpdates,
    );
  }

  private async handleSettingsCallback(
    query: TelegramCallbackQuery,
    data: string,
    chatId: number,
    threadId: number | undefined,
    message: TelegramMessage,
  ): Promise<void> {
    const ownerMessage: TelegramMessage = { ...message, from: query.from };
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      this.config.botOwnerId,
      undefined,
      threadId,
    );
    const action = data.slice("settings:".length);
    const page = action as "home" | "agent" | "display" | "notify";
    if (action === "agent" || action === "model" || action === "thinking" || action === "mode") {
      await this.client.answerCallbackQuery(query.id);
      if (action === "model") {
        await this.renderModelPicker({
          chatId,
          threadId,
          query: "",
          page: 0,
          editMessage: message,
        });
      } else if (action === "thinking") {
        await this.handleThinking(ownerMessage, "", message);
      } else if (action === "mode") {
        await this.handleApprovalMode(ownerMessage, "", message);
      } else {
        await this.renderSettings({ chatId, threadId, page: "agent", editMessage: message });
      }
      return;
    }
    if (action === "display" || action === "notify" || action === "home") {
      await this.client.answerCallbackQuery(query.id);
      await this.renderSettings({ chatId, threadId, page: page, editMessage: message });
      return;
    }
    if (action.startsWith("progress:")) {
      const mode = action.slice("progress:".length) as ProgressMode;
      if (!["full", "compact", "minimal"].includes(mode)) {
        await this.client.answerCallbackQuery(query.id, { text: "Недопустимый режим", show_alert: true });
        return;
      }
      await this.client.answerCallbackQuery(query.id, { text: `Прогресс: ${PROGRESS_MODE_LABELS[mode]}` });
      this.agentBridge.setProgressMode(chatId, mode, threadId);
      await this.renderSettings({ chatId, threadId, page: "display", editMessage: message });
      return;
    }
    if (action.startsWith("reactions:")) {
      const enabled = action.endsWith(":on");
      await this.client.answerCallbackQuery(query.id, {
        text: `Статус-реакции: ${enabled ? "вкл" : "выкл"}`,
      });
      this.agentBridge.setStatusReactions(chatId, enabled, threadId);
      await this.renderSettings({ chatId, threadId, page: "notify", editMessage: message });
      return;
    }
    if (action.startsWith("quiet:")) {
      const enabled = action.endsWith(":on");
      await this.client.answerCallbackQuery(query.id, {
        text: `Тихие обновления: ${enabled ? "вкл" : "выкл"}`,
      });
      this.agentBridge.setQuietUpdates(chatId, enabled, threadId);
      session.quietUpdates = enabled;
      await this.renderSettings({ chatId, threadId, page: "notify", editMessage: message });
      return;
    }
    await this.client.answerCallbackQuery(query.id);
  }

  private async handleWorkspace(message: TelegramMessage, editMessage?: TelegramMessage): Promise<void> {
    const chatId = message.chat.id;
    if (!this.isOwnerDm(chatId)) {
      await this.sendPickerMessage(
        chatId,
        message.message_thread_id,
        "<blockquote><b>Файлы проекта доступны только в личном чате с ботом.</b></blockquote>",
        undefined,
        message.message_id,
      );
      return;
    }
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );
    await this.renderWorkspaceBrowser({
      chatId,
      threadId: message.message_thread_id,
      root: session.projectCwd || session.workspaceDir,
      relative: "",
      page: 0,
      editMessage,
      replyToMessageId: message.message_id,
    });
  }

  private async renderWorkspaceBrowser(params: {
    chatId: number;
    threadId?: number;
    root: string;
    relative: string;
    page: number;
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
  }): Promise<void> {
    const { chatId, threadId, root, relative } = params;
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      this.config.botOwnerId,
      undefined,
      threadId,
    );
    let entries: DirectoryEntry[];
    try {
      entries = await listDirectory(root, relative);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      const errorText = `<blockquote><b>Не удалось открыть папку:</b>\n<code>${escapeHtml(relative || ".")}</code>\n${escapeHtml(detail)}</blockquote>`;
      if (params.editMessage) {
        if (await this.editPickerMessage(chatId, params.editMessage, errorText, { inline_keyboard: [] })) return;
      }
      await this.sendPickerMessage(chatId, threadId, errorText, undefined, params.replyToMessageId);
      return;
    }

    const totalPages = Math.max(1, Math.ceil(entries.length / WORKSPACE_PAGE_SIZE));
    const page = Math.min(
      Math.max(0, Number.isFinite(params.page) ? Math.trunc(params.page) : 0),
      totalPages - 1,
    );
    const pageItems = entries.slice(page * WORKSPACE_PAGE_SIZE, (page + 1) * WORKSPACE_PAGE_SIZE);
    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [];

    for (const entry of pageItems) {
      const key = this.registerFileCallback(root, entry.relative);
      const label = entry.kind === "dir" ? `📁 ${entry.name}` : `📄 ${entry.name}`;
      if (entry.kind === "dir") {
        rows.push([{ text: label, callback_data: `ws:dir:${key}:0` }]);
      } else if (entry.kind === "file") {
        rows.push([
          { text: label, callback_data: `ws:dl:${key}` },
          { text: "📋 Путь", copy_text: { text: path.join(root, entry.relative) } },
        ]);
      } else {
        rows.push([{ text: `📎 ${entry.name}`, callback_data: `ws:dl:${key}` }]);
      }
    }

    if (totalPages > 1) {
      const dirKey = this.registerFileCallback(root, relative);
      rows.push(
        this.buildPickerNavRow(
          page > 0 ? `ws:dir:${dirKey}:${page - 1}` : null,
          page,
          totalPages,
          page < totalPages - 1 ? `ws:dir:${dirKey}:${page + 1}` : null,
        ),
      );
    }
    if (relative) {
      const parent = path.posix.dirname(relative);
      const parentRelative = parent === "." ? "" : parent;
      rows.push([
        {
          text: "↩ Вверх",
          callback_data: `ws:dir:${this.registerFileCallback(root, parentRelative)}:0`,
        },
      ]);
    }
    rows.push([{ text: "Закрыть", callback_data: "pg:close" }]);

    const header = [
      "<b>📁 Файлы проекта</b>",
      `<code>${escapeHtml(path.join(root, relative) || root)}</code>`,
      `<i>Страница ${page + 1}/${totalPages} · владелец DM${session.quietUpdates ? " · тихо" : ""}</i>`,
    ];
    const text =
      entries.length === 0
        ? [...header, "", "<i>(папка пуста)</i>"].join("\n")
        : [
            ...header,
            "",
            "<i>Папки открываются по нажатию. Файл можно скачать; «Путь» копирует полный путь.</i>",
          ].join("\n");

    if (params.editMessage) {
      if (
        await this.editPickerMessage(
          chatId,
          params.editMessage,
          text,
          { inline_keyboard: rows },
          session.quietUpdates ?? false,
        )
      ) {
        return;
      }
    }
    await this.sendPickerMessage(
      chatId,
      threadId,
      text,
      { inline_keyboard: rows },
      params.replyToMessageId,
      session.quietUpdates ?? false,
    );
  }

  private async handleFileCallback(
    query: TelegramCallbackQuery,
    data: string,
    chatId: number,
    threadId: number | undefined,
    message: TelegramMessage,
  ): Promise<void> {
    if (!this.isOwnerDm(chatId)) {
      await this.client.answerCallbackQuery(query.id, {
        text: "Файлы проекта доступны только в личном чате с ботом.",
        show_alert: true,
      });
      return;
    }
    const [, action, key, pageRaw] = data.split(":");
    const entry = this.fileCallbacks.get(key ?? "");
    if (!entry) {
      await this.client.answerCallbackQuery(query.id, {
        text: "Список файлов устарел. Откройте /workspace ещё раз.",
        show_alert: true,
      });
      return;
    }
    if (action === "dir") {
      await this.client.answerCallbackQuery(query.id);
      await this.renderWorkspaceBrowser({
        chatId,
        threadId,
        root: entry.root,
        relative: entry.relative,
        page: Number(pageRaw) || 0,
        editMessage: message,
      });
      return;
    }
    if (action === "dl") {
      await this.client.answerCallbackQuery(query.id, { text: "Отправляю файл…" });
      const session = await this.agentBridge.getOrCreateSession(
        chatId,
        this.config.botOwnerId,
        undefined,
        threadId,
      );
      const root = session.projectCwd || session.workspaceDir;
      if (path.resolve(root) !== path.resolve(entry.root)) {
        await this.sendPickerMessage(
          chatId,
          threadId,
          "<blockquote><b>Файл относится к другой папке проекта.</b> Откройте <code>/workspace</code> ещё раз.</blockquote>",
          undefined,
          message.message_id,
        );
        return;
      }
      try {
        const file = await getDeliverableFile(
          entry.root,
          entry.relative,
          Math.min(this.config.maxAttachmentBytes, MAX_OUTBOUND_FILE_BYTES),
        );
        await this.client.sendLocalDocument(chatId, file.path, file.name, "📁 Файл проекта", {
          message_thread_id: threadId,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        });
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        await this.sendPickerMessage(
          chatId,
          threadId,
          `<blockquote><b>Не удалось отправить файл:</b>\n${escapeHtml(detail)}</blockquote>`,
          undefined,
          message.message_id,
        );
      }
      return;
    }
    await this.client.answerCallbackQuery(query.id);
  }

  private async handleExport(message: TelegramMessage): Promise<void> {
    const chatId = message.chat.id;
    if (!this.isOwnerDm(chatId)) {
      await this.sendPickerMessage(
        chatId,
        message.message_thread_id,
        "<blockquote><b>Экспорт сессии доступен только в личном чате с ботом.</b></blockquote>",
        undefined,
        message.message_id,
      );
      return;
    }
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );
    try {
      const names = await fs.readdir(session.sessionDir);
      const candidates = names.filter((name) => name.endsWith(".jsonl"));
      let latest: { name: string; mtime: number } | undefined;
      for (const name of candidates) {
        const stat = await fs.stat(path.join(session.sessionDir, name));
        if (!latest || stat.mtimeMs > latest.mtime) latest = { name, mtime: stat.mtimeMs };
      }
      if (!latest) {
        await this.sendPickerMessage(
          chatId,
          message.message_thread_id,
          "<blockquote><b>В текущем диалоге ещё нет файла сессии для экспорта.</b></blockquote>",
          undefined,
          message.message_id,
        );
        return;
      }
      const file = await getDeliverableFile(
        session.sessionDir,
        latest.name,
        Math.min(this.config.maxAttachmentBytes, MAX_OUTBOUND_FILE_BYTES),
      );
      await this.client.sendLocalDocument(chatId, file.path, file.name, "📤 Экспорт сессии OMP", {
        message_thread_id: message.message_thread_id,
        reply_to_message_id: message.message_id,
        parse_mode: "HTML",
      });
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      await this.sendPickerMessage(
        chatId,
        message.message_thread_id,
        `<blockquote><b>Не удалось экспортировать сессию:</b>\n${escapeHtml(detail)}</blockquote>`,
        undefined,
        message.message_id,
      );
    }
  }

  /** Sessions of the current project: all local omp sessions + archived bot dialogs. */
  private async collectResumeEntries(
    session: { projectCwd?: string; sessionDir: string; workspaceDir: string },
    chatId: number,
    threadId: number | undefined,
  ): Promise<{
    projectCwd: string;
    entries: Array<{ kind: "import" | "resume"; value: string; summary: SessionSummary }>;
  }> {
    const projectCwd =
      session.projectCwd ||
      (await readLatestSessionCwd(session.sessionDir)) ||
      session.workspaceDir;
    const [local, archived] = await Promise.all([
      this.agentBridge.listProjectSessions(projectCwd, 100),
      this.agentBridge.listArchivedSessions(chatId, threadId),
    ]);

    const entries: Array<{ kind: "import" | "resume"; value: string; summary: SessionSummary }> =
      local.map((summary) => ({ kind: "import" as const, value: summary.path, summary }));
    const resolvedProject = path.resolve(projectCwd);
    for (const entry of archived) {
      const cwd = path.resolve(entry.summary.cwd || session.workspaceDir);
      if (cwd !== resolvedProject) continue;
      entries.push({ kind: "resume" as const, value: entry.archiveId, summary: entry.summary });
    }
    entries.sort((a, b) => b.summary.modified.getTime() - a.summary.modified.getTime());
    return { projectCwd, entries };
  }

  /** Paged picker: /resume lists sessions of the current project; /import lists all local sessions. */
  private async renderSessionPicker(params: {
    kind: "import" | "resume";
    chatId: number;
    threadId?: number;
    page: number;
    editMessage?: TelegramMessage;
    replyToMessageId?: number;
    query?: string;
    queryKey?: string;
  }): Promise<void> {
    const { chatId, threadId, kind } = params;
    const session = await this.agentBridge.getOrCreateSession(
      chatId,
      this.config.botOwnerId,
      undefined,
      threadId,
    );

    let projectCwd = session.projectCwd || session.workspaceDir;
    let entries: Array<{ kind: "import" | "resume"; value: string; summary: SessionSummary }>;

    if (kind === "import") {
      const local = await this.agentBridge.listLocalSessions(100);
      entries = local.map((summary) => ({ kind: "import" as const, value: summary.path, summary }));
    } else {
      const collected = await this.collectResumeEntries(session, chatId, threadId);
      projectCwd = collected.projectCwd;
      entries = collected.entries;
    }

    const query =
      kind === "resume"
        ? (params.query ?? (params.queryKey ? this.sessionQueryCallbacks.get(params.queryKey) : undefined) ?? "").trim()
        : "";
    if (query) {
      const needle = query.toLowerCase();
      entries = entries.filter((entry) =>
        [entry.summary.title, entry.summary.id, entry.summary.path, entry.value].some(
          (value) => typeof value === "string" && value.toLowerCase().includes(needle),
        ),
      );
    }

    const send = async (text: string, markup?: TelegramInlineKeyboardMarkup): Promise<void> => {
      if (params.editMessage) {
        const edited = await this.editPickerMessage(chatId, params.editMessage, text, markup);
        if (edited) return;
      }
      await this.sendPickerMessage(chatId, threadId, text, markup, params.replyToMessageId);
    };

    const total = entries.length;
    const totalPages = Math.max(1, Math.ceil(total / SESSION_PICKER_PAGE_SIZE));
    const page = Math.min(
      Math.max(0, Number.isFinite(params.page) ? Math.trunc(params.page) : 0),
      totalPages - 1,
    );
    const pageItems = entries.slice(
      page * SESSION_PICKER_PAGE_SIZE,
      (page + 1) * SESSION_PICKER_PAGE_SIZE,
    );

    if (total === 0) {
      await send(
        kind === "resume"
          ? query
            ? `<blockquote><b>🕘 Сессии проекта</b>\nПоиск: <code>${escapeHtml(query)}</code>\n<code>${escapeHtml(projectCwd)}</code></blockquote>\n\n<i>Сессии не найдены. Откройте <code>/resume</code> для полного списка.</i>`
            : `<blockquote><b>🕘 Сессии проекта</b>\n<code>${escapeHtml(projectCwd)}</code></blockquote>\n\n<i>В этом проекте ещё нет сессий omp. Выберите другой проект: <code>/new</code></i>`
          : "<blockquote><b>📥 Локальные сессии OMP</b></blockquote>\n\n<i>Локальных сессий omp не найдено.</i>",
      );
      return;
    }

    const rows: TelegramInlineKeyboardMarkup["inline_keyboard"] = [
      this.buildNumberRow(
        pageItems.map(
          (entry) => `sess:${entry.kind}:${this.registerSessionCallback(entry.kind, entry.value)}`,
        ),
      ),
    ];

    if (totalPages > 1) {
      const queryKey = query ? this.registerSessionQuery(query) : undefined;
      const suffix = queryKey ? `:${queryKey}` : "";
      rows.push(
        this.buildPickerNavRow(
          page > 0 ? `pg:${kind}:${page - 1}${suffix}` : null,
          page,
          totalPages,
          page < totalPages - 1 ? `pg:${kind}:${page + 1}${suffix}` : null,
        ),
      );
    }
    rows.push([{ text: "Закрыть", callback_data: "pg:close" }]);

    const pageLabel = `Страница ${page + 1}/${totalPages}`;
    const header =
      kind === "resume"
        ? `<b>🕘 Сессии проекта</b>\n<code>${escapeHtml(projectCwd)}</code>\n<i>${query ? `Поиск: <code>${escapeHtml(query)}</code> · Найдено: ${total}` : `Всего: ${total}`} · ${pageLabel}</i>`
        : `<b>📥 Локальные сессии OMP</b>\n<i>Всего: ${total} · ${pageLabel}</i>`;
    const lines = pageItems.map((entry, index) =>
      this.formatSessionLine(index, entry.summary, entry.kind === "resume" ? "🗄" : "📄", kind === "import"),
    );
    const hint =
      kind === "resume"
        ? "Нажмите номер: 📄 — продолжить сессию omp (через <code>--fork</code>, оригинал не меняется), 🗄 — вернуть прошлый диалог бота."
        : "Нажмите номер, чтобы продолжить локальную сессию omp (через <code>--fork</code>).";

    const text = [header, "", ...lines, "", `<i>${hint}</i>`].join("\n");
    await send(text, { inline_keyboard: rows });
  }

  private async handleImport(
    message: TelegramMessage,
    args: string,
    editMessage?: TelegramMessage,
  ): Promise<void> {
    const query = args.trim();
    if (query) {
      const match = await this.agentBridge.findLocalSession(query);
      if (!match) {
        await this.sendPickerMessage(
          message.chat.id,
          message.message_thread_id,
          `<blockquote><b>Локальная сессия не найдена:</b> <code>${escapeHtml(query)}</code>\nОткройте список командой <code>/import</code>.</blockquote>`,
          undefined,
          message.message_id,
        );
        return;
      }
      await this.performImport(message, match.path, this.ephemeralFor(message.chat.id));
      return;
    }

    await this.renderSessionPicker({
      kind: "import",
      chatId: message.chat.id,
      threadId: message.message_thread_id,
      page: 0,
      editMessage,
      replyToMessageId: message.message_id,
    });
  }

  private async handleResume(
    message: TelegramMessage,
    args: string,
    editMessage?: TelegramMessage,
  ): Promise<void> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    const query = args.trim();

    if (query) {
      const session = await this.agentBridge.getOrCreateSession(
        chatId,
        message.from?.id || this.config.botOwnerId,
        message.from?.username,
        threadId,
      );
      const { entries } = await this.collectResumeEntries(session, chatId, threadId);
      const byIndex = Number(query);
      const direct =
        Number.isSafeInteger(byIndex) && byIndex >= 1 && byIndex <= entries.length
          ? entries[byIndex - 1]
          : entries.find(
              (entry) =>
                entry.value === query ||
                entry.value.startsWith(query) ||
                entry.summary.id.startsWith(query),
            );
      const needle = query.toLowerCase();
      const searched = direct
        ? []
        : entries.filter((entry) =>
            [entry.summary.title, entry.summary.id, entry.summary.path, entry.value].some(
              (value) => typeof value === "string" && value.toLowerCase().includes(needle),
            ),
          );
      const match = direct ?? (searched.length === 1 ? searched[0] : undefined);
      if (!match) {
        if (searched.length > 1) {
          await this.renderSessionPicker({
            kind: "resume",
            chatId,
            threadId,
            page: 0,
            query,
            editMessage,
            replyToMessageId: message.message_id,
          });
          return;
        }
        await this.sendPickerMessage(
          chatId,
          threadId,
          `<blockquote><b>Сессия не найдена:</b> <code>${escapeHtml(query)}</code>\nОткройте список командой <code>/resume</code>.</blockquote>`,
          undefined,
          message.message_id,
        );
        return;
      }
      const ephemeral = this.ephemeralFor(chatId);
      if (match.kind === "resume") {
        await this.performResume(message, match.value, ephemeral);
      } else {
        await this.performImport(message, match.value, ephemeral);
      }
      return;
    }

    await this.renderSessionPicker({
      kind: "resume",
      chatId,
      threadId,
      page: 0,
      editMessage,
      replyToMessageId: message.message_id,
    });
  }

  private async performImport(
    message: TelegramMessage,
    localPath: string,
    ephemeral?: EphemeralMessageParameters,
  ): Promise<boolean> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    try {
      const summary = await this.agentBridge.importLocalSession(
        chatId,
        message.from?.id || 0,
        message.from?.username,
        threadId,
        localPath,
      );
      await this.client.sendMessage(
        chatId,
        buildSessionRecap(summary, "📥 Локальная сессия выбрана"),
        {
          message_thread_id: threadId,
          parse_mode: "HTML",
          ...(ephemeral
            ? { ephemeral_message_parameters: ephemeral }
            : { reply_to_message_id: message.message_id }),
        },
      );
      return true;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      try {
        await this.client.sendMessage(
          chatId,
          `<blockquote><b>Не удалось импортировать сессию:</b>\n${escapeHtml(detail)}</blockquote>`,
          {
            message_thread_id: threadId,
            parse_mode: "HTML",
            ...(ephemeral
              ? { ephemeral_message_parameters: ephemeral }
              : { reply_to_message_id: message.message_id }),
          },
        );
      } catch {
        // Never fall back to a public group message when ephemeral delivery fails.
      }
      return false;
    }
  }

  private async performResume(
    message: TelegramMessage,
    archiveId: string,
    ephemeral?: EphemeralMessageParameters,
  ): Promise<boolean> {
    const chatId = message.chat.id;
    const threadId = message.message_thread_id;
    try {
      const summary = await this.agentBridge.resumeArchivedSession(
        chatId,
        message.from?.id || 0,
        message.from?.username,
        threadId,
        archiveId,
      );
      await this.client.sendMessage(
        chatId,
        buildSessionRecap(summary, "🕘 Прошлый диалог восстановлен"),
        {
          message_thread_id: threadId,
          parse_mode: "HTML",
          ...(ephemeral
            ? { ephemeral_message_parameters: ephemeral }
            : { reply_to_message_id: message.message_id }),
        },
      );
      return true;
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      try {
        await this.client.sendMessage(
          chatId,
          `<blockquote><b>Не удалось восстановить диалог:</b>\n${escapeHtml(detail)}</blockquote>`,
          {
            message_thread_id: threadId,
            parse_mode: "HTML",
            ...(ephemeral
              ? { ephemeral_message_parameters: ephemeral }
              : { reply_to_message_id: message.message_id }),
          },
        );
      } catch {
        // Never fall back to a public group message when ephemeral delivery fails.
      }
      return false;
    }
  }

  private async handleCancel(message: TelegramMessage): Promise<void> {
    const result = this.agentBridge.cancelActiveAndQueue(message.chat.id, message.message_thread_id);
    if (result.active || result.cleared > 0) {
      const lines = [
        "<blockquote><b>⏹ Остановка</b>",
        result.active ? "Активный процесс агента прерван." : "Активного процесса уже нет.",
        result.cleared > 0 ? `Из очереди удалено: ${result.cleared}.` : "Очередь пуста.",
        "</blockquote>",
      ].join("\n");
      await this.client.sendMessage(message.chat.id, lines, {
        message_thread_id: message.message_thread_id,
        reply_to_message_id: message.message_id,
        parse_mode: "HTML",
      });
    } else {
      await this.client.sendMessage(
        message.chat.id,
        "<blockquote>В данный момент нет активных задач и очереди.</blockquote>",
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
    }
  }
}
