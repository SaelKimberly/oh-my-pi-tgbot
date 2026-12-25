/**
 * Session Library: discovery, archiving, import and recap helpers for OMP
 * session JSONL files.
 *
 * Local OMP sessions live under `~/.omp/agent/sessions/<encoded-cwd>/<ts>_<id>.jsonl`.
 * Telegram conversations live under `~/.omp/telegram-sessions/<chatId>[_topic_<threadId>]/`.
 * Previous Telegram conversations are archived under
 * `~/.omp/telegram-sessions/.archive/<chatId>[_topic_<threadId>]/<archiveId>/`.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { escapeHtml, tgTime } from "./formatter";

const MAX_SESSION_BYTES = 8 * 1024 * 1024;

export interface SessionSummary {
  path: string;
  id: string;
  title?: string;
  cwd: string;
  created?: string;
  modified: Date;
  messageCount: number;
  firstUserMessage?: string;
  lastUserMessage?: string;
  lastAssistantMessage?: string;
}

export interface ArchivedSession {
  archiveId: string;
  summary: SessionSummary;
}

export function makeSessionDirectoryKey(chatId: number, threadId?: number): string {
  return threadId ? `${chatId}_topic_${threadId}` : String(chatId);
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: unknown; text?: unknown };
    if (typed.type === "text" && typeof typed.text === "string") {
      parts.push(typed.text);
    }
  }
  return parts.join("\n");
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a session JSONL file into a compact summary. Reads at most
 * MAX_SESSION_BYTES from the start of the file.
 */
export async function readSessionSummary(filePath: string): Promise<SessionSummary | undefined> {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;

  let raw: string;
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const length = Math.min(stat.size, MAX_SESSION_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, 0);
      raw = buffer.toString("utf-8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }

  let id = "";
  let title: string | undefined;
  let cwd = "";
  let created: string | undefined;
  let messageCount = 0;
  let firstUserMessage: string | undefined;
  let lastUserMessage: string | undefined;
  let lastAssistantMessage: string | undefined;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = entry.type;
    if ((type === "title" || type === "title_change") && typeof entry.title === "string") {
      const value = entry.title.trim();
      if (value) title = value;
      continue;
    }
    if (type === "session") {
      if (typeof entry.id === "string") id = entry.id;
      if (typeof entry.cwd === "string") cwd = entry.cwd;
      if (typeof entry.timestamp === "string") created = entry.timestamp;
      if (!title && typeof entry.title === "string" && entry.title.trim()) {
        title = entry.title.trim();
      }
      continue;
    }
    if (type === "message") {
      const message = entry.message as { role?: unknown; content?: unknown } | undefined;
      if (!message) continue;
      if (message.role !== "user" && message.role !== "assistant") continue;
      messageCount++;
      const text = normalizeWhitespace(extractText(message.content));
      if (!text) continue;
      if (message.role === "user") {
        if (!firstUserMessage) firstUserMessage = text;
        lastUserMessage = text;
      } else {
        lastAssistantMessage = text;
      }
    }
  }

  if (!id) {
    const base = path.basename(filePath, ".jsonl");
    const separator = base.lastIndexOf("_");
    id = separator >= 0 ? base.slice(separator + 1) : base;
  }

  return {
    path: filePath,
    id,
    title,
    cwd,
    created,
    modified: stat.mtime,
    messageCount,
    firstUserMessage,
    lastUserMessage,
    lastAssistantMessage,
  };
}

/**
 * List recent local OMP sessions across all project directories, newest first.
 */
export async function listLocalSessions(localSessionsRoot: string, limit = 10): Promise<SessionSummary[]> {
  let projectDirs: string[];
  try {
    const entries = await fs.readdir(localSessionsRoot, { withFileTypes: true });
    projectDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(localSessionsRoot, entry.name));
  } catch {
    return [];
  }

  const files: Array<{ path: string; mtimeMs: number }> = [];
  for (const dir of projectDirs) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const full = path.join(dir, name);
      try {
        const stat = await fs.stat(full);
        if (stat.isFile()) files.push({ path: full, mtimeMs: stat.mtimeMs });
      } catch {
        // Ignore unreadable entries.
      }
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: SessionSummary[] = [];
  for (const file of files.slice(0, limit)) {
    const summary = await readSessionSummary(file.path);
    if (summary) results.push(summary);
  }
  return results;
}

/** Encode a project cwd the same way omp names its per-project session dirs. */
export function encodeSessionDirName(cwd: string): string {
  const resolved = path.resolve(cwd);
  const home = os.homedir();
  const relHome = path.relative(home, resolved);
  if (relHome === "" || (!relHome.startsWith("..") && !path.isAbsolute(relHome))) {
    const encoded = relHome.replace(/[/\\:]/g, "-");
    return encoded ? `-${encoded}` : "-";
  }
  const tmpRoot = os.tmpdir();
  const relTmp = path.relative(tmpRoot, resolved);
  if (relTmp === "" || (!relTmp.startsWith("..") && !path.isAbsolute(relTmp))) {
    return relTmp === "" ? "-tmp" : `-tmp-${relTmp.replace(/[/\\:]/g, "-")}`;
  }
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * List local omp sessions that belong to one project folder (all sessions in
 * that project's omp session directory, newest first).
 */
export async function listProjectSessions(
  ompSessionsRoot: string,
  cwd: string,
  limit = 100,
): Promise<SessionSummary[]> {
  const dir = path.join(ompSessionsRoot, encodeSessionDirName(cwd));
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }

  const stats = await Promise.all(
    names
      .filter((name) => name.endsWith(".jsonl"))
      .map(async (name) => {
        const full = path.join(dir, name);
        const stat = await fs.stat(full).catch(() => undefined);
        return stat?.isFile() ? { path: full, mtimeMs: stat.mtimeMs } : undefined;
      }),
  );
  const candidates = stats
    .filter((entry): entry is { path: string; mtimeMs: number } => Boolean(entry))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit);

  const summaries = await Promise.all(candidates.map((entry) => readSessionSummary(entry.path)));
  return summaries.filter((summary): summary is SessionSummary => Boolean(summary));
}

/** Read the cwd recorded in the newest omp session file inside a session dir. */
export async function readLatestSessionCwd(sessionDir: string): Promise<string | undefined> {
  let names: string[];
  try {
    names = await fs.readdir(sessionDir);
  } catch {
    return undefined;
  }
  let newest: { path: string; mtimeMs: number } | undefined;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(sessionDir, name);
    const stat = await fs.stat(full).catch(() => undefined);
    if (!stat?.isFile()) continue;
    if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: stat.mtimeMs };
  }
  if (!newest) return undefined;
  const summary = await readSessionSummary(newest.path);
  return summary?.cwd || undefined;
}

export interface ProjectInfo {
  cwd: string;
  name: string;
  lastUsed: Date;
  sessionCount: number;
}

/**
 * List existing project folders where omp was used locally (derived from the
 * recorded `cwd` of sessions under `~/.omp/agent/sessions/<project>/`), most
 * recently used first.
 */
export async function listProjects(ompSessionsRoot: string): Promise<ProjectInfo[]> {
  let projectDirs: string[];
  try {
    const entries = await fs.readdir(ompSessionsRoot, { withFileTypes: true });
    projectDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(ompSessionsRoot, entry.name));
  } catch {
    return [];
  }

  const projects: ProjectInfo[] = [];
  for (const dir of projectDirs) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    const sessionFiles = names.filter((name) => name.endsWith(".jsonl"));
    if (sessionFiles.length === 0) continue;

    let newest: { path: string; mtimeMs: number } | undefined;
    for (const name of sessionFiles) {
      const full = path.join(dir, name);
      const stat = await fs.stat(full).catch(() => undefined);
      if (!stat?.isFile()) continue;
      if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs: stat.mtimeMs };
    }
    if (!newest) continue;

    const summary = await readSessionSummary(newest.path);
    const cwd = summary?.cwd?.trim();
    if (!cwd) continue;
    const stat = await fs.stat(cwd).catch(() => undefined);
    if (!stat?.isDirectory()) continue;

    projects.push({
      cwd,
      name: path.basename(cwd) || cwd,
      lastUsed: new Date(newest.mtimeMs),
      sessionCount: sessionFiles.length,
    });
  }

  projects.sort((a, b) => b.lastUsed.getTime() - a.lastUsed.getTime());
  return projects;
}

/** Root folder for detached (temporary) sessions. */
export function resolveTempRoot(): string {
  if (process.platform === "win32") {
    return process.env.TEMP || process.env.TMP || os.tmpdir();
  }
  return "/tmp";
}

/** Create a unique temporary workspace directory for a detached session. */
export async function createDetachedWorkspace(): Promise<string> {
  const root = resolveTempRoot();
  const dir = path.join(
    root,
    `omp-tg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Find a local session by absolute path, session id prefix, or filename prefix.
 */
export async function findLocalSession(
  localSessionsRoot: string,
  query: string,
): Promise<SessionSummary | undefined> {
  const trimmed = query.trim();
  if (!trimmed) return undefined;

  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.endsWith(".jsonl")) {
    const direct = await readSessionSummary(trimmed);
    if (direct) return direct;
  }

  const candidates = await listLocalSessions(localSessionsRoot, 500);
  const lower = trimmed.toLowerCase();
  return candidates.find(
    (session) =>
      session.id.toLowerCase().startsWith(lower) ||
      path.basename(session.path).toLowerCase().startsWith(lower),
  );
}

/**
 * Read the most recent `thinking_level_change` entry from the newest session
 * file in `sessionDir`. Used as a fallback when omp does not emit a
 * `thinking_level_changed` stream event (e.g. a fixed level on a resumed
 * session).
 */
export async function readLatestThinkingLevel(
  sessionDir: string,
): Promise<{ level: string; configured?: string } | undefined> {
  let files: Array<{ name: string; mtimeMs: number }> = [];
  try {
    const entries = await fs.readdir(sessionDir);
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      const stat = await fs.stat(path.join(sessionDir, name)).catch(() => undefined);
      if (stat?.isFile()) files.push({ name, mtimeMs: stat.mtimeMs });
    }
  } catch {
    return undefined;
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  files = files.slice(0, 1);
  const target = files[0];
  if (!target) return undefined;

  let handle;
  try {
    handle = await fs.open(path.join(sessionDir, target.name), "r");
  } catch {
    return undefined;
  }

  try {
    const chunkSize = 256 * 1024;
    const buffer = Buffer.alloc(chunkSize);
    const decoder = new TextDecoder();
    let position = 0;
    let carry = "";
    let latest: { level: string; configured?: string } | undefined;

    const consume = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const entry = JSON.parse(trimmed) as Record<string, unknown>;
        if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
          latest = {
            level: entry.thinkingLevel,
            configured: typeof entry.configured === "string" ? entry.configured : undefined,
          };
        }
      } catch {
        // Ignore malformed/partial lines.
      }
    };

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, chunkSize, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const text = carry + decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      const lines = text.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) consume(line);
    }
    carry += decoder.decode();
    if (carry) consume(carry);
    return latest;
  } finally {
    await handle.close();
  }
}

/**
 * Move all session files (and their sidecar directories) from the chat's
 * session directory into a timestamped archive entry.
 */
export async function archiveSessionDir(
  sessionDir: string,
  archiveRoot: string,
  directoryKey: string,
): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await fs.readdir(sessionDir);
  } catch {
    return undefined;
  }

  const sessionFiles = entries.filter((name) => name.endsWith(".jsonl"));
  if (sessionFiles.length === 0) return undefined;

  const targetRoot = path.join(archiveRoot, directoryKey);
  await fs.mkdir(targetRoot, { recursive: true, mode: 0o700 });

  const baseId = path.basename(sessionFiles[0], ".jsonl");
  let archiveId = baseId;
  let suffix = 2;
  while (await pathExists(path.join(targetRoot, archiveId))) {
    archiveId = `${baseId}-${suffix++}`;
  }

  const targetDir = path.join(targetRoot, archiveId);
  await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });

  const sidecarNames = new Set(sessionFiles.map((file) => path.basename(file, ".jsonl")));
  for (const name of entries) {
    const isSessionFile = name.endsWith(".jsonl");
    const isSidecar = sidecarNames.has(name);
    if (!isSessionFile && !isSidecar) continue;
    await fs.rename(path.join(sessionDir, name), path.join(targetDir, name));
  }

  return targetDir;
}

/**
 * List archived Telegram conversations for a chat/topic, newest first.
 */
export async function listArchivedSessions(
  archiveRoot: string,
  directoryKey: string,
): Promise<ArchivedSession[]> {
  const targetRoot = path.join(archiveRoot, directoryKey);
  let archiveIds: string[];
  try {
    const entries = await fs.readdir(targetRoot, { withFileTypes: true });
    archiveIds = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }

  const results: ArchivedSession[] = [];
  for (const archiveId of archiveIds) {
    const dir = path.join(targetRoot, archiveId);
    let files: string[];
    try {
      files = (await fs.readdir(dir)).filter((name) => name.endsWith(".jsonl"));
    } catch {
      continue;
    }
    if (files.length === 0) continue;
    const summary = await readSessionSummary(path.join(dir, files[0]));
    if (summary) results.push({ archiveId, summary });
  }

  results.sort((a, b) => b.summary.modified.getTime() - a.summary.modified.getTime());
  return results;
}

/**
 * Restore an archived Telegram conversation back into the chat's session
 * directory and mark it as the most recent session.
 */
export async function restoreArchivedSession(
  archiveRoot: string,
  directoryKey: string,
  archiveId: string,
  sessionDir: string,
): Promise<SessionSummary | undefined> {
  if (!archiveId || archiveId.includes("/") || archiveId.includes("\\") || archiveId.includes("..")) {
    return undefined;
  }

  const sourceDir = path.join(archiveRoot, directoryKey, archiveId);
  let entries: string[];
  try {
    entries = await fs.readdir(sourceDir);
  } catch {
    return undefined;
  }

  const sessionFiles = entries.filter((name) => name.endsWith(".jsonl"));
  if (sessionFiles.length === 0) return undefined;

  await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const sidecarNames = new Set(sessionFiles.map((file) => path.basename(file, ".jsonl")));
  for (const name of entries) {
    const isSessionFile = name.endsWith(".jsonl");
    const isSidecar = sidecarNames.has(name);
    if (!isSessionFile && !isSidecar) continue;
    const destination = path.join(sessionDir, name);
    await fs.rm(destination, { recursive: true, force: true });
    await fs.rename(path.join(sourceDir, name), destination);
  }

  const now = new Date();
  for (const file of sessionFiles) {
    await fs.utimes(path.join(sessionDir, file), now, now);
  }

  try {
    await fs.rmdir(sourceDir);
  } catch {
    // Archive directory not empty (unexpected extra files); leave it in place.
  }

  return readSessionSummary(path.join(sessionDir, sessionFiles[0]));
}

/**
 * Build a compact HTML recap of a session for Telegram.
 */
export function buildSessionRecap(summary: SessionSummary, heading: string): string {
  const lines: string[] = [];
  lines.push(`<b>${escapeHtml(heading)}</b>`);
  lines.push("");

  const body: string[] = [];
  if (summary.title) {
    body.push(`• <b>Заголовок:</b> ${escapeHtml(truncate(summary.title, 120))}`);
  }
  if (summary.cwd) {
    body.push(`• <b>Проект:</b> <code>${escapeHtml(summary.cwd)}</code>`);
  }
  body.push(`• <b>Сообщений:</b> <code>${summary.messageCount}</code>`);
  body.push(
    `• <b>Обновлено:</b> ${tgTime(Math.floor(summary.modified.getTime() / 1000), "wDT", summary.modified.toISOString().slice(0, 16).replace("T", " "))}`,
  );
  if (summary.firstUserMessage) {
    body.push(`• <b>Первый запрос:</b> ${escapeHtml(truncate(summary.firstUserMessage, 180))}`);
  }
  if (summary.lastAssistantMessage) {
    body.push(`• <b>Последний ответ:</b> ${escapeHtml(truncate(summary.lastAssistantMessage, 260))}`);
  } else if (summary.lastUserMessage) {
    body.push(`• <b>Последний запрос:</b> ${escapeHtml(truncate(summary.lastUserMessage, 260))}`);
  }

  lines.push(`<blockquote expandable>${body.join("\n")}</blockquote>`);
  lines.push("");
  lines.push(
    '<tg-emoji emoji-id="6136155901041578903">✨</tg-emoji> <i>Отправьте следующее сообщение, чтобы продолжить этот диалог.</i>',
  );
  return lines.join("\n");
}
