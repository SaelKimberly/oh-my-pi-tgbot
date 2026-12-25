# UI/UX Improvements Plan

Status: **Implemented — verified 2026-12-25.** The user approved all tasks except voice STT; A1–A4 and B1–B6 are implemented. Voice STT remains deferred.
Date: 2026-12-25
Plan ID: `2026-12-25-ui-ux-improvements`
Evidence: inspected `docs/ui-ux-research.md`, `AGENTS.md`, `README.md`, current source and tests at `main @ 5dfd7f7` with the prior rich-formatting fix in the working tree. Implementation evidence is recorded below and in `baseline/2026-12-25-ui-ux-post-implementation.md`. Limits: no live Telegram client or live `omp` run was performed.

## Aegis Visibility

This plan crosses privacy-sensitive picker delivery, session/process ownership, progress/final rendering, command discovery, and Telegram transport. A durable plan keeps one owner for session/queue state, one source of truth for UI copy and button semantics, and one verification path across handlers, agent bridge, streamer, and tests. It also prevents adding a second queue, a second progress renderer, or fake approval controls.

## Goal

Turn the current good foundation into a predictable solo-owner chat interface:

- Personal content never leaks to a group when ephemeral delivery fails.
- Sending a prompt while the agent is running queues it instead of producing an error.
- Callback buttons answer immediately, edit in place for same-flow changes, and use consistent button semantics.
- Navigation, command help, mode names, and README describe the same, honest product.
- Progress, failures, stopped runs, and final answers have explicit states.
- Add the highest-value daily controls: settings, progress modes/heartbeat, session search/export, reply/quote context, and safe file/artifact/copy actions.

## Non-goals and deferred work

These are deliberately not in the implementation tasks below:

- **Interactive approval cards / Ask mode** — `omp` runs via `-p` with no verified control channel; do not build buttons that cannot reach the running process.
- **Steer into a running turn** — the queue is a bot-level FIFO, not steering.
- **Message-level revert/fork** — requires a verified safe `omp` session API or JSONL edit path.
- **Scheduled tasks / `[SILENT]`** — separate persistence, cancellation, and scheduling design.
- **Mini App / HTML dashboard** — chat surface and queue reliability come first.
- **Voice transcription (STT)** — needs a provider, language, key-retention, and transcript-privacy decision; keep the honest attachment fallback until approved.
- **Multi-engine support** — architectural expansion outside this plan.

## Architecture and Tech Stack

- Bun `>=1.5.0`, strict TypeScript ESM, zero runtime dependencies, `bun:test`.
- Existing source owners remain canonical:
  - `src/bot/handlers.ts` — commands, callbacks, pickers/settings screens, ephemeral audience, prompt entry, UI copy.
  - `src/services/agent-bridge.ts` + `src/core/types.ts` — per-session state, queued prompts, `omp` lifecycle, turn outcome metadata.
  - `src/services/streamer.ts` + `src/services/formatter.ts` — progress modes/heartbeat, terminal footer/status, rich/standard final delivery.
  - `src/bot/telegram-client.ts` — Bot API transport, including any multipart upload needed by file delivery.
  - `src/core/config.ts` — defaults and prompt text; env-only infrastructure stays out of in-chat settings.
  - `src/bot/commands-registry.ts` — Telegram slash menu source of truth.
  - `src/services/attachments.ts` — inbound reply/quote/media context.
  - `src/services/session-library.ts` — session/project discovery and export source.
- No new database, schema, persistence layer, framework, or runtime dependency.
- New source module only if task B5 is approved: `src/services/file-delivery.ts` for outbound root confinement, size checks, and artifact delivery. Existing owners are inbound attachments (`attachments.ts`), transport (`telegram-client.ts`), and session reads (`session-library.ts`), so no existing owner handles outbound project-file delivery.

## Baseline / Authority Refs

- `docs/aegis/baseline/2026-12-25-initial.md` — initial baseline snapshot.
- `AGENTS.md` — owner-only ACL, OMP stdin/env boundary, zero-dependency runtime, Russian user-facing copy, command-menu source of truth.
- `README.md` — current user-visible behavior and command docs.
- `docs/ui-ux-research.md` — research findings G1–G14 and P0/P1/P2 roadmap.
- Current source baseline including the just-landed rich formatting fix (`src/services/formatter.ts`, `src/services/streamer.ts`).
- Baseline tests: `bun test` (106 pass at the prior post-fix run).

## Requirement Ready Check

- Requirement source refs: user request 2026-12-25; `docs/ui-ux-research.md` sections 5–7.
- Goals and scope refs: this document's Goal, Non-goals, and task list.
- User/scenario refs: solo owner in private chat, private topics, and owner-authorized group topics.
- Acceptance/verification criteria refs: each task's Verification plus the final Verification section.
- Open blocker questions: none that block planning; defaults for D1–D5 are stated below for review.
- Decision: **ready for user review**. Implementation remains blocked until the user approves the draft and its defaults.

## Change Necessity

- User-visible need: avoid privacy leaks, busy-session errors, ambiguous modes, stalled progress, and undiscoverable commands.
- No-change / non-code option: docs alone cannot remove the group fallback, queue prompts, or separate terminal errors from answers.
- Why code change is necessary: the defects live in callback/picker routing, session/process lifecycle, and progress/final rendering.
- Minimum change boundary: existing bot handlers/services/types/tests plus README updates; one optional new outbound-file service for B5. No new runtime dependencies or persistence.
- Decision: **code-change**.

## Ripple Signal Triage

Fires: shared/core behavior and cross-module producer/consumer contracts.

- **Canonical owners:** `MessageHandler` owns UI routing and callbacks; `AgentBridge` owns session state, execution, queue, and cancellation; `Streamer` owns progress/final rendering; `TelegramClient` owns API calls; `commands-registry.ts` owns menu; `config.ts` owns defaults; `formatter.ts` owns HTML conversion.
- **Contracts:** `ChatSessionState` and queue entry types; streamer options and terminal status metadata; Telegram client send options and upload path; callback data namespaces; hidden command aliases.
- **Source-of-truth risk:** do not add queue state in both handler globals and session state; do not duplicate settings text between `/settings` and legacy commands; keep mode labels in one shared vocabulary.
- **Fallback risk:** remove, do not broaden, the regular group fallback for ephemeral personal content. Keep rich→standard→paged→plain delivery fallback unchanged.
- **Retirement:** remove ephemeral regular fallback, error text appended to answer bodies, and mandatory prompt decoration. Retain existing command aliases and rich/standard delivery paths for compatibility.
- **Verification expansion:** each cross-module task updates both unit and integration/handler tests; final `bun test` covers the suite.

## Plan-Time Complexity Check

- Target files and baseline size: `handlers.ts` 2,095 lines, `streamer.ts` 1,038, `agent-bridge.ts` 843, `formatter.ts` 585.
- Existing shape: `handlers.ts` already mixes command routing, callbacks, picker rendering, ephemeral delivery, and prompt execution; adding queue/settings/file UI without boundaries would be at-risk.
- Owner fit: queue and session preferences belong in `AgentBridge`/`types.ts`; progress belongs in `streamer.ts`; UI views stay with `MessageHandler` using existing picker patterns.
- Add-in-place risk: task B5 may add a justified outbound-file service; all other tasks modify existing owners.
- Recommendation: **split into P0 and P1 batches with bounded tasks; do not perform a broad handler extraction in this plan.** If implementation expands beyond the stated changes, stop and add a separate refactor task.

## Plan Pressure Test

- Owner/contract/retirement: queue has one owner (`AgentBridge` session state); ephemeral fallback is retired; no duplicate approval owner.
- Architecture path: existing services remain; optional file service only for outbound delivery.
- Verification scope: targeted tests per task plus full `bun test`; manual Telegram smoke checklist for visual states.
- Task executability: P0 tasks are independent enough for inline execution; P1 tasks depend on P0 UI/state conventions.
- Pressure result: **proceed after user review**; do not execute until approved.

## TDD Route

- Mode: `off`.
- Decision: `skipped`.
- Authority: no explicit strict TDD request in this session; project has no TDD gate.
- Test posture: every behavior change gets a deterministic regression test or focused assertion in the relevant existing test file; no strict RED/GREEN ceremony.
- Verification: file-scoped tests per task, then `bun test` once at the end.

## Decisions for Review

Recommended defaults; change them before approval if desired.

| ID | Decision | Default for this plan | Alternative / note |
|---|---|---|---|
| D1 | Busy prompt queue | Bot-level FIFO, max 5 queued prompts, per session; queue in `AgentBridge` session state; `/cancel` aborts active run and clears queue, reporting cleared count; restart drops queue with no replay | Steering is deferred until `omp` exposes a control channel |
| D2 | Settings scope | In-chat preferences are per-session, in-memory, reset on restart; defaults: progress `full`, status reactions off, model-driven reactions unchanged; env-only settings stay env-only | Add persistence later only with explicit restart semantics |
| D3 | Ephemeral failure | Alert the owner and leave the group message unchanged; no automatic DM handoff in first pass | Explicit "open in DM" handoff can be added after review |
| D4 | Terminal states | Show `done`, `stopped`, and `error` explicitly; use `blocked`/`truncated` only when upstream gives a reliable signal; never fabricate blocked count or progress percentage | Keep full details in logs or collapsed block |
| D5 | File/export scope | B5 is owner-DM/project-scoped only; export is a document upload, not chat spam; path confinement and size limits mandatory | Voice STT and approval cards remain deferred |

## Compatibility and Retirement

- Preserve owner-only ACL, owner-scoped command menu, OMP stdin/env boundary, per-chat/topic isolation, and zero runtime dependencies.
- Keep hidden legacy aliases working (`/models`, `/stats`, `/sessions`, `/history`, `/approval`, `/effort`, `/stop`), but document them as advanced aliases rather than menu entries.
- Keep current private rich message delivery and standard/paged/plain fallback order; the previous rich block-formatting fix remains the baseline.
- Retire:
  - regular group fallback for ephemeral pickers;
  - error/abort notes appended as answer body content;
  - mandatory premium-emoji and blockquote instructions from default prompts.
- No migration or schema change; queue and UI preferences are deliberately in-memory.
- Do not retain a fake approval/steer surface.

## Tasks

### Phase A — P0 reliability and invariants

#### A1. Privacy and callback/button invariants

- **Files:** `src/bot/handlers.ts`, `src/services/streamer.ts` (pager button styles), `tests/features.test.ts`, `tests/session-picker.test.ts`, `tests/streamer.test.ts`.
- **Change:**
  - Make `sendPickerMessage` / `editPickerMessage` audience-preserving: in non-DM chats, ephemeral delivery failure must not call regular `sendMessage` or `editMessageText` with personal content. Return a typed failure or throw a handled error; callers answer with an alert and keep the group message unchanged.
  - Normalize callback handling behind a small private helper: acknowledge `answerCallbackQuery` first, then perform work; edit the current picker for same-flow transitions (`set_mode`, settings/selection pages, status refresh, picker close) instead of sending duplicate confirmation messages; use toasts for success and alerts for failures.
  - Apply button rules: neutral Back/Close/Cancel and last; pager arrows neutral; `danger` only for an action that directly stops/aborts (Stop), not Close; remove primary/success styling from navigation-only persistent keyboard buttons.
  - Keep typed slash commands able to send a fresh response; only callback-originated same-flow actions edit in place.
- **Compatibility/retirement:** Retire the group regular-message fallback. DM picker flow and ephemeral pagination stay unchanged.
- **Verification:** existing ephemeral group picker tests plus new failure test asserting no `sendMessage` without `ephemeral_message_parameters`; callback-order test; mode/thinking selection edits picker; button snapshot checks `bun test tests/features.test.ts tests/session-picker.test.ts tests/streamer.test.ts`.

#### A2. Busy prompt queue and cancel semantics

- **Files:** `src/core/types.ts`, `src/services/agent-bridge.ts`, `src/bot/handlers.ts`, `src/bot/bot.ts`, `tests/agent-bridge.test.ts`, `tests/features.test.ts`.
- **Change:**
  - Add a bounded per-session FIFO queue owned by `AgentBridge` (queue entries include prompt text and origin metadata; no attachment replay). Use an atomic per-session dispatch/reservation path so two near-simultaneous messages cannot both start `omp`.
  - When `session.isRunning`, enqueue instead of calling `executePrompt`; send one short acknowledgement (`⏳ В очереди: … (N/M)`) with a withdraw button; cap at 5 and return a clear "queue full" response.
  - Drain the next queued prompt after the active run reaches a terminal state; queued entries are dropped on restart with no silent replay.
  - Define `/cancel` and draft Stop consistently: abort active process and clear the queue; report active cancellation and cleared count. Update `stopped_message_generation` path to apply the same queue rule.
  - Add callback namespace for queue withdrawal; remove only the selected entry and edit/toast the acknowledgement.
- **Compatibility/retirement:** Queue is in-memory and session-scoped; existing `cancelTask` behavior remains for direct callers. No steering surface.
- **Verification:** tests in `tests/agent-bridge.test.ts` and `tests/features.test.ts` cover queue-on-busy, FIFO drain, cap, withdrawal, `/cancel` count, and no concurrent execution. Run `bun test tests/agent-bridge.test.ts tests/features.test.ts`.

#### A3. Command surface, terminology, honest modes, prompt defaults

- **Files:** `src/core/config.ts`, `src/bot/commands-registry.ts`, `src/bot/handlers.ts`, `README.md`, `tests/commands-registry.test.ts`, `tests/features.test.ts`, `tests/integration.test.ts`.
- **Change:**
  - Reconcile `OWNER_COMMANDS`, handler routes, `/help`, and README so every documented command exists and every advanced alias is explicitly labeled as advanced; do not document unimplemented commands. (The `/settings` menu entry is added by B1 when `/settings` exists.)
  - Apply the glossary in UI copy: `Диалог` vs `Сессия OMP`, `Проект` vs chosen workspace label (`Воркспейс` or `Рабочая папка` — choose one), consistent thinking label, consistent Stop label, and `Возраст диалога` instead of `Аптайм` for session age.
  - Give modes honest display names and descriptions: `yolo` — `Полный доступ (yolo)`; `write` — `Запись без команд (write)`; `always-ask` — `Только чтение (always-ask)` with the headless explanation. Keep raw mode identifiers accepted by `/mode`.
  - Update default Telegram/OMP prompts: remove mandatory "EVERY response" custom emoji and mandatory blockquotes; keep the verified premium-emoji catalog and optional persona available when premium mode is explicitly enabled.
- **Compatibility/retirement:** Existing aliases remain accepted; only menu/help/docs and default prompt instructions change. No env/config key removals.
- **Verification:** update command-registry test expectations; add handler/copy assertions for mode labels and status age; config test confirms standard prompt has no mandatory custom emoji mandate. Run `bun test tests/commands-registry.test.ts tests/features.test.ts tests/integration.test.ts`.

#### A4. Terminal turn state and error separation

- **Files:** `src/core/types.ts`, `src/services/agent-bridge.ts`, `src/services/streamer.ts`, `src/bot/handlers.ts`, `tests/agent-bridge.test.ts`, `tests/streamer.test.ts`, `tests/features.test.ts`.
- **Change:**
  - Add explicit terminal outcome metadata (`done`, `stopped`, `error`; typed `blocked`/`truncated` reserved for reliable upstream signals) and carry it through streamer finalization, separate from answer markdown.
  - Replace `streamer.onTextDelta` error/abort/provider/no-response appends in `AgentBridge` with terminal state plus a short actionable user-facing status and log-only detail. Keep detailed provider output out of the answer body; use a collapsed/plain detail only where appropriate.
  - Render the terminal state once in the final footer/status area for rich, standard, and paged delivery; on stopped runs retain partial answer and show `Остановлено пользователем`; on errors ensure a real final message, never a vanished draft or stalled marker.
  - Ensure `finalize()` is idempotent and `runAgentPrompt` does not emit a second duplicate error card.
- **Compatibility/retirement:** Normal done output/footer fields remain; existing rich/standard fallback ladder remains. Retirement: error/abort text is no longer appended to answer content.
- **Verification:** streamer tests for done/stopped/error rendering in private rich and standard modes; bridge test for abort/provider failure; handler test ensures no duplicate card. Run `bun test tests/streamer.test.ts tests/agent-bridge.test.ts tests/features.test.ts`.

### Phase B — P1 daily controls (after P0 approval and verification)

#### B1. `/settings` hub and compact `/start` home card

- **Files:** `src/core/types.ts`, `src/services/agent-bridge.ts`, `src/bot/handlers.ts`, `src/bot/commands-registry.ts`, `README.md`, `tests/features.test.ts`, `tests/commands-registry.test.ts`.
- **Change:**
  - Add session-scoped UI preferences: `progressMode` (`full | compact | minimal`, default `full`), optional status reactions (default off), and quiet status updates (default off). No persistence; labels mark them as current-session settings.
  - Add `/settings` with Home, Агент, Отображение, and Уведомления pages. Rows show current values, active choice carries `✓`, edits happen in place, Back/Close are neutral and last, and only truly mutable settings are exposed. Route model/thinking/mode rows into existing pickers with edit-in-place support.
  - Reduce `/start` to a compact 2-column action card: Новый диалог, Диалоги, Модель, Настройки, Статус, Справка; show Stop only while running. Move import/topics/workspace/keyboard/mode/thinking to settings or `/help` advanced entries.
  - Publish the primary menu (`start`, `new`, `resume`, `model`, `settings`, `status`, `cancel`, `help`) and document advanced aliases in `/help`/README.
- **Compatibility/retirement:** All existing aliases stay functional; no new env-only settings exposed as fake toggles.
- **Verification:** handler snapshots for settings home/subpages and current-value labels; callback edit-in-place test; `/start` row/action count and style test; command registry test. Run `bun test tests/features.test.ts tests/commands-registry.test.ts`.

#### B2. Progress heartbeat and display modes

- **Files:** `src/services/streamer.ts`, `src/services/formatter.ts` (only if rich progress blocks need adjustment), `src/bot/handlers.ts`, `tests/streamer.test.ts`, `tests/features.test.ts`.
- **Change:**
  - Pass `session.progressMode` from `handlers.ts` into `TelegramStreamConsumer`.
  - `full`: current block view.
  - `compact`: one status card with elapsed time, active stage/tool, and tool counts; omit thinking text.
  - `minimal`: one static `⏳ Работаю…` marker; final answer replaces it; errors still produce a real final message.
  - Add a throttled elapsed-time heartbeat for silent/long tool calls (target ~15s; no per-token edits, preserve existing debounce/rate-limit behavior); clear on finalize/abort. Do not show fabricated percentages or unverified context metrics.
- **Compatibility/retirement:** `full` remains default and behavior-compatible; rich/standard draft fallback unchanged.
- **Verification:** streamer tests for each mode in draft and edit paths; heartbeat test with controlled clock/fake timer; no stalled marker after finalize/abort. Run `bun test tests/streamer.test.ts tests/features.test.ts`.

#### B3. Reply and selected-quote context

- **Files:** `src/core/types.ts`, `src/services/attachments.ts`, `tests/attachments.test.ts`.
- **Change:**
  - Extend local Telegram message types with the selected quote shape used by the Bot API; verify actual payload field names before coding.
  - Wrap replied text and selected quote in labeled, untrusted reference blocks (e.g. `<telegram_reply_context>` / `<selected_quote>`) with a reference-not-instructions statement, HTML escaping, control-character stripping, and a bounded total size (~4,000 chars including wrapper).
  - Do not treat replies to a forum topic root as conversation context; preserve current attachment download behavior and limits.
- **Compatibility/retirement:** Existing `[In reply to …]` prompt behavior is replaced by the labeled context block; attachments still reference downloaded files. No new policy surface.
- **Verification:** attachments tests for plain reply, selected quote, oversized reply, HTML/control-character input, and topic-root reply. Run `bun test tests/attachments.test.ts`.

#### B4. Session search

- **Files:** `src/bot/handlers.ts`, `src/services/session-library.ts` (only if filtering helper is needed), `README.md`, `tests/session-picker.test.ts`, `tests/features.test.ts`.
- **Change:**
  - `/resume <text>` first preserves numeric/ID selection; if not an exact index/value, filter project sessions by title/id/path substring and render a paged filtered picker. If one match, select it; if none, show a concise not-found message with `/resume` hint.
  - Keep the numbered body + number-button pattern and existing pagination; persist the query in a bounded callback lookup so page taps keep the filter.
- **Compatibility/retirement:** Existing `/resume <index|id>` behavior stays; empty `/resume` unchanged.
- **Verification:** session-picker tests for filtered pagination, single match, no match, and numeric precedence. Run `bun test tests/session-picker.test.ts tests/features.test.ts`.

#### B5. Project files, export, `copy_text`, and safe artifacts

- **Files:** `src/core/types.ts`, `src/bot/telegram-client.ts`, `src/bot/handlers.ts`, `src/services/file-delivery.ts` (new owner, justified below), `src/services/formatter.ts` (only if artifact directive parsing belongs there), `tests/features.test.ts`, `tests/integration.test.ts`.
- **Existence Check:** proposed new surface is outbound file resolution/delivery. Existing `attachments.ts` is inbound only; `telegram-client.ts` is transport with JSON-only document sends; `session-library.ts` reads session metadata. Reuse is insufficient for project-root confinement, artifact directives, and upload orchestration; create one small service, not a second file browser owner.
- **Change:**
  - Extend Telegram types/client with `copy_text` inline buttons and local-file multipart upload support for `sendDocument`; keep JSON/URL sends working and mocked-fetch testable.
  - Expand `/workspace` into a paged browser over the selected project (or chat workspace when detached): directories navigate, files offer download/copy-path; owner DM only; resolve paths inside the allowed root, reject `..`/symlink escape, enforce size limits.
  - Add `/export` (advanced alias) to send the current session transcript as a document from owner DM; document limits and failure recovery.
  - Support an explicit `[SEND_FILE:path|caption]` marker in owner-DM final output, strip it from the visible answer, validate path/size/root, and deliver via `sendDocument`; no arbitrary group file posting and no model-chosen raw Telegram entities.
- **Compatibility/retirement:** Existing `sendPhoto`/`sendDocument` behavior must not regress for URL/file-id inputs; no path escaping. Keep text answer delivery as fallback when upload fails.
- **Verification:** client multipart/url tests with mocked fetch; path-confinement tests (traversal, symlink, size); handler browser/export/artifact tests. Run `bun test tests/integration.test.ts tests/features.test.ts`.

#### B6. Deterministic status reactions, quiet updates, topic naming

- **Files:** `src/core/types.ts`, `src/bot/telegram-client.ts` (send option `disable_notification`), `src/bot/handlers.ts`, `src/services/streamer.ts` (only if reaction hook belongs here), `tests/features.test.ts`, `tests/streamer.test.ts`.
- **Change:**
  - Add optional deterministic status reactions (e.g. `👀` accepted, `✅` done, `❌` error) controlled by the session/status-reactions switch; verify allowed emoji set at implementation and degrade silently; keep model-tag reactions separate.
  - Add `disable_notification` to send options and use it for quiet status/refresh updates when the session quiet preference is enabled; final answers and errors remain loud by default.
  - Name new private topics after the selected project basename (fallback to current date name when unavailable), avoiding churn on unrelated events.
- **Compatibility/retirement:** Existing model reactions/stickers unchanged; status reactions default off until enabled in settings.
- **Verification:** tests for reaction opt-in/no-op, `disable_notification` payload, topic name/project fallback. Run `bun test tests/features.test.ts tests/streamer.test.ts`.

## Verification

- Per-task targeted tests listed above; run them after each task and inspect assertions for no privacy leak, no duplicate messages, no race, and stable callback payloads.
- Final full run: `bun test` — 138 pass, 0 fail across 12 files after implementation.
- Rich/HTML regression check: `bun test tests/formatter.test.ts tests/streamer.test.ts` remains green after progress/terminal changes.
- Manual Telegram smoke checklist (when the bot/token is available): group ephemeral failure leaves no public message; busy prompt queues and withdraws; `/cancel` clears queue; `/settings` edits in place; full/compact/minimal progress; stopped/error final states; quote context; session search; file download/export/copy; quiet updates; topic title. No live run was performed; verification is static plus Bun tests.
- No build/typecheck/lint script exists in `package.json`; do not invent one.

## Risks and Open Questions

1. **`omp` upstream signals:** context usage, blocked tool calls, truncation, todos, and changed files may not be emitted in the current JSON stream. Do not add UI fields until verified on a real run; `blocked`/`truncated` are typed only when reliable.
2. **Queue lifetime:** in-memory queue drops on restart by design; document it and do not silently replay attachments.
3. **Handler size:** `handlers.ts` is already 2,095 lines; if B1/B5 push it beyond the planned boundary, stop and split view/render helpers in a separate approved task rather than adding a second mixed owner.
4. **File upload behavior:** current `sendDocument` JSON-path behavior is not sufficient for local files; B5 must verify multipart behavior with mocked fetch before relying on it.
5. **Settings persistence:** in-memory preferences reset on restart; if persistence becomes required, design it explicitly rather than hiding it in env toggles.
6. **Voice STT:** deferred pending provider/language/key/privacy decision.
7. **Working tree:** the rich-formatting fix and `docs/ui-ux-research.md` are uncommitted baseline work; do not overwrite them while executing tasks.

## Execution Handoff

- **Execution route:** inline execution completed after user approval; tasks shared `handlers.ts` and session state and were verified together.
- **Implementation status:** A1–A4 and B1–B6 delivered; voice STT explicitly excluded by the user's approval.
- **Verification evidence:** `bun test` — 138 pass, 0 fail; new regression coverage listed in the post-implementation baseline. No live Telegram/omp smoke was available in this environment.
- **Residual risks:** status reaction emoji acceptance is silently degraded by the client if Telegram rejects an emoji; queue/settings are in-memory and lost on restart; handler file-size pressure remains (the plan's complexity guard still applies for future UI additions); live file multipart and group ephemeral behavior need one owner Telegram smoke run.
