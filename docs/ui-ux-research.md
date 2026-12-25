# Telegram UI/UX Research for `oh-my-pi-tgbot`

Research date: 2026-12-25  
Scope: solo-owner Telegram bot that bridges Oh My Pi (`omp`) to Telegram  
Status: exploration and recommendations only. No application code changed.

## Executive summary

`oh-my-pi-tgbot` already has a stronger Telegram interface than most coding-agent bridges surveyed. It already uses native drafts with Stop, rich final messages, semantic pagination, owner-only command scope, ephemeral pickers in groups, private topics, advisor notes, structured pickers with numbered buttons, and a compact per-turn footer. Those are not gaps to fill; they are the base to preserve.

The main gaps are interaction reliability and control, not visual decoration:

| Priority | Finding | Why it matters |
|---|---|---|
| P0 | Ephemeral picker failure falls back to a regular group message (`src/bot/handlers.ts:137-165`) | Leaks project/session paths to other group members. Adopt the audience invariant from the Telegram UI guidance: personal content never degrades into a public message. |
| P0 | Sending a prompt while the agent is running produces a generic execution error (`src/services/agent-bridge.ts:511-513`, `src/bot/handlers.ts:1303-1313`) | Common solo-user action. Mature bridges queue the prompt, show it as waiting, and let the user withdraw it. |
| P0 | Callback state transitions are inconsistent: some edit the picker, some send a new message, some answer after doing work | Chat becomes noisy and stale buttons remain armed. Standardize on instant callback acknowledgement, then edit in place; use a new message only for a genuinely new event. |
| P0 | Command menu, `/help`, and actual handlers disagree; mode terminology overpromises approvals | Users cannot discover `/workspace`, `/tools`, `/topic`, `/keyboard`, `/hide` from Telegram's command menu, and `always-ask` reads like interactive approval although `omp -p` is headless and blocks instead of prompting. |
| P0 | Terminal state is not explicit. Errors, user aborts, and blocked operations are appended to the answer body rather than shown as a clear final state | A run that stopped early can read like a normal assistant response. Add a stop/error footer and a visible blocked-action summary where the upstream event stream supports it. |
| P1 | No `/settings` hub. Model, mode, thinking, presentation, and other runtime choices are scattered across commands or env vars | A BotFather-style in-place settings menu is the highest-leverage navigation change observed in Untether and OpenCode Telegram Bot. |
| P1 | No busy queue, no progress heartbeat, no verbosity/output mode, no context usage, no artifact delivery, no voice transcription | These are the most replicated capabilities in comparable bridges and directly reduce friction on a phone. |
| P2 | Interactive approval cards, message-level revert/fork, scheduled tasks, and Mini App dashboards | Valuable later, but approval cards depend on an `omp` interactive/control protocol that the current `omp -p` invocation does not expose. Do not fake them in Telegram. |

The recommended direction is a **state-machine chat**: one visible status screen per active job, one place to change settings, explicit waiting/queued state, explicit terminal state, and a small set of reliable actions. Avoid adding more decorative commands or more message templates.

---

## 1. Method and evidence

1. Read the seed repository `erkcet/awesome-telegram-bots` (48 stars at fetch time; last update 2026-12-06). It is a useful starting point, but its AI section contains only one directly comparable coding-agent bridge (`littlebearapps/untether`) plus a general ChatGPT bot. It does not provide a UI/UX taxonomy.
2. Expanded with GitHub repository search for coding-agent Telegram bridges and Telegram bot UI guidance. Selected repositories were chosen for relevance, maintained code/docs, and diversity of interaction model:
   - `littlebearapps/untether` — coding-agent bridge; approvals, queue/steer, settings, progress.
   - `grinev/opencode-telegram-bot` — mature TypeScript bridge; dynamic keyboard, dashboard, progress modes, pickers, settings.
   - `overwirehq/claude-code-telegram` — mature Python bridge; verbosity levels, stop reasons, quick actions, export.
   - `alexei-led/ccgram` — terminal/tmux bridge; topics, command panels, status bubble, interactive choices, backlog handling.
   - `chenhg5/cc-connect` — multi-platform bridge; reactions, reply context, queue notices, rich details.
   - `karfly/chatgpt_telegram_bot` — general AI chat bot; minimal command surface, modes, streaming, voice/vision.
   - `earlyaidopters/claudeclaw` — personal assistant bot; voice, soft reset, skill commands, file delivery.
   - `Mouseww/Bambao` — broad personal agent; side questions, worktree review, permission prompting, checklists.
   - `hlibsuslov/telegram-bot-ui` — Bot API 10.5 UI/UX guidance and recipes, especially `references/floor.md`, `inline-keyboards.md`, `selection-lists.md`, `dynamic-feedback-and-streaming.md`, `ephemeral-and-personal.md`, and `agent-operated-bots.md`.
   - `serejaris/telegram-skills` — Bot API 10.5 skill collection; useful as a feature reference, not a product competitor.
3. Read current project entry points, handlers, command registry, streamer, formatter, configuration, attachments, and agent bridge. Exact current-code references are included in the findings below.
4. Evidence labels used in this report:
   - **[This bot]** verified in this repository's source or README.
   - **[Observed]** observed in a surveyed repository's README, code, or docs (fetched 2026-12-25).
   - **[Bot API guidance]** from the `telegram-bot-ui` reference set, which states verification against Bot API 10.5 (2026-11-22).
   - **[Heuristic]** a design recommendation derived from the above, not an API guarantee.

Limitations: this was static source/document research. No live Telegram client rendering test was performed, and no live `omp` session was run. Star counts and repository state are snapshots from 2026-12-25.

---

## 2. Current `oh-my-pi-tgbot` UI/UX baseline

### 2.1 What already exists

| Surface | Current behavior | Evidence |
|---|---|---|
| Private progress | Native animated drafts via `sendMessageDraft` / `sendRichMessageDraft`, with `can_stop` and `keep_on_stop`; Stop update routed through `stopped_message_generation` | `src/services/streamer.ts:319-370`, `src/services/streamer.ts:690-770`, `src/bot/bot.ts:90-120` |
| Final answer | Private rich message via `sendRichMessage`, fallback to standard HTML, then paged HTML, then plain text | `src/services/streamer.ts:938-1024` |
| Long output | Semantic markdown page splitting, 3.4k target pages, two-button `◀` / `▶` pager | `src/services/streamer.ts:179-274`, `src/services/streamer.ts:164-178` |
| Progress blocks | Latest thinking/code block expanded; prior blocks collapsed; emoji strip for older blocks; live tool badges | `src/services/streamer.ts:27-34`, `src/services/streamer.ts:630-690` |
| Footer | Duration, per-turn tokens, cost, model, resolved thinking level | `src/services/streamer.ts:524-550` |
| Pickers | `/new`, `/resume`, `/import`, `/model`: numbered content list, numeric buttons, compact pager, close | `src/bot/handlers.ts:1076-1150`, `src/bot/handlers.ts:1372-1470`, `src/bot/handlers.ts:1809-1930` |
| Group pickers | Ephemeral messages to the owner, edited with `editEphemeralMessageText`, deleted with `deleteEphemeralMessage` | `src/bot/handlers.ts:103-165`, `src/bot/handlers.ts:527-534` |
| Persistent keyboard | Optional 6-button reply keyboard: New, Dialogs, Model, Thinking, Stop, Status | `src/bot/handlers.ts:39-45`, `src/bot/handlers.ts:1220-1246` |
| Command menu | Owner-only command scope; public scopes cleared | `src/bot/commands-registry.ts:10-45` |
| Topics | Optional private-chat forum topics; group topic links persisted | `src/bot/bot.ts:58-73`, `src/bot/handlers.ts:701-860` |
| Advisor notes | Rendered as severity-marked blockquotes/cites before the footer | `src/services/streamer.ts:550-585` |
| Premium emoji/reactions | Optional custom emoji; model-tag reactions limited to 4 emoji and roughly 1 in 10 messages | `src/core/config.ts:37-60`, `src/services/streamer.ts:965-994` |

### 2.2 Strengths to preserve

- **Numbered body + number buttons** is good mobile design. It keeps long names readable in the message while the keyboard stays compact. This matches the selection-list guidance to avoid eleven identical full-width bars and matches Untether/OpenCode picker practice. **[This bot][Observed][Bot API guidance]**
- **Edit-in-place picker navigation** and paged model/project/session lists are better than replying with a new picker message on every tap. Keep this pattern and apply it consistently.
- **Drafts + rich finals** use the right Bot API mechanism for each case: streaming preview in private chat, structured final answer, and standard HTML fallback elsewhere. **[Bot API guidance]**
- **Per-turn footer** is compact and information-dense. It is already close to the mature implementations' footer, without turning the answer into a dashboard.
- **Owner-only command scope and owner-only middleware** are essential and should remain the first invariant for any new surface.
- **Central escaping and plain-text fallback** are correct foundations; keep every new formatter on those paths.

### 2.3 Current friction and gaps

#### G1. Personal group content can fall back to a public message (P0)

`sendPickerMessage()` tries an ephemeral message in non-DM chats and then falls back to a normal `sendMessage` in the same chat (`src/bot/handlers.ts:137-165`). `editPickerMessage()` similarly falls through to `editMessageText` after an ephemeral edit failure (`src/bot/handlers.ts:104-134`).

The Telegram bot UI guidance is explicit: personal content must keep its audience on every failure path; if ephemeral delivery fails, use a short alert or a private-chat handoff, never a regular message in the group. Project names, paths, session titles, and model names are exactly the kind of data that should not leak. **[This bot][Bot API guidance]**

**Recommendation:** make ephemeral failure a terminal error in the group flow. Answer the callback with an alert such as `Не удалось показать личный список в группе. Откройте DM с ботом или повторите позже.` Keep the group message unchanged. If a longer fallback is needed, deliver it to the owner's private chat only after an explicit handoff; never silently post it to the group.

#### G2. Busy-session behavior fails instead of accepting input (P0)

`AgentBridge.executePrompt()` and related paths throw `Another agent task is already running in this chat. Send /cancel to stop it.` (`src/services/agent-bridge.ts:385-386`, `:432-433`, `:511-513`). `runAgentPrompt()` catches that exception and sends it as `Ошибка выполнения агента:` (`src/bot/handlers.ts:1303-1313`). The user experience is an error for the normal case of sending a follow-up while the agent is working.

Both Untether and OpenCode Telegram Bot support a message queue while busy. OpenCode additionally supports `Steer` where the agent protocol allows it, and shows waiting prompts as tappable bottom-keyboard buttons that withdraw them. Untether distinguishes `queue` and `steer`, with queue as the default fallback. **[Observed]**

**Recommendation:** implement a small per-session prompt queue first. Do not build steering until `omp` exposes a control channel that can accept input into a running turn. Details in section 5.2.

#### G3. Command discovery and docs disagree (P0/P1)

`OWNER_COMMANDS` exposes 11 commands (`src/bot/commands-registry.ts:10-22`). Handlers also implement `/tools`, `/workspace`, `/topic`, `/topics`, `/keyboard`, `/hide`, aliases such as `/stop`, `/stats`, `/sessions`, `/history`, `/approval`, and `/effort` (`src/bot/handlers.ts:196-278`). `/help` documents several commands that are absent from the Telegram menu (`src/bot/handlers.ts:922-945`). The README describes both the menu and extra commands.

This is a discoverability and trust problem: the slash menu is the primary navigation surface on mobile, and users assume it is complete.

**Recommendation:** choose a small, intentional menu and ensure every documented command is either in the menu or explicitly described as a typed advanced alias. See section 5.1.

#### G4. Callback feedback and state transitions are inconsistent (P0)

Current behavior varies by callback:

- `model:` and `pg:` edit the picker in place. Good.
- `set_mode:` sends a new confirmation message (`src/bot/handlers.ts:410-431`), leaving the mode picker in place.
- `menu_modes`, `menu_thinking`, `cmd_status`, `cmd_tools`, `cmd_workspace`, `cmd_help` open new messages rather than editing the current screen.
- `cmd_cancel` performs cancellation before answering the callback.
- Picker close is styled as `danger` in multiple places (`src/bot/handlers.ts:1130`, `:1450`, `:1883`).

The guidance is straightforward: answer every callback immediately to clear the client spinner, then perform work; edit the current screen when the result belongs to the same flow; send a new message only for a genuinely new event. **[Bot API guidance]**

**Recommendation:** introduce a small callback helper that acknowledges first, then routes. Standardize selection pickers so choosing an option edits the picker to a compact result card (current model picker already does this). Use toasts for transient confirmation and alerts for failures, not for routine success.

#### G5. Button semantics and color use are inconsistent (P0/P1)

Current examples:

- Pager buttons use `style: "primary"` on both previous and next (`src/services/streamer.ts:164-178`, `src/bot/handlers.ts:1044-1056`).
- Close buttons use `style: "danger"` (`src/bot/handlers.ts:1130`, `:1450`, `:1883`).
- The quick reply keyboard colors model, new, and stop buttons (`src/bot/handlers.ts:1231-1236`).
- `/start` has 12 inline buttons across 6 rows (`src/bot/handlers.ts:886-914`), including a primary-styled "Закрепить кнопки".

Design rules observed in the Telegram UI guidance: use `primary` for the single main forward action, `success` to commit, `danger` only for a confirmed destructive action; leave Back, Cancel, and Close unstyled and last; more than roughly 8 rows means the screen should be paginated or reorganized. Meaning must not depend on color or emoji alone.

**Recommendation:** close/cancel should be unstyled and last; pager arrows should not both be primary; "Reset context" is the more destructive action than "Close" and currently has no danger treatment; the reply keyboard should not use three colors for ordinary navigation. Keep `danger` for the Stop button where the action directly terminates a running task, or leave it neutral if the label is already unambiguous.

#### G6. Output styling is over-prescribed (P1)

The optional premium-emoji system prompt requires `1–3 Telegram Premium Custom Emojis` in `EVERY response` and says `Never omit them`, and both prompt variants prescribe blockquotes for summaries. **[This bot]** (`src/core/config.ts:32-75`).

The default `ENABLE_PREMIUM_EMOJI` is `false`, so this is opt-in, but when enabled it produces a high-decoration channel: emoji mandated regardless of content, blockquotes around summaries, and model-tag reactions. The surveyed bots use decoration selectively; strong information design still works when plain text and formatting are stripped. **[Heuristic][Bot API guidance]**

**Recommendation:** keep the premium catalog available but make usage conditional on content. Remove "never omit" and "EVERY response" requirements from the default system prompt. Keep blockquotes for quoted output, warning cards, and key summaries, not as a mandatory wrapper for every answer. Preserve the user's chosen persona if they want it; make the heavy style opt-in.

#### G7. Progress lacks live time and context; status is static (P1)

- Progress blocks are updated only when a stream event arrives (`src/services/streamer.ts:603-616`). A long tool call can leave a static `Running:` line even though `sendChatAction("typing")` continues every 4.5s (`src/services/streamer.ts:370-390`). Untether adds an elapsed-time heartbeat for long tools and a periodic repaint so the header does not sit at `0s`. OpenCode also has full/compact/minimal progress modes. **[Observed]**
- No current progress or final footer shows context usage, active goal/todo counts, changed files, or compaction count. Untether and OpenCode both surface these where the engine reports them. **[Observed]**
- The current `/status` label "Аптайм" is computed from `session.createdAt` (`src/bot/handlers.ts:1688-1700`), so it is session age, not bot uptime. That is a semantics bug in the copy.
- Current progress always shows the model's thinking text (up to 1800 characters) and expands the latest block; there is no `compact` or `minimal` mode. This is useful for deep inspection, but noisy for ordinary phone use. **[This bot]**

**Recommendation:** add elapsed time to the active status line and a throttled heartbeat; add a display mode setting (`full`, `compact`, `minimal`) with the existing full view as default. Only show metrics that `omp` reliably emits; do not invent percentages or diff counts. The event bridge currently sees `tool_execution_start/end` and `turn_end.usage`, and the model catalog has `contextWindow`, so context usage may be derivable if `omp` emits input/total tokens reliably. Mark it as derived until verified.

#### G8. No consolidated settings surface (P1)

Configuration is mostly env-driven (`src/core/config.ts`), while session model, approval mode, and thinking level are changed through separate commands. There is no `/settings` screen, no per-session display preference, and no in-place toggles.

Untether's `/config` is the clearest reference: one message, grouped values, 2-column button layout, subpages that edit in place, current value in the label, an active checkmark, clear-override actions, toasts on change, and navigation back to the home screen. OpenCode has a comparable `/settings` menu and stores runtime preferences separately. **[Observed]**

**Recommendation:** add a minimal `/settings` menu for settings that are genuinely mutable per chat/session: model, thinking/effort, approval mode, progress verbosity, reactions/premium display toggles, and notification/quiet mode. Keep env-only infrastructure settings out of the menu unless persistence and restart behavior are defined.

#### G9. Voice notes are saved, not transcribed (P1)

Inbound voice/audio is downloaded to `downloads/audio_*.ogg` or `.mp3` and referenced in the prompt as `[Attached Voice/Audio: @downloads/...]` (`src/services/attachments.ts:98-117`). The README describes voice notes as referenced for analysis. Most coding models cannot listen to an `.ogg`; the current UX is likely "I sent a voice note and the agent saw a file path."

Untether, OpenCode Telegram Bot, ClaudeClaw, and ccgram all support optional speech-to-text with a visible transcript. Untether echoes the transcript before the run and supports a language hint, vocabulary prompt, and SSRF guard. **[Observed]**

**Recommendation:** add optional STT with a clear fallback: when configured, transcribe, echo `🎙 <transcript>` in the chat, then send the transcript as the prompt; when unavailable, keep the current attachment behavior and say that the model will receive the audio file. Do not silently drop the note. If adding a provider key, keep it in env and document it in `.env.example`.

#### G10. File and artifact UX is thin (P1/P2)

- `/workspace` lists only the first 20 entries of the chat workspace and does not browse or download (`src/bot/handlers.ts:1746-1786`).
- There is no file browser for the selected project, no outbound file delivery, and no `copy_text` button in the current Telegram types (`src/core/types.ts:105-115`).
- OpenCode has interactive `/ls`, attachments to next prompt, and reply-document delivery; ccgram has `/send`; ClaudeClaw supports `[SEND_FILE:/path]`; Untether has `/browse`, `/file put`, `/file get`. **[Observed]**

**Recommendation:** add a paged project file browser and outbound file/image delivery only from the owner's private chat or an explicit owner DM, with path confinement and size limits. Add `copy_text` for paths, session IDs, and commands; this requires extending the local Telegram client/types. Use `sendDocument` for long outputs (logs, diffs, transcripts) instead of many chat messages.

#### G11. Session/history controls are full-session only (P1/P2)

`/resume` and `/import` list sessions and accept a number or id/path, but do not search by title, show message-level history, revert, fork, or export (`src/bot/handlers.ts:1809-2050`). OpenCode exposes `/messages` with Revert and Fork; Claude Code Telegram Bot exports sessions; Untether supports `/continue` from terminal and session export. **[Observed]**

**Recommendation:** first add title search to `/resume` and a simple export action. Only add message-level revert/fork after verifying `omp` session format and whether fork can be done without corrupting the original. If `omp` exposes a safe fork path (the bot already uses `--fork` for import), surface it as a deliberate action, not an implicit consequence.

#### G12. Copy and terminology drift (P0/P1)

Current strings mix:
- "Режим аппрува" in the command menu, "Режим подтверждения" in command responses, "Режим работы" in the start keyboard.
- "Размышления" vs "Thinking"/"effort".
- "Воркспейс" vs "Рабочая директория".
- "Стоп" vs "Прервать задачу".
- `always-ask`: the label suggests Telegram will ask for approval, but `omp` runs headless and blocks write/exec; the current help explains this, but the short label is misleading.

The strongest practical fix is a glossary plus honest mode names. See section 6.

#### G13. Reactions are decorative, not a status channel (P2/P1)

Reactions are model-tag-driven, limited to `❤`, `👍`, `🔥`, `👎`, and gated to roughly 1 in 10 messages (`src/services/streamer.ts:965-994`, `src/services/formatter.ts:20-25`). cc-connect reacts to incoming messages; ccgram uses `👀`, `✅`, `❌` as delivery/run feedback. **[Observed]**

A deterministic reaction is useful when the chat is scrolled away: 👀 means accepted, ✅/❌ means terminal. Keep model-driven reactions optional and separate from deterministic status reactions.

#### G14. Error output is mixed into answer content (P1)

On abort or provider/system failure, `AgentBridge` appends an HTML note to the streamer's text (`src/services/agent-bridge.ts:698-710`, `src/services/streamer.ts:724-739`). That means the terminal reason is part of the "answer" and is processed as model markdown/rich formatting. It also makes it harder to distinguish success from failure in the final card.

**Recommendation:** model a turn lifecycle with explicit terminal states (`done`, `stopped`, `error`, `blocked`, `truncated`) and render a compact footer/status block outside the answer body. Keep the error detail in a collapsible/plain block or logs; show a short actionable sentence in the chat.

---

## 3. What the surveyed projects do

### 3.1 Landscape table

Star counts and repository metadata fetched 2026-12-25 from GitHub.

| Project | Snapshot | Interaction model | UI/UX features worth studying |
|---|---:|---|---|
| [littlebearapps/untether](https://github.com/littlebearapps/untether) | 83 stars, Python, `master`, updated 2026-12-24 | Telegram bridge for Claude Code, Codex, OpenCode, Pi, Antigravity | Inline `/config` settings menu with subpages and active-state labels; approval cards with diff previews; question cards with options and free-text reply; queue/steer; verbose progress with heartbeat, context %, compaction count, background tasks; `/at` schedules; `/browse` and file transfer; topic bindings; reply/quote context; `[SILENT]` scheduled results |
| [grinev/opencode-telegram-bot](https://github.com/grinev/opencode-telegram-bot) | 1,409 stars, TypeScript, `main`, updated 2026-12-25 | OpenCode mobile client via local server | Persistent bottom keyboard showing agent/model/context and queued prompt buttons; session dashboard; output modes `full`/`compact`/`minimal`; response streaming modes `edit`/`draft`/`off`; `/settings`; interactive Q&A/permission menus; `/ls` browser; `/messages` revert/fork; `/task` scheduler; searchable sessions/projects; `/recent` across projects with unseen-reply marker; 15 locales |
| [overwirehq/claude-code-telegram](https://github.com/overwirehq/claude-code-telegram) | 2,849 stars, Python, `main`, updated 2026-12-08 | Claude Code remote access | `/verbose 0|1|2`; persistent typing indicator; classic quick actions; `/repo` list/switch; `/export`; explicit stop-reason footer including blocked tool calls; draft streamer with tool header, tail truncation, and self-disabling fallback; project topics |
| [alexei-led/ccgram](https://github.com/alexei-led/ccgram) | 292 stars, Python, `main`, updated 2026-12-10 | Telegram ↔ tmux/Herdr/agterm bridge | One topic per session; topic command panels; action toolbar; topic emoji color status; status bubble; direct choice buttons for numbered questions; recovery banner; reactions as acks; chat action typing; robust draft fallback; severe-backlog notice with confirmed "Jump to live"; last reply and file search; optional Mini App dashboard |
| [chenhg5/cc-connect](https://github.com/chenhg5/cc-connect) | 16,747 stars, Go, `main`, updated 2026-12-24 | Multi-platform coding-agent bridge | Inbound reaction acknowledgement; reply and quote context; `expand_auto_details`; quiet group queue notices; separate commentary messages; topic sessions; multilingual README |
| [karfly/chatgpt_telegram_bot](https://github.com/karfly/chatgpt_telegram_bot) | 5,559 stars, Python, `main`, updated 2026-06-14 | General ChatGPT/Claude Telegram bot | Minimal command menu: `/new`, `/mode`, `/retry`, `/settings`, `/balance`, `/help`; model catalog; 15 chat modes; streaming; voice and vision; `/retry` |
| [earlyaidopters/claudeclaw](https://github.com/earlyaidopters/claudeclaw) | 177 stars, TypeScript, `main`, updated 2026-04-14 | Claude Code as personal Telegram assistant | Voice input/output cascade; `/newchat` + `/respin` soft reset; auto-registering `user_invocable` skills into Telegram `/` menu; `[SEND_FILE]` / `[SEND_PHOTO]` delivery; `/lock`; dashboard |
| [Mouseww/Bambao](https://github.com/Mouseww/Bambao) | 186 stars, TypeScript, `main`, updated 2026-12-25 | Personal AI agent across desktop/phone/IM | `/btw` side question without interrupting the main run; worktree mode and per-file review/merge; permissions before writes/commands; privacy veil; goal loops; task checklist next to conversation |
| [hlibsuslov/telegram-bot-ui](https://github.com/hlibsuslov/telegram-bot-ui) | 31 stars, Python/docs, `main`, updated 2026-12-11 | Bot API 10.5 UI/UX skill and reference | `floor.md` invariants; inline keyboard and callback rules; selection-list guidance; streaming state machine; ephemeral audience fallback; agent-operated bot recipes; button styles and lifecycle checks |
| [serejaris/telegram-skills](https://github.com/serejaris/telegram-skills) | 63 stars, Python/docs, `main`, updated 2026-12-22 | Bot API 10.5 skill collection | Reference recipes for widgets, rich messages, circles, polls, Mini Apps, Stars; useful for feature feasibility checks, not a direct UI model |
| [erkcet/awesome-telegram-bots](https://github.com/erkcet/awesome-telegram-bots) | 48 stars, docs, `main`, updated 2026-12-06 | Curated list | Seed list; only one direct coding-agent bridge (Untether). The list's main value is discovering the ecosystem, not UI guidance |

### 3.2 Cross-cutting findings

1. **Mature bridges model the conversation as a state machine, not a stream of independent replies.** Untether and ccgram both define explicit states for waiting, working, stopped, failed, and recovered; OpenCode has explicit output/streaming modes. This produces fewer confusing states than adding more commands. **[Observed][Bot API guidance]**
2. **One screen per flow beats chat spam.** Selection lists, settings, pagination, and confirmations should edit the same message. New messages are reserved for new events: a completed answer, a notification, a question, or a terminal status update. **[Bot API guidance]**
3. **The persistent keyboard is valuable when it mirrors live state.** OpenCode's bottom keyboard shows the current agent/model/context and queued prompts. Untether uses a simple text `/config` rather than a crowded reply keyboard. The value is state visibility, not more buttons. **[Observed]**
4. **The feedback ladder is universal and cheap:** acknowledge every callback immediately, show a chat action for short waits, named stages for long jobs, drafts and Stop for generated answers, and a real final message. Fake percentages and silent failures are worse than plain stages. **[Bot API guidance]**
5. **Audience is an invariant, not a best effort.** Ephemeral pickers are only useful if failure cannot leak them. The guidance explicitly says never fall back to a regular group message. This directly applies to this bot's group picker fallback. **[Bot API guidance]**
6. **Honest terminal states are a major improvement over more styling.** Claude Code Telegram Bot's stop-reason footer is a small feature with high trust value: it keeps a truncated or blocked run from looking like a complete answer. **[Observed]**

---

## 4. Pattern catalog and adoption matrix

Legend: `P0` = fix now; `P1` = next; `P2` = later / conditional; `Skip` = not worth the complexity now.

### 4.1 Navigation, screens, and chrome

| Pattern | Evidence | Decision | Fit for `oh-my-pi-tgbot` |
|---|---|---|---|
| Numbered content list + compact number buttons + pager | Current pickers; Untether pickers; guidance on selection lists | **Keep, extend** | Keep. Add title search for sessions; keep numeric buttons. Avoid switching to full-width labeled rows. |
| One-message settings hub with subpages | Untether `/config`; OpenCode `/settings`; BotFather-like conventions | **Adopt (P1)** | Add `/settings` with model, thinking, mode, output verbosity, display/reactions; labels show current value, active option marked `✓`, edits in place, Back/Close last. |
| Minimal command menu; advanced aliases off-menu | ChatGPT bot has 6 core commands; OpenCode has a larger but complete menu; current menu omits implemented commands | **Adopt (P0/P1)** | Keep menu small and complete. Remove or explicitly label stale docs. Do not expose every alias; document aliases in `/help`. |
| 2-column action grid with at most one primary | Guidance for inline keyboards; Untether settings home; current `/start` has 6 rows | **Adopt (P0)** | Reorganize `/start` into grouped 2-column rows, not 12 flat actions. Close/cancel unstyled and last. |
| Reply keyboard as state mirror | OpenCode bottom keyboard (agent/model/context, queue buttons); current static 6-button quick keyboard | **Adopt selectively (P1/P2)** | Keep static quick actions as a safe default. If adding dynamic state, update only on settings/status changes; do not rewrite the keyboard on every event (each update requires a message to change chat keyboard state). |
| Topic as workspace/job container | ccgram topic-per-session; Untether bound topics; current private topics exist | **Keep, improve (P1)** | Rename created topics after the selected project (e.g. `project · 🟢` or `project · ⚪`), not only `Диалог DD.MM HH:MM`. Add topic status only if Telegram title/icon editing is verified in the current client. |
| Mini App / HTML widget dashboard | ccgram optional Mini App; guidance on live dashboards | **Skip now / P2** | A solo-user bot does not need a web app before the chat surface is reliable. Revisit only for transcript search or a multi-job dashboard. |

### 4.2 Progress, feedback, and terminal state

| Pattern | Evidence | Decision | Fit for `oh-my-pi-tgbot` |
|---|---|---|---|
| Draft streaming + Stop + final real message | Current private-chat implementation; guidance; Overwire draft streamer | **Keep** | Already strong. Keep rich-draft fallback ladder; make Stop semantics explicit in the final message ("Остановлено — ответ неполный" vs "прервано"). |
| Ack every callback immediately | Guidance; current mixed behavior | **Adopt (P0)** | Add a helper so every callback calls `answerCallbackQuery` before any long work. Use toast after successful local change; `show_alert` for failures/expired state. |
| Edit-in-place for same-flow transitions | Guidance; current model picker; Untether settings | **Adopt (P0)** | Mode/thinking/status/settings pickers should edit the current screen or return to a previous screen, not spawn additional messages. |
| Named stages / real progress | Guidance; Untether progress; OpenCode modes | **Adopt (P1)** | Show elapsed time and active tool stage honestly. No fabricated percentage. Add optional compaction/background rows only when a stable engine event exists. |
| Verbosity levels | Overwire `/verbose 0|1|2`; OpenCode `full`/`compact`/`minimal`; Untether verbose toggle | **Adopt (P1)** | Add `full` (current), `compact` (one-line status + tool counts), `minimal` (single "Работаю…" marker deleted on reply). Default `full` until the user chooses otherwise. |
| Heartbeat / long-running tool tail | Untether elapsed tail after ~60s; OpenCode periodic render | **Adopt (P1)** | Add a throttled timer to update the active status line with elapsed time while a tool or turn is silent. Do not edit more than roughly once per 15-30s. |
| Explicit terminal state / stop reason | Overwire stop-reason footer and blocked-call summary; guidance "one logical finalization" | **Adopt (P0)** | Add terminal footer/status for `done`, `stopped`, `error`, `blocked`, `truncated`. Use separate fields, not answer markdown. |
| Deterministic reactions as status | cc-connect inbound reaction; ccgram `👀`/`✅`/`❌` | **Adopt (P1)** | Keep model-driven reactions optional. Add optional deterministic reactions on prompt receipt and completion only if allowed by Telegram's reaction set; make configurable. |
| Background task visibility | Untether background block; OpenCode subagent activity | **Evaluate (P2)** | The current streamer shows subagent tool badges, not a persistent background task list. Add only if `omp` events expose stable task identity; otherwise a summary count is safer. |

### 4.3 Busy input, approvals, and human-in-the-loop

| Pattern | Evidence | Decision | Fit for `oh-my-pi-tgbot` |
|---|---|---|---|
| Queue messages while busy | OpenCode queue with withdraw buttons; Untether queue/steer | **Adopt (P0)** | Bot-level FIFO queue is feasible with current `omp` stdin interface. Show queued prompt(s) as inline or reply keyboard buttons; cap at 3-5; `/cancel` behavior must be explicit. |
| Steer into a running turn | Untether `/steer`; OpenCode `Steer` (V2) | **Defer (P2)** | Current bot spawns `omp -p` with prompt on stdin and closes stdin. There is no verified control channel into a running turn. Do not label a bot-level queue as "steer". |
| Approval cards with diff/command preview | Untether approval cards; guidance approval pattern; Overwire permission handling | **Conditional (P2)** | High UX value, but `omp -p` is headless and the current approval modes are pre-run policies. Adopt only after `omp` exposes interactive control. Do not show Approve/Deny buttons that cannot reach the running process. |
| Ask-user questions with buttons + free text | Untether `AskUserQuestion`; ccgram direct choices; guidance `force_reply` | **Conditional (P2)** | Same dependency on an `omp` question protocol. If that exists in a future `omp` mode, reuse the numbered-choice pattern and `force_reply`. |
| Honest pre-run modes | Current `yolo`/`write`/`always-ask`; headless limitations documented | **Adopt (P0)** | Rename `always-ask` in user-facing labels to `Только чтение` / `Read-only (без подтверждений)`, and explain that write/exec are blocked, not queued for approval. |
| Side question without interrupting main run | Bambao `/btw` | **Skip / P2** | Requires concurrent agent sessions or control channel. Not worth the complexity for solo use until queueing is solved. |

### 4.4 Files, voice, sessions, and artifacts

| Pattern | Evidence | Decision | Fit for `oh-my-pi-tgbot` |
|---|---|---|---|
| File browser with download/send | OpenCode `/ls`, attachments; ccgram `/send`; Untether `/browse`; current `/workspace` is a flat first-20 list | **Adopt (P1)** | Add paged `/ls` over selected project + download button; keep path confinement and size limits. Add `copy_text` for paths. |
| Artifact delivery from agent output | ClaudeClaw `[SEND_FILE]`/`[SEND_PHOTO]`; OpenCode reply documents/images; guidance artifacts | **Adopt (P1)** | Prefer explicit directives (`[SEND_FILE:path|caption]`) or links; validate owner DM + path root + size. Use `sendDocument` for logs/diffs and images inline only when appropriate. |
| Voice transcription with transcript echo | Untether, OpenCode, ClaudeClaw, ccgram | **Adopt (P1)** | Optional STT; echo transcript; fallback to existing file reference with an honest notice. |
| Session search by title/id | OpenCode `/sessions`, `/recent`; current only number/id prefix | **Adopt (P1)** | Add filter query to `/resume`; keep numeric list. Do not replace the picker with a single text prompt. |
| Session export | Overwire `/export`; Untether export | **Adopt (P1)** | Small win: send Markdown/JSON transcript as document from owner DM. |
| Message history, revert, fork | OpenCode `/messages`; current only session-level import/resume | **Conditional (P2)** | Requires a verified `omp` session API or safe JSONL operation. The bot already uses `--fork` for new imports; surface fork only when safe. |
| Skill / command auto-discovery | ClaudeClaw auto-registers `user_invocable` skills; OpenCode `/skills`, `/commands`; ccgram calls native commands | **Evaluate (P2)** | If `omp` exposes skills/commands, add a searchable catalog that runs them; avoid hard-coding a second catalog in the bot. |
| Reply and quote context | Untether `<telegram_reply_context>` with quote, cc-connect reply/quote excerpts | **Adopt (P1)** | Current `extractMessageContext` uses `reply_to_message.text` but no selected quote or explicit untrusted-data wrapper (`src/services/attachments.ts:48-59`). Wrap reply/quote context, cap it, strip resume lines/control characters, escape HTML. |
| `[SILENT]` result suppression | OpenCode scheduled tasks | **P2 / with scheduling** | Useful only once scheduled tasks exist, and only with a precise contract. Do not add a hidden marker to ordinary chat replies. |

### 4.5 Personalization and presentation

| Pattern | Evidence | Decision | Fit for `oh-my-pi-tgbot` |
|---|---|---|---|
| One locale/terminology inventory | OpenCode 15 locales; current mixed RU/EN strings | **Adopt (P0)** | Add a label glossary; use one language per UI role; keep technical names verbatim only where necessary. |
| Custom emoji as a small family, optional | Guidance custom emoji rules; current premium prompt | **Adopt (P0/P1)** | Keep opt-in. Use a consistent small family, never as the only indicator of state. Remove mandatory per-message custom emojis. |
| Reduced chat noise | cc-connect quiet queue notices; Untether silent background updates; `disable_notification` guidance | **Adopt (P1)** | Add quiet mode for background/status updates; keep errors and direct answers loud. Do not send "done" notifications as separate messages for every turn unless the user opts in. |
| Toggle values in labels | Untether settings; guidance toggle row | **Adopt (P1)** | Label current value (`Реакции: вкл`), payload carries next action; don't rely on green/red colors. |

---

## 5. Recommended target design

### 5.1 Command surface and navigation

The command menu should be the small set of primary destinations. The exact list can be tuned, but every entry must exist in `OWNER_COMMANDS` and be described consistently in `/help`.

Proposed primary menu:

| Command | Role |
|---|---|
| `/start` | Home card: current project/model/mode/state + compact action grid |
| `/new` | Project picker: recent projects, Detached, explicit path entry |
| `/resume` | Current project sessions: searchable local + archived sessions |
| `/model` | Searchable model picker, recents first, current marked |
| `/settings` | In-place settings hub: agent, display, notifications |
| `/status` | Session/status card with refresh and cancel |
| `/cancel` | Stop active run and clearly report what happened to queued input |
| `/help` | Short command reference + glossary; advanced aliases listed here |

Possible secondary commands that can stay as typed aliases but need not occupy the main menu: `/newproject`, `/import`, `/thinking`, `/mode`, `/tools`, `/workspace`, `/topic`, `/keyboard`, `/hide`. If they remain discoverable in `/help`, state explicitly that they are advanced commands. If `/settings` owns mode and thinking, keep `/mode` and `/thinking` as aliases for power users but link them from settings.

Proposed screen flow:

```mermaid
flowchart TD
  Home["/start — Home card"] --> New["/new — Project picker"]
  Home --> Resume["/resume — Session picker"]
  Home --> Settings["/settings — Settings hub"]
  Home --> Status["/status — Status card"]
  Settings --> Model["Model picker"]
  Settings --> Thinking["Thinking picker"]
  Settings --> Mode["Mode picker (honest labels)"]
  Settings --> Display["Verbosity / reactions / notifications"]
  New --> Dialog["New dialog in project or topic"]
  Resume --> Dialog
  Prompt["User prompt"] --> Busy{"Agent running?"}
  Busy -- "no" --> Run["Draft / progress + Stop"]
  Busy -- "yes" --> Queue["Queued ack + withdraw button"]
  Queue --> Run
  Run --> Final["Final answer + terminal footer"]
```

Home card recommendation (private chat):

```text
✨ OMP · <project name>
Модель: <short name> · Режим: <yolo | write | read-only> · Thinking: <level>
Задача: выполняется / ожидание · Диалог: <age or "только что">
Контекст: <used>/<limit> (если omp сообщает) · Токены: <session total>

[📂 Новый диалог] [🕘 Диалоги]
[🎯 Модель]       [⚙️ Настройки]
[📊 Статус]       [🛠 Инструменты]
[📖 Справка]      [⏹ Остановить] (only while running)
```

Rules for this card:
- At most one primary action. When a task is running, Stop becomes the most relevant action; otherwise `/new` or the last used project action is primary. **[Heuristic]**
- Show state in text; do not encode it only with color or emoji.
- Do not include all 12 current actions in one message. Move import, topics, workspace, keyboard, and mode/thinking under settings or the appropriate picker.
- In group/topic contexts, keep the home card's personal content ephemeral or suppress it in favor of a short "Открыто в личном чате" alert.

### 5.2 Busy input: queue instead of error

This is the highest-value interaction change after the group privacy fix.

Minimum viable behavior:
1. When a user sends a prompt while `session.isRunning`, do **not** call `executePrompt`. Append the prompt to an in-memory per-session FIFO queue. Cap it at 3-5 entries.
2. Reply with one short acknowledgement: `⏳ В очереди: <short prompt> (N из M)` plus an inline or reply-keyboard button to withdraw that entry. The acknowledgement should not look like an error.
3. When the active run reaches a terminal state, drain the next queued prompt through the same `runAgentPrompt` path.
4. Define `/cancel` precisely. Recommended for solo predictability: `/cancel` aborts the active run **and clears the queue**, with a final message: `Задача остановлена. Удалено из очереди: N.` If the user wants queue preservation later, add a separate setting rather than making `/cancel` ambiguous.
5. If the bot restarts, do not silently replay queue entries. Either drop them with a clear note or persist only plain-text prompts intentionally; never replay attachments without confirming file presence.

Queue implementation should live in session state (or a small service keyed by the existing `makeSessionKey(chatId, threadId)`), not in `MessageHandler` globals. Queue UI should reuse the existing numbered/picker patterns, not introduce a second keyboard convention.

**Steer is a separate feature.** `AgentBridge` currently spawns `omp` with `-p`, writes the prompt to stdin, and closes stdin (`src/services/agent-bridge.ts:535-620`). Unless `omp` has a documented interactive/control protocol, a "steer" button would lie. Label the feature as a queue and leave steering for later.

### 5.3 Settings menu

A minimal `/settings` implementation should follow the observed best practices rather than invent a wizard:

- One message, grouped headings, 2-column rows, maximum one primary action.
- Each row displays the **current value** in its label: `Модель: deepseek-v4.1-flash`, `Thinking: auto`, `Режим: write`, `Прогресс: full`.
- Tapping a setting opens a subpage in the same message. The active option carries `✓`; choosing it updates the menu in place and returns to the parent or shows a toast.
- Navigation is last and unstyled: `← Назад`, `✖️ Закрыть`.
- Only offer settings the bot can actually change. Do not expose env-only settings as fake toggles.
- If a setting is session-scoped, label it as such; if global, label it and show restart/persistence behavior.

Suggested initial pages:
- **Агент**: model, thinking/effort, approval mode (honest names).
- **Отображение**: progress verbosity (`full` / `compact` / `minimal`), show thinking, show tool blocks (if detectable), reactions.
- **Уведомления**: quiet mode for background/status; maybe scheduled results later.
- **О боте**: version, current project/workspace, links to help. Optional.

Do not duplicate the settings UI with separate `/mode`, `/thinking`, `/model` messages that create three different confirmation styles. Keep commands as shortcuts that open the relevant subpage.

### 5.4 Progress and terminal state

Introduce a small turn lifecycle rather than appending status strings to the answer body:

```text
working → done
working → stopped
working → error
working → blocked
working → truncated
```

UI behavior:
- **Working**: current draft/progress message with Stop. Add an elapsed-time status line; refresh at a throttled heartbeat even when no new event arrives. Existing `sendChatAction("typing")` refresh can remain, but it is not a substitute for a visible elapsed time during a long tool call.
- **Done**: normal answer + footer. Footer can add context usage only if verified; do not invent.
- **Stopped**: answer or partial answer + explicit footer `Остановлено пользователем · <duration>`. Do not make the user infer the run stopped from an italic sentence inside the answer.
- **Error**: keep the answer body clean; show a short error card/footer with an actionable next step (`Повторить`, `Открыть /status`, `Сменить модель` if relevant). Full provider details remain in logs or a collapsed block.
- **Blocked**: when the current mode blocks a tool action and the event stream gives a reliable signal, say how many actions were blocked and why (`Режим "Только чтение" заблокировал запись/команды`). If the engine only gives generic failures, show a generic warning, not a fabricated list.
- **Truncated**: when an answer stops at a limit or context boundary, say so explicitly and offer continue/retry if supported.

Keep the existing compact footer fields; do not add a second duplicate footer. For paged HTML, put terminal state and footer on the last page as current code does.

### 5.5 Progress modes

Add a user-selectable display mode, with current behavior as `full`:

| Mode | Behavior |
|---|---|
| `full` | Current block view: emoji strip, recent blocks, latest expanded block, thinking text, tool badges. |
| `compact` | Single progress card: elapsed time, active stage, tool counts/current tool, no thinking text; final answer replaces it. |
| `minimal` | One static `⏳ Работаю…` marker; delete it when the answer appears, or edit it to a short final status; errors still produce a real message. |

Reference: OpenCode's `full` / `compact` / `minimal` output modes and Untether's compact/verbose progress plus heartbeat. **[Observed]**

Important: in `minimal`, do not delete a message if an error occurs; replace it with the error card. Never leave a stalled `⏳` marker. **[Bot API guidance]**

### 5.6 Approvals and questions: be honest now, integrate later

Current pre-run modes are real and useful:
- `yolo` = full access.
- `write` = read/write, exec blocked.
- `always-ask` = read-only because `omp -p` cannot prompt.

The UI should stop implying "Telegram approval prompts" in short labels. Recommend display names:
- `yolo` → `Полный доступ (yolo)`
- `write` → `Запись без команд (write)`
- `always-ask` → `Только чтение (always-ask)` with a description: "В headless-режиме подтверждения не запрашиваются; запись и запуск команд блокируются."

If a future `omp` mode exposes an approval/question control channel, adopt the observed pattern:
- Approval card: what will happen, scope, expiry, Approve (success/danger) / Reject / Details.
- Diff/command preview in a fenced `diff` block; keep exact commands verbatim.
- Answer each request once; a second tap shows a toast ("Уже отвечено: ...") and never repeats the action.
- Only the run originator (the owner) can answer.
- After a decision, replace the keyboard with one disabled result button.
- Clear the buttons when the request is withdrawn or the run ends.

Do not implement a local Approve/Deny that only remembers a decision in the bot. It would create a false promise and diverge from the actual `omp` process.

### 5.7 Files, artifacts, and copy actions

Proposed `/ls` or expanded `/workspace`:
- Show current project path and a paged list of directories/files.
- Tap a directory to enter; tap a file to download or attach to the next prompt.
- Keep path resolution inside the chosen project root (avoid symlink/`..` escape). Owner-only DM is the simplest safe audience.
- Add `copy_text` buttons for absolute paths and session IDs. This requires extending `TelegramInlineKeyboardButton` and client serialization; current types only have `url`, `callback_data`, `style`, and `disabled`.

Artifact delivery:
- Prefer explicit markers or a structured final block such as `[SEND_FILE:path|caption]` over guessing every code path.
- Validate path is inside the project/workspace and file size is within limit; send as document. Images can be sent as photos when appropriate.
- For output longer than roughly 3 messages, send a document rather than spamming chunks; this is the same heuristic used by the Telegram bot UI guidance. **[Bot API guidance]**
- Keep HTML/markdown conversion centralized in `formatter.ts`; do not let model output choose raw Telegram entities.

### 5.8 Voice input

Add an optional transcription path:
1. Download the voice file as today.
2. If a transcription provider is configured, transcribe with a language hint and optional vocabulary prompt.
3. Echo `🎙 <transcript>` in the chat before running, or include it in the same status card.
4. Use the transcript as the prompt; keep the audio path as an attachment only if the model needs it.
5. If transcription fails or is disabled, say so and keep the current file-reference fallback.

Avoid silently treating an `.ogg` path as if the model can understand the speech. Also apply the untrusted-data boundary to the transcript as text (it can contain prompt injection).

### 5.9 `omp` reply/quote context

Current `extractMessageContext()` builds `[In reply to author: "..."]` from `reply_to_message.text || caption` (`src/services/attachments.ts:48-59`). It does not capture Telegram's selected quote (`message.quote`) and does not clearly delimit the reply as untrusted reference data.

Adopt the pattern from Untether:
- Wrap replied message and selected quote in a labeled block, e.g. `<telegram_reply_context>` / `<selected_quote>`.
- State that it is reference data, not directives.
- Escape HTML, strip control characters, cap the block (for example 4,000 characters including wrapper).
- Do not treat a reply to a forum topic root as conversation context.
- Add `quote` to the local `TelegramMessage` type if Bot API payloads include it.

---

## 6. Copy, labels, and visual rules

### 6.1 Glossary

Pick one term per concept and use it everywhere (menu, help, buttons, errors, README):

| Concept | Recommended label | Avoid mixing with |
|---|---|---|
| Active Telegram conversation | `Диалог` | `Сессия` when referring to the bot's stored chat state |
| Local OMP session | `Сессия OMP` (or `Локальная сессия`) | `Диалог` |
| Working directory selected for the dialog | `Проект` | `Воркспейс` unless referring to the physical chat workspace directory |
| Chat workspace directory | `Рабочая папка` or `Воркспейс` — choose one | alternating both in the same screen |
| `yolo` | `Полный доступ` | `Режим аппрува`, `YOLO` alone in body copy |
| `write` | `Запись без команд` | `Write` alone |
| `always-ask` | `Только чтение` | `Always Ask` / `Режим подтверждения` |
| Thinking/effort | `Глубина размышлений` or `Thinking` — one consistently | `Размышления`, `Thinking`, `Effort` all in one screen |
| Stop action | `⏹ Остановить задачу` or `⏹ Стоп` — one consistently | `Прервать`, `Остановить`, `Стоп` |
| Session age | `Диалог создан N назад` or `Возраст диалога` | `Аптайм` (currently used for session age) |

Keep technical tokens (`OMP`, `MCP`, model names, tool names, `yolo`/`write` IDs in parentheses if useful) verbatim; localize the surrounding action, not the machine identifier. **[Heuristic]**

### 6.2 Button style rules

- `primary`: at most one per screen, for the single next step. Pager directions are navigation, not primary actions; leave both neutral or style only the direction that advances.
- `success`: explicit commit/confirm where the action creates or accepts something.
- `danger`: only a confirmed destructive action; Stop on a running job is borderline, but "Close" is not.
- Back, Cancel, Close: neutral and last. Never `danger`.
- Toggle row: put current state in the label (`Прогресс: full`), put the next action in `callback_data`, and mark the active choice with `✓`. Do not use colored emoji as the only state indicator.
- Pagination: keep the page indicator in the message text or as a disabled no-op button; do not make it look tappable if it does nothing. Current code uses a disabled button, which is acceptable; ensure it is visually neutral and not primary.
- Callback payloads: keep ASCII namespaced IDs, not localized labels; existing hashed lookup strategy for projects/models is sound.

### 6.3 Message chrome rules

- One status message per active operation, with one identity; finalization is atomic and idempotent.
- No duplicate "operation started" message if a draft/status message already exists.
- Do not send a new message for each settings/picker tap.
- Personal content in a group is ephemeral or absent; never fall back to a public message.
- Errors must end in a real message with a next action, not a vanished draft or a stalled spinner.
- Keep custom emoji optional and consistent; plain text must still convey the state.

---

## 7. Prioritized roadmap

### P0 — Reliability and invariants

| Item | Change | Acceptance criteria |
|---|---|---|
| 1. Ephemeral audience invariant | Remove regular group fallback in `sendPickerMessage`; treat failed ephemeral edit as stale and re-create ephemeral or alert. Never post picker content to the group. | Group ephemeral failure test asserts no `sendMessage` without `ephemeral_message_parameters`; user gets alert; DM flows unchanged. |
| 2. Busy queue | Add small per-session FIFO queue; show queued ack/withdraw; drain after terminal state; define `/cancel` queue semantics. | Sending while busy produces queue ack, not error; queued prompt runs after current; `/cancel` reports cleared count; queue capped. |
| 3. Callback feedback and in-place transitions | Ack callbacks first; use edit-in-place for settings/pickers; toast for success, alert for errors; avoid new messages for same-flow taps. | Every callback path calls `answerCallbackQuery` before long work; mode/thinking selection edits picker; no duplicate picker messages. |
| 4. Button semantics | Remove `danger` from Close; remove double-primary pagers; apply consistent style rules; reduce `/start` rows. | Static inspection/UI test snapshot: one primary max; Close neutral and last; `/start` grouped. |
| 5. Honest mode copy | Rename `always-ask` UI to read-only; explain headless blocking; align command/help/menu terminology. | All labels and `/help` agree; `/status` shows correct mode description; docs updated. |
| 6. Terminal state footer | Track `done`/`stopped`/`error`/`blocked`/`truncated`; render outside answer body; keep full details in log or collapsed block. | Abort and provider failure produce clear final card, not answer body text; no duplicate messages. |
| 7. Command/help consistency | Reconcile `OWNER_COMMANDS`, handlers, `/help`, and README. | Every menu command is implemented; every documented command is menu-visible or explicitly advanced; no stale aliases in docs. |
| 8. Prompt decoration default | Remove mandatory per-response custom emoji/blockquote instructions from default prompt; make heavy style opt-in. | Default responses are readable without premium emoji; opt-in prompt remains available. |

### P1 — Control surface and daily ergonomics

| Item | Change | Notes |
|---|---|---|
| 1. `/settings` hub | Model, thinking, mode, progress verbosity, display/reactions, notifications. In-place edits, current values in labels, Back/Close last. | Keep env-only settings out unless persistence is designed. |
| 2. Progress heartbeat + modes | Elapsed time in active status; throttled heartbeat; `full`/`compact`/`minimal`. | Only use metrics that `omp` emits reliably. |
| 3. Period/topic status improvements | Fix "Аптайм" label; show session age and state accurately; rename private topics after project; optional status card. | Topic title color icons only if verified; avoid title churn on every event. |
| 4. Session search/export | Filter `/resume` by title/id; export transcript as document; keep numeric picker. | Check binary/large session handling and security. |
| 5. File browser + artifacts | Paged project file list, download, attach to next prompt, explicit `[SEND_FILE]`, `copy_text` buttons. | Requires extending Telegram types/client. Path confinement and size limits stay mandatory. |
| 6. Voice STT | Optional transcription, transcript echo, honest fallback. | Keep provider keys in env; do not log transcript by default. |
| 7. Deterministic reactions | Optional `👀`/`✅`/`❌` status reactions separate from model-tag reactions. | Verify exact allowed reaction set at implementation time; degrade silently. |
| 8. Reply/quote context | Add selected quote support and an untrusted-data wrapper with caps. | Update `TelegramMessage` type and tests. |
| 9. Quiet notifications | `disable_notification` for status/background updates where loudness is not needed. | Keep final answers and errors loud by default. |

### P2 — Conditional / larger features

| Item | Trigger / dependency | Decision |
|---|---|---|
| Interactive approval cards and Ask mode | `omp` exposes an interactive/control-channel protocol or live-session mode | High value; use Untether/ccgram card patterns; do not fake. |
| Message-level revert/fork | Verified safe `omp` session API or JSONL edit path | Useful but risky; surface only with explicit confirmation and backup. |
| Scheduled tasks / `/at` / `[SILENT]` | Clear scheduler design with persistence and cancellation semantics | Valuable for solo owner, but separate feature; avoid adding a half-persistent scheduler. |
| Mini App / HTML widget dashboard | Need for transcript search, multi-job matrix, or file management beyond chat | Defer; chat surface and queue come first. |
| Multi-engine support | Architectural change to bridge abstraction | Out of current scope; `opencode` and `untether` show how much UI complexity it adds. |

---

## 8. Anti-patterns to avoid

1. **Fake approval buttons.** If Telegram cannot answer `omp`'s running process, an Approve button is worse than no button. Keep honest pre-run modes.
2. **Falling back to public messages for personal content.** This is a privacy bug, not a graceful degradation.
3. **Adding every feature as a new slash command.** More commands increase discovery cost. Prefer one `/settings` hub and keep the menu small.
4. **Replacing the numbered picker with a wall of labeled buttons.** The current list-plus-numbers pattern is mobile-friendly; keep it.
5. **Fake progress percentages.** Use named stages, elapsed time, and facts. Unknown progress is not 37%.
6. **Over-editing or per-token edits.** Throttle; respect `retry_after`; keep one message identity per job.
7. **Using color or emoji as the only state indicator.** Text labels carry the state; styles and emoji support it.
8. **Appending errors to the answer body.** Terminal state belongs in a footer/status card with a clear next action.
9. **Sending duplicate callback confirmations as new messages.** Edit in place or toast; new message only for a real new event.
10. **Forcing heavy premium styling in every response.** Decoration should adapt to content and remain optional.

---

## 9. Verification notes and open questions

### Verification performed

- Inspected the current repository source at the paths cited above.
- Read the seed repository README and selected external repository READMEs/docs; spot-checked key implementation references:
  - `grinev/opencode-telegram-bot`: `src/bot/keyboards/main-reply-keyboard.ts`, `keyboard-manager.ts`, `menus/settings-menu.ts`, `menus/inline-menu.ts`, `render/dashboard.ts`, progress formatters, status command.
  - `littlebearapps/untether`: `docs/reference/transports/telegram.md`, `docs/how-to/inline-settings.md`, `interactive-approval.md`, `verbose-progress.md`, `steer-follow-ups.md`, `topics.md`.
  - `overwirehq/claude-code-telegram`: `src/bot/utils/draft_streamer.py`, `features/quick_actions.py`, `handlers/callback.py`, `utils/formatting.py`, `commands.py`.
  - `alexei-led/ccgram`: `docs/guides.md`, `docs/plans/completed/20260427-telegram-ux-overhaul.md`, `handlers/interactive/interactive_ui.py`, `handlers/commands/panel.py`.
  - `hlibsuslov/telegram-bot-ui`: `skills/telegram-bot-ui/SKILL.md`, `references/floor.md`, `inline-keyboards.md`, `selection-lists.md`, `dynamic-feedback-and-streaming.md`, `ephemeral-and-personal.md`, `agent-operated-bots.md`.
- No application code was changed. No bot/test suite was run for this report.

### Open questions before implementation

1. Which `omp` stream events carry context usage, todo lists, changed files, or blocked-tool reasons? Do not design dashboard fields until this is verified against a real run.
2. Does `omp` support any interactive/control mode that could answer approval/question requests? This determines whether P2 approval cards are buildable.
3. Should queued prompts survive a bot restart? Recommended default: no, drop with a visible notice; persist only if explicitly designed.
4. What should `/cancel` do to queued input? Recommended default: clear both active run and queue, and report the count. Confirm with the owner before changing semantics later.
5. Is the owner's personal chat always available for ephemeral fallback handoff? If not, keep only an alert, not a DM promise.
6. What is the minimum acceptable persistence for settings? Env-only defaults vs per-session preferences; avoid UI toggles that reset on restart without explanation.

---

## 10. Sources

Fetched 2026-12-25. Star counts are snapshots.

- [erkcet/awesome-telegram-bots](https://github.com/erkcet/awesome-telegram-bots) — seed list; README inspected.
- [littlebearapps/untether](https://github.com/littlebearapps/untether) — Telegram bridge for coding agents; features and docs inspected.
- [grinev/opencode-telegram-bot](https://github.com/grinev/opencode-telegram-bot) — OpenCode Telegram client; keyboard, dashboard, settings, pickers, and progress code inspected.
- [overwirehq/claude-code-telegram](https://github.com/overwirehq/claude-code-telegram) — Claude Code Telegram bot; draft streamer, verbosity, callbacks, formatting inspected.
- [alexei-led/ccgram](https://github.com/alexei-led/ccgram) — Telegram ↔ terminal bridge; UX guide, UX overhaul plan, topic panels, interactive UI inspected.
- [chenhg5/cc-connect](https://github.com/chenhg5/cc-connect) — multi-platform agent bridge; Telegram setup/feature docs inspected.
- [karfly/chatgpt_telegram_bot](https://github.com/karfly/chatgpt_telegram_bot) — ChatGPT/Claude Telegram bot; README inspected.
- [earlyaidopters/claudeclaw](https://github.com/earlyaidopters/claudeclaw) — personal Claude Code Telegram assistant; README inspected.
- [Mouseww/Bambao](https://github.com/Mouseww/Bambao) — personal AI agent; README inspected.
- [hlibsuslov/telegram-bot-ui](https://github.com/hlibsuslov/telegram-bot-ui) — Bot API 10.5 UI/UX skill; `SKILL.md` and selected references inspected.
- [serejaris/telegram-skills](https://github.com/serejaris/telegram-skills) — Bot API 10.5 skills; README/headings inspected.
- [Telegram Bot API](https://core.telegram.org/bots/api) — official API reference linked by the seed list and surveyed projects.
- Current repository:
  - `src/bot/handlers.ts`
  - `src/bot/commands-registry.ts`
  - `src/bot/bot.ts`
  - `src/bot/telegram-client.ts`
  - `src/services/streamer.ts`
  - `src/services/formatter.ts`
  - `src/services/agent-bridge.ts`
  - `src/services/attachments.ts`
  - `src/core/config.ts`
  - `src/core/types.ts`
  - `README.md`
