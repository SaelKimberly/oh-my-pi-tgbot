/**
 * Agent Bridge: Spawns and manages OMP subprocess instances with JSON streaming,
 * per-chat session directories, workspace management, stderr capture, and concurrency locking.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotConfig } from "../core/config";
import type {
  ChatSessionState,
  OmpModelInfo,
  OmpStreamEvent,
  ProgressMode,
  QueuedPrompt,
  TurnStatus,
} from "../core/types";
import type { TelegramStreamConsumer } from "./streamer";
import {
  archiveSessionDir,
  findLocalSession,
  listArchivedSessions,
  listLocalSessions,
  listProjectSessions,
  listProjects,
  makeSessionDirectoryKey,
  readLatestThinkingLevel,
  readSessionSummary,
  restoreArchivedSession,
  type ArchivedSession,
  type ProjectInfo,
  type SessionSummary,
} from "./session-library";

export function makeSessionKey(chatId: number, threadId?: number): string {
  return `${chatId}:${threadId ?? 0}`;
}

export const MAX_QUEUED_PROMPTS = 5;

function redactSensitive(text: string): string {
  return text
    .replace(/bot\d{6,12}:[A-Za-z0-9_-]{20,}/g, "bot[REDACTED]")
    .replace(/\b(?:sk|key)-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]")
    .replace(/((?:api[_-]?key|token|secret|authorization)\s*[:=]\s*)\S+/gi, "$1[REDACTED]");
}

const OMP_ENV_EXACT = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "NO_COLOR",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);

const OMP_ENV_PREFIXES = [
  "OMP_",
  "PI_",
  "XDG_",
  "ANTHROPIC_",
  "CLAUDE_",
  "OPENAI_",
  "AZURE_OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "GROQ_",
  "CEREBRAS_",
  "XAI_",
  "OPENROUTER_",
  "DEEPSEEK_",
  "KILO_",
  "MISTRAL_",
  "ZAI_",
  "UMANS_",
  "MINIMAX_",
  "OPENCODE_",
  "CURSOR_",
  "AI_GATEWAY_",
  "WAFER_",
  "YOLO_AUTO_",
  "COPILOT_",
  "AWS_",
  "EXA_",
  "BRAVE_",
  "PERPLEXITY_",
  "TAVILY_",
  "TINYFISH_",
  "FIRECRAWL_",
  "FOUNDRY_",
];

export class AgentBridge {
  private readonly sessions = new Map<string, ChatSessionState>();
  private readonly sessionInitializations = new Map<string, Promise<ChatSessionState>>();
  private readonly config: BotConfig;
  private modelCatalog: OmpModelInfo[] | undefined;

  constructor(config: BotConfig) {
    this.config = config;
  }

  private get archiveRoot(): string {
    return path.join(this.config.sessionRoot, ".archive");
  }

  private async fileExists(target: string): Promise<boolean> {
    try {
      return (await fs.stat(target)).isFile();
    } catch {
      return false;
    }
  }

  private async directoryExists(target: string): Promise<boolean> {
    try {
      return (await fs.stat(target)).isDirectory();
    } catch {
      return false;
    }
  }

  private getOmpEnvironment(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (OMP_ENV_EXACT.has(key) || OMP_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        env[key] = value;
      }
    }
    return env;
  }

  private getThinkingOptions(model: OmpModelInfo): string[] {
    if (!model.reasoning || !model.thinking) return ["off"];
    return [...new Set(["off", ...model.thinking, "auto"])];
  }

  /**
   * Resolves the OMP executable path reliably across environments.
   */
  private async resolveOmpExecutable(): Promise<string> {
    const home = os.homedir();
    const candidates = [
      this.config.ompExecutable,
      process.env.OMP_BIN,
      path.join(home, ".bun", "bin", "omp"),
      "/usr/local/bin/omp",
      "/usr/bin/omp",
      "omp",
    ].filter((p): p is string => Boolean(p));

    for (const candidate of candidates) {
      try {
        if (candidate.includes(path.sep)) {
          await fs.access(candidate);
          return candidate;
        }
        // Test binary lookup via which
        const testProc = Bun.spawn(["which", candidate], { stdout: "pipe", stderr: "pipe" });
        const text = (await new Response(testProc.stdout).text()).trim();
        if (text) return text;
      } catch {
        // Continue search
      }
    }

    return "omp";
  }

  private async runOmpCommand(args: string[], timeoutMs = 20_000): Promise<string> {
    const ompBin = await this.resolveOmpExecutable();
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), timeoutMs);
    try {
      const proc = Bun.spawn([ompBin, ...args], {
        env: this.getOmpEnvironment(),
        stdout: "pipe",
        stderr: "pipe",
        signal: abortController.signal,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) {
        console.error(`OMP command failed (${exitCode}): ${redactSensitive(stderr).slice(0, 2000)}`);
        throw new Error("OMP command failed. Check the server logs and OMP authentication.");
      }
      return stdout;
    } catch (err) {
      if (abortController.signal.aborted) {
        throw new Error("OMP command timed out.");
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async loadModelCatalog(): Promise<OmpModelInfo[]> {
    const raw = await this.runOmpCommand(["models", "--json"]);
    const parsed = JSON.parse(raw) as { models?: unknown[] };
    if (!Array.isArray(parsed.models)) {
      throw new Error("OMP returned an invalid model list.");
    }

    const models = parsed.models.filter((value): value is OmpModelInfo => {
      if (!value || typeof value !== "object") return false;
      const model = value as Partial<OmpModelInfo>;
      return (
        typeof model.provider === "string" &&
        typeof model.id === "string" &&
        typeof model.selector === "string" &&
        typeof model.name === "string" &&
        typeof model.reasoning === "boolean" &&
        (model.thinking === null ||
          (Array.isArray(model.thinking) && model.thinking.every((item) => typeof item === "string"))) &&
        Array.isArray(model.input)
      );
    });
    if (models.length === 0) {
      throw new Error("No models are available in the active OMP profile.");
    }

    this.modelCatalog = models;
    return models;
  }

  async initializeModelCatalog(): Promise<OmpModelInfo[]> {
    const models = await this.loadModelCatalog();
    if (
      this.config.defaultModel &&
      !models.some((model) => model.selector === this.config.defaultModel)
    ) {
      throw new Error(
        `Default model ${this.config.defaultModel} is not available in the active OMP profile.`,
      );
    }
    return models;
  }

  async listModels(): Promise<OmpModelInfo[]> {
    if (!this.modelCatalog) {
      throw new Error("OMP model catalog has not been loaded at startup.");
    }
    return this.modelCatalog;
  }

  async listTools(): Promise<Array<{ name: string; description: string }>> {
    const help = await this.runOmpCommand(["--help"]);
    const block = help.split("Built-in Tools (names accepted by --tools):")[1]?.split("Useful Commands:")[0] ?? "";
    return block
      .split("\n")
      .map((line) => line.trim().match(/^([a-z][a-z0-9_-]+)\s+-\s+(.+)$/i))
      .filter((match): match is RegExpMatchArray => Boolean(match))
      .map((match) => ({ name: match[1], description: match[2] }));
  }

  async getOrCreateSession(
    chatId: number,
    userId: number,
    username?: string,
    threadId?: number,
  ): Promise<ChatSessionState> {
    const sessionKey = makeSessionKey(chatId, threadId);
    let session = this.sessions.get(sessionKey);
    if (!session) {
      let initialization = this.sessionInitializations.get(sessionKey);
      if (!initialization) {
        initialization = (async () => {
          const directoryKey = makeSessionDirectoryKey(chatId, threadId);
          const sessionDir = path.join(this.config.sessionRoot, directoryKey);
          const workspaceDir = path.join(this.config.workspaceRoot, directoryKey);

          await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
          await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
          await Promise.all([fs.chmod(sessionDir, 0o700), fs.chmod(workspaceDir, 0o700)]);

          const created: ChatSessionState = {
            sessionKey,
            chatId,
            threadId,
            userId,
            username,
            model: this.config.defaultModel,
            approvalMode: this.config.defaultApprovalMode,
            thinkingLevel: this.config.defaultThinkingLevel,
            sessionDir,
            workspaceDir,
            createdAt: Date.now(),
            lastActiveAt: Date.now(),
            totalTokens: 0,
            totalCost: 0,
            isRunning: false,
            progressMode: "full",
            statusReactions: false,
            quietUpdates: false,
            queuedPrompts: [],
          };
          this.sessions.set(sessionKey, created);
          return created;
        })();
        this.sessionInitializations.set(sessionKey, initialization);
      }
      try {
        session = await initialization;
      } finally {
        if (this.sessionInitializations.get(sessionKey) === initialization) {
          this.sessionInitializations.delete(sessionKey);
        }
      }
    }
    session.lastActiveAt = Date.now();
    return session;
  }

  getSession(chatId: number, threadId?: number): ChatSessionState | undefined {
    return this.sessions.get(makeSessionKey(chatId, threadId));
  }

  async resetSession(chatId: number, threadId?: number): Promise<boolean> {
    const session = this.getSession(chatId, threadId);
    if (session) {
      if (session.isRunning) {
        return false;
      }
      // Archive the current conversation instead of deleting it so it can be
      // restored later with /resume.
      await archiveSessionDir(
        session.sessionDir,
        this.archiveRoot,
        makeSessionDirectoryKey(chatId, threadId),
      );
      await fs.mkdir(session.sessionDir, { recursive: true, mode: 0o700 });
      session.totalTokens = 0;
      session.totalCost = 0;
      session.lastResolvedThinkingLevel = undefined;
      session.lastThinkingConfigured = undefined;
      session.pendingForkPath = undefined;
      session.pendingForkCwd = undefined;
      session.projectCwd = undefined;
      session.queuedPrompts = [];
      return true;
    }
    return true;
  }

  async listLocalSessions(limit = 10): Promise<SessionSummary[]> {
    return listLocalSessions(this.config.ompSessionsRoot, limit);
  }

  async listProjects(): Promise<ProjectInfo[]> {
    return listProjects(this.config.ompSessionsRoot);
  }

  async listProjectSessions(cwd: string, limit = 100): Promise<SessionSummary[]> {
    return listProjectSessions(this.config.ompSessionsRoot, cwd, limit);
  }

  async findLocalSession(query: string): Promise<SessionSummary | undefined> {
    return findLocalSession(this.config.ompSessionsRoot, query);
  }

  async listArchivedSessions(chatId: number, threadId?: number): Promise<ArchivedSession[]> {
    return listArchivedSessions(this.archiveRoot, makeSessionDirectoryKey(chatId, threadId));
  }

  /**
   * Copy a local OMP session into this chat's session directory and make it the
   * active conversation. The current Telegram conversation is archived first.
   */
  async importLocalSession(
    chatId: number,
    userId: number,
    username: string | undefined,
    threadId: number | undefined,
    localPath: string,
  ): Promise<SessionSummary> {
    const session = await this.getOrCreateSession(chatId, userId, username, threadId);
    if (session.isRunning) {
      throw new Error("Another agent task is already running in this chat. Send /cancel to stop it.");
    }
    const source = await readSessionSummary(localPath);
    if (!source) {
      throw new Error("Не удалось прочитать локальную сессию OMP.");
    }
    // Use omp's native --fork on the next prompt: it reads the local session
    // and creates a fresh session in this chat's session dir, so the original
    // local session tree is never modified.
    const archivedDir = await archiveSessionDir(
      session.sessionDir,
      this.archiveRoot,
      makeSessionDirectoryKey(chatId, threadId),
    );
    let forkSource = localPath;
    const resolvedSessionDir = path.resolve(session.sessionDir);
    if (
      archivedDir &&
      path.resolve(localPath).startsWith(`${resolvedSessionDir}${path.sep}`)
    ) {
      const archivedCopy = path.join(archivedDir, path.basename(localPath));
      if (await this.fileExists(archivedCopy)) forkSource = archivedCopy;
    }
    session.pendingForkPath = forkSource;
    session.pendingForkCwd = source.cwd || undefined;
    session.projectCwd = source.cwd || undefined;
    session.totalTokens = 0;
    session.totalCost = 0;
    session.lastActiveAt = Date.now();
    session.lastResolvedThinkingLevel = undefined;
    session.lastThinkingConfigured = undefined;
    return source;
  }

  /**
   * Restore a previously archived Telegram conversation into this chat's
   * session directory and make it the active conversation.
   */
  async resumeArchivedSession(
    chatId: number,
    userId: number,
    username: string | undefined,
    threadId: number | undefined,
    archiveId: string,
  ): Promise<SessionSummary> {
    const session = await this.getOrCreateSession(chatId, userId, username, threadId);
    if (session.isRunning) {
      throw new Error("Another agent task is already running in this chat. Send /cancel to stop it.");
    }
    const directoryKey = makeSessionDirectoryKey(chatId, threadId);
    const archived = await listArchivedSessions(this.archiveRoot, directoryKey);
    if (!archived.some((entry) => entry.archiveId === archiveId)) {
      throw new Error("Прошлый диалог не найден.");
    }
    await archiveSessionDir(session.sessionDir, this.archiveRoot, directoryKey);
    const restored = await restoreArchivedSession(
      this.archiveRoot,
      directoryKey,
      archiveId,
      session.sessionDir,
    );
    if (!restored) {
      throw new Error("Не удалось восстановить прошлый диалог.");
    }
    session.totalTokens = 0;
    session.totalCost = 0;
    session.lastActiveAt = Date.now();
    session.lastResolvedThinkingLevel = undefined;
    session.lastThinkingConfigured = undefined;
    session.pendingForkPath = undefined;
    session.pendingForkCwd = undefined;
    session.projectCwd = restored.cwd || undefined;
    return restored;
  }

  cancelTask(chatId: number, threadId?: number): boolean {
    return this.cancelActiveAndQueue(chatId, threadId).active;
  }

  /** Abort the active run and clear pending prompts for this session. */
  cancelActiveAndQueue(
    chatId: number,
    threadId?: number,
  ): { active: boolean; cleared: number } {
    const session = this.getSession(chatId, threadId);
    let active = false;
    if (session?.isRunning && session.currentProcessAbortController) {
      session.currentProcessAbortController.abort();
      active = true;
    }
    const cleared = session?.queuedPrompts.length ?? 0;
    if (session) session.queuedPrompts = [];
    return { active, cleared };
  }

  /** Atomically reserve an idle session before starting a prompt. */
  reservePrompt(chatId: number, threadId?: number): boolean {
    const session = this.getSession(chatId, threadId);
    if (!session || session.isRunning) return false;
    session.isRunning = true;
    return true;
  }

  /** Start now if idle, otherwise enqueue, in one synchronous decision. */
  submitPrompt(
    chatId: number,
    threadId: number | undefined,
    input: Omit<QueuedPrompt, "id" | "createdAt">,
  ):
    | { status: "started" }
    | { status: "queued"; id: string; position: number; total: number }
    | { status: "full"; max: number }
    | { status: "invalid" } {
    if (this.reservePrompt(chatId, threadId)) return { status: "started" };
    return this.enqueuePrompt(chatId, threadId, input);
  }

  releasePromptReservation(chatId: number, threadId?: number): void {
    const session = this.getSession(chatId, threadId);
    if (session && !session.currentProcessAbortController) {
      session.isRunning = false;
    }
  }

  enqueuePrompt(
    chatId: number,
    threadId: number | undefined,
    input: Omit<QueuedPrompt, "id" | "createdAt">,
  ):
    | { status: "queued"; id: string; position: number; total: number }
    | { status: "full"; max: number }
    | { status: "invalid" } {
    const session = this.getSession(chatId, threadId);
    if (!session) return { status: "invalid" };
    if (session.queuedPrompts.length >= MAX_QUEUED_PROMPTS) {
      return { status: "full", max: MAX_QUEUED_PROMPTS };
    }
    const entry: QueuedPrompt = {
      ...input,
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    };
    session.queuedPrompts.push(entry);
    return {
      status: "queued",
      id: entry.id,
      position: session.queuedPrompts.length,
      total: session.queuedPrompts.length,
    };
  }

  dequeuePrompt(chatId: number, threadId?: number): QueuedPrompt | undefined {
    const session = this.getSession(chatId, threadId);
    if (!session || session.isRunning || session.queuedPrompts.length === 0) return undefined;
    const next = session.queuedPrompts.shift();
    if (!next) return undefined;
    session.isRunning = true;
    return next;
  }

  withdrawQueuedPrompt(
    chatId: number,
    threadId: number | undefined,
    id: string,
  ): { removed: boolean; remaining: number } {
    const session = this.getSession(chatId, threadId);
    if (!session) return { removed: false, remaining: 0 };
    const before = session.queuedPrompts.length;
    session.queuedPrompts = session.queuedPrompts.filter((entry) => entry.id !== id);
    return { removed: session.queuedPrompts.length !== before, remaining: session.queuedPrompts.length };
  }

  setProgressMode(chatId: number, mode: ProgressMode, threadId?: number): void {
    const session = this.getSession(chatId, threadId);
    if (session) session.progressMode = mode;
  }

  setStatusReactions(chatId: number, enabled: boolean, threadId?: number): void {
    const session = this.getSession(chatId, threadId);
    if (session) session.statusReactions = enabled;
  }

  setQuietUpdates(chatId: number, enabled: boolean, threadId?: number): void {
    const session = this.getSession(chatId, threadId);
    if (session) session.quietUpdates = enabled;
  }

  setModel(chatId: number, model: string, threadId?: number): void {
    const session = this.getSession(chatId, threadId);
    if (session) {
      session.model = model;
    }
  }

  setApprovalMode(
    chatId: number,
    mode: "yolo" | "write" | "always-ask",
    threadId?: number,
  ): void {
    const session = this.getSession(chatId, threadId);
    if (session) {
      session.approvalMode = mode;
    }
  }

  setThinkingLevel(chatId: number, level: string, threadId?: number): void {
    const session = this.getSession(chatId, threadId);
    if (session) {
      session.thinkingLevel = level;
    }
  }

  async executePrompt(
    chatId: number,
    userId: number,
    username: string | undefined,
    prompt: string,
    streamer: TelegramStreamConsumer,
    threadId?: number,
    options?: { reserved?: boolean },
  ): Promise<void> {
    if (prompt.length > this.config.maxInputChars) {
      throw new Error(`Message exceeds the ${this.config.maxInputChars}-character limit.`);
    }
    if (!this.modelCatalog) {
      throw new Error("OMP model catalog has not been loaded at startup.");
    }
    const session = await this.getOrCreateSession(chatId, userId, username, threadId);

    if (session.isRunning && !options?.reserved) {
      throw new Error("Another agent task is already running in this chat. Send /cancel to stop it.");
    }

    if (!options?.reserved) session.isRunning = true;
    const abortController = new AbortController();
    session.currentProcessAbortController = abortController;
    const turnStartedAt = Date.now();
    const tokensBefore = session.totalTokens;
    const costBefore = session.totalCost;

    if (session.model) {
      const model = this.modelCatalog.find((item) => item.selector === session.model);
      if (!model) {
        session.isRunning = false;
        session.currentProcessAbortController = undefined;
        throw new Error("The configured model is not available in the active OMP profile. Use /models.");
      }
      const supported = this.getThinkingOptions(model);
      if (!supported.includes(session.thinkingLevel)) {
        session.thinkingLevel = model.reasoning ? "auto" : "off";
      }
    }

    let ompBin: string;
    try {
      ompBin = await this.resolveOmpExecutable();
    } catch (err) {
      if (session.currentProcessAbortController === abortController) {
        session.isRunning = false;
        session.currentProcessAbortController = undefined;
      }
      throw err;
    }

    // A pending fork from /import: run omp with --fork <local session> once so
    // it creates a fresh session in this chat's session dir while only reading
    // the original local session. Prefer the session's recorded project dir as cwd.
    let forkPath = session.pendingForkPath;
    const forkCwd = session.pendingForkCwd;
    session.pendingForkPath = undefined;
    session.pendingForkCwd = undefined;
    if (forkPath && !(await this.fileExists(forkPath))) {
      forkPath = undefined;
    }
    let effectiveCwd = session.workspaceDir;
    if (forkPath && forkCwd && (await this.directoryExists(forkCwd))) {
      effectiveCwd = forkCwd;
    } else if (!forkPath && session.projectCwd && (await this.directoryExists(session.projectCwd))) {
      effectiveCwd = session.projectCwd;
    }

    const args = [
      "--mode",
      "json",
      "-p",
      "--session-dir",
      session.sessionDir,
      "--cwd",
      effectiveCwd,
      "--approval-mode",
      session.approvalMode,
      "--thinking",
      session.thinkingLevel,
    ];

    if (session.model) {
      args.push("--model", session.model);
    }
    if (this.config.smolModel) {
      args.push("--smol", this.config.smolModel);
    }
    if (this.config.slowModel) {
      args.push("--slow", this.config.slowModel);
    }
    if (this.config.systemPrompt) {
      args.push("--append-system-prompt", this.config.systemPrompt);
    }

    if (forkPath) {
      args.push("--fork", forkPath);
    } else {
      args.push("--continue");
    }

    let hasStreamedText = false;
    let stderrOutput = "";
    let nonJsonStdout = "";
    let terminalStatus: TurnStatus = "done";
    let terminalMessage: string | undefined;

    try {
      await streamer.start();
      const home = os.homedir();
      const customPath = [
        path.join(home, ".bun", "bin"),
        path.join(home, ".local", "bin"),
        "/usr/local/bin",
        "/usr/bin",
        process.env.PATH || "",
      ].join(":");

      const proc = Bun.spawn([ompBin, ...args], {
        cwd: effectiveCwd,
        env: {
          ...this.getOmpEnvironment(),
          PATH: customPath,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        signal: abortController.signal,
      });
      proc.stdin.write(prompt);
      proc.stdin.end();

      const stdoutDecoder = new TextDecoder();
      const stderrDecoder = new TextDecoder();

      // Read stderr in background
      const stderrPromise = (async () => {
        try {
          const stderrReader = proc.stderr.getReader();
          while (true) {
            const { done, value } = await stderrReader.read();
            if (done) break;
            stderrOutput = (stderrOutput + stderrDecoder.decode(value, { stream: true })).slice(-64_000);
          }
          stderrOutput += stderrDecoder.decode();
        } catch {
          // Ignored
        }
      })();

      // Read stdout JSON stream
      const stdoutReader = proc.stdout.getReader();
      let buffer = "";

      while (true) {
        const { done, value } = await stdoutReader.read();
        if (done) break;

        buffer += stdoutDecoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          if (trimmed.startsWith("{")) {
            try {
              const event = JSON.parse(trimmed) as OmpStreamEvent;
              if (this.handleStreamEvent(event, streamer, session)) {
                hasStreamedText = true;
              }
            } catch {
              nonJsonStdout = (nonJsonStdout + `${trimmed}\n`).slice(-64_000);
            }
          } else {
            nonJsonStdout = (nonJsonStdout + `${trimmed}\n`).slice(-64_000);
          }
        }
      }
      buffer += stdoutDecoder.decode();

      if (buffer.trim()) {
        const trimmed = buffer.trim();
        if (trimmed.startsWith("{")) {
          try {
            const event = JSON.parse(trimmed) as OmpStreamEvent;
            if (this.handleStreamEvent(event, streamer, session)) {
              hasStreamedText = true;
            }
          } catch {
            nonJsonStdout = (nonJsonStdout + `${trimmed}\n`).slice(-64_000);
          }
        } else {
          nonJsonStdout = (nonJsonStdout + `${trimmed}\n`).slice(-64_000);
        }
      }

      await Promise.all([proc.exited, stderrPromise]);

      const exitCode = proc.exitCode;
      if (abortController.signal.aborted) {
        terminalStatus = "stopped";
        terminalMessage = "Задача прервана пользователем.";
      } else if (exitCode !== 0 || !hasStreamedText) {
        const fullError = (stderrOutput + "\n" + nonJsonStdout).trim();
        terminalStatus = "error";
        if (fullError) {
          console.error(`[OMP Process Exit ${exitCode}]:`, redactSensitive(fullError).slice(0, 4000));
          terminalMessage = fullError.includes("403") || fullError.includes("Cloud Code Assist")
            ? "Провайдер вернул 403. Смените модель через /model или проверьте API-ключ в .env."
            : "Проверьте авторизацию OMP или укажите API-ключ в .env.";
        } else {
          terminalMessage = hasStreamedText
            ? "Процесс агента завершился с ошибкой. Проверьте журнал сервера."
            : "Агент завершил работу без ответа. Попробуйте сменить модель через /model.";
        }
      }
    } catch (err: unknown) {
      if (abortController.signal.aborted) {
        terminalStatus = "stopped";
        terminalMessage = "Задача прервана пользователем.";
      } else {
        console.error("OMP execution error:", err instanceof Error ? err.message : String(err));
        terminalStatus = "error";
        terminalMessage = "Системная ошибка агента. Подробности записаны в журнал сервера.";
      }
    } finally {
      try {
        if (!session.lastResolvedThinkingLevel) {
          const fallback = await readLatestThinkingLevel(session.sessionDir);
          if (fallback) {
            session.lastResolvedThinkingLevel = fallback.level;
            session.lastThinkingConfigured = fallback.configured;
          }
        }
        if (typeof streamer.setFooterMeta === "function") {
          streamer.setFooterMeta({
            durationMs: Date.now() - turnStartedAt,
            tokens: Math.max(0, session.totalTokens - tokensBefore),
            cost: Math.max(0, session.totalCost - costBefore),
            model: session.model || this.config.defaultModel || undefined,
            thinking: session.lastResolvedThinkingLevel,
            thinkingAuto: session.lastThinkingConfigured === "auto",
            status: terminalStatus,
            statusMessage: terminalMessage,
          });
        }
        await streamer.finalize();
      } finally {
        if (session.currentProcessAbortController === abortController) {
          session.isRunning = false;
          session.currentProcessAbortController = undefined;
        }
      }
    }
  }

  private handleStreamEvent(
    event: OmpStreamEvent,
    streamer: TelegramStreamConsumer,
    session: ChatSessionState,
  ): boolean {
    let producedText = false;
    switch (event.type) {
      case "turn_start":
        streamer.onTurnStart();
        break;

      case "thinking_level_changed": {
        const level = typeof event.thinkingLevel === "string" ? event.thinkingLevel : undefined;
        if (level) {
          session.lastResolvedThinkingLevel = level;
          session.lastThinkingConfigured =
            typeof event.configured === "string" ? event.configured : undefined;
        }
        break;
      }

      case "tool_execution_start":
        streamer.onToolStart(
          String(event.toolName),
          (event.args as Record<string, unknown>) || {},
          event.intent ? String(event.intent) : undefined,
        );
        break;

      case "tool_execution_end":
        streamer.onToolEnd(
          String(event.toolName),
          event.result,
          Boolean(event.isError),
        );
        break;

      case "message_update": {
        const update = event.assistantMessageEvent as
          | { type: string; delta?: string; content?: string }
          | undefined;
        if (update && update.type === "thinking_start") {
          if (typeof streamer.onThinkingStart === "function") streamer.onThinkingStart();
          else streamer.recordBlock?.("🧠");
        }
        if (update && update.type === "thinking_delta" && update.delta) {
          streamer.onThinkingDelta?.(update.delta);
        }
        if (update && update.type === "thinking_end") {
          streamer.onThinkingEnd?.();
        }
        if (update && update.type === "text_delta" && update.delta) {
          streamer.onTextDelta(update.delta);
          producedText = true;
        }
        break;
      }

      case "message_end": {
        const message = event.message as
          | {
              role?: string;
              customType?: string;
              details?: { notes?: unknown };
            }
          | undefined;
        if (message?.role === "custom" && message.customType === "advisor") {
          const rawNotes = Array.isArray(message.details?.notes) ? message.details.notes : [];
          const notes = rawNotes
            .map((entry) => entry as { note?: unknown; severity?: unknown; advisor?: unknown })
            .filter((entry) => typeof entry?.note === "string" && entry.note.trim().length > 0)
            .map((entry) => ({
              note: entry.note as string,
              severity:
                entry.severity === "nit"
                  ? ("nit" as const)
                  : entry.severity === "concern"
                    ? ("concern" as const)
                    : entry.severity === "blocker"
                      ? ("blocker" as const)
                      : undefined,
              advisor: typeof entry.advisor === "string" ? entry.advisor : undefined,
            }));
          if (notes.length > 0) streamer.onAdvisorNotes?.(notes);
        }
        break;
      }

      case "turn_end": {
        const msg = event.message as
          | { usage?: { totalTokens?: number; cost?: { total?: number } } }
          | undefined;
        if (msg?.usage?.totalTokens) {
          session.totalTokens += msg.usage.totalTokens;
        }
        if (msg?.usage?.cost?.total) {
          session.totalCost += msg.usage.cost.total;
        }
        break;
      }

      default:
        break;
    }
    return producedText;
  }
}
