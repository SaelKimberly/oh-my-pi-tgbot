/**
 * Core type definitions for OMP Telegram Bot bridge.
 */

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  is_forum?: boolean;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramSticker {
  file_id: string;
  file_unique_id: string;
  type?: string;
  width: number;
  height: number;
  is_animated?: boolean;
  is_video?: boolean;
  emoji?: string;
  set_name?: string;
  file_size?: number;
}

export interface TelegramVoice {
  file_id: string;
  file_unique_id: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramAudio {
  file_id: string;
  file_unique_id: string;
  duration: number;
  performer?: string;
  title?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessageEntity {
  type: "mention" | "hashtag" | "cashtag" | "bot_command" | "url" | "email" | "phone_number" | "bold" | "italic" | "underline" | "strikethrough" | "spoiler" | "blockquote" | "code" | "pre" | "text_link" | "text_mention" | "custom_emoji";
  offset: number;
  length: number;
  url?: string;
  user?: TelegramUser;
  language?: string;
  custom_emoji_id?: string;
}

export interface TelegramMessageQuote {
  text: string;
  position?: number;
  is_manual?: boolean;
  entities?: TelegramMessageEntity[];
}

export interface TelegramMessage {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  from?: TelegramUser;
  sender_chat?: TelegramChat;
  date: number;
  chat: TelegramChat;
  forward_from?: TelegramUser;
  forward_from_chat?: TelegramChat;
  reply_to_message?: TelegramMessage;
  quote?: TelegramMessageQuote;
  text?: string;
  entities?: TelegramMessageEntity[];
  ephemeral_message_id?: number;
  receiver_user?: TelegramUser;
  caption?: string;
  caption_entities?: TelegramMessageEntity[];
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  sticker?: TelegramSticker;
  voice?: TelegramVoice;
  audio?: TelegramAudio;
}

export interface TelegramInlineKeyboardButton {
  text: string;
  url?: string;
  callback_data?: string;
  copy_text?: { text: string };
  style?: "primary" | "success" | "danger";
  disabled?: Record<string, never>;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramKeyboardButton {
  text: string;
  style?: "primary" | "success" | "danger";
}

export interface TelegramReplyKeyboardMarkup {
  keyboard: TelegramKeyboardButton[][];
  is_persistent?: boolean;
  resize_keyboard?: boolean;
  one_time_keyboard?: boolean;
  selective?: boolean;
  input_field_placeholder?: string;
}

export interface TelegramReplyKeyboardRemove {
  remove_keyboard: true;
  selective?: boolean;
}

export interface TelegramForceReply {
  force_reply: true;
  selective?: boolean;
  input_field_placeholder?: string;
}

export type TelegramReplyMarkup =
  | TelegramInlineKeyboardMarkup
  | TelegramReplyKeyboardMarkup
  | TelegramReplyKeyboardRemove
  | TelegramForceReply;

export interface EphemeralMessageParameters {
  receiver_user_id?: number;
  callback_query_id?: string;
  replace_callback_query_message?: boolean;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface MessageGenerationStopped {
  chat: TelegramChat;
  message_thread_id?: number;
  draft_id: number;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  stopped_message_generation?: MessageGenerationStopped;
}

export interface TelegramFile {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_path?: string;
}

export interface TelegramReactionTypeEmoji {
  type: "emoji";
  emoji: string;
}

export interface TelegramReactionTypeCustomEmoji {
  type: "custom_emoji";
  custom_emoji_id: string;
}

export type TelegramReactionType = TelegramReactionTypeEmoji | TelegramReactionTypeCustomEmoji;

export interface TelegramBotCommand {
  command: string;
  description: string;
}

export type TelegramBotCommandScope =
  | { type: "default" }
  | { type: "all_private_chats" }
  | { type: "all_group_chats" }
  | { type: "all_chat_administrators" }
  | { type: "chat"; chat_id: number | string }
  | { type: "chat_administrators"; chat_id: number | string }
  | { type: "chat_member"; chat_id: number | string; user_id: number };

// ==========================================
// OMP Agent JSON-Streaming Event Definitions
// ==========================================

export interface OmpTurnStartEvent {
  type: "turn_start";
}

export interface OmpTurnEndEvent {
  type: "turn_end";
  message?: {
    role: "assistant";
    content: Array<{
      type: "text" | "toolCall";
      text?: string;
    }>;
    usage?: {
      input: number;
      output: number;
      totalTokens: number;
      cost?: {
        total?: number;
      };
    };
    duration?: number;
  };
}

export interface OmpToolExecutionStartEvent {
  type: "tool_execution_start";
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  intent?: string;
}

export interface OmpToolExecutionUpdateEvent {
  type: "tool_execution_update";
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  partialResult?: {
    content?: Array<{
      type: string;
      text?: string;
    }>;
  };
}

export interface OmpToolExecutionEndEvent {
  type: "tool_execution_end";
  toolCallId: string;
  toolName: string;
  result?: {
    content?: Array<{
      type: string;
      text?: string;
    }>;
  };
  isError?: boolean;
}

export interface OmpMessageUpdateEvent {
  type: "message_update";
  assistantMessageEvent: {
    type: "text_start" | "text_delta" | "text_end" | "toolcall_start" | "toolcall_delta" | "toolcall_end";
    delta?: string;
    content?: string;
    contentIndex?: number;
  };
}

export interface OmpAgentEndEvent {
  type: "agent_end";
  messages?: unknown[];
}

export type OmpStreamEvent =
  | OmpTurnStartEvent
  | OmpTurnEndEvent
  | OmpToolExecutionStartEvent
  | OmpToolExecutionUpdateEvent
  | OmpToolExecutionEndEvent
  | OmpMessageUpdateEvent
  | OmpAgentEndEvent
  | { type: string; [key: string]: unknown };

// ==========================================
// Session State & Chat Session Info
// ==========================================

export type ProgressMode = "full" | "compact" | "minimal";
export type TurnStatus = "done" | "stopped" | "error" | "blocked" | "truncated";

export interface QueuedPrompt {
  id: string;
  prompt: string;
  userId: number;
  username?: string;
  messageId?: number;
  suppressReply?: boolean;
  createdAt: number;
}

export interface ChatSessionState {
  sessionKey: string;
  chatId: number;
  threadId?: number;
  userId: number;
  username?: string;
  model: string;
  approvalMode: "yolo" | "write" | "always-ask";
  thinkingLevel: string;
  sessionDir: string;
  workspaceDir: string;
  createdAt: number;
  lastActiveAt: number;
  totalTokens: number;
  totalCost: number;
  isRunning: boolean;
  lastResolvedThinkingLevel?: string;
  lastThinkingConfigured?: string;
  pendingForkPath?: string;
  pendingForkCwd?: string;
  /** Project root chosen for this conversation (empty => chat workspace / detached). */
  projectCwd?: string;
  /** In-memory UI preferences; reset on bot restart. */
  progressMode: ProgressMode;
  statusReactions: boolean;
  quietUpdates: boolean;
  queuedPrompts: QueuedPrompt[];
  currentProcessAbortController?: AbortController;
}

export interface OmpModelInfo {
  provider: string;
  id: string;
  selector: string;
  name: string;
  reasoning: boolean;
  thinking: string[] | null;
  input: string[];
  contextWindow?: number;
  maxTokens?: number;
}
