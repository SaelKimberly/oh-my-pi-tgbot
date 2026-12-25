import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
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
  localSession?: { path: string; id: string; title: string; cwd: string; modified: Date; messageCount: number };
  projects?: Array<{ cwd: string; name: string; lastUsed: Date; sessionCount: number }>;
  promptOutput?: string;
  failCreateTopic?: boolean;
  holdPrompt?: Promise<void>;
  onPromptStart?: () => void;
  failEphemeral?: boolean;
}) {
  const sent: Array<{ chatId: number; text: string; options?: Record<string, unknown> }> = [];
  const edits: Array<{ messageId: number; text: string; options?: Record<string, unknown> }> = [];
  const ephemeralEdits: Array<{ chatId: number; receiverId: number; ephemeralId: number; text: string; options?: Record<string, unknown> }> = [];
  const ephemeralDeletes: Array<{ chatId: number; receiverId: number; ephemeralId: number }> = [];
  const answers: Array<{ id: string; text?: string }> = [];
  const documents: Array<{ chatId: number; filePath: string; filename: string; caption?: string }> = [];
  const calls: string[] = [];
  let lastPromptCall: { chatId: number; prompt: string } | undefined;
  let lastStreamerArg: { replyToMessageId?: number } | undefined;

  const client = {
    sendMessage: async (chatId: number, text: string, options?: Record<string, unknown>) => {
      if (options?.ephemeral_message_parameters && overrides?.failEphemeral) {
        throw new Error("ephemeral delivery rejected");
      }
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
      options?: Record<string, unknown>,
    ) => {
      if (overrides?.failEphemeral) throw new Error("ephemeral edit rejected");
      ephemeralEdits.push({ chatId, receiverId, ephemeralId, text, options });
      return true;
    },
    deleteEphemeralMessage: async (chatId: number, receiverId: number, ephemeralId: number) => {
      ephemeralDeletes.push({ chatId, receiverId, ephemeralId });
      return true;
    },
    sendChatAction: async () => true,
    setMessageReaction: async () => true,
    sendSticker: async () => ({ message_id: 1, date: 0, chat: { id: ownerId, type: "private" } }),
    sendMessageDraft: async () => true,
    sendRichMessage: async () => {
      throw new Error("rich messages unavailable in test");
    },
    sendLocalDocument: async (
      chatId: number,
      filePath: string,
      filename: string,
      caption?: string,
    ) => {
      documents.push({ chatId, filePath, filename, caption });
      return { message_id: 99, date: 0, chat: { id: chatId, type: "private" } };
    },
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
    progressMode: "full",
    statusReactions: false,
    quietUpdates: false,
    queuedPrompts: [],
  };

  const bridge = {
    listModels: async () => overrides?.models ?? makeModels(20),
    listArchivedSessions: async () => overrides?.archived ?? [],
    listLocalSessions: async () => [],
    listProjects: async () => overrides?.projects ?? [],
    listProjectSessions: async () => [],
    getOrCreateSession: async () => session,
    resetSession: async () => {
      calls.push("resetSession");
      return true;
    },
    setModel: (chatId: number, selector: string) => {
      calls.push(`setModel:${selector}`);
      session.model = selector;
    },
    setApprovalMode: (_chatId: number, mode: string) => {
      session.approvalMode = mode;
    },
    setThinkingLevel: (_chatId: number, level: string) => {
      session.thinkingLevel = level;
    },
    reservePrompt: () => {
      if (session.isRunning) return false;
      session.isRunning = true;
      return true;
    },
    releasePromptReservation: () => {
      session.isRunning = false;
    },
    enqueuePrompt: (
      _chatId: number,
      _threadId: number | undefined,
      input: { prompt: string; userId: number; username?: string; messageId?: number },
    ) => {
      const queue = session.queuedPrompts as Array<Record<string, unknown>>;
      if (queue.length >= 5) return { status: "full", max: 5 };
      const entry = {
        ...input,
        id: `q-${queue.length + 1}`,
        createdAt: Date.now(),
      };
      queue.push(entry);
      return { status: "queued", id: entry.id, position: queue.length, total: queue.length };
    },
    submitPrompt: (
      _chatId: number,
      _threadId: number | undefined,
      input: { prompt: string; userId: number; username?: string; messageId?: number },
    ) => {
      if (!session.isRunning) {
        session.isRunning = true;
        return { status: "started" };
      }
      const queue = session.queuedPrompts as Array<Record<string, unknown>>;
      if (queue.length >= 5) return { status: "full", max: 5 };
      const entry = {
        ...input,
        id: `q-${queue.length + 1}`,
        createdAt: Date.now(),
      };
      queue.push(entry);
      return { status: "queued", id: entry.id, position: queue.length, total: queue.length };
    },
    dequeuePrompt: () => {
      if (session.isRunning) return undefined;
      const queue = session.queuedPrompts as Array<Record<string, unknown>>;
      const next = queue.shift();
      if (!next) return undefined;
      session.isRunning = true;
      return next;
    },
    withdrawQueuedPrompt: (_chatId: number, _threadId: number | undefined, id: string) => {
      const queue = session.queuedPrompts as Array<{ id: string }>;
      const before = queue.length;
      session.queuedPrompts = queue.filter((entry) => entry.id !== id);
      return { removed: session.queuedPrompts.length !== before, remaining: session.queuedPrompts.length };
    },
    cancelActiveAndQueue: () => {
      const active = Boolean(session.isRunning);
      session.isRunning = false;
      const queue = session.queuedPrompts as Array<unknown>;
      const cleared = queue.length;
      session.queuedPrompts = [];
      return { active, cleared };
    },
    setProgressMode: (_chatId: number, mode: string) => {
      session.progressMode = mode;
    },
    setStatusReactions: (_chatId: number, enabled: boolean) => {
      session.statusReactions = enabled;
    },
    setQuietUpdates: (_chatId: number, enabled: boolean) => {
      session.quietUpdates = enabled;
    },
    executePrompt: async (
      _chatId: number,
      _userId: number,
      _username: unknown,
      prompt: string,
      streamerArg?: {
        replyToMessageId?: number;
        start?: () => Promise<void>;
        onTextDelta?: (delta: string) => void;
        finalize?: () => Promise<void>;
      },
    ) => {
      lastPromptCall = { chatId: ownerId, prompt };
      lastStreamerArg = streamerArg;
      try {
        overrides?.onPromptStart?.();
        if (overrides?.holdPrompt) await overrides.holdPrompt;
        if (overrides?.promptOutput && streamerArg) {
          await streamerArg.start?.();
          streamerArg.onTextDelta?.(overrides.promptOutput);
          await streamerArg.finalize?.();
        }
      } finally {
        session.isRunning = false;
      }
    },
    findLocalSession: async () => overrides?.localSession,
    resumeArchivedSession: async () => overrides?.archived?.[0]?.summary,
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
    documents,
    calls,
    session,
    lastPrompt: () => lastPromptCall,
    lastStreamer: () => lastStreamerArg,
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
    expect(sent[0].text).toContain("1. ✓ <b>Model 0</b>");
    expect(sent[0].text).toContain("6. 🧠 <b>DeepSeek V4.1 Flash</b>");
    const markup = sent[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string; disabled?: unknown }>>;
    };
    // number buttons row (1..8) + nav row + close row
    expect(markup.inline_keyboard).toHaveLength(3);
    const numberButtons = markup.inline_keyboard[0];
    expect(numberButtons.map((button) => button.text)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(numberButtons.every((button) => button.callback_data?.startsWith("model:"))).toBe(true);
    const nav = markup.inline_keyboard[1];
    expect(nav[0]).toMatchObject({ text: "1/3", disabled: {} });
    expect(nav[1].callback_data).toBe("mpg:all:1");
    expect(markup.inline_keyboard[2][0].callback_data).toBe("pg:close");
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
    expect(edits[0].text).toContain("Страница 3/3");
    expect(edits[0].text).toContain("1. 🧠 <b>Model 16</b>");
    const markup = edits[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    };
    // 4 remaining models as number buttons + nav row + close row
    expect(markup.inline_keyboard).toHaveLength(3);
    expect(markup.inline_keyboard[0].map((button) => button.text)).toEqual(["1", "2", "3", "4"]);
    const nav = markup.inline_keyboard[1];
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
    expect(markup.keyboard[0][0]).toMatchObject({ text: "🆕 Новый" });
    expect(markup.keyboard[0][0].style).toBeUndefined();
    expect(markup.keyboard[1][0]).toMatchObject({ text: "🎯 Модель" });
    expect(markup.keyboard[1][0].style).toBeUndefined();
    expect(markup.keyboard[2][0]).toMatchObject({ text: "⏹ Стоп", style: "danger" });

    const pressed = makeHandler();
    await pressed.handler.handleMessage(ownerMessage("🆕 Новый"));
    expect(pressed.sent[0].text).toContain("выберите проект");
    expect(pressed.calls).not.toContain("resetSession");
  });

  test("/hide removes the reply keyboard", async () => {
    const { handler, sent } = makeHandler();
    await handler.handleMessage(ownerMessage("/hide"));
    expect(sent[0].options?.reply_markup).toEqual({ remove_keyboard: true });
  });
});

describe("Prompt execution", () => {
  test("agent prompt forwards the user text to the agent", async () => {
    const { handler, lastPrompt, session } = makeHandler();
    await handler.handleMessage(ownerMessage("do work"));

    expect(lastPrompt()).toEqual({ chatId: ownerId, prompt: "do work" });
    expect(session.isRunning).toBe(false);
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
    const { handler, sent, ephemeralEdits, ephemeralDeletes, session } = makeHandler({ archived });
    session.projectCwd = "/home/user/oss/demo";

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
    expect(ephemeralEdits[0].text).toContain("1. 🗄");

    // close callback deletes the ephemeral message
    const closeQuery = callbackQuery("pg:close", -100500, 42);
    closeQuery.message!.ephemeral_message_id = 88;
    await handler.handleCallbackQuery(closeQuery);
    expect(ephemeralDeletes).toEqual([{ chatId: -100500, receiverId: ownerId, ephemeralId: 88 }]);
  });
});

describe("Private-chat topics", () => {
  test("topic creation failure falls back to a same-thread dialog", async () => {
    const config = loadConfig({
      telegramToken: "mock",
      botOwnerId: ownerId,
      enablePrivateTopics: true,
    });
    const { handler, sent, calls, session } = makeHandler({ config, failCreateTopic: true });

    await handler.handleMessage(ownerMessage("/new"));
    expect(sent[0].text).toContain("выберите проект");

    await handler.handleCallbackQuery(callbackQuery("proj:detached"));
    expect(calls).toContain("resetSession");
    const confirmation = sent[sent.length - 1];
    expect(confirmation.text).toContain("Новый диалог.");
    expect(confirmation.options?.message_thread_id).toBeUndefined();
    expect(confirmation.text).toContain("/tmp/omp-tg-");
    await fs.rm(String(session.projectCwd), { recursive: true, force: true });
  });

  test("selecting a project creates a new topic and posts inside it when enabled", async () => {
    const config = loadConfig({
      telegramToken: "mock",
      botOwnerId: ownerId,
      enablePrivateTopics: true,
    });
    const { handler, sent, calls, session } = makeHandler({ config });

    await handler.handleMessage(ownerMessage("/new"));
    await handler.handleCallbackQuery(callbackQuery("proj:detached"));

    expect(calls.some((entry) => entry.startsWith("createForumTopic:"))).toBe(true);
    const topicMessage = sent.find((entry) => entry.options?.message_thread_id === 77);
    expect(topicMessage?.text).toContain("Новый диалог");
    expect(topicMessage?.text).toContain("/tmp/omp-tg-");
    expect(sent.some((entry) => entry.text.includes("Новый диалог создан"))).toBe(true);
    await fs.rm(String(session.projectCwd), { recursive: true, force: true });
  });

  test("new private topic is named after the chosen project", async () => {
    const config = loadConfig({
      telegramToken: "mock",
      botOwnerId: ownerId,
      enablePrivateTopics: true,
    });
    const projects = [
      {
        cwd: "/home/user/oss/demo",
        name: "demo",
        lastUsed: new Date("2026-12-24T10:00:00Z"),
        sessionCount: 2,
      },
    ];
    const { handler, sent, calls } = makeHandler({ config, projects });

    await handler.handleMessage(ownerMessage("/new"));
    const pickerMarkup = sent[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string }>>;
    };
    await handler.handleCallbackQuery(callbackQuery(pickerMarkup.inline_keyboard[0][0].callback_data!));

    expect(calls.some((entry) => entry === "createForumTopic:📁 demo")).toBe(true);
    expect(sent.some((entry) => entry.options?.message_thread_id === 77)).toBe(true);
  });
});

describe("Project picker (/new)", () => {
  const projects = [
    { cwd: "/home/user/oss/demo", name: "demo", lastUsed: new Date("2026-12-24T10:00:00Z"), sessionCount: 3 },
    { cwd: "/home/user/oss/corr-svc", name: "corr-svc", lastUsed: new Date("2026-12-23T09:00:00Z"), sessionCount: 7 },
  ];

  const rowsOf = (options: Record<string, unknown> | undefined) =>
    (options?.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> })
      .inline_keyboard;

  test("/new lists recent projects first plus a Detached option", async () => {
    const { handler, sent } = makeHandler({ projects });

    await handler.handleMessage(ownerMessage("/new"));

    expect(sent[0].text).toContain("выберите проект");
    expect(sent[0].text).toContain("Detached");
    expect(sent[0].text).toContain("1. 📁 <b>demo</b>");
    expect(sent[0].text).toContain("2. 📁 <b>corr-svc</b>");
    expect(sent[0].text).toContain("/home/user/oss/demo");
    const rows = rowsOf(sent[0].options);
    // number buttons row + detached row + close row
    expect(rows).toHaveLength(3);
    expect(rows[0].map((button) => button.text)).toEqual(["1", "2"]);
    expect(rows[0][0].callback_data?.startsWith("proj:")).toBe(true);
    expect(rows[1][0].callback_data).toBe("proj:detached");
    expect(rows[2][0].callback_data).toBe("pg:close");
  });

  test("selecting a project resets the session and stores projectCwd", async () => {
    const { handler, sent, edits, calls, session } = makeHandler({ projects });

    await handler.handleMessage(ownerMessage("/new"));
    const projectKey = rowsOf(sent[0].options)[0][0].callback_data!;
    await handler.handleCallbackQuery(callbackQuery(projectKey));

    expect(calls).toContain("resetSession");
    expect(session.projectCwd).toBe("/home/user/oss/demo");
    const confirmation = sent[sent.length - 1];
    expect(confirmation.text).toContain("Новый диалог.");
    expect(confirmation.text).toContain("/home/user/oss/demo");
    expect(edits[edits.length - 1].text).toContain("Проект выбран");
  });

  test("selecting Detached creates a temp folder under /tmp", async () => {
    const { handler, sent, session } = makeHandler({ projects });

    await handler.handleMessage(ownerMessage("/new"));
    await handler.handleCallbackQuery(callbackQuery("proj:detached"));

    const dir = String(session.projectCwd);
    expect(dir.startsWith("/tmp/omp-tg-")).toBe(true);
    const stat = await fs.stat(dir);
    expect(stat.isDirectory()).toBe(true);
    await fs.rm(dir, { recursive: true, force: true });
  });

  test("paginates projects when there are more than a page", async () => {
    const many = Array.from({ length: 12 }, (_, index) => ({
      cwd: `/home/user/oss/proj-${index}`,
      name: `proj-${index}`,
      lastUsed: new Date("2026-12-24T10:00:00Z"),
      sessionCount: index + 1,
    }));
    const { handler, sent, edits } = makeHandler({ projects: many });

    await handler.handleMessage(ownerMessage("/new"));
    const rows = rowsOf(sent[0].options);
    // 8 number buttons + nav row + detached + close
    expect(rows).toHaveLength(4);
    expect(rows[0].map((button) => button.text)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(rows[1].map((button) => button.callback_data)).toEqual([undefined, "pg:project:1"]);

    await handler.handleCallbackQuery(callbackQuery("pg:project:1"));
    expect(edits[0].text).toContain("Страница 2/2");
    expect(edits[0].text).toContain("1. 📁 <b>proj-8</b>");
    const page2 = rowsOf(edits[0].options);
    // 4 remaining numbers + nav + detached + close
    expect(page2).toHaveLength(4);
    expect(page2[0].map((button) => button.text)).toEqual(["1", "2", "3", "4"]);
    expect(page2[1].map((button) => button.callback_data)).toEqual(["pg:project:0", undefined]);
  });

  test("/status shows the selected project", async () => {
    const { handler, sent, session } = makeHandler({ projects });
    session.projectCwd = "/home/user/oss/demo";

    await handler.handleMessage(ownerMessage("/status"));

    expect(sent[0].text).toContain("Проект:");
    expect(sent[0].text).toContain("/home/user/oss/demo");
  });
});

describe("/new-project <path>", () => {
  test("creates missing folders and starts a session rooted there", async () => {
    const root = await fs.mkdtemp("/tmp/omp-newproj-");
    try {
      const target = `${root}/fresh/nested`;
      const { handler, sent, calls, session } = makeHandler();

      await handler.handleMessage(ownerMessage(`/new-project ${target}`));

      expect((await fs.stat(target)).isDirectory()).toBe(true);
      expect(calls).toContain("resetSession");
      expect(session.projectCwd).toBe(target);
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain("Новый диалог.");
      expect(sent[0].text).toContain(target);
      expect(sent[0].text).toContain("Папка проекта создана");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("resolves relative paths against the current project and keeps existing folders", async () => {
    const root = await fs.mkdtemp("/tmp/omp-newproj-");
    try {
      const { handler, sent, session } = makeHandler();
      session.projectCwd = root;
      await fs.mkdir(`${root}/existing`, { recursive: true });
      await fs.writeFile(`${root}/existing/notes.txt`, "keep");

      await handler.handleMessage(ownerMessage("/new-project sub/app"));
      expect((await fs.stat(`${root}/sub/app`)).isDirectory()).toBe(true);
      expect(session.projectCwd).toBe(`${root}/sub/app`);

      await handler.handleMessage(ownerMessage(`/new-project ${root}/existing`));
      expect(session.projectCwd).toBe(`${root}/existing`);
      expect(await fs.readFile(`${root}/existing/notes.txt`, "utf-8")).toBe("keep");
      expect(sent[sent.length - 1].text).not.toContain("Папка проекта создана");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("shows usage without a path and rejects non-directory paths", async () => {
    const root = await fs.mkdtemp("/tmp/omp-newproj-");
    try {
      const { handler, sent, calls } = makeHandler();

      await handler.handleMessage(ownerMessage("/new-project"));
      expect(sent[0].text).toContain("Использование");
      expect(calls).not.toContain("resetSession");

      const filePath = `${root}/file.txt`;
      await fs.writeFile(filePath, "x");
      await handler.handleMessage(ownerMessage(`/new-project ${filePath}`));
      expect(sent[sent.length - 1].text).toContain("Не удалось создать проект");
      expect(calls).not.toContain("resetSession");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});


describe("Paged reply navigation", () => {
  test("long agent output is delivered paged and navigates with the two scroll buttons", async () => {
    const longOutput = Array.from(
      { length: 6 },
      (_, index) => `# Section ${index + 1}\n\n${"Body text with details about results. ".repeat(18)}`,
    ).join("\n\n");
    const { handler, sent, edits } = makeHandler({ promptOutput: longOutput });

    await handler.handleMessage(ownerMessage("give me the report"));

    const paged = sent.find((entry) => entry.options?.reply_markup);
    expect(paged).toBeDefined();
    expect(paged!.text).toContain("Section 1");
    expect(paged!.text).toContain("Стр. 1/");
    const markup = paged!.options!.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string; disabled?: unknown }>>;
    };
    expect(markup.inline_keyboard[0]).toHaveLength(2);
    expect(markup.inline_keyboard[0][0].disabled).toEqual({});
    const nextCallback = markup.inline_keyboard[0][1].callback_data!;
    expect(nextCallback).toMatch(/^pgm:[0-9a-f]+:1$/);

    await handler.handleCallbackQuery(callbackQuery(nextCallback));
    expect(edits[edits.length - 1].text).toContain("Section 3");
    expect(edits[edits.length - 1].text).toContain("Стр. 2/");
  });

  test("pgm callback keeps arrows disabled at the ends and alerts on stale ids", async () => {
    const { handler, edits, answers } = makeHandler();
    const id = (
      handler as unknown as { registerPagedReply(pages: string[]): string }
    ).registerPagedReply(["PAGE 0", "PAGE 1", "PAGE 2"]);

    await handler.handleCallbackQuery(callbackQuery(`pgm:${id}:1`));
    expect(edits[0].text).toBe("PAGE 1");
    const mid = (edits[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string; style?: string }>>;
    }).inline_keyboard[0];
    expect(mid[0]).toMatchObject({ text: "◀", callback_data: `pgm:${id}:0` });
    expect(mid[0].style).toBeUndefined();
    expect(mid[1]).toMatchObject({ text: "▶", callback_data: `pgm:${id}:2` });
    expect(mid[1].style).toBeUndefined();

    await handler.handleCallbackQuery(callbackQuery(`pgm:${id}:2`));
    const last = (edits[edits.length - 1].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string; disabled?: unknown }>>;
    }).inline_keyboard[0];
    expect(last[0]).toMatchObject({ callback_data: `pgm:${id}:1` });
    expect(last[1].disabled).toEqual({});

    await handler.handleCallbackQuery(callbackQuery("pgm:deadbeef:0"));
    expect(answers[answers.length - 1].text).toBe("Сообщение устарело. Задайте вопрос заново.");
  });
});

describe("P0 privacy, callbacks, queue, and terminal states", () => {
  test("ephemeral failure in a group never falls back to a public message or edit", async () => {
    const archived = [
      { archiveId: "archive-1", summary: { path: "/tmp/1.jsonl", id: "1", title: "One", cwd: "/tmp", modified: new Date(), messageCount: 1 } },
    ];
    const { handler, sent, edits } = makeHandler({ archived, failEphemeral: true });

    await handler.handleMessage(ownerMessage("/resume", -100500, 42));
    expect(sent).toHaveLength(0);
    expect(edits).toHaveLength(0);

    const query = callbackQuery("pg:resume:0", -100500, 42);
    query.message!.ephemeral_message_id = 88;
    await handler.handleCallbackQuery(query);
    expect(sent).toHaveLength(0);
    expect(edits).toHaveLength(0);

    const statusQuery = callbackQuery("cmd_status", -100500, 42);
    statusQuery.message!.ephemeral_message_id = 88;
    await handler.handleCallbackQuery(statusQuery);
    expect(sent).toHaveLength(0);
    expect(edits).toHaveLength(0);

    const typed = makeHandler({
      archived: [
        {
          archiveId: "archive-1",
          summary: { path: "/tmp/1.jsonl", id: "1", title: "One", cwd: "/tmp", modified: new Date(), messageCount: 1 },
        },
      ],
      localSession: { path: "/tmp/local.jsonl", id: "local", title: "Local", cwd: "/tmp", modified: new Date(), messageCount: 1 },
      failEphemeral: true,
    });
    await typed.handler.handleMessage(ownerMessage("/resume One", -100500, 42));
    await typed.handler.handleMessage(ownerMessage("/resume missing", -100500, 42));
    await typed.handler.handleMessage(ownerMessage("/import /tmp/local.jsonl", -100500, 42));
    expect(typed.sent).toHaveLength(0);
    expect(typed.edits).toHaveLength(0);
  });

  test("callback selections edit the picker in place and neutral close/pager buttons", async () => {
    const { handler, sent, edits, session } = makeHandler();

    await handler.handleCallbackQuery(callbackQuery("set_mode:write"));
    expect(session.approvalMode).toBe("write");
    expect(sent).toHaveLength(0);
    expect(edits[0].text).toContain("Запись без команд (write)");

    await handler.handleCallbackQuery(callbackQuery("thinking:high"));
    expect(session.thinkingLevel).toBe("high");
    expect(sent).toHaveLength(0);
    expect(edits[edits.length - 1].text).toContain("high");

    await handler.handleCallbackQuery(callbackQuery("cmd_status"));
    expect(sent).toHaveLength(0);
    expect(edits[edits.length - 1].text).toContain("Возраст диалога");

    await handler.handleCallbackQuery(callbackQuery("cmd_resume"));
    expect(sent).toHaveLength(0);
    expect(edits[edits.length - 1].text).toContain("Сессии проекта");

    await handler.handleCallbackQuery(callbackQuery("cmd_import"));
    expect(sent).toHaveLength(0);
    expect(edits[edits.length - 1].text).toContain("Локальные сессии OMP");
  });

  test("stale model callback reports via picker notice without a second answer", async () => {
    const { handler, sent, answers } = makeHandler({ models: [] });
    const key = (
      handler as unknown as { registerModelCallback(selector: string): string }
    ).registerModelCallback("missing/model");

    await handler.handleCallbackQuery(callbackQuery(`model:${key}`));

    expect(answers).toHaveLength(1);
    expect(answers[0].text).toBe("Переключаю модель…");
    expect(sent.some((entry) => entry.text.includes("Модель больше недоступна"))).toBe(true);
  });

  test("busy prompt queues, offers withdraw, and drains in FIFO order", async () => {
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const { handler, sent, edits, session, lastPrompt } = makeHandler({
      holdPrompt: hold.promise,
      onPromptStart: started.resolve,
    });

    const first = handler.handleMessage(ownerMessage("first"));
    await started.promise;
    expect(session.isRunning).toBe(true);

    await handler.handleMessage(ownerMessage("second"));
    const ack = sent.find((entry) => entry.text.includes("В очереди #1"));
    expect(ack).toBeDefined();
    expect((session.queuedPrompts as unknown[]).length).toBe(1);

    const ackMarkup = ack!.options?.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string }>>;
    };
    const withdraw = ackMarkup.inline_keyboard[0][0].callback_data!;
    await handler.handleCallbackQuery(callbackQuery(withdraw));
    expect((session.queuedPrompts as unknown[]).length).toBe(0);
    expect(edits.some((entry) => entry.text.includes("убран из очереди"))).toBe(true);

    hold.resolve();
    await first;
    expect(lastPrompt()?.prompt).toBe("first");
  });

  test("queued prompt runs after the active prompt when not withdrawn", async () => {
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const { handler, session, lastPrompt } = makeHandler({
      holdPrompt: hold.promise,
      onPromptStart: started.resolve,
    });

    const first = handler.handleMessage(ownerMessage("first"));
    await started.promise;
    await handler.handleMessage(ownerMessage("second"));
    hold.resolve();
    await first;
    expect(lastPrompt()?.prompt).toBe("second");
    expect((session.queuedPrompts as unknown[]).length).toBe(0);
  });

  test("queue is capped and /cancel reports the cleared queue", async () => {
    const started = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    const { handler, sent, session } = makeHandler({
      holdPrompt: hold.promise,
      onPromptStart: started.resolve,
    });

    const first = handler.handleMessage(ownerMessage("first"));
    await started.promise;
    for (let i = 2; i <= 7; i++) {
      await handler.handleMessage(ownerMessage(`queued ${i}`));
    }
    expect(sent.some((entry) => entry.text.includes("Очередь заполнена (5)"))).toBe(true);
    expect((session.queuedPrompts as unknown[]).length).toBe(5);

    await handler.handleMessage(ownerMessage("/cancel"));
    expect(sent.some((entry) => entry.text.includes("Из очереди удалено: 5"))).toBe(true);
    expect((session.queuedPrompts as unknown[]).length).toBe(0);
    hold.resolve();
    await first;
  });

  test("start is a compact action card and settings edits in place", async () => {
    const { handler, sent, edits, session } = makeHandler();
    await handler.handleMessage(ownerMessage("/start"));
    expect(sent[0].text).toContain("OMP Agent");
    const rows = (sent[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; style?: string }>>;
    }).inline_keyboard;
    expect(rows).toHaveLength(3);
    expect(rows.flat().every((button) => button.style === undefined)).toBe(true);
    expect(sent[0].text).not.toContain("Сбросить контекст");

    await handler.handleMessage(ownerMessage("/settings"));
    expect(sent[sent.length - 1].text).toContain("Настройки диалога");
    await handler.handleCallbackQuery(callbackQuery("settings:display"));
    const displayMarkup = edits[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    };
    const displayButtons = displayMarkup.inline_keyboard.flat();
    expect(displayButtons.find((button) => button.text.includes("Подробно"))?.text).toBe(
      "✓ Подробно (full)",
    );
    expect(displayButtons.some((button) => button.text.includes("Компактно (compact)"))).toBe(true);
    await handler.handleCallbackQuery(callbackQuery("settings:progress:compact"));
    expect(session.progressMode).toBe("compact");
    const compactMarkup = edits[edits.length - 1].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string }>>;
    };
    expect(compactMarkup.inline_keyboard.flat().some((button) => button.text === "✓ Компактно (compact)")).toBe(
      true,
    );
    await handler.handleCallbackQuery(callbackQuery("settings:notify"));
    await handler.handleCallbackQuery(callbackQuery("settings:quiet:on"));
    expect(session.quietUpdates).toBe(true);
    expect(edits[edits.length - 1].options?.disable_notification).toBe(true);
  });

  test("/status uses honest age label and quiet updates when enabled", async () => {
    const { handler, sent, session } = makeHandler();
    session.quietUpdates = true;
    await handler.handleMessage(ownerMessage("/status"));
    expect(sent[0].text).toContain("Возраст диалога");
    expect(sent[0].text).toContain("Рабочая папка");
    expect(sent[0].options?.disable_notification).toBe(true);
  });

  test("workspace browser lists files, copies paths, downloads, and exports sessions", async () => {
    const root = await fs.mkdtemp("/tmp/omp-tg-ws-");
    try {
      await fs.mkdir(path.join(root, "sub"), { recursive: true });
      await fs.writeFile(path.join(root, "sub", "file.txt"), "hello");
      const sessionDir = path.join(root, "session");
      await fs.mkdir(sessionDir, { recursive: true });
      await fs.writeFile(path.join(sessionDir, "dialog.jsonl"), '{"type":"session"}\n');

      const { handler, sent, edits, documents, session } = makeHandler();
      session.projectCwd = root;
      session.workspaceDir = root;
      session.sessionDir = sessionDir;

      await handler.handleMessage(ownerMessage("/workspace"));
      expect(sent[0].text).toContain("Файлы проекта");
      const rows = (sent[0].options?.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string; copy_text?: { text: string } }>>;
      }).inline_keyboard;
      const dirButton = rows.flat().find((button) => button.text.includes("sub"));
      expect(dirButton?.callback_data?.startsWith("ws:dir:")).toBe(true);

      await handler.handleCallbackQuery(callbackQuery(dirButton!.callback_data!));
      expect(edits[0].text).toContain(path.join(root, "sub"));
      const nestedRows = (edits[0].options?.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string; copy_text?: { text: string } }>>;
      }).inline_keyboard;
      const fileButton = nestedRows.flat().find((button) => button.text.includes("file.txt"));
      const copyButton = nestedRows.flat().find((button) => button.copy_text);
      expect(fileButton?.callback_data?.startsWith("ws:dl:")).toBe(true);
      expect(copyButton?.copy_text?.text).toBe(path.join(root, "sub", "file.txt"));

      await handler.handleCallbackQuery(callbackQuery(fileButton!.callback_data!));
      expect(documents).toHaveLength(1);
      expect(documents[0].filePath.endsWith("file.txt")).toBe(true);

      await handler.handleMessage(ownerMessage("/export"));
      expect(documents.some((entry) => entry.filename === "dialog.jsonl")).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("review mode shows omp-style buttons and forwards a manual target", async () => {
    const { handler, sent, lastPrompt, session } = makeHandler();

    await handler.handleMessage(ownerMessage("/review"));
    expect(sent[0].text).toContain("Ревью кода");
    const menu = (sent[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
    }).inline_keyboard.flat();
    expect(menu.map((button) => button.text)).toEqual([
      "1. Против базовой ветки (PR-style)",
      "2. Незакоммиченные изменения",
      "3. Конкретный коммит",
      "4. Свои инструкции",
      "Закрыть",
    ]);
    expect(menu[0].callback_data).toBe("review:base");
    expect(menu[3].callback_data).toBe("review:custom");

    await handler.handleMessage(ownerMessage("/review https://github.com/owner/repo/pull/42"));
    expect(lastPrompt()).toEqual({
      chatId: ownerId,
      prompt: "/review https://github.com/owner/repo/pull/42",
    });
    expect(session.isRunning).toBe(false);
  });

  test("group review callback suppresses reply/reaction to the ephemeral picker message", async () => {
    const { handler, lastStreamer, session } = makeHandler();
    const query = callbackQuery("review:uncommitted", -100500, 42);
    query.message!.ephemeral_message_id = 88;

    await handler.handleCallbackQuery(query);

    expect(lastStreamer()?.replyToMessageId).toBeUndefined();
    expect(session.isRunning).toBe(false);
  });

  test("review buttons select uncommitted changes, base branch, and commit targets", async () => {
    const root = await fs.mkdtemp("/tmp/omp-review-");
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "0",
      GIT_TERMINAL_PROMPT: "0",
    };
    const git = async (...args: string[]) => {
      const proc = Bun.spawn(["git", ...args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        env: gitEnv,
      });
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
    };
    try {
      await git("init", "-q");
      await git("config", "user.email", "owner@example.com");
      await git("config", "user.name", "Owner");
      await fs.writeFile(path.join(root, "a.txt"), "one");
      await git("add", "a.txt");
      await git("commit", "-q", "-m", "first commit");
      await git("branch", "feature");
      await fs.writeFile(path.join(root, "a.txt"), "two");
      await git("add", "a.txt");
      await git("commit", "-q", "-m", "second commit");

      const { handler, sent, edits, lastPrompt, session } = makeHandler();
      session.projectCwd = root;
      session.workspaceDir = root;

      await handler.handleMessage(ownerMessage("/review feature"));
      expect(lastPrompt()?.prompt).toMatch(
        /^\/review Review changes between feature and .+ \(PR-style\) using git diff /,
      );
      await handler.handleMessage(ownerMessage("/review commit:abc1234"));
      expect(lastPrompt()).toEqual({
        chatId: ownerId,
        prompt: "/review Review commit abc1234 using git show abc1234.",
      });

      await handler.handleCallbackQuery(callbackQuery("review:uncommitted"));
      expect(lastPrompt()?.prompt).toContain("/review Review uncommitted changes");

      await handler.handleCallbackQuery(callbackQuery("review:base"));
      expect(edits.length).toBeGreaterThan(0);
      const branchText = edits[edits.length - 1]?.text ?? sent[sent.length - 1]?.text ?? "";
      expect(branchText).toContain("базовая ветка");
      const branchMarkup = (edits[edits.length - 1]?.options?.reply_markup ??
        sent[sent.length - 1]?.options?.reply_markup) as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      };
      const branchCallback = branchMarkup.inline_keyboard[0].find((button) =>
        button.callback_data?.startsWith("review:base:"),
      )?.callback_data;
      expect(branchCallback).toBeDefined();
      await handler.handleCallbackQuery(callbackQuery(branchCallback!));
      expect(lastPrompt()?.prompt).toMatch(
        /^\/review Review changes between .+ and .+ \(PR-style\) using git diff /,
      );

      await handler.handleCallbackQuery(callbackQuery("review:commit"));
      const commitText = edits[edits.length - 1]?.text ?? "";
      expect(commitText).toContain("Ревью · коммит");
      expect(commitText).toContain("second commit");
      const commitMarkup = edits[edits.length - 1]?.options?.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      };
      const commitCallback = commitMarkup.inline_keyboard[0].find((button) =>
        button.callback_data?.startsWith("review:commit:"),
      )?.callback_data;
      expect(commitCallback).toBeDefined();
      await handler.handleCallbackQuery(callbackQuery(commitCallback!));
      expect(lastPrompt()?.prompt).toMatch(/^\/review Review commit [0-9a-f]+ using git show /);

      await handler.handleCallbackQuery(callbackQuery("review:custom"));
      expect(edits[edits.length - 1]?.text).toContain("/review");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("workspace stays owner-DM only; artifacts send files and are stripped from answer", async () => {
    const group = makeHandler();
    await group.handler.handleMessage(ownerMessage("/workspace", -100500, 42));
    expect(group.sent[0].options?.ephemeral_message_parameters).toBeDefined();
    expect(group.sent[0].text).toContain("только в личном чате");

    const root = await fs.mkdtemp("/tmp/omp-tg-art-");
    try {
      const filePath = path.join(root, "note.txt");
      await fs.writeFile(filePath, "artifact");
      const { handler, sent, documents, session } = makeHandler({
        promptOutput: `Answer\n\n[SEND_FILE:note.txt|caption]`,
      });
      session.projectCwd = root;
      session.workspaceDir = root;
      await handler.handleMessage(ownerMessage("send it"));
      expect(documents).toHaveLength(1);
      expect(documents[0].filePath.endsWith("note.txt")).toBe(true);
      expect(documents[0].caption).toBe("caption");
      expect(sent.some((entry) => entry.text.includes("SEND_FILE"))).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
