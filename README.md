<p align="center">
  <img src="https://github.com/can1357/oh-my-pi/blob/main/assets/hero.png?raw=true" alt="oh-my-pi-tgbot" width="480">
</p>

<h1 align="center">⚡ oh-my-pi-tgbot</h1>

<p align="center">
  <strong>Universal Telegram Bot & Streaming Bridge for Oh My Pi (omp) AI Coding Agent</strong><br>
  Strict Owner Authentication Middleware · Live Tool Execution Badges · Real-Time Token Streaming · Telegram Premium Custom Emojis & Reactions
</p>

<p align="center">
  <a href="https://omp.sh"><img src="https://img.shields.io/badge/Powered%20by-Oh%20My%20Pi-CB3837?style=flat&colorA=222222" alt="OMP"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Runtime-Bun-f472b6?style=flat&colorA=222222" alt="Bun"></a>
  <a href="https://core.telegram.org/bots/api"><img src="https://img.shields.io/badge/Telegram-Bot%20API-2CA5E0?style=flat&colorA=222222&logo=telegram&logoColor=white" alt="Telegram"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-58A6FF?style=flat&colorA=222222" alt="License"></a>
</p>

---

## 🌟 Overview

**`oh-my-pi-tgbot`** is a standalone, universal, and production-grade Telegram Bot bridge for **[Oh My Pi (`omp`)](https://github.com/can1357/oh-my-pi)** — the leading open coding agent harness.

Combining the emotional responsiveness and live streaming patterns of **Geminka Agent** with the production resilience, rate limiting, and attachment management of **Hermes Agent**, this bot provides a secure interface for executing code, managing servers, and interacting with LLMs directly from Telegram.

---

## ✨ Key Features

- 🔒 **Strict Owner Middleware & Magic Filters:**
  - Configurable via `BOT_OWNER_ID` in `.env`.
  - Automatically drops or rejects any unauthorized interactions before reaching the agent.
  - Access is always restricted to the numeric `BOT_OWNER_ID`; there is no public or whitelist mode.

- 📁 **Project-rooted sessions:** `/new` shows a paged picker of existing project folders where omp was used (derived from local session headers, most recent first) plus a **Detached** variant that starts the agent in a unique temp folder (`/tmp/omp-tg-…` on Linux, `%TEMP%` on Windows). The agent runs with `--cwd` set to the chosen project root; `/status` shows the current project.

- 🧑‍⚖️ **Advisor notes (omp advisor subsystem):** advisor notes arrive as custom `advisor` messages (`message_end`, `details.notes` with `note`/`severity`/`advisor`) and are rendered as colored note blocks inside the turn body (`<blockquote>…<cite>` in rich messages, plain blockquote in groups) before the footer: 👀 nit · ⚠️ concern · ⛔ blocker. omp itself enforces follow-up turns for concern/blocker notes (`advisor.continueSeverity`, default `concern`) inside the same omp process — its continuation streams into the same Telegram reply; late notes after headless drain remain cards, matching omp's print-mode behavior.

- ⚡ **Real-Time Live Token Streaming:**
  - Private chats: native animated drafts (`sendMessageDraft`, `can_stop`) with Telegram's own Stop button — pressing it aborts the omp process (`stopped_message_generation`); the final answer is delivered as one Rich Message (`sendRichMessage`: native tables, collapsible long code blocks, expandable quotes) up to the Bot API rich limit (~32k chars / 500 blocks) — long answers no longer split into multiple messages.
  - Groups/topics and standard HTML: edit-based progress messages with a `⏹ Стоп` button and debouncing (~1.2s) to prevent Telegram API `429 Too Many Requests`. Final output that fits one message is sent as-is (no buttons); longer output becomes a **paged view**: semantic page splits on headings/paragraphs (mid-paragraph only as a last resort), a small `Стр. N/M` label, and just two inline buttons `◀` / `▶` (disabled at the ends) that edit the same message page-by-page (`pgm:<id>:<page>`).
    - Minimalistic turn footer appended to the final reply (native `<footer>` rich block in private rich messages, italic line in groups): duration, per-turn tokens, cost (when non-zero), model (short name) and resolved thinking level using omp's circle glyphs — `○ off/min · ◔ low · ◑ med · ◒ high · ◕ xhigh · 🔥 max` — e.g. `⏱ 4.6s · 🎫 21.7k tok · 💵 $0.0033 · ⚡ deepseek-v4.1-flash · ◔ low (auto)`.
  - Live block view during a turn: the latest thinking or code block is shown expanded, previous recent blocks are grouped in a collapsible note (`<details>` in rich drafts, expandable blockquote in groups), and older blocks collapse into an emoji strip on the top line (🧠 thinking, 💻 bash, 📖 read, ✏️ edit, 📝 write, 🔍 search, 🌐 web, 🤖 subagent, 📄 code block; beyond 10 markers it shows `[+N]` and the latest 10).
  - Live tool status badges during execution:
    - `⚙️ bash: [command]`
    - `📖 read: [path]`
    - `✏️ edit: [file]`
    - `📝 write: [path]`
    - `🔍 search: [query]`
    - `🌐 web_search: [query]`
    - `🤖 subagent: [task]`

- 🪟 **Group-topic etiquette:** in group chats, pickers, recaps and confirmations are sent as ephemeral messages to the owner (`ephemeral_message_parameters`), paginated via `editEphemeralMessageText`, and closed via `deleteEphemeralMessage` — other members never see them.

- 📁 **Per-Chat Session & Workspace Isolation:**
  - Every user / group / topic gets an isolated session directory (`~/.omp/telegram-sessions/<chat_id>`) and independent working directory (`~/.omp/telegram-workspaces/<chat_id>`).

- 🎨 **Rich Formatting & Mobile Cards:**
  - GitHub Flavored Markdown automatically converted to clean Telegram HTML.
  - GFM pipe tables are transformed into sleek mobile card views.
  - Automatic suppression of internal reasoning scratchpads (`<think>...</think>`).

- 💎 **Telegram Premium & Interactive Markup:**
  - Optional Telegram Premium custom emojis: `<tg-emoji emoji-id="...">✨</tg-emoji>` — opt-in via `ENABLE_PREMIUM_EMOJI=true` (requires the bot owner to have Telegram Premium; otherwise tags are stripped to plain emoji).
  - Message reactions: `<tg-react emoji="🔥"/>`, `<tg-react emoji="❤"/>` (automatically added to user's message).
  - Sticker dispatching: `<tg-sticker tag="celebration"/>`.

- 📎 **Multi-Modal Attachment Ingestion:**
  - Inbound photos, code files, archives, documents, and voice notes are automatically downloaded into the workspace and referenced for agent analysis (`@downloads/file.ext`).

- 🛑 **Instant Task Cancellation:**
  - `/cancel` stops any active subagent or terminal process immediately.

---

## 🚀 Quick Start

### 1. Prerequisites
* [Bun](https://bun.sh/docs/installation) (version 1.5.0+), installed using the verified platform-specific instructions.
* [Oh My Pi (`omp`)](https://omp.sh):
  ```bash
  bun add -g @oh-my-pi/pi-coding-agent
  ```

### 2. Clone and Setup `.env`
```bash
git clone https://github.com/SkrudjReal/oh-my-pi-tgbot.git
cd oh-my-pi-tgbot
cp .env.example .env
```

Edit `.env`:
```ini
# Bot token from @BotFather
TELEGRAM_BOT_TOKEN=YOUR_NEW_BOTFATHER_TOKEN

# Your Telegram numeric ID from @userinfobot (e.g. 123456789)
BOT_OWNER_ID=123456789

# AI Model
OMP_MODEL=google-antigravity/gemini-3.7-flash
OMP_AUTO_APPROVE=yolo
```

> If a real bot token was ever committed, remove it from the current files **and revoke it with
> @BotFather**. Deleting it from `HEAD` does not invalidate the token or erase it from Git history.

### 3. Launch the Bot
```bash
bun run start
```
Or run the all-in-one deploy script:
```bash
./deploy.sh
```

---

## ⚙️ Configuration Reference

| Variable | Type | Default | Description |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | string | *required* | Telegram Bot API Token from @BotFather |
| `BOT_OWNER_ID` | number | *required* | The only Telegram user ID allowed to use the bot |
| `OMP_MODEL` | string | `gemini-3.7-flash` | Default model for conversations (e.g. `opencode-go/deepseek-v4.1-flash`) |
| `OMP_AUTO_APPROVE` | string | `yolo` | Tool approval mode: `yolo`, `write`, `always-ask` |
| `OMP_THINKING_LEVEL` | string | `auto` | Initial effort; `auto` lets omp pick the level per turn (the footer shows the resolved level); `/thinking` later limits choices to the selected model's capabilities |
| `MAX_INPUT_CHARS` | number | `16384` | Maximum prompt/context length |
| `MAX_ATTACHMENT_BYTES` | number | `20971520` | Maximum bytes downloaded per attachment |
| `ENABLE_STREAMING` | boolean | `true` | Enable live progressive message editing |
| `STREAM_DEBOUNCE_MS` | number | `1200` | Minimum throttle delay between Telegram edits (ms) |
| `ENABLE_REACTIONS` | boolean | `true` | Enable native Telegram message reactions |
| `ENABLE_STICKERS` | boolean | `true` | Enable sticker responses |
| `ENABLE_PREMIUM_EMOJI` | boolean | `false` | Opt-in: send Telegram Premium custom emojis (requires the bot owner to have Telegram Premium; otherwise tags are stripped to plain emoji) |
| `ENABLE_DRAFTS` | boolean | `true` | Stream private-chat progress as native animated drafts with a Stop button (`sendMessageDraft`) |
| `ENABLE_RICH_MESSAGES` | boolean | `true` | Deliver private-chat final answers as Rich Messages (native tables, collapsible details) |
| `ENABLE_PRIVATE_TOPICS` | boolean | `false` | Enable forum-topic mode + sidebar in the bot's private chat (`setMySettings`); picking a project in `/new` creates a topic per dialog |
| `BOT_SYSTEM_PROMPT` | string | *empty* | Custom system prompt or persona instructions |
| `OMP_SESSIONS_ROOT` | string | `~/.omp/agent/sessions` | Local OMP session store scanned by `/import` |

---

## 📱 Bot Commands

- `/start` — Greeting, overview, and current agent configuration.
- `/help` — Complete command reference and markup guide.
- `/new`, `/clear`, `/reset` — Start a new conversation: numbered-list picker of existing project folders where omp was used (most recent first; number buttons + pager arrows) plus **Detached** (fresh temp folder under `/tmp`, `%TEMP%` on Windows); the current conversation is archived (restorable via `/resume`). The chosen project root becomes `--cwd` for the new dialog.
- `/import [id|path]` — Continue a local OMP session in this chat via omp's native `--fork` (the original local session is only read, never modified); sends a short recap. Without arguments, shows a paged inline picker of local sessions.
- `/new-project <path>` (alias `/newproject`) — Create the folder if it doesn't exist (`~` expansion, relative paths resolve against the current project or home) and immediately start a fresh conversation rooted there; the current dialog is archived. Works in the command menu as `/newproject` (Telegram command names cannot contain a hyphen).
- `/resume [number|id]` — Act like omp's session picker: lists **all sessions of the current project** — every local omp session in that project's session dir (📄, continued via `--fork` so the original is untouched) plus archived Telegram dialogs of this project (🗄). Full info (title, date, message count) is rendered as a numbered list in the message body, and the inline keyboard only carries compact number buttons `1…8` plus pager arrows `◀ 1/N ▶` and ✖️ Закрыть.
- `/model [query]` — Numbered-list model picker (8 per page, recent models first, `✓` current, `★` recent, `🧠` reasoning): model names/selectors live in the message body, buttons are just numbers + pager arrows; `/model <substring>` filters the catalog (thousands of models) and selects directly on a unique match.
- `/keyboard`, `/hide` — Show/hide an optional persistent quick-action reply keyboard (Новый · Диалоги · Модель · Размышления · Стоп · Статус); button labels map to the same commands.
- `/thinking`, `/effort` — Select only effort levels advertised by the current model.
- `/mode <yolo|write|always-ask>` — Set tool approval level.
- `/status` — View uptime, token consumption, cost estimates, and workspace.
- `/cancel` — Terminate currently running task immediately.

`omp -p` is headless: `yolo` permits read/write/exec, `write` permits read/write and blocks exec,
while `always-ask` permits read-only operations and blocks write/exec because Telegram approval prompts are not implemented.

---

## 🐳 Docker Deployment

```bash
docker compose up -d
```

---

## 🛠 Systemd Service Deployment

```bash
sudo cp omp-telegram.service /etc/systemd/system/
sudo useradd --system --home /var/lib/omp-telegram --shell /usr/sbin/nologin omp-telegram
sudo chown omp-telegram:omp-telegram /opt/oh-my-pi-tgbot/.env
sudo chmod 600 /opt/oh-my-pi-tgbot/.env
sudo systemctl daemon-reload
sudo systemctl enable --now omp-telegram
```

---

## 🧪 Testing

Run the automated test suite with Bun:
```bash
bun test
```

---

## 📄 License

Licensed under the [MIT License](LICENSE).
