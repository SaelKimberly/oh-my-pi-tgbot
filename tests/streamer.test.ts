import { describe, expect, test } from "bun:test";
import type { TelegramClient } from "../src/bot/telegram-client";
import { TelegramStreamConsumer } from "../src/services/streamer";

interface SentMessage {
  text: string;
  options?: Record<string, unknown>;
}

function makeStreamer() {
  const sent: SentMessage[] = [];
  const client = {
    sendMessage: async (_chatId: number, text: string, options?: Record<string, unknown>) => {
      sent.push({ text, options });
      return { message_id: sent.length, date: 0, chat: { id: 1, type: "private" } };
    },
    editMessageText: async () => true,
    sendChatAction: async () => true,
    setMessageReaction: async () => true,
    sendSticker: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
  } as unknown as TelegramClient;

  const streamer = new TelegramStreamConsumer({
    chatId: 1,
    client,
    enableStreaming: false,
    enableReactions: false,
    enableStickers: false,
  });
  return { streamer, sent };
}

describe("Streamer block activity strip", () => {
  test("collapses thinking, tool and code blocks into a top-line emoji strip", async () => {
    const { streamer, sent } = makeStreamer();
    streamer.recordBlock("🧠");
    streamer.onToolStart("bash", { command: "ls" }, "bash: ls");
    streamer.onToolEnd("bash");
    streamer.onTextDelta("Here is code:\n```js\nconsole.log(1)\n```\nDone");

    await streamer.finalize();

    expect(sent).toHaveLength(1);
    expect(sent[0].text.startsWith("🧠💻📄\n\n")).toBe(true);
    expect(sent[0].text).toContain("Done");
  });

  test("maps tools to distinct emojis", async () => {
    const { streamer, sent } = makeStreamer();
    for (const [name, args] of [
      ["read", { path: "a.ts" }],
      ["edit", { path: "a.ts" }],
      ["write", { path: "b.ts" }],
      ["grep", { pattern: "foo" }],
      ["web_search", { query: "x" }],
      ["task", { prompt: "y" }],
      ["mystery_tool", {}],
    ] as Array<[string, Record<string, unknown>]>) {
      streamer.onToolStart(name, args);
      streamer.onToolEnd(name);
    }
    streamer.onTextDelta("Done");

    await streamer.finalize();
    expect(sent[0].text.startsWith("📖✏️📝🔍🌐🤖🔧\n\n")).toBe(true);
  });

  test("keeps only the latest 10 emojis and prefixes the hidden count", async () => {
    const { streamer, sent } = makeStreamer();
    for (let i = 0; i < 13; i++) {
      streamer.recordBlock(i % 2 === 0 ? "🧠" : "🐚");
    }
    streamer.onTextDelta("Final answer");

    await streamer.finalize();

    expect(sent[0].text.startsWith("[+3] 🐚🧠🐚🧠🐚🧠🐚🧠🐚🧠\n\n")).toBe(true);
    expect(sent[0].text).toContain("Final answer");
  });

  test("omits the strip when no blocks were recorded", async () => {
    const { streamer, sent } = makeStreamer();
    streamer.onTextDelta("Just an answer");
    await streamer.finalize();
    expect(sent[0].text).toBe("Just an answer");
  });
});

describe("Draft streaming, rich final and action bars", () => {
  test("private chat: streams drafts with native stop and finalizes as a rich message", async () => {
    const drafts: Array<{ draftId: number; text: string; options?: Record<string, unknown> }> = [];
    const rich: Array<{ html?: string; options?: Record<string, unknown> }> = [];
    const client = {
      sendMessageDraft: async (
        _chatId: number,
        draftId: number,
        text: string,
        options?: Record<string, unknown>,
      ) => {
        drafts.push({ draftId, text, options });
        return true;
      },
      sendRichMessage: async (
        _chatId: number,
        message: { html?: string },
        options?: Record<string, unknown>,
      ) => {
        rich.push({ html: message.html, options });
        return { message_id: 9, date: 0, chat: { id: 1, type: "private" } };
      },
      sendMessage: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
      editMessageText: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
    } as unknown as TelegramClient;

    const streamer = new TelegramStreamConsumer({
      chatId: 1,
      client,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: true,
      debounceMs: 60_000,
      finalReplyMarkup: {
        inline_keyboard: [[{ text: "🔁 Повторить", callback_data: "retry" }]],
      },
    });

    await streamer.start();
    expect(drafts).toHaveLength(1);
    expect(drafts[0].options?.can_stop).toBe(true);
    expect(drafts[0].options?.keep_on_stop).toBe(true);

    streamer.recordBlock("🧠");
    streamer.onTextDelta("| A | B |\n|---|---|\n| 1 | 2 |\n\nAnswer");
    await streamer.finalize();

    expect(rich).toHaveLength(1);
    expect(rich[0].html).toContain("<table bordered striped compact>");
    expect(rich[0].html).toContain("🧠");
    expect(rich[0].html).toContain("Answer");
    const markup = rich[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string }>>;
    };
    expect(markup.inline_keyboard[0][0].callback_data).toBe("retry");
  });

  test("group chat: edit-mode progress carries a stop button and the final reply carries the action bar", async () => {
    const sent: Array<{ text: string; options?: Record<string, unknown> }> = [];
    const edits: Array<{ text: string; options?: Record<string, unknown> }> = [];
    const client = {
      sendMessage: async (
        _chatId: number,
        text: string,
        options?: Record<string, unknown>,
      ) => {
        sent.push({ text, options });
        return { message_id: 5, date: 0, chat: { id: -1, type: "group" } };
      },
      editMessageText: async (
        _chatId: number,
        _id: number,
        text: string,
        options?: Record<string, unknown>,
      ) => {
        edits.push({ text, options });
        return true;
      },
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({ message_id: 1, date: 0, chat: { id: -1, type: "group" } }),
    } as unknown as TelegramClient;

    const streamer = new TelegramStreamConsumer({
      chatId: -1,
      client,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: false,
      debounceMs: 60_000,
      finalReplyMarkup: {
        inline_keyboard: [[{ text: "🔁 Повторить", callback_data: "retry" }]],
      },
    });

    await streamer.start();
    const stopMarkup = sent[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string; style?: string }>>;
    };
    expect(stopMarkup.inline_keyboard[0][0]).toMatchObject({
      text: "⏹ Стоп",
      callback_data: "cmd_cancel",
      style: "danger",
    });

    streamer.onTextDelta("Group answer");
    await streamer.finalize();

    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain("Group answer");
    const finalMarkup = edits[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ callback_data?: string }>>;
    };
    expect(finalMarkup.inline_keyboard[0][0].callback_data).toBe("retry");
  });
});

describe("Progress keyboard cleanup", () => {
  test("final edit clears the Stop button when no final markup is configured", async () => {
    const sent: Array<{ options?: Record<string, unknown> }> = [];
    const edits: Array<{ options?: Record<string, unknown> }> = [];
    const client = {
      sendMessage: async (_chatId: number, _text: string, options?: Record<string, unknown>) => {
        sent.push({ options });
        return { message_id: 5, date: 0, chat: { id: -1, type: "group" } };
      },
      editMessageText: async (
        _chatId: number,
        _id: number,
        _text: string,
        options?: Record<string, unknown>,
      ) => {
        edits.push({ options });
        return true;
      },
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({ message_id: 1, date: 0, chat: { id: -1, type: "group" } }),
    } as unknown as TelegramClient;

    const streamer = new TelegramStreamConsumer({
      chatId: -1,
      client,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: false,
      debounceMs: 60_000,
    });

    await streamer.start();
    expect(sent[0].options?.reply_markup).toBeDefined();
    streamer.onTextDelta("Done");
    await streamer.finalize();
    expect(edits[0].options?.reply_markup).toEqual({ inline_keyboard: [] });
  });
});

describe("Progress block view (thinking + code)", () => {
  function makeProgressStreamer() {
    const client = {
      sendMessage: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
      editMessageText: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({}),
      sendMessageDraft: async () => true,
      sendRichMessageDraft: async () => true,
    } as unknown as TelegramClient;
    return new TelegramStreamConsumer({
      chatId: 1,
      client,
      enableStreaming: false,
      enableReactions: false,
      enableStickers: false,
    });
  }

  const progress = (streamer: TelegramStreamConsumer, rich = false): string =>
    (streamer as unknown as { buildProgressHtml(rich?: boolean): string }).buildProgressHtml(rich);

  test("shows the latest thinking block expanded and previous ones in a collapsible note", () => {
    const streamer = makeProgressStreamer();
    streamer.onThinkingStart();
    streamer.onThinkingDelta("first thought");
    streamer.onThinkingEnd();
    streamer.onThinkingStart();
    streamer.onThinkingDelta("second thought");

    const plain = progress(streamer);
    expect(plain).toContain("second thought");
    expect(plain).toContain("<blockquote expandable>");
    expect(plain).toContain("first thought");

    const rich = progress(streamer, true);
    expect(rich).toContain("<details><summary>");
    expect(rich).toContain("second thought");
  });

  test("renders code blocks as blocks and removes them from the body text", () => {
    const streamer = makeProgressStreamer();
    streamer.onTextDelta("Intro\n```js\nconst x = 1;\n```\nOutro");

    const html = progress(streamer);
    expect(html).toContain('<pre><code class="language-js">const x = 1;</code></pre>');
    expect(html).toContain("Intro");
    expect(html).toContain("Outro");
    expect(html.split("const x = 1").length - 1).toBe(1);
  });

  test("collapses older blocks to emojis and keeps only the recent window", () => {
    const streamer = makeProgressStreamer();
    for (let i = 0; i < 6; i++) {
      streamer.onThinkingStart();
      streamer.onThinkingDelta(`thought ${i}`);
      streamer.onThinkingEnd();
    }

    const html = progress(streamer);
    // 6 blocks, window 4 -> 2 older emojis on the top line
    expect(html.startsWith("🧠🧠\n")).toBe(true);
    expect(html).toContain("Предыдущие блоки (3)");
    expect(html).toContain("thought 5");
    expect(html).not.toContain("thought 0");
  });

  test("draft mode streams rich progress via sendRichMessageDraft", async () => {
    const richDrafts: Array<{ html?: string; options?: Record<string, unknown> }> = [];
    const client = {
      sendMessageDraft: async () => true,
      sendRichMessageDraft: async (
        _chatId: number,
        _draftId: number,
        message: { html?: string },
        options?: Record<string, unknown>,
      ) => {
        richDrafts.push({ html: message.html, options });
        return true;
      },
      sendMessage: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
      editMessageText: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({}),
    } as unknown as TelegramClient;

    const streamer = new TelegramStreamConsumer({
      chatId: 1,
      client,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: true,
      debounceMs: 60_000,
    });
    await streamer.start();
    streamer.onThinkingStart();
    streamer.onThinkingDelta("deep thought");
    streamer.onThinkingEnd();
    streamer.onTextDelta("Answer");

    await (streamer as unknown as { renderProgress(): Promise<void> }).renderProgress();

    expect(richDrafts).toHaveLength(1);
    expect(richDrafts[0].html).toContain("deep thought");
    expect(richDrafts[0].html).toContain("Answer");
    expect(richDrafts[0].options?.can_stop).toBe(true);
  });
});

describe("Turn footer metadata", () => {
  test("appends a minimalistic footer to the rich final message", async () => {
    const rich: Array<{ html?: string }> = [];
    const client = {
      sendMessageDraft: async () => true,
      sendRichMessageDraft: async () => true,
      sendRichMessage: async (_chatId: number, message: { html?: string }) => {
        rich.push({ html: message.html });
        return { message_id: 1, date: 0, chat: { id: 1, type: "private" } };
      },
      sendMessage: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
      editMessageText: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({}),
    } as unknown as TelegramClient;

    const streamer = new TelegramStreamConsumer({
      chatId: 1,
      client,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: true,
      debounceMs: 60_000,
    });
    await streamer.start();
    streamer.setFooterMeta({
      durationMs: 12_340,
      tokens: 12_345,
      cost: 0.00123,
      model: "opencode-go/deepseek-v4.1-flash",
      thinking: "low",
      thinkingAuto: true,
    });
    streamer.onTextDelta("Answer");
    await streamer.finalize();

    expect(rich).toHaveLength(1);
    expect(rich[0].html).toContain("Answer");
    expect(rich[0].html).toContain("<footer>⏱ 12.3s · 🎫 12.3k tok · 💵 $0.0012 · ⚡ deepseek-v4.1-flash · ◔ low (auto)</footer>");
  });

  test("appends the footer to group edit-mode final replies", async () => {
    const edits: Array<{ text: string }> = [];
    const client = {
      sendMessage: async () => ({ message_id: 5, date: 0, chat: { id: -1, type: "group" } }),
      editMessageText: async (_chatId: number, _id: number, text: string) => {
        edits.push({ text });
        return true;
      },
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({}),
    } as unknown as TelegramClient;

    const streamer = new TelegramStreamConsumer({
      chatId: -1,
      client,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: false,
      debounceMs: 60_000,
    });
    await streamer.start();
    streamer.setFooterMeta({ durationMs: 4_200, tokens: 500, model: "prov/model-0" });
    streamer.onTextDelta("Group answer");
    await streamer.finalize();

    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain("<i>⏱ 4.2s · 🎫 500 tok · ⚡ model-0</i>");
  });
});

describe("Thinking level glyphs (oh-my-pi style)", () => {
  test("maps levels to circle glyphs and fire for max in the footer", async () => {
    for (const [level, expected] of [
      ["off", "○ off"],
      ["minimal", "○ min"],
      ["low", "◔ low"],
      ["medium", "◑ med"],
      ["high", "◒ high"],
      ["xhigh", "◕ xhigh"],
      ["max", "🔥 max"],
    ] as Array<[string, string]>) {
      const edits: string[] = [];
      const client = {
        sendMessage: async () => ({ message_id: 5, date: 0, chat: { id: -1, type: "group" } }),
        editMessageText: async (_chatId: number, _id: number, text: string) => {
          edits.push(text);
          return true;
        },
        sendChatAction: async () => true,
        setMessageReaction: async () => true,
        sendSticker: async () => ({}),
      } as unknown as TelegramClient;
      const streamer = new TelegramStreamConsumer({
        chatId: -1,
        client,
        enableStreaming: true,
        enableReactions: false,
        enableStickers: false,
        isPrivateChat: false,
        debounceMs: 60_000,
      });
      await streamer.start();
      streamer.setFooterMeta({ durationMs: 1_000, thinking: level });
      streamer.onTextDelta("x");
      await streamer.finalize();
      expect(edits[0]).toContain(expected);
    }
  });
});
