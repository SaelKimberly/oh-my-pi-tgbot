import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TelegramClient } from "../src/bot/telegram-client";
import { loadConfig } from "../src/core/config";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Telegram Client & Config", () => {
  test("getMe parses a mocked Telegram response without network access", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: { id: 123456789, is_bot: true, first_name: "Test Bot", username: "test_bot" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const client = new TelegramClient("123456:TEST_TOKEN_FOR_MOCK_ONLY");
    const me = await client.getMe();
    expect(me.is_bot).toBe(true);
    expect(me.id).toBe(123456789);
    expect(me.username).toBe("test_bot");
  });

  test("loadConfig requires and preserves a valid owner ID", () => {
    const config = loadConfig({
      telegramToken: "mock-token",
      botOwnerId: 123456789,
      defaultModel: "google-antigravity/gemini-3.7-flash",
    });

    expect(config.telegramToken).toBe("mock-token");
    expect(config.botOwnerId).toBe(123456789);
    expect(config.maxInputChars).toBeGreaterThan(0);
    expect(config.maxAttachmentBytes).toBeGreaterThan(0);
  });

  test("loadConfig rejects an invalid owner ID", () => {
    expect(() =>
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: Number.NaN,
      }),
    ).toThrow("BOT_OWNER_ID");
  });

  test("does not retry non-retryable Telegram 4xx responses", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(
        JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new TelegramClient("123456:TEST_TOKEN_FOR_MOCK_ONLY");
    await expect(client.getMe()).rejects.toThrow("Bad Request");
    expect(calls).toBe(1);
  });

  test("strips premium custom emoji tags unless explicitly opted in", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 1, date: 0, chat: { id: 1, type: "private" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const html = 'Hi <tg-emoji emoji-id="123">✨</tg-emoji>';
    const standard = new TelegramClient("123456:TEST_TOKEN_FOR_MOCK_ONLY");
    await standard.sendMessage(1, html, { parse_mode: "HTML" });
    expect(bodies[0].text).toBe("Hi ✨");

    const premium = new TelegramClient("123456:TEST_TOKEN_FOR_MOCK_ONLY", {
      enablePremiumEmoji: true,
    });
    await premium.editMessageText(1, 2, html, { parse_mode: "HTML" });
    expect(bodies[1].text).toBe(html);
  });

  test("premium emoji output is opt-in and disabled by default", () => {
    const previous = process.env.ENABLE_PREMIUM_EMOJI;
    delete process.env.ENABLE_PREMIUM_EMOJI;
    try {
      const config = loadConfig({ telegramToken: "mock-token", botOwnerId: 123456789 });
      expect(config.enablePremiumEmoji).toBe(false);
      expect(config.systemPrompt).not.toContain("emoji-id=");

      process.env.ENABLE_PREMIUM_EMOJI = "true";
      const enabled = loadConfig({ telegramToken: "mock-token", botOwnerId: 123456789 });
      expect(enabled.enablePremiumEmoji).toBe(true);
      expect(enabled.systemPrompt).toContain("emoji-id=");
    } finally {
      if (previous === undefined) delete process.env.ENABLE_PREMIUM_EMOJI;
      else process.env.ENABLE_PREMIUM_EMOJI = previous;
    }
  });

  test("default prompts do not force custom emoji or blockquotes in every response", () => {
    const config = loadConfig({ telegramToken: "mock-token", botOwnerId: 123456789 });
    expect(config.systemPrompt).not.toContain("EVERY response");
    expect(config.systemPrompt).not.toContain("Never omit");

    const premium = loadConfig({
      telegramToken: "mock-token",
      botOwnerId: 123456789,
      enablePremiumEmoji: true,
      systemPrompt: undefined,
    });
    expect(premium.systemPrompt).not.toContain("EVERY response");
    process.env.ENABLE_PREMIUM_EMOJI = "true";
    try {
      const premiumEnv = loadConfig({ telegramToken: "mock-token", botOwnerId: 123456789 });
      expect(premiumEnv.systemPrompt).not.toContain("Never omit");
    } finally {
      delete process.env.ENABLE_PREMIUM_EMOJI;
    }
  });

  test("sendLocalDocument uploads multipart form data with options", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-upload-"));
    let captured: { url: string; method?: string; body?: FormData } | undefined;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured = {
        url: String(url),
        method: init?.method,
        body: init?.body instanceof FormData ? init.body : undefined,
      };
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 12, date: 0, chat: { id: 42, type: "private" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      await fs.writeFile(path.join(root, "note.txt"), "hello");
      const client = new TelegramClient("123456:TEST_TOKEN_FOR_MOCK_ONLY");
      const result = await client.sendLocalDocument(
        42,
        path.join(root, "note.txt"),
        "note.txt",
        "Отчёт",
        {
          message_thread_id: 7,
          reply_to_message_id: 8,
          parse_mode: "HTML",
          disable_notification: true,
        },
      );
      expect(result.message_id).toBe(12);
      expect(captured?.url).toContain("/sendDocument");
      expect(captured?.method).toBe("POST");
      expect(captured?.body?.get("chat_id")).toBe("42");
      expect(captured?.body?.get("document")).toBeTruthy();
      expect(captured?.body?.get("caption")).toBe("Отчёт");
      expect(captured?.body?.get("message_thread_id")).toBe("7");
      expect(captured?.body?.get("reply_to_message_id")).toBe("8");
      expect(captured?.body?.get("disable_notification")).toBe("true");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test("sendMessage forwards disable_notification in JSON", async () => {
    let body: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 1, date: 0, chat: { id: 42, type: "private" } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const client = new TelegramClient("123456:TEST_TOKEN_FOR_MOCK_ONLY");
    await client.sendMessage(42, "quiet", { disable_notification: true });
    expect(body?.disable_notification).toBe(true);
  });
});
