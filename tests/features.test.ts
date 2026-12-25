import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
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
  projects?: Array<{ cwd: string; name: string; lastUsed: Date; sessionCount: number }>;
  promptOutput?: string;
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
    setMessageReaction: async () => true,
    sendSticker: async () => ({ message_id: 1, date: 0, chat: { id: ownerId, type: "private" } }),
    sendMessageDraft: async () => true,
    sendRichMessage: async () => {
      throw new Error("rich messages unavailable in test");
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
    setThinkingLevel: () => undefined,
    executePrompt: async (
      _chatId: number,
      _userId: number,
      _username: unknown,
      prompt: string,
      streamerArg?: {
        start?: () => Promise<void>;
        onTextDelta?: (delta: string) => void;
        finalize?: () => Promise<void>;
      },
    ) => {
      lastPromptCall = { chatId: ownerId, prompt };
      if (overrides?.promptOutput && streamerArg) {
        await streamerArg.start?.();
        streamerArg.onTextDelta?.(overrides.promptOutput);
        await streamerArg.finalize?.();
      }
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
    expect(markup.keyboard[0][0]).toMatchObject({ text: "🆕 Новый", style: "success" });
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
    expect(mid[0]).toMatchObject({ text: "◀", callback_data: `pgm:${id}:0`, style: "primary" });
    expect(mid[1]).toMatchObject({ text: "▶", callback_data: `pgm:${id}:2`, style: "primary" });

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
