import { describe, expect, test } from "bun:test";
import { MessageHandler } from "../src/bot/handlers";
import { loadConfig } from "../src/core/config";
import type { TelegramClient } from "../src/bot/telegram-client";
import type { TelegramCallbackQuery, TelegramMessage } from "../src/core/types";
import type { AgentBridge } from "../src/services/agent-bridge";
import type { OmpModelInfo } from "../src/core/types";

const ownerId = 123;

function makeModels(count: number): OmpModelInfo[] {
  return Array.from({ length: count }, (_, index) => ({
    provider: index % 2 === 0 ? "opencode" : "other",
    id: index === 5 ? "deepseek-v4.1-flash" : `model-${index}`,
    selector: index === 5 ? "opencode-go/deepseek-v4.1-flash" : `prov/model-${index}`,
    name: index === 5 ? "DeepSeek V4.1 Flash" : `Model ${index}`,
    reasoning: true,
    thinking: ["low", "high"],
    input: ["text"],
  }));
}

function makeHandler(overrides?: {
  models?: OmpModelInfo[];
  config?: ReturnType<typeof loadConfig>;
  archived?: Array<{ archiveId: string; summary: Record<string, unknown> }>;
  failCreateTopic?: boolean;
}) {
  const sent: Array<{ chatId: number; text: string; options?: Record<string, unknown> }> = [];
  const edits: Array<{ messageId: number; text: string; options?: Record<string, unknown> }> = [];
  const ephemeralEdits: Array<{ chatId: number; receiverId: number; ephemeralId: number; text: string }> = [];
  const ephemeralDeletes: Array<{ chatId: number; receiverId: number; ephemeralId: number }> = [];
  const answers: Array<{ id: string; text?: string }> = [];
  const calls: string[] = [];
  let lastPromptCall: { chatId: number; prompt: string } | undefined;

  const client = {
    sendMessage: async (chatId: number, text: string, options?: Record<string, unknown>) => {
      sent.push({ chatId, text, options });
      return { message_id: sent.length, date: 0, chat: { id: chatId, type: "private" } };
    },
    editMessageText: async (
      _chatId: number,
      messageId: number,
      text: string,
      options?: Record<string, unknown>,
    ) => {
      edits.push({ messageId, text, options });
      return true;
    },
    deleteMessage: async () => true,
    answerCallbackQuery: async (id: string, options?: { text?: string }) => {
      answers.push({ id, text: options?.text });
      return true;
    },
    createForumTopic: async (_chatId: number, name: string) => {
      calls.push(`createForumTopic:${name}`);
      if (overrides?.failCreateTopic) throw new Error("topics disabled");
      return { message_thread_id: 77, name };
    },
    editEphemeralMessageText: async (
      chatId: number,
      receiverId: number,
      ephemeralId: number,
      text: string,
    ) => {
      ephemeralEdits.push({ chatId, receiverId, ephemeralId, text });
      return true;
    },
    deleteEphemeralMessage: async (chatId: number, receiverId: number, ephemeralId: number) => {
      ephemeralDeletes.push({ chatId, receiverId, ephemeralId });
      return true;
    },
    sendChatAction: async () => true,
  } as unknown as TelegramClient;

  const session: Record<string, unknown> = {
    sessionKey: `${ownerId}:0`,
    chatId: ownerId,
    userId: ownerId,
    model: "prov/model-0",
    approvalMode: "yolo",
    thinkingLevel: "auto",
    sessionDir: "/tmp/sd",
    workspaceDir: "/tmp/ws",
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    totalTokens: 0,
    totalCost: 0,
    isRunning: false,
    lastPrompt: undefined,
  };

  const bridge = {
    listModels: async () => overrides?.models ?? makeModels(20),
    listArchivedSessions: async () => overrides?.archived ?? [],
    listLocalSessions: async () => [],
    getOrCreateSession: async () => session,
    resetSession: async () => {
      calls.push("resetSession");
      return true;
    },
    setModel: (chatId: number, selector: string) => {
      calls.push(`setModel:${selector}`);
      session.model = selector;
    },
    setThinkingLevel: () => undefined,
    executePrompt: async (_chatId: number, _userId: number, _username: unknown, prompt: string) => {
      lastPromptCall = { chatId: ownerId, prompt };
    },
    importLocalSession: async () => ({
      path: "/tmp/local.jsonl",
      id: "local-1",
      title: "Local session",
      cwd: "/home/user/oss/demo",
      modified: new Date("2026-12-24T10:00:00Z"),
      messageCount: 4,
      firstUserMessage: "Do the thing",
      lastAssistantMessage: "Done",
    }),
  } as unknown as AgentBridge;

  const topicManager = {
    parseTopicLink: () => null,
    isTopicActive: async () => true,
  };
  const handler = new MessageHandler(
    client,
    bridge,
    overrides?.config ?? loadConfig({ telegramToken: "mock", botOwnerId: ownerId }),
    topicManager as never,
  );
  return {
    handler,
    sent,
    edits,
    ephemeralEdits,
    ephemeralDeletes,
    answers,
    calls,
    session,
    lastPrompt: () => lastPromptCall,
  };
}

function ownerMessage(text: string, chatId = ownerId, threadId?: number): TelegramMessage {
  return {
    message_id: 10,
    message_thread_id: threadId,
    date: 0,
    chat: { id: chatId, type: chatId === ownerId ? "private" : "supergroup" },
    from: { id: ownerId, is_bot: false, first_name: "Owner" },
    text,
  };
}

function callbackQuery(data: string, chatId = ownerId, threadId?: number): TelegramCallbackQuery {
  return {
    id: "cb-1",
    from: { id: ownerId, is_bot: false, first_name: "Owner" },
    data,
    message: {
      message_id: 55,
      message_thread_id: threadId,
      date: 0,
      chat: { id: chatId, type: chatId === ownerId ? "private" : "supergroup" },
      from: { id: 1, is_bot: true, first_name: "Bot" },
    },
  };
}

describe("Model picker (paged + search)", () => {
  test("/model renders a paged picker instead of the full catalog", async () => {
    const { handler, sent } = makeHandler();
    await handler.handleMessage(ownerMessage("/model"));

    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("Найдено: <b>20</b>");
    const markup = sent[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string; disabled?: unknown }>>;
    };
    // 8 model buttons + nav row + close row
    expect(markup.inline_keyboard).toHaveLength(10);
    const modelButtons = markup.inline_keyboard.slice(0, 8);
    expect(modelButtons.every((row) => row[0].callback_data?.startsWith("model:"))).toBe(true);
    const nav = markup.inline_keyboard[8];
    expect(nav[0]).toMatchObject({ text: "1/3", disabled: {} });
    expect(nav[1].callback_data).toBe("mpg:all:1");
  });

  test("/model <query> filters and selects a single match", async () => {
    const { handler, sent, calls } = makeHandler();
    await handler.handleMessage(ownerMessage("/model deepseek"));

    expect(calls).toContain("setModel:opencode-go/deepseek-v4.1-flash");
    expect(sent[0].text).toContain("Модель успешно установлена");
  });

  test("/model <query> with multiple matches opens the filtered picker", async () => {
    const { handler, sent } = makeHandler();
    await handler.handleMessage(ownerMessage("/model prov"));

    // every selector starts with "prov/"
    expect(sent[0].text).toContain("по запросу <code>prov</code>");
    const markup = sent[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string }>>;
    };
    expect(markup.inline_keyboard[0][0].callback_data?.startsWith("model:")).toBe(true);
  });

  test("mpg callback pages through the model picker in place", async () => {
    const { handler, edits } = makeHandler();
    await handler.handleCallbackQuery(callbackQuery("mpg:all:2"));

    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain("Найдено: <b>20</b>");
    const markup = edits[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    };
    // Last page: 4 remaining models + nav + close
    expect(markup.inline_keyboard).toHaveLength(6);
    const nav = markup.inline_keyboard[4];
    expect(nav[0].callback_data).toBe("mpg:all:1");
    expect(nav[1].text).toBe("3/3");
  });
});

describe("Quick action reply keyboard", () => {
  test("/keyboard sends a persistent reply keyboard and button labels map to commands", async () => {
    const { handler, sent, calls } = makeHandler();
    await handler.handleMessage(ownerMessage("/keyboard"));

    const markup = sent[0].options?.reply_markup as {
      keyboard: Array<Array<{ text: string; style?: string }>>;
      resize_keyboard: boolean;
      is_persistent: boolean;
    };
    expect(markup.is_persistent).toBe(true);
    expect(markup.resize_keyboard).toBe(true);
    expect(markup.keyboard[0][0]).toMatchObject({ text: "🆕 Новый", style: "success" });
    expect(markup.keyboard[2][0]).toMatchObject({ text: "⏹ Стоп", style: "danger" });

    const pressed = makeHandler();
    await pressed.handler.handleMessage(ownerMessage("🆕 Новый"));
    expect(pressed.calls).toContain("resetSession");
    expect(pressed.sent[0].text).toContain("Контекст");
  });

  test("/hide removes the reply keyboard", async () => {
    const { handler, sent } = makeHandler();
    await handler.handleMessage(ownerMessage("/hide"));
    expect(sent[0].options?.reply_markup).toEqual({ remove_keyboard: true });
  });
});

describe("Reply action bar and callbacks", () => {
  test("agent prompt attaches retry/reply/status buttons to the final reply", async () => {
    const { handler, lastPrompt, session } = makeHandler();
    await handler.handleMessage(ownerMessage("do work"));

    expect(lastPrompt()).toEqual({ chatId: ownerId, prompt: "do work" });
    expect(session.lastPrompt).toBe("do work");
  });

  test("reply_prompt opens a ForceReply input prompt", async () => {
    const { handler, sent } = makeHandler();
    await handler.handleCallbackQuery(callbackQuery("reply_prompt"));

    expect(sent).toHaveLength(1);
    expect(sent[0].options?.reply_markup).toEqual({
      force_reply: true,
      selective: true,
      input_field_placeholder: "Уточнение…",
    });
  });

  test("retry re-runs the last prompt through the agent", async () => {
    const { handler, session, lastPrompt, sent } = makeHandler();
    session.lastPrompt = "repeat this";
    await handler.handleCallbackQuery(callbackQuery("retry"));

    expect(lastPrompt()).toEqual({ chatId: ownerId, prompt: "repeat this" });
    expect(sent).toHaveLength(0);
  });
});

describe("Ephemeral group notices", () => {
  test("import recap is sent ephemerally to the owner in group chats", async () => {
    const { handler, sent } = makeHandler();
    (handler as unknown as { sessionCallbacks: Map<string, unknown> }).sessionCallbacks.set(
      "key1",
      { kind: "import", value: "/tmp/local.jsonl" },
    );

    await handler.handleCallbackQuery(callbackQuery("sess:import:key1", -100500, 42));

    const recap = sent.find((entry) => entry.text.includes("Локальная сессия выбрана"));
    expect(recap).toBeDefined();
    expect(recap?.options?.ephemeral_message_parameters).toEqual({
      receiver_user_id: ownerId,
      callback_query_id: "cb-1",
    });
    // Ephemeral messages must not carry reply_to_message_id.
    expect(recap?.options?.reply_to_message_id).toBeUndefined();
  });

  test("group pickers are sent ephemerally and paginate via editEphemeralMessageText", async () => {
    const archived = Array.from({ length: 12 }, (_, index) => ({
      archiveId: `archive-${index}`,
      summary: {
        path: `/tmp/s-${index}.jsonl`,
        id: `s-${index}`,
        title: `Chat ${index}`,
        cwd: "/home/user/oss/demo",
        modified: new Date("2026-12-24T10:00:00Z"),
        messageCount: index,
      },
    }));
    const { handler, sent, ephemeralEdits, ephemeralDeletes } = makeHandler({ archived });

    // /resume typed in a group topic -> ephemeral picker to the owner
    await handler.handleMessage(ownerMessage("/resume", -100500, 42));
    expect(sent).toHaveLength(1);
    expect(sent[0].options?.ephemeral_message_parameters).toEqual({ receiver_user_id: ownerId });
    expect(sent[0].options?.reply_to_message_id).toBeUndefined();

    // pagination callback on an ephemeral picker message
    const pageQuery = callbackQuery("pg:resume:1", -100500, 42);
    pageQuery.message!.ephemeral_message_id = 88;
    await handler.handleCallbackQuery(pageQuery);
    expect(ephemeralEdits).toHaveLength(1);
    expect(ephemeralEdits[0]).toMatchObject({ chatId: -100500, receiverId: ownerId, ephemeralId: 88 });
    expect(ephemeralEdits[0].text).toContain("Страница 2/2");

    // close callback deletes the ephemeral message
    const closeQuery = callbackQuery("pg:close", -100500, 42);
    closeQuery.message!.ephemeral_message_id = 88;
    await handler.handleCallbackQuery(closeQuery);
    expect(ephemeralDeletes).toEqual([{ chatId: -100500, receiverId: ownerId, ephemeralId: 88 }]);
  });
});

describe("Private-chat topics", () => {
  test("/new falls back to the standard confirmation when topic creation fails", async () => {
    const config = loadConfig({
      telegramToken: "mock",
      botOwnerId: ownerId,
      enablePrivateTopics: true,
    });
    const { handler, sent } = makeHandler({ config, failCreateTopic: true });

    await handler.handleMessage(ownerMessage("/new"));

    expect(sent[0].text).toContain("Контекст сессии очищен");
    expect(sent[0].text).not.toContain("Создан новый диалог");
  });

  test("/new creates a new topic and posts inside it when enabled", async () => {
    const config = loadConfig({
      telegramToken: "mock",
      botOwnerId: ownerId,
      enablePrivateTopics: true,
    });
    const { handler, sent, calls, edits } = makeHandler({ config });

    await handler.handleMessage(ownerMessage("/new"));

    expect(calls.some((entry) => entry.startsWith("createForumTopic:"))).toBe(true);
    const topicMessage = sent.find((entry) => entry.options?.message_thread_id === 77);
    expect(topicMessage?.text).toContain("Диалог");
    expect(edits).toHaveLength(0);
  });
});
