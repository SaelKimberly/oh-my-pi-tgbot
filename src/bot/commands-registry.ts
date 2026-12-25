/**
 * Telegram Bot Command Menu Registration.
 * Configures the native Telegram command popup menu for users and owners.
 */

import type { BotConfig } from "../core/config";
import type { TelegramBotCommand } from "../core/types";
import type { TelegramClient } from "./telegram-client";

export const OWNER_COMMANDS: TelegramBotCommand[] = [
  { command: "start", description: "🚀 Главное меню и статус" },
  { command: "new", description: "🧹 Новый диалог (текущий в архив)" },
  { command: "newproject", description: "📁 Новый проект в папке и сессия в нём" },
  { command: "resume", description: "🕘 Вернуться к прошлому диалогу" },
  { command: "import", description: "📥 Продолжить локальную сессию OMP" },
  { command: "model", description: "🎯 Сменить модель LLM" },
  { command: "thinking", description: "🧠 Уровень размышлений (thinking)" },
  { command: "mode", description: "🛡 Режим аппрува инструментов" },
  { command: "status", description: "📊 Статус сессии и расход токенов" },
  { command: "cancel", description: "🛑 Прервать текущую задачу" },
  { command: "help", description: "📖 Полное руководство и команды" },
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
