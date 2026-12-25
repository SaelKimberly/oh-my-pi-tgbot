# Repository Guidelines

## Project Overview
`oh-my-pi-tgbot` is a Bun/TypeScript Telegram bot bridge for the Oh My Pi (`omp`) coding agent. It long-polls Telegram, enforces owner-only access, isolates sessions/workspaces per chat or forum topic, and streams `omp` subprocess output back as Telegram HTML.

## Architecture & Data Flow
- Entry point `src/index.ts`: parses CLI flags, loads config, starts `OmpTelegramBot`, handles `SIGINT`/`SIGTERM`.
- `src/bot/bot.ts` wires `TelegramClient`, `AgentBridge`, `TopicManager`, and `MessageHandler`, then long-polls `getUpdates`.
- Update path: owner/topic auth (`src/bot/middlewares.ts`) -> command dispatch (`src/bot/handlers.ts`) or attachment context (`src/services/attachments.ts`) -> `AgentBridge.executePrompt` spawns `omp` -> JSON-line stream events -> `TelegramStreamConsumer` + formatter -> Telegram edits/chunks. Busy prompts enter a bounded per-session FIFO in `AgentBridge` and drain after the active run; `/cancel` aborts the active run and clears that queue.
- Isolation: `makeSessionKey(chatId, threadId)` in `src/services/agent-bridge.ts` returns `${chatId}:${threadId ?? 0}`. Directories under `workspaceRoot`/`sessionRoot` are `<chatId>` or `<chatId>_topic_<threadId>`. Topic bindings persist at `~/.omp/active_topics.json`.
- OMP boundary: prompt goes over stdin, never argv; child env uses an allowlist so `TELEGRAM_BOT_TOKEN` is not inherited; model catalog comes from `omp models --json`; stderr is redacted; tasks are cancellable via `AbortController`.

## Key Directories
| Path | Purpose |
|---|---|
| `src/core/` | Env/config validation and shared Telegram/OMP/session types. |
| `src/bot/` | Telegram API client, polling runner, auth middleware, handlers/commands, command menu. |
| `src/services/` | OMP subprocess bridge, attachments, formatting, streaming, topic persistence. |
| `tests/` | Bun tests mapped to modules and integration flows. |
| `skills/` | Operational reference docs for bot deployment, premium emoji markup, and topics. |

## Development Commands
| Task | Command |
|---|---|
| Install deps | `bun install` |
| Dev watch | `bun run dev` |
| Start bot | `bun run start` |
| Test all | `bun test` |
| Test one file | `bun test tests/<file>.test.ts` |
| Host deploy | `./deploy.sh` |
| Docker | `docker compose up -d --build` |

No build, lint, or typecheck scripts exist. `tsconfig.json` uses `noEmit`; Bun runs TypeScript directly.

## Code Conventions & Common Patterns
- Use ESM, strict TypeScript, `import type`, `node:*` modules, and Bun APIs (`Bun.spawn`, `bun:test`). Keep runtime dependencies at zero unless explicitly required.
- Wire dependencies in constructors: `OmpTelegramBot` creates services and injects `TelegramClient`, `AgentBridge`, `TopicManager`, and `BotConfig` into `MessageHandler`; services accept focused option/interfaces objects.
- Keep per-chat state in `Map`s keyed by session/topic keys. `TopicManager` serializes writes and uses temp-file + rename + `0600`; session init is deduplicated by a promise map. Queue entries, progress/status preferences, and quiet-update settings are in-memory and reset on restart.
- Error handling: throw `Error` or specific error types (`AttachmentLimitError`, retryable Telegram errors); log non-critical startup/menu failures; keep user-facing Telegram text in Russian. Stream finalization falls back from HTML to plain text.
- `TelegramClient` retries 429 using `retry_after`, retries retryable network/5xx failures up to 3 attempts, and does not retry 4xx. "message is not modified" / "edit not found" are no-ops. Pass `AbortSignal` through cancellable calls.
- Streaming defaults to 1200 ms debounce and 4.5 s typing actions. Formatting is pure and lives in `src/services/formatter.ts`: `mdToTelegramHtml`, `splitTelegramText` (3800-char chunks, tag repair), think-tag stripping, and `<tg-react>`/`<tg-sticker>`/`<tg-emoji>` extraction.
- Preserve owner-only ACL: every update must pass `authenticateUpdate`/`F.isOwner`; group/forum messages require an active registered topic. Never add public/whitelist modes or expose the bot token via args/env.
- Personal group flows (pickers, status/tools/help screens, session recaps, typed `/resume`/`/import` results) must use ephemeral delivery to the owner; if ephemeral send/edit fails, never fall back to a regular group message or edit. Owner-DM file browsing, export, and `[SEND_FILE:...]` artifacts must stay confined to the allowed root and reject traversal/symlink escape.
- Config changes belong in `src/core/config.ts` with validation for choices/ranges. `BOT_SYSTEM_PROMPT` overrides `DEFAULT_TELEGRAM_SYSTEM_PROMPT`; approval modes are `yolo`, `write`, `always-ask` (`always-ask` is read-only in headless mode).
- `OWNER_COMMANDS` in `src/bot/commands-registry.ts` is the command-menu source of truth; expose implemented commands only and keep README command docs aligned.

## Important Files
| Need | File(s) |
|---|---|
| Entry/config | `src/index.ts`, `src/core/config.ts`, `src/core/types.ts` |
| Bot orchestration | `src/bot/bot.ts`, `src/bot/handlers.ts`, `src/bot/middlewares.ts`, `src/bot/telegram-client.ts`, `src/bot/commands-registry.ts` |
| Agent/streaming | `src/services/agent-bridge.ts`, `src/services/streamer.ts`, `src/services/formatter.ts`, `src/services/attachments.ts`, `src/services/file-delivery.ts`, `src/services/review.ts`, `src/services/topics.ts` |
| Setup/docs | `README.md`, `.env.example`, `skills/omp-telegram-bot/SKILL.md`, `skills/telegram-premium-emoji/SKILL.md`, `skills/telegram-topic-manager/SKILL.md` |
| Deployment | `deploy.sh`, `Dockerfile`, `docker-compose.yml`, `omp-telegram.service` |

## Runtime/Tooling Preferences
- Require Bun `>=1.5.0`; use `bun.lock` (not `bun.lockb`). No Node/npm/pnpm/yarn setup. Docker pins `oven/bun:1.5.0-debian` and `@oh-my-pi/pi-coding-agent@19.8.14`.
- `omp` CLI is required at runtime; Docker also installs `git`, `curl`, `ca-certificates`, `ripgrep`, and `procps`.
- Only dev dependency is `@types/bun`; keep the dependency-free runtime.
- Secrets: `.env` is gitignored and must stay `0600`; only `.env.example` is tracked. `--token` CLI args are rejected. `.gitleaks.toml` allowlists `.env` and `node_modules`, so do not rely on it to catch `.env` secrets.
- Docker copies only manifests and `src`, so runtime files outside `src` need a `Dockerfile` update. The systemd unit expects `/opt/oh-my-pi-tgbot` and state under `/var/lib/omp-telegram`.

## Testing & QA
- Framework: Bun built-in `bun:test`; no coverage config or threshold. Prefer file-scoped runs, then `bun test` before handoff.
- Test files: `agent-bridge`, `attachments`, `commands-registry`, `features`, `file-delivery`, `formatter`, `integration`, `middleware`, `session-library`, `session-picker`, `streamer`, `topics` under `tests/<name>.test.ts`.
- Patterns: mock `globalThis.fetch` and restore it; fake services with typed casts; isolate filesystem with `fs.mkdtemp` and cleanup; fake `omp` as an executable shell script to assert stdin/args/env.
- Regression gates: owner-only ACL and private rejection; topic URL cannot bypass auth; secrets stripped from OMP env and prompt not in argv; attachment limits enforced before download; formatter chunk/tag integrity; owner-scoped command menu; no 4xx retries.
- No coverage expectation; add a small deterministic test in `tests/<module>.test.ts` for new non-trivial logic.
