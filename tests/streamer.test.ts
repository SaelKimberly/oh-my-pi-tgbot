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
  test("collapses thinking, tool and code blocks into an activity drawer above the answer", async () => {
    const { streamer, sent } = makeStreamer();
    streamer.recordBlock("🧠");
    streamer.onToolStart("bash", { command: "ls" }, "bash: ls");
    streamer.onToolEnd("bash");
    streamer.onTextDelta("Here is code:\n```js\nconsole.log(1)\n```\nDone");

    await streamer.finalize();

    expect(sent).toHaveLength(1);
    expect(sent[0].text.startsWith(
      "<blockquote expandable>⚙️ <b>Ход работы</b> · 3 шага\n🧠💻📄</blockquote>\n\n",
    )).toBe(true);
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
    expect(sent[0].text.startsWith(
      "<blockquote expandable>⚙️ <b>Ход работы</b> · 7 шагов\n📖✏️📝🔍🌐🤖🔧</blockquote>\n\n",
    )).toBe(true);
  });

  test("keeps only the latest 10 emojis and prefixes the hidden count", async () => {
    const { streamer, sent } = makeStreamer();
    for (let i = 0; i < 13; i++) {
      streamer.recordBlock(i % 2 === 0 ? "🧠" : "🐚");
    }
    streamer.onTextDelta("Final answer");

    await streamer.finalize();

    expect(sent[0].text.startsWith(
      "<blockquote expandable>⚙️ <b>Ход работы</b> · 13 шагов\n[+3] 🐚🧠🐚🧠🐚🧠🐚🧠🐚🧠</blockquote>\n\n",
    )).toBe(true);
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
    expect(rich[0].html).toContain(
      "<details><summary>⚙️ Ход работы · 1 шаг</summary>🧠</details>",
    );
    expect(rich[0].html).toContain("<p>Answer</p>");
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

describe("Advisor notes display", () => {
  test("renders advisor notes as colored blockquotes with cite before the footer in rich messages", async () => {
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
    streamer.onTextDelta("Answer");
    streamer.onAdvisorNotes([
      { note: "Missing test", severity: "concern", advisor: "reviewer" },
      { note: "Broken build", severity: "blocker" },
      { note: "Typo", severity: "nit" },
    ]);
    // Duplicate notes are ignored.
    streamer.onAdvisorNotes([{ note: "Broken build", severity: "blocker" }]);
    expect(streamer.getAdvisorNotes()).toHaveLength(3);

    const progress = (streamer as unknown as { buildProgressHtml(rich?: boolean): string }).buildProgressHtml(true);
    expect(progress).toContain("⚠️ <b>Advisor · reviewer · concern</b>");

    streamer.setFooterMeta({ durationMs: 1000, tokens: 10, model: "prov/model" });
    await streamer.finalize();

    const html = rich[0].html!;
    expect(html).toContain("<blockquote>⚠️ <b>Advisor · reviewer · concern</b>");
    expect(html).toContain("<cite>⚠️ reviewer · concern</cite></blockquote>");
    expect(html).toContain("<blockquote>⛔ <b>Advisor · blocker</b>");
    expect(html).toContain("<blockquote>👀 <b>Advisor · nit</b>");
    // Notes sit inside the body, before the turn footer.
    expect(html.indexOf("Advisor · reviewer · concern")).toBeLessThan(html.indexOf("<footer>"));
    expect(html.indexOf("Answer")).toBeLessThan(html.indexOf("Advisor · reviewer · concern"));
  });

  test("renders plain blockquote notes without cite in standard HTML (groups)", async () => {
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
    streamer.onTextDelta("Body");
    streamer.onAdvisorNotes([{ note: "Check X", severity: "blocker" }]);
    await streamer.finalize();

    expect(edits[0]).toContain("<blockquote>⛔ <b>Advisor · blocker</b>\nCheck X</blockquote>");
    expect(edits[0]).not.toContain("<cite>");
  });
});

describe("Long output: rich limit and paged view", () => {
  test("private rich message stays single up to the Bot API rich limit (32k chars), no buttons", async () => {
    const rich: Array<{ html?: string; options?: Record<string, unknown> }> = [];
    const client = {
      sendMessageDraft: async () => true,
      sendRichMessageDraft: async () => true,
      sendRichMessage: async (_chatId: number, message: { html?: string }, options?: Record<string, unknown>) => {
        rich.push({ html: message.html, options });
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
    streamer.onTextDelta(`# Long output\n\n${"Detailed sentence about behavior. ".repeat(220)}`);
    await streamer.finalize();

    expect(rich).toHaveLength(1);
    expect(rich[0].html!.length).toBeGreaterThan(3900);
    expect(rich[0].html!.length).toBeLessThan(32000);
    expect(rich[0].options?.reply_markup).toBeUndefined();
  });

  test("long standard output becomes a two-button paged view split on headings", async () => {
    const sent: Array<{ text: string; options?: Record<string, unknown> }> = [];
    const edits: Array<{ text: string; options?: Record<string, unknown> }> = [];
    const registered: string[][] = [];
    const client = {
      sendMessage: async (_chatId: number, text: string, options?: Record<string, unknown>) => {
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
      sendSticker: async () => ({}),
    } as unknown as TelegramClient;

    const paragraphs = Array.from({ length: 6 }, (_, index) =>
      `# Header ${index + 1}\n\n${"Section body words that describe the result. ".repeat(18)}`,
    ).join("\n\n");

    const streamer = new TelegramStreamConsumer({
      chatId: -1,
      client,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: false,
      debounceMs: 60_000,
      registerPagedMessage: (pages: string[]) => {
        registered.push(pages);
        return "testpage";
      },
    });
    await streamer.start();
    streamer.onTextDelta(paragraphs);
    await streamer.finalize();

    expect(registered).toHaveLength(1);
    const pages = registered[0];
    expect(pages.length).toBeGreaterThan(1);
    // Semantic split: the first page keeps whole sections and does not start mid-section.
    expect(pages[0]).toContain("Header 1");
    expect(pages[0]).not.toContain("Header 3");
    expect(pages[1]).toContain("Header 3");
    expect(pages[0]).toContain("Стр. 1/");
    expect(pages[pages.length - 1]).toContain(`Стр. ${pages.length}/${pages.length}`);
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(4096);
    }

    // Final edit shows page 0 with two scroll buttons; no overflow messages were sent.
    expect(sent).toHaveLength(1); // initial progress message
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toBe(pages[0]);
    const markup = edits[0].options?.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; callback_data?: string; disabled?: unknown; style?: string }>>;
    };
    expect(markup.inline_keyboard).toHaveLength(1);
    expect(markup.inline_keyboard[0]).toHaveLength(2);
    expect(markup.inline_keyboard[0][0]).toMatchObject({ text: "◀", disabled: {} });
    expect(markup.inline_keyboard[0][1]).toMatchObject({
      text: "▶",
      callback_data: "pgm:testpage:1",
    });
    expect(markup.inline_keyboard[0][1].style).toBeUndefined();
  });

  test("short standard answer is a single message without pager buttons", async () => {
    const edits: Array<{ text: string; options?: Record<string, unknown> }> = [];
    let registered = 0;
    const client = {
      sendMessage: async () => ({ message_id: 5, date: 0, chat: { id: -1, type: "group" } }),
      editMessageText: async (_chatId: number, _id: number, text: string, options?: Record<string, unknown>) => {
        edits.push({ text, options });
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
      registerPagedMessage: () => {
        registered++;
        return "unused";
      },
    });
    await streamer.start();
    streamer.onTextDelta("Short answer");
    await streamer.finalize();

    expect(registered).toBe(0);
    expect(edits).toHaveLength(1);
    expect(edits[0].text).toContain("Short answer");
    expect(edits[0].text).not.toContain("Стр.");
    expect(edits[0].options?.reply_markup).toEqual({ inline_keyboard: [] });
  });
});

describe("Progress modes, terminal status, artifacts, and status reactions", () => {
  test("compact and minimal progress omit thinking details", () => {
    const client = {
      sendMessage: async () => ({ message_id: 1, date: 0, chat: { id: 1, type: "private" } }),
      editMessageText: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({}),
      sendMessageDraft: async () => true,
      sendRichMessageDraft: async () => true,
    } as unknown as TelegramClient;

    const make = (progressMode: "full" | "compact" | "minimal") =>
      new TelegramStreamConsumer({
        chatId: 1,
        client,
        enableStreaming: false,
        enableReactions: false,
        enableStickers: false,
        progressMode,
      });
    const build = (streamer: TelegramStreamConsumer, rich = false): string => {
      const target = streamer as unknown as { buildProgressHtml(value?: boolean): string };
      return target.buildProgressHtml(rich);
    };

    for (const mode of ["compact", "minimal"] as const) {
      const streamer = make(mode);
      streamer.onThinkingStart();
      streamer.onThinkingDelta("secret thought");
      streamer.onThinkingEnd();
      streamer.onToolStart("bash", { command: "ls" });
      streamer.onTextDelta("Visible answer");
      const html = build(streamer);
      expect(html).not.toContain("secret thought");
      expect(html).toContain(mode === "minimal" ? "⏳ Работаю…" : "Visible answer");
    }
  });

  test("heartbeat repaints compact elapsed status while a turn is running", async () => {
    const beat = Promise.withResolvers<void>();
    const edits: string[] = [];
    const client = {
      sendMessage: async () => ({ message_id: 5, date: 0, chat: { id: -1, type: "group" } }),
      editMessageText: async (_chatId: number, _id: number, text: string) => {
        edits.push(text);
        if (text.includes("Работаю")) beat.resolve();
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
      progressMode: "compact",
      heartbeatMs: 10,
      debounceMs: 60_000,
    });
    await streamer.start();
    await beat.promise;
    expect(edits.some((text) => text.includes("Работаю…"))).toBe(true);
    await streamer.finalize();
  });

  test("terminal status renders outside the answer body in standard and rich replies", async () => {
    const edits: string[] = [];
    const groupClient = {
      sendMessage: async () => ({ message_id: 5, date: 0, chat: { id: -1, type: "group" } }),
      editMessageText: async (_chatId: number, _id: number, text: string) => {
        edits.push(text);
        return true;
      },
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({}),
    } as unknown as TelegramClient;
    const groupStreamer = new TelegramStreamConsumer({
      chatId: -1,
      client: groupClient,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: false,
      debounceMs: 60_000,
    });
    await groupStreamer.start();
    groupStreamer.onTextDelta("Partial answer");
    groupStreamer.setFooterMeta({
      durationMs: 900,
      status: "error",
      statusMessage: "Повторите запрос",
    });
    await groupStreamer.finalize();
    expect(edits[0]).toContain("Partial answer");
    expect(edits[0]).toContain("Ошибка выполнения.");
    expect(edits[0]).toContain("Повторите запрос");
    expect(edits[0].indexOf("Partial answer")).toBeLessThan(edits[0].indexOf("Ошибка выполнения"));

    const rich: Array<{ html?: string }> = [];
    const privateClient = {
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
    const privateStreamer = new TelegramStreamConsumer({
      chatId: 1,
      client: privateClient,
      enableStreaming: true,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: true,
      debounceMs: 60_000,
    });
    await privateStreamer.start();
    privateStreamer.onTextDelta("Partial rich");
    privateStreamer.setFooterMeta({
      durationMs: 900,
      status: "stopped",
      statusMessage: "Задача прервана пользователем.",
    });
    await privateStreamer.finalize();
    expect(rich).toHaveLength(1);
    expect(rich[0].html).toContain("Partial rich");
    expect(rich[0].html).toContain("Остановлено пользователем.</b><br>Задача прервана пользователем.");
    expect(rich[0].html!.indexOf("Partial rich")).toBeLessThan(
      rich[0].html!.indexOf("Остановлено пользователем"),
    );
  });

  test("artifacts are exposed and stripped from the visible answer", async () => {
    const sent: string[] = [];
    const client = {
      sendMessage: async (_chatId: number, text: string) => {
        sent.push(text);
        return { message_id: 1, date: 0, chat: { id: -1, type: "group" } };
      },
      editMessageText: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async () => true,
      sendSticker: async () => ({}),
    } as unknown as TelegramClient;
    const streamer = new TelegramStreamConsumer({
      chatId: -1,
      client,
      enableStreaming: false,
      enableReactions: false,
      enableStickers: false,
      parseArtifacts: true,
    });
    streamer.onTextDelta("Answer\n\n[SEND_FILE:note.txt|caption]");
    await streamer.finalize();
    expect(streamer.getArtifacts()).toEqual([{ path: "note.txt", caption: "caption" }]);
    expect(sent.join("\n")).toContain("Answer");
    expect(sent.join("\n")).not.toContain("SEND_FILE");
  });

  test("optional status reactions use accepted/done/error emojis", async () => {
    const reactions: string[][] = [];
    const client = {
      sendMessage: async () => ({ message_id: 5, date: 0, chat: { id: -1, type: "group" } }),
      editMessageText: async () => true,
      sendChatAction: async () => true,
      setMessageReaction: async (
        _chatId: number,
        _id: number,
        types: Array<{ emoji?: string }>,
      ) => {
        reactions.push(types.map((item) => item.emoji ?? ""));
        return true;
      },
      sendSticker: async () => ({}),
    } as unknown as TelegramClient;
    const streamer = new TelegramStreamConsumer({
      chatId: -1,
      client,
      enableStreaming: false,
      enableReactions: false,
      enableStickers: false,
      isPrivateChat: false,
      replyToMessageId: 10,
      statusReactions: true,
    });
    await streamer.start();
    streamer.onTextDelta("Done");
    streamer.setFooterMeta({ durationMs: 10, status: "error", statusMessage: "x" });
    await streamer.finalize();
    expect(reactions).toEqual([["👀"], ["👎"]]);
  });
});
