# Baseline Update — UI/UX Implementation — 2026-12-25

Status: post-implementation baseline snapshot. Inspection basis: working tree after approved UI/UX tasks A1–A4 and B1–B6, `README.md`, source, and tests. Limits: targeted and full Bun tests were run; no live Telegram Bot API session or live `omp` provider run was performed.

## Delivered Owners and Surfaces

- `src/bot/handlers.ts` — compact `/start` action card, `/settings` pages and callback edits, queue ack/withdraw, `/cancel` queue clearing, privacy-preserving ephemeral delivery, `/resume` search, `/workspace` owner-DM browser, `/export`, `/help` primary + advanced command docs, status copy and quiet updates.
- `src/services/agent-bridge.ts` — bounded per-session prompt queue (`MAX_QUEUED_PROMPTS = 5`), `reservePrompt`/`dequeuePrompt`/`withdrawQueuedPrompt`, `cancelActiveAndQueue`, in-memory progress/status/quiet preferences, terminal turn status metadata.
- `src/services/streamer.ts` — `full`/`compact`/`minimal` progress modes, throttled heartbeat, terminal status blocks separate from answer body, artifact directive extraction, optional deterministic status reactions, neutral pager buttons.
- `src/services/file-delivery.ts` — root confinement (traversal/symlink checks), directory listing, deliverable size checks, `[SEND_FILE:path|caption]` extraction.
- `src/services/attachments.ts` — labeled `<telegram_reference_context>`, `<telegram_reply_context>`, `<selected_quote>` blocks; control-character stripping and HTML escaping; ignores forum topic-root replies.
- `src/bot/telegram-client.ts` + `src/core/types.ts` — `copy_text`, selected quote/topic types, progress/queue session fields, `disable_notification`, multipart `sendLocalDocument`.
- `src/core/config.ts` — default prompts no longer force custom emoji or blockquotes in every response.

## Commands and Menu

Primary owner menu: `/start`, `/new`, `/resume`, `/model`, `/settings`, `/status`, `/cancel`, `/help`.

Advanced typed commands/aliases remain: `/new-project` (`/newproject`), `/import` (`/local`), `/thinking` (`/effort`), `/mode` (`/approval`), `/export`, `/workspace`, `/tools`, `/topic` (`/topics`), `/keyboard`, `/hide`, plus existing aliases `/models`, `/stats`, `/sessions`, `/history`, `/stop`, `/clear`, `/reset`.

## Preferences and Boundaries

- Queue and `/settings` preferences are in-memory and reset on restart.
- Daily prompt max 5; `/cancel` aborts active run and clears queued prompts.
- Personal group pickers/status/tool screens use ephemeral delivery only; failed ephemeral delivery/edit does not fall back to a public message.
- Owner-DM file/export/artifact operations are root-confined; uploads and errors fall back to a text notice.
- Review follow-up: `cmd_resume`/`cmd_import` edit the current screen; stale model notices avoid a second callback answer; `submitPrompt` makes start-or-enqueue one synchronous bridge decision; terminal status reactions take precedence over model-tag reactions; quoted author attributes escape quotes and reference truncation never cuts an entity; rich terminal status uses `<br>`.
- Voice STT remains deferred; voice/audio is still saved as an attachment reference.
- No interactive approval cards or steering controls are implemented.

## Verification Baseline

- `bun test` — 138 pass, 0 fail across 12 files (final check after implementation).
- Added/updated coverage: privacy fallback, callback editing/button semantics, queue/withdraw/drain/cancel, settings/start, status copy/quiet, workspace/export/artifacts, reply/quote context, file confinement, session search, progress modes/heartbeat, terminal status, status reactions, multipart upload, prompt defaults.
- No build/typecheck/lint script exists in `package.json`.
