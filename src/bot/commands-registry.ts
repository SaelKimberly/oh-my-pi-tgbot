/**
 * Telegram Bot Command Menu Registration.
 * Configures the native Telegram command popup menu for users and owners.
 */

import type { BotConfig } from "../core/config";
import type { TelegramBotCommand } from "../core/types";
import type { TelegramClient } from "./telegram-client";

export const OWNER_COMMANDS: TelegramBotCommand[] = [
  { command: "start", description: "🚀 Главное меню" },
  { command: "new", description: "🧹 Новый диалог" },
  { command: "resume", description: "🕘 Сессии проекта" },
  { command: "model", description: "🎯 Модель" },
  { command: "review", description: "🔎 Ревью кода" },
  { command: "settings", description: "⚙️ Настройки диалога" },
  { command: "status", description: "📊 Статус и токены" },
  { command: "cancel", description: "⏹ Остановить и очистить очередь" },
  { command: "help", description: "📖 Команды и справка" },
];

export async function setBotCommands(client: TelegramClient, config: BotConfig): Promise<boolean> {
  try {
    // Remove public command discovery, then publish commands only in the owner's private chat.
    await client.deleteMyCommands({ type: "default" });
    await client.deleteMyCommands({ type: "all_private_chats" });
    await client.deleteMyCommands({ type: "all_group_chats" });
    await client.deleteMyCommands({ type: "all_chat_administrators" });
    await client.setMyCommands(OWNER_COMMANDS, {
      type: "chat",
      chat_id: config.botOwnerId,
    });
    console.log(`✨ Registered owner-only command menu for ID: ${config.botOwnerId}`);

    console.log("✅ Telegram command menu successfully configured.");
    return true;
  } catch (err) {
    console.error("Failed to register Telegram bot commands:", err);
    return false;
  }
}

export async function delBotCommands(client: TelegramClient, config: BotConfig): Promise<void> {
  try {
    await client.deleteMyCommands({ type: "default" });
    await client.deleteMyCommands({ type: "all_private_chats" });
    await client.deleteMyCommands({ type: "all_group_chats" });
    await client.deleteMyCommands({ type: "all_chat_administrators" });

    await client.deleteMyCommands({ type: "chat", chat_id: config.botOwnerId });
  } catch (err) {
    console.error("Failed to delete Telegram bot commands:", err);
  }
}
