import { describe, expect, test } from "bun:test";
import { MessageHandler } from "../src/bot/handlers";
import { loadConfig } from "../src/core/config";
import type { TelegramCallbackQuery, TelegramInlineKeyboardMarkup } from "../src/core/types";
import type { AgentBridge } from "../src/services/agent-bridge";
import type { TelegramClient } from "../src/bot/telegram-client";
import type { SessionSummary } from "../src/services/session-library";

const PROJECT = "/home/user/oss/demo";

function makeSummary(
  index: number,
  overrides?: { cwd?: string; modified?: Date; title?: string },
): SessionSummary {
  return {
    path: `/tmp/session-${index}.jsonl`,
    id: `session-${index}`,
    title: overrides?.title ?? `Chat number ${index}`,
    cwd: overrides?.cwd ?? PROJECT,
    modified: overrides?.modified ?? new Date("2026-12-24T10:00:00Z"),
    messageCount: index,
  };
}

function makeHandler(options: {
  archived?: SessionSummary[];
  projectSessions?: SessionSummary[];
  local?: SessionSummary[];
  projectCwd?: string;
}) {
  const edits: Array<{ messageId: number; text: string; markup?: TelegramInlineKeyboardMarkup }> = [];
  const sent: Array<{ text: string; options?: Record<string, unknown> }> = [];
  const answers: Array<{ id: string; text?: string }> = [];
  const deletions: Array<{ chatId: number; messageId: number }> = [];
  const imported: string[] = [];
  const resumed: string[] = [];

  const client = {
    sendMessage: async (_chatId: number, text: string, sendOptions?: Record<string, unknown>) => {
      sent.push({ text, options: sendOptions });
      return { message_id: 1, date: 0, chat: { id: 1, type: "private" } };
    },
    editMessageText: async (
      _chatId: number,
      messageId: number,
      text: string,
      editOptions?: { reply_markup?: TelegramInlineKeyboardMarkup },
    ) => {
      edits.push({ messageId, text, markup: editOptions?.reply_markup });
      return true;
    },
    answerCallbackQuery: async (id: string, answerOptions?: { text?: string }) => {
      answers.push({ id, text: answerOptions?.text });
      return true;
    },
    deleteMessage: async (chatId: number, messageId: number) => {
      deletions.push({ chatId, messageId });
      return true;
    },
    sendChatAction: async () => true,
  } as unknown as TelegramClient;

  const archived = options.archived ?? [];
  const projectSessions = options.projectSessions ?? [];
  const local = options.local ?? [];
  const session = {
    projectCwd: options.projectCwd ?? PROJECT,
    sessionDir: "/tmp/sd",
    workspaceDir: "/tmp/ws",
  };

  const bridge = {
    listArchivedSessions: async () =>
      archived.map((summary) => ({ archiveId: `archive-${summary.id}`, summary })),
    listProjectSessions: async () => projectSessions,
    listLocalSessions: async () => local,
    getOrCreateSession: async () => session,
    importLocalSession: async (_c: number, _u: number, _n: unknown, _t: unknown, path: string) => {
      imported.push(path);
      return local[0] ?? projectSessions[0] ?? makeSummary(0);
    },
    resumeArchivedSession: async (
      _c: number,
      _u: number,
      _n: unknown,
      _t: unknown,
      archiveId: string,
    ) => {
      resumed.push(archiveId);
      return archived[0];
    },
  } as unknown as AgentBridge;

  const handler = new MessageHandler(
    client,
    bridge,
    loadConfig({ telegramToken: "mock", botOwnerId: 123 }),
    {} as never,
  );
  return { handler, edits, sent, answers, deletions, imported, resumed };
}

function callbackQuery(data: string): TelegramCallbackQuery {
  return {
    id: "cb-1",
    from: { id: 123, is_bot: false, first_name: "Owner" },
    data,
    message: {
      message_id: 55,
      date: 0,
      chat: { id: 123, type: "private" },
      from: { id: 1, is_bot: true, first_name: "Bot" },
    },
  };
}

describe("Project session picker (/resume)", () => {
  test("lists all sessions of the current project as a numbered list", async () => {
    const archived = [
      makeSummary(1, { modified: new Date("2026-12-24T10:00:00Z"), title: "Old bot dialog" }),
    ];
    const projectSessions = [
      makeSummary(2, { modified: new Date("2026-12-23T10:00:00Z"), title: "Local omp session" }),
    ];
    const { handler, edits, answers } = makeHandler({ archived, projectSessions });

    await handler.handleCallbackQuery(callbackQuery("pg:resume:0"));

    expect(answers).toEqual([{ id: "cb-1", text: undefined }]);
    expect(edits).toHaveLength(1);
    expect(edits[0].messageId).toBe(55);
    expect(edits[0].text).toContain("🕘 Сессии проекта");
    expect(edits[0].text).toContain(PROJECT);
    expect(edits[0].text).toContain("Всего: 2 · Страница 1/1");
    // sorted by modified desc: archived dialog (newer) first, local session second
    expect(edits[0].text).toContain("1. 🗄 <b>Old bot dialog</b>");
    expect(edits[0].text).toContain("2. 📄 <b>Local omp session</b>");

    const rows = edits[0].markup?.inline_keyboard ?? [];
    // number buttons row + close row (single page, no nav)
    expect(rows).toHaveLength(2);
    expect(rows[0].map((button) => button.text)).toEqual(["1", "2"]);
    expect(rows[0][0].callback_data?.startsWith("sess:resume:")).toBe(true);
    expect(rows[0][1].callback_data?.startsWith("sess:import:")).toBe(true);
    expect(rows[1].map((button) => button.callback_data)).toEqual(["pg:close"]);
  });

  test("filters archived dialogs to the current project", async () => {
    const archived = [
      makeSummary(1, { cwd: PROJECT }),
      makeSummary(2, { cwd: "/home/user/oss/other-project" }),
    ];
    const { handler, edits } = makeHandler({ archived });

    await handler.handleCallbackQuery(callbackQuery("pg:resume:0"));

    expect(edits[0].text).toContain("Всего: 1");
    expect(edits[0].text).not.toContain("Chat number 2");
    expect(edits[0].text).toContain("1. 🗄 <b>Chat number 1</b>");
  });

  test("paginates with number buttons and pager arrows", async () => {
    const archived = Array.from({ length: 12 }, (_, index) =>
      makeSummary(index + 1, { modified: new Date(Date.parse("2026-12-24T10:00:00Z") - index * 1000) }),
    );
    const { handler, edits } = makeHandler({ archived });

    await handler.handleCallbackQuery(callbackQuery("pg:resume:0"));
    expect(edits[0].text).toContain("Страница 1/2");
    const rows = edits[0].markup?.inline_keyboard ?? [];
    // number buttons + nav row + close row
    expect(rows).toHaveLength(3);
    expect(rows[0].map((button) => button.text)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
    expect(rows[1].map((button) => button.callback_data)).toEqual([undefined, "pg:resume:1"]);
    expect(rows[1][0].disabled).toEqual({});
    expect(rows[1][1].style).toBe("primary");
    expect(rows[2][0].style).toBe("danger");

    await handler.handleCallbackQuery(callbackQuery("pg:resume:1"));
    expect(edits[1].text).toContain("Страница 2/2");
    const page2 = edits[1].markup?.inline_keyboard ?? [];
    expect(page2[0].map((button) => button.text)).toEqual(["1", "2", "3", "4"]);
    expect(page2[1].map((button) => button.callback_data)).toEqual(["pg:resume:0", undefined]);
  });

  test("shows a hint when the current project has no sessions", async () => {
    const { handler, edits } = makeHandler({});

    await handler.handleCallbackQuery(callbackQuery("pg:resume:0"));

    expect(edits[0].text).toContain("В этом проекте ещё нет сессий omp");
    expect(edits[0].markup?.inline_keyboard ?? []).toEqual([]);
  });

  test("selecting a local session imports it; selecting an archived dialog restores it", async () => {
    const archived = [makeSummary(1, { modified: new Date("2026-12-24T10:00:00Z") })];
    const projectSessions = [makeSummary(2, { modified: new Date("2026-12-23T10:00:00Z") })];
    const { handler, edits, imported, resumed } = makeHandler({ archived, projectSessions });

    await handler.handleCallbackQuery(callbackQuery("pg:resume:0"));
    const rows = edits[0].markup?.inline_keyboard ?? [];
    const archivedButton = rows[0][0].callback_data!;
    const localButton = rows[0][1].callback_data!;

    await handler.handleCallbackQuery(callbackQuery(archivedButton));
    expect(resumed).toEqual(["archive-session-1"]);
    await handler.handleCallbackQuery(callbackQuery(localButton));
    expect(imported).toEqual(["/tmp/session-2.jsonl"]);
  });
});

describe("All local sessions picker (/import)", () => {
  test("clamps an out-of-range page and lists local sessions with project names", async () => {
    const local = [
      makeSummary(1),
      makeSummary(2, { cwd: "/home/user/oss/other-project" }),
      makeSummary(3),
    ];
    const { handler, edits } = makeHandler({ local });

    await handler.handleCallbackQuery(callbackQuery("pg:import:99"));

    expect(edits[0].text).toContain("Страница 1/1");
    expect(edits[0].text).toContain("Локальные сессии OMP");
    expect(edits[0].text).toContain("Всего: 3 · Страница 1/1");
    expect(edits[0].text).toContain("demo");
    expect(edits[0].text).toContain("other-project");
    // number buttons row + close row, no navigation row for a single page
    expect(edits[0].markup?.inline_keyboard).toHaveLength(2);
  });

  test("closes the picker message", async () => {
    const { handler, deletions, answers } = makeHandler({});
    await handler.handleCallbackQuery(callbackQuery("pg:close"));
    expect(answers).toHaveLength(1);
    expect(deletions).toEqual([{ chatId: 123, messageId: 55 }]);
  });
});
