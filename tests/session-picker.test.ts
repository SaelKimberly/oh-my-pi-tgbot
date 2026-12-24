import { describe, expect, test } from "bun:test";
import { MessageHandler } from "../src/bot/handlers";
import { loadConfig } from "../src/core/config";
import type { TelegramCallbackQuery, TelegramInlineKeyboardMarkup } from "../src/core/types";
import type { AgentBridge } from "../src/services/agent-bridge";
import type { TelegramClient } from "../src/bot/telegram-client";
import type { SessionSummary } from "../src/services/session-library";

function makeSummary(index: number): SessionSummary {
  return {
    path: `/tmp/session-${index}.jsonl`,
    id: `session-${index}`,
    title: `Chat number ${index}`,
    cwd: "/home/user/oss/demo",
    modified: new Date("2026-12-24T10:00:00Z"),
    messageCount: index,
  };
}

function makeHandler(options: {
  archived?: SessionSummary[];
  local?: SessionSummary[];
}) {
  const edits: Array<{ messageId: number; text: string; markup?: TelegramInlineKeyboardMarkup }> = [];
  const answers: Array<{ id: string; text?: string }> = [];
  const deletions: Array<{ chatId: number; messageId: number }> = [];

  const client = {
    sendMessage: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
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
  } as unknown as TelegramClient;

  const bridge = {
    listArchivedSessions: async () =>
      (options.archived ?? []).map((summary) => ({ archiveId: `archive-${summary.id}`, summary })),
    listLocalSessions: async () => options.local ?? [],
  } as unknown as AgentBridge;

  const handler = new MessageHandler(
    client,
    bridge,
    loadConfig({ telegramToken: "mock", botOwnerId: 123 }),
    {} as never,
  );
  return { handler, edits, answers, deletions };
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

describe("Paged session picker", () => {
  test("renders the first page of archived conversations with navigation", async () => {
    const archived = Array.from({ length: 12 }, (_, index) => makeSummary(index + 1));
    const { handler, edits, answers } = makeHandler({ archived });

    await handler.handleCallbackQuery(callbackQuery("pg:resume:0"));

    expect(answers).toEqual([{ id: "cb-1", text: undefined }]);
    expect(edits).toHaveLength(1);
    expect(edits[0].messageId).toBe(55);
    expect(edits[0].text).toContain("Страница 1/2");
    expect(edits[0].text).toContain("всего 12");

    const rows = edits[0].markup?.inline_keyboard ?? [];
    // 8 items + navigation row + close row
    expect(rows).toHaveLength(10);
    expect(rows[8].map((button) => button.callback_data)).toEqual([undefined, "pg:resume:1"]);
    expect(rows[8][0].disabled).toEqual({});
    expect(rows[8][1].style).toBe("primary");
    expect(rows[9].map((button) => button.callback_data)).toEqual(["pg:close"]);
    expect(rows[9][0].style).toBe("danger");
  });

  test("renders the last page and the back button", async () => {
    const archived = Array.from({ length: 12 }, (_, index) => makeSummary(index + 1));
    const { handler, edits } = makeHandler({ archived });

    await handler.handleCallbackQuery(callbackQuery("pg:resume:1"));

    expect(edits[0].text).toContain("Страница 2/2");
    const rows = edits[0].markup?.inline_keyboard ?? [];
    // 4 items + navigation row + close row
    expect(rows).toHaveLength(6);
    expect(rows[4].map((button) => button.callback_data)).toEqual(["pg:resume:0", undefined]);
  });

  test("clamps an out-of-range page and handles pagination for local sessions", async () => {
    const local = Array.from({ length: 3 }, (_, index) => makeSummary(index + 1));
    const { handler, edits } = makeHandler({ local });

    await handler.handleCallbackQuery(callbackQuery("pg:import:99"));

    expect(edits[0].text).toContain("Страница 1/1");
    expect(edits[0].text).toContain("Локальные сессии OMP");
    // 3 items + close row, no navigation row for a single page
    expect(edits[0].markup?.inline_keyboard).toHaveLength(4);
  });

  test("closes the picker message", async () => {
    const { handler, deletions, answers } = makeHandler({});
    await handler.handleCallbackQuery(callbackQuery("pg:close"));
    expect(answers).toHaveLength(1);
    expect(deletions).toEqual([{ chatId: 123, messageId: 55 }]);
  });
});
