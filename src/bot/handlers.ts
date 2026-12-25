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
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramReplyKeyboardMarkup,
} from "../core/types";
import type { AgentBridge } from "../services/agent-bridge";
import { AttachmentLimitError, extractMessageContext } from "../services/attachments";
import { escapeHtml } from "../services/formatter";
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
  private readonly projectCallbacks = new Map<string, { cwd: string; label: string }>();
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

  /** Edit a picker message in place; ephemeral messages use editEphemeralMessageText. */
  private async editPickerMessage(
    chatId: number,
    message: TelegramMessage,
    text: string,
    markup?: TelegramInlineKeyboardMarkup,
  ): Promise<boolean> {
    const replyMarkup = markup ?? { inline_keyboard: [] };
    if (!this.isOwnerDm(chatId) && message.ephemeral_message_id) {
      try {
        await this.client.editEphemeralMessageText(
          chatId,
          this.config.botOwnerId,
          message.ephemeral_message_id,
          text,
          { parse_mode: "HTML", reply_markup: replyMarkup },
        );
        return true;
      } catch {
        // Fall through to a regular edit / fresh message.
      }
    }
    try {
      await this.client.editMessageText(chatId, message.message_id, text, {
        parse_mode: "HTML",
        reply_markup: replyMarkup,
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
  ): Promise<void> {
    const base = {
      message_thread_id: threadId,
      parse_mode: "HTML" as const,
      ...(markup ? { reply_markup: markup } : {}),
    };
    if (!this.isOwnerDm(chatId)) {
      try {
        // Ephemeral messages are not replies; omit reply_to_message_id here.
        await this.client.sendMessage(chatId, text, {
          ...base,
          ephemeral_message_parameters: { receiver_user_id: this.config.botOwnerId },
        });
        return;
      } catch {
        // Fall back to a regular message if ephemeral delivery is rejected.
      }
    }
    await this.client.sendMessage(chatId, text, {
      ...base,
      ...(replyToMessageId !== undefined ? { reply_to_message_id: replyToMessageId } : {}),
    });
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

        case "/mode":
        case "/approval":
          await this.handleApprovalMode(message, args);
          return;

        case "/thinking":
        case "/effort":
          await this.handleThinking(message, args);
          return;

        case "/status":
        case "/stats":
          await this.handleStatus(message);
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

    if (data === "menu_models") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleModel(ownerMessage, "");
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
      let models: OmpModelInfo[];
      try {
        models = await this.agentBridge.listModels();
      } catch {
        await this.client.answerCallbackQuery(query.id, {
          text: "Не удалось обновить модели OMP.",
          show_alert: true,
        });
        return;
      }
      const model = models.find((item) => item.selector === selector);
      if (!model) {
        await this.client.answerCallbackQuery(query.id, {
          text: "Модель больше недоступна в профиле OMP.",
          show_alert: true,
        });
        return;
      }
      await this.applyModelSelection(chatId, threadId, model);
      await this.client.answerCallbackQuery(query.id, { text: `✅ Модель: ${model.name}` });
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
      await this.handleApprovalMode(ownerMessage, "");
      return;
    }

    if (data.startsWith("set_mode:")) {
      const mode = data.slice("set_mode:".length) as "yolo" | "write" | "always-ask";
      if (!["yolo", "write", "always-ask"].includes(mode)) {
        await this.client.answerCallbackQuery(query.id, { text: "Недопустимый режим", show_alert: true });
        return;
      }
      await this.agentBridge.getOrCreateSession(chatId, user.id, user.username, threadId);
      this.agentBridge.setApprovalMode(chatId, mode, threadId);
      await this.client.answerCallbackQuery(query.id, { text: `🛡 Режим: ${mode}` });
      await this.client.sendMessage(
        chatId,
        `<blockquote><tg-emoji emoji-id="6136408896090150077">💎</tg-emoji> <b>Режим подтверждения обновлен:</b>\n<code>${mode}</code></blockquote>`,
        { message_thread_id: threadId, parse_mode: "HTML" },
      );
      return;
    }

    if (data === "menu_thinking") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleThinking(ownerMessage, "");
      return;
    }

    if (data.startsWith("thinking:")) {
      await this.client.answerCallbackQuery(query.id);
      await this.handleThinking(ownerMessage, data.slice("thinking:".length));
      return;
    }

    if (data === "cmd_status") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleStatus(ownerMessage);
      return;
    }

    if (data === "cmd_tools") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleTools(ownerMessage);
      return;
    }

    if (data === "cmd_workspace") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleWorkspace(ownerMessage);
      return;
    }

    if (data === "cmd_help") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleHelp(ownerMessage);
      return;
    }

    if (data === "cmd_cancel") {
      await this.handleCancel(ownerMessage);
      await this.client.answerCallbackQuery(query.id, { text: "🛑 Команда обработана" });
      return;
    }

    if (data === "cmd_keyboard") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleKeyboard(ownerMessage, true);
      return;
    }

    if (data === "cmd_import") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleImport(ownerMessage, "");
      return;
    }

    if (data === "cmd_resume") {
      await this.client.answerCallbackQuery(query.id);
      await this.handleResume(ownerMessage, "");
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
      const [, kind, value] = data.split(":");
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
      await this.topicManager.removeTopic(targetChatId, targetTopicId);
      await this.client.answerCallbackQuery(query.id, { text: "🗑 Топик отключен!" });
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
      '<b><tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> Oh My Pi (omp) AI Agent Bridge</b>',
      "",
      '<blockquote expandable><tg-emoji emoji-id="6136387648886935976">👑</tg-emoji> <b>Автономный AI Ассистент с полным доступом к инструментам:</b>\n' +
        `• <tg-emoji emoji-id="6136441086870033177">🌟</tg-emoji> <b>Модель:</b> <code>${escapeHtml(session.model || "OMP Default")}</code>\n` +
        `• <tg-emoji emoji-id="6136408896090150077">💎</tg-emoji> <b>Режим:</b> <code>${session.approvalMode}</code>\n` +
        `• <tg-emoji emoji-id="6138837841829957663">⚡️</tg-emoji> <b>Thinking:</b> <code>${escapeHtml(session.thinkingLevel)}</code>\n` +
        `• <tg-emoji emoji-id="5348222744473398688">📁</tg-emoji> <b>Воркспейс:</b> <code>${escapeHtml(session.workspaceDir)}</code></blockquote>`,
      "",
      '<tg-emoji emoji-id="5348202175875016422">📖</tg-emoji> <i>Отправьте любую задачу кодом, прикрепите файлы/фото/голосовые или выберите действие ниже:</i>',
    ].join("\n");

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [
          { text: "🧹 Сбросить контекст", callback_data: "cmd_new" },
          { text: "🎯 Сменить модель", callback_data: "menu_models" },
        ],
        [
          { text: "📥 Импорт локальной сессии", callback_data: "cmd_import" },
          { text: "🕘 Прошлые диалоги", callback_data: "cmd_resume" },
        ],
        [
          { text: "🛡 Режим работы", callback_data: "menu_modes" },
          { text: "🧠 Размышления", callback_data: "menu_thinking" },
        ],
        [
          { text: "🛠 Инструменты", callback_data: "cmd_tools" },
          { text: "📁 Топики групп", callback_data: "topic_list" },
        ],
        [
          { text: "📊 Статус сессии", callback_data: "cmd_status" },
          { text: "📁 Воркспейс", callback_data: "cmd_workspace" },
        ],
        [
          { text: "📌 Закрепить кнопки", callback_data: "cmd_keyboard", style: "primary" },
          { text: "📖 Справка", callback_data: "cmd_help" },
        ],
      ],
    };

    await this.client.sendMessage(message.chat.id, welcome, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      reply_markup: keyboard,
      parse_mode: "HTML",
    });
  }

  private async handleHelp(message: TelegramMessage): Promise<void> {
    const help = [
      '<b><tg-emoji emoji-id="5348202175875016422">📖</tg-emoji> Команды и руководство OMP Telegram Bot</b>',
      "",
      '<blockquote expandable><tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> <b>Управление сессией:</b>\n' +
        "• <code>/new</code>, <code>/clear</code> — Новый диалог: выбор проекта (или Detached во временной папке); текущий уходит в архив\n" +
        "• <code>/new-project &lt;путь&gt;</code> — Создать папку проекта (если нет) и начать новый диалог в ней\n" +
        "• <code>/import [id|путь]</code> — Форк локальной сессии OMP (оригинал не меняется) и продолжение здесь\n" +
        "• <code>/resume [номер|id]</code> — Вернуться к прошлому диалогу Telegram (список с пагинацией)\n" +
        "• <code>/status</code> — Статус активного процесса, токены и аптайм\n" +
        "• <code>/cancel</code> — Немедленно прервать текущую запущенную задачу\n" +
        "• <code>/workspace</code> — Показать файлы и путь к рабочей директории\n" +
        "• <code>/keyboard</code>, <code>/hide</code> — Закрепить / скрыть быстрые кнопки внизу\n" +
        "• <code>/topic</code> — Управление подключенными топиками супергрупп</blockquote>",
      "",
      '<blockquote expandable><tg-emoji emoji-id="5348318754172331709">✏️</tg-emoji> <b>Конфигурация агента:</b>\n' +
        "• <code>/model [часть названия]</code> — Поиск и выбор модели (список с пагинацией, недавние сверху)\n" +
        "• <code>/mode [yolo|write|always-ask]</code> — Политика инструментов; в headless-режиме запросы подтверждения отклоняются\n" +
        "• <code>/thinking</code>, <code>/effort</code> — Только effort, поддерживаемые выбранной моделью\n" +
        "• <code>/tools</code> — Инструменты установленной версии OMP</blockquote>",
      "",
      '<blockquote><tg-emoji emoji-id="6136257464133228971">🦋</tg-emoji> <b>Мультимодальность:</b>\n' +
        "Отправляйте изображения, архивы, код, документы и аудио — бот сохраняет их в рабочий каталог чата и подключает к анализу.</blockquote>",
    ].join("\n");

    await this.client.sendMessage(message.chat.id, help, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      parse_mode: "HTML",
    });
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
    if (prevCallback) nav.push({ text: "◀", style: "primary", callback_data: prevCallback });
    nav.push({ text: `${page + 1}/${totalPages}`, disabled: {} });
    if (nextCallback) nav.push({ text: "▶", style: "primary", callback_data: nextCallback });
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
    rows.push([{ text: "✖️ Закрыть", style: "danger", callback_data: "pg:close" }]);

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
      const topicThreadId = await this.createPrivateTopic(chatId);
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
        [{ text: "🆕 Новый", style: "success" }, { text: "🕘 Диалоги" }],
        [{ text: "🎯 Модель", style: "primary" }, { text: "🧠 Размышления" }],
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
  private async createPrivateTopic(chatId: number): Promise<number | undefined> {
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    const name = `Диалог ${pad(now.getDate())}.${pad(now.getMonth() + 1)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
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
  ): Promise<void> {
    const userId = message.from?.id || 0;
    const username = message.from?.username;
    const session = await this.agentBridge.getOrCreateSession(chatId, userId, username, threadId);

    const streamer = new TelegramStreamConsumer({
      chatId,
      messageThreadId: threadId,
      replyToMessageId: message.message_id,
      client: this.client,
      enableStreaming: this.config.enableStreaming,
      enableReactions: this.config.enableReactions,
      enableStickers: this.config.enableStickers,
      debounceMs: this.config.streamDebounceMs,
      isPrivateChat,
      useDrafts: this.config.enableDrafts,
      useRichMessages: this.config.enableRichMessages,
      registerPagedMessage: (pages) => this.registerPagedReply(pages),
    });

    try {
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
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.client.sendMessage(
        chatId,
        `<blockquote><b>Ошибка выполнения агента:</b>\n${escapeHtml(msg)}</blockquote>`,
        {
          message_thread_id: threadId,
          reply_to_message_id: message.message_id,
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
    rows.push([{ text: "✖️ Закрыть", style: "danger", callback_data: "pg:close" }]);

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

  private async handleModel(message: TelegramMessage, args: string): Promise<void> {
    const query = args.trim();
    if (!query) {
      await this.renderModelPicker({
        chatId: message.chat.id,
        threadId: message.message_thread_id,
        query: "",
        page: 0,
        replyToMessageId: message.message_id,
      });
      return;
    }

    let models: OmpModelInfo[];
    try {
      models = await this.agentBridge.listModels();
    } catch {
      await this.client.sendMessage(
        message.chat.id,
        '<blockquote><b>Не удалось получить модели OMP.</b> Проверьте авторизацию и журнал сервера.</blockquote>',
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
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
      await this.client.sendMessage(
        message.chat.id,
        `<blockquote><b>Модель не найдена:</b> <code>${escapeHtml(query)}</code>\nПопробуйте другой запрос или откройте список <code>/model</code>.</blockquote>`,
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    if (matches.length > 1) {
      await this.renderModelPicker({
        chatId: message.chat.id,
        threadId: message.message_thread_id,
        query,
        page: 0,
        replyToMessageId: message.message_id,
      });
      return;
    }

    const model = matches[0];
    await this.applyModelSelection(message.chat.id, message.message_thread_id, model);
    await this.client.sendMessage(
      message.chat.id,
      `<blockquote><b>Модель успешно установлена:</b>\n<code>${escapeHtml(model.selector)}</code></blockquote>`,
      {
        message_thread_id: message.message_thread_id,
        reply_to_message_id: message.message_id,
        parse_mode: "HTML",
      },
    );
  }

  private async handleApprovalMode(message: TelegramMessage, args: string): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      message.chat.id,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );

    const mode = args.trim().toLowerCase();
    if (mode === "yolo" || mode === "write" || mode === "always-ask") {
      this.agentBridge.setApprovalMode(message.chat.id, mode, message.message_thread_id);
      await this.client.sendMessage(
        message.chat.id,
        `<blockquote><tg-emoji emoji-id="6136408896090150077">💎</tg-emoji> <b>Режим подтверждения инструментов:</b>\n<code>${mode}</code></blockquote>`,
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    const text = [
      `<blockquote><tg-emoji emoji-id="6136408896090150077">💎</tg-emoji> <b>Текущий режим:</b> <code>${session.approvalMode}</code></blockquote>`,
      "",
      '<tg-emoji emoji-id="5348202175875016422">📖</tg-emoji> <b>Выберите политику выполнения инструментов:</b>',
      '<i>Telegram UI не подтверждает отдельные tool calls: всё выше разрешённого tier будет заблокировано.</i>',
    ].join("\n");

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [
          { text: "⚡ YOLO (Полный авто-аппрув)", callback_data: "set_mode:yolo" },
        ],
        [
          { text: "✏️ Write (read/write; exec блок)", callback_data: "set_mode:write" },
        ],
        [
          { text: "🛡 Always Ask (только read)", callback_data: "set_mode:always-ask" },
        ],
      ],
    };

    await this.client.sendMessage(message.chat.id, text, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      reply_markup: keyboard,
      parse_mode: "HTML",
    });
  }

  private async handleThinking(message: TelegramMessage, args: string): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      message.chat.id,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );
    let model: OmpModelInfo | undefined;
    try {
      const models = await this.agentBridge.listModels();
      model = models.find((item) => item.selector === session.model);
    } catch {
      // A concise user-facing error is sent below.
    }
    if (!model) {
      await this.client.sendMessage(
        message.chat.id,
        '<blockquote><b>Нельзя определить effort.</b> Текущая модель отсутствует в профиле OMP; сначала выберите её через <code>/models</code>.</blockquote>',
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    const supported = this.getThinkingOptions(model);
    const level = args.trim().toLowerCase();
    if (level) {
      if (!supported.includes(level)) {
        await this.client.sendMessage(
          message.chat.id,
          `<blockquote><b>Effort <code>${escapeHtml(level)}</code> не поддерживается моделью ${escapeHtml(model.name)}.</b>\nДоступно: <code>${supported.join(", ")}</code></blockquote>`,
          {
            message_thread_id: message.message_thread_id,
            reply_to_message_id: message.message_id,
            parse_mode: "HTML",
          },
        );
        return;
      }
      this.agentBridge.setThinkingLevel(message.chat.id, level, message.message_thread_id);
      await this.client.sendMessage(
        message.chat.id,
        `<blockquote><tg-emoji emoji-id="6138837841829957663">⚡️</tg-emoji> <b>Thinking level установлен:</b> <code>${level}</code></blockquote>`,
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
      return;
    }

    const text = [
      `<blockquote><tg-emoji emoji-id="6138837841829957663">⚡️</tg-emoji> <b>Модель:</b> <code>${escapeHtml(model.selector)}</code>\n<b>Текущий effort:</b> <code>${escapeHtml(session.thinkingLevel)}</code></blockquote>`,
      "",
      '<tg-emoji emoji-id="5348202175875016422">📖</tg-emoji> <i>Выберите глубину цепочки рассуждений (reasoning):</i>',
    ].join("\n");

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: supported.reduce<TelegramInlineKeyboardMarkup["inline_keyboard"]>(
        (rows, option, index) => {
          const button = { text: option.toUpperCase(), callback_data: `thinking:${option}` };
          if (index % 2 === 0) rows.push([button]);
          else rows[rows.length - 1].push(button);
          return rows;
        },
        [],
      ),
    };
    await this.client.sendMessage(message.chat.id, text, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      reply_markup: keyboard,
      parse_mode: "HTML",
    });
  }

  private async handleStatus(message: TelegramMessage): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      message.chat.id,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );

    const uptimeSec = Math.floor((Date.now() - session.createdAt) / 1000);
    const mins = Math.floor(uptimeSec / 60);
    const secs = uptimeSec % 60;

    const status = [
      '<blockquote expandable><tg-emoji emoji-id="6136387648886935976">👑</tg-emoji> <b>Статус сессии OMP Agent:</b>\n' +
        `• <tg-emoji emoji-id="6136441086870033177">🌟</tg-emoji> <b>Модель:</b> <code>${escapeHtml(session.model || "OMP Default")}</code>\n` +
        `• <tg-emoji emoji-id="6136408896090150077">💎</tg-emoji> <b>Режим:</b> <code>${session.approvalMode}</code>\n` +
        `• <tg-emoji emoji-id="6138837841829957663">⚡️</tg-emoji> <b>Thinking:</b> <code>${escapeHtml(session.thinkingLevel)}</code>\n` +
        `• <tg-emoji emoji-id="6138879610386912023">✅</tg-emoji> <b>Активен:</b> <code>${session.isRunning ? "🟢 Выполняется" : "⚪ Ожидание"}</code>\n` +
        `• <tg-emoji emoji-id="5350809706354993830">💸</tg-emoji> <b>Токены:</b> <code>${session.totalTokens.toLocaleString()}</code>\n` +
        `• <tg-emoji emoji-id="5350809706354993830">💸</tg-emoji> <b>Затраты:</b> <code>$${session.totalCost.toFixed(4)}</code>\n` +
        `• <tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> <b>Аптайм:</b> <code>${mins}м ${secs}с</code>\n` +
        `• <tg-emoji emoji-id="5348222744473398688">📁</tg-emoji> <b>Проект:</b> <code>${escapeHtml(session.projectCwd || "воркспейс чата")}</code>\n` +
        `• <tg-emoji emoji-id="5348222744473398688">📁</tg-emoji> <b>Воркспейс:</b> <code>${escapeHtml(session.workspaceDir)}</code></blockquote>`,
    ].join("\n");

    const keyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [
          { text: "🔄 Обновить", callback_data: "cmd_status" },
          { text: "🛑 Прервать задачу", callback_data: "cmd_cancel" },
        ],
      ],
    };

    await this.client.sendMessage(message.chat.id, status, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      reply_markup: keyboard,
      parse_mode: "HTML",
    });
  }

  private async handleTools(message: TelegramMessage): Promise<void> {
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
      '<b><tg-emoji emoji-id="5348318754172331709">✏️</tg-emoji> Доступные инструменты OMP Agent:</b>',
      "",
      `<blockquote expandable><tg-emoji emoji-id="6138837841829957663">⚡️</tg-emoji> <b>Системные инструменты:</b>\n${toolLines}</blockquote>`,
    ].join("\n");

    await this.client.sendMessage(message.chat.id, tools, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      parse_mode: "HTML",
    });
  }

  private async handleWorkspace(message: TelegramMessage): Promise<void> {
    const session = await this.agentBridge.getOrCreateSession(
      message.chat.id,
      message.from?.id || 0,
      message.from?.username,
      message.message_thread_id,
    );

    let filesList = "(директория пуста)";
    try {
      const entries = await fs.readdir(session.workspaceDir);
      if (entries.length > 0) {
        filesList = entries.slice(0, 20).map((f) => `  • <code>${escapeHtml(f)}</code>`).join("\n");
      }
    } catch {
      // Ignored
    }

    const text = [
      `<blockquote><tg-emoji emoji-id="5348222744473398688">📁</tg-emoji> <b>Рабочая директория (Workspace):</b>\n<code>${escapeHtml(session.workspaceDir)}</code></blockquote>`,
      "",
      `<blockquote expandable><tg-emoji emoji-id="5348202175875016422">📖</tg-emoji> <b>Файлы в воркспейсе:</b>\n${filesList}</blockquote>`,
    ].join("\n");

    await this.client.sendMessage(message.chat.id, text, {
      message_thread_id: message.message_thread_id,
      reply_to_message_id: message.message_id,
      parse_mode: "HTML",
    });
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
          ? `<blockquote><b>🕘 Сессии проекта</b>\n<code>${escapeHtml(projectCwd)}</code></blockquote>\n\n<i>В этом проекте ещё нет сессий omp. Выберите другой проект: <code>/new</code></i>`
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
      rows.push(
        this.buildPickerNavRow(
          page > 0 ? `pg:${kind}:${page - 1}` : null,
          page,
          totalPages,
          page < totalPages - 1 ? `pg:${kind}:${page + 1}` : null,
        ),
      );
    }
    rows.push([{ text: "✖️ Закрыть", style: "danger", callback_data: "pg:close" }]);

    const pageLabel = `Страница ${page + 1}/${totalPages}`;
    const header =
      kind === "resume"
        ? `<b>🕘 Сессии проекта</b>\n<code>${escapeHtml(projectCwd)}</code>\n<i>Всего: ${total} · ${pageLabel}</i>`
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

  private async handleImport(message: TelegramMessage, args: string): Promise<void> {
    const query = args.trim();
    if (query) {
      const match = await this.agentBridge.findLocalSession(query);
      if (!match) {
        await this.client.sendMessage(
          message.chat.id,
          `<blockquote><b>Локальная сессия не найдена:</b> <code>${escapeHtml(query)}</code>\nОткройте список командой <code>/import</code>.</blockquote>`,
          {
            message_thread_id: message.message_thread_id,
            reply_to_message_id: message.message_id,
            parse_mode: "HTML",
          },
        );
        return;
      }
      await this.performImport(message, match.path);
      return;
    }

    await this.renderSessionPicker({
      kind: "import",
      chatId: message.chat.id,
      threadId: message.message_thread_id,
      page: 0,
      replyToMessageId: message.message_id,
    });
  }

  private async handleResume(message: TelegramMessage, args: string): Promise<void> {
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
      const match =
        Number.isSafeInteger(byIndex) && byIndex >= 1 && byIndex <= entries.length
          ? entries[byIndex - 1]
          : entries.find(
              (entry) =>
                entry.value === query ||
                entry.value.startsWith(query) ||
                entry.summary.id.startsWith(query),
            );
      if (!match) {
        await this.client.sendMessage(
          chatId,
          `<blockquote><b>Сессия не найдена:</b> <code>${escapeHtml(query)}</code>\nОткройте список командой <code>/resume</code>.</blockquote>`,
          {
            message_thread_id: threadId,
            reply_to_message_id: message.message_id,
            parse_mode: "HTML",
          },
        );
        return;
      }
      if (match.kind === "resume") {
        await this.performResume(message, match.value);
      } else {
        await this.performImport(message, match.value);
      }
      return;
    }

    await this.renderSessionPicker({
      kind: "resume",
      chatId,
      threadId,
      page: 0,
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
      return false;
    }
  }

  private async handleCancel(message: TelegramMessage): Promise<void> {
    const cancelled = this.agentBridge.cancelTask(message.chat.id, message.message_thread_id);
    if (cancelled) {
      await this.client.sendMessage(
        message.chat.id,
        '<blockquote><tg-emoji emoji-id="5350400112503845756">🔥</tg-emoji> <b>Задача остановлена:</b>\nАктивный процесс агента был немедленно прерван.</blockquote>',
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
    } else {
      await this.client.sendMessage(
        message.chat.id,
        '<blockquote><tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> В данный момент нет активных задач для отмены.</blockquote>',
        {
          message_thread_id: message.message_thread_id,
          reply_to_message_id: message.message_id,
          parse_mode: "HTML",
        },
      );
    }
  }
}
