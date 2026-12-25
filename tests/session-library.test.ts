import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig } from "../src/core/config";
import { AgentBridge } from "../src/services/agent-bridge";
import {
  archiveSessionDir,
  buildSessionRecap,
  createDetachedWorkspace,
  encodeSessionDirName,
  findLocalSession,
  listArchivedSessions,
  listLocalSessions,
  listProjectSessions,
  listProjects,
  readLatestSessionCwd,
  makeSessionDirectoryKey,
  readLatestThinkingLevel,
  readSessionSummary,
  restoreArchivedSession,
} from "../src/services/session-library";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function makeTempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-sessions-"));
  temporaryRoots.push(root);
  return root;
}

function sessionJsonl(options: {
  id: string;
  title?: string;
  cwd: string;
  timestamp?: string;
  messages: Array<{ role: "user" | "assistant"; text: string }>;
}): string {
  const lines: string[] = [];
  if (options.title) {
    lines.push(JSON.stringify({ type: "title", v: 1, title: options.title, source: "auto" }));
  }
  lines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: options.id,
      timestamp: options.timestamp ?? "2026-12-24T09:38:21.938Z",
      cwd: options.cwd,
    }),
  );
  for (const message of options.messages) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m-${Math.random().toString(16).slice(2)}`,
        message: {
          role: message.role,
          content: [{ type: "text", text: message.text }],
        },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

async function writeLocalSession(
  root: string,
  projectDir: string,
  fileName: string,
  content: string,
): Promise<string> {
  const dir = path.join(root, projectDir);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName);
  await fs.writeFile(file, content, "utf-8");
  return file;
}

describe("Session library", () => {
  test("parses a session JSONL into a summary", async () => {
    const root = await makeTempRoot();
    const file = await writeLocalSession(
      root,
      "-oss-demo",
      "2026-12-24T09-38-21-938Z_01a2a76a-7672-74d2-8fed-be0c1ff3fb8a.jsonl",
      sessionJsonl({
        id: "01a2a76a-7672-74d2-8fed-be0c1ff3fb8a",
        title: "Fix the bug",
        cwd: "/home/user/oss/demo",
        messages: [
          { role: "user", text: "Please fix the bug" },
          { role: "assistant", text: "Working on it" },
          { role: "user", text: "Also add tests" },
          { role: "assistant", text: "Done, tests added" },
        ],
      }),
    );

    const summary = await readSessionSummary(file);
    expect(summary).toBeDefined();
    expect(summary?.id).toBe("01a2a76a-7672-74d2-8fed-be0c1ff3fb8a");
    expect(summary?.title).toBe("Fix the bug");
    expect(summary?.cwd).toBe("/home/user/oss/demo");
    expect(summary?.messageCount).toBe(4);
    expect(summary?.firstUserMessage).toBe("Please fix the bug");
    expect(summary?.lastUserMessage).toBe("Also add tests");
    expect(summary?.lastAssistantMessage).toBe("Done, tests added");
  });

  test("uses the session header title when no title line exists", async () => {
    const root = await makeTempRoot();
    const dir = path.join(root, "-oss-demo");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "2026-12-24T09-38-21-938Z_hdr11111.jsonl");
    await fs.writeFile(
      file,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "hdr11111",
        timestamp: "2026-12-24T09:38:21.938Z",
        cwd: "/home/user/oss/demo",
        title: "Header title",
        titleSource: "auto",
      })}\n`,
      "utf-8",
    );

    const summary = await readSessionSummary(file);
    expect(summary?.title).toBe("Header title");
  });

  test("reads the latest resolved thinking level from a session file", async () => {
    const root = await makeTempRoot();
    const dir = path.join(root, "chat");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "2026-12-24T09-38-21-938Z_think111.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "think111", cwd: dir }),
      JSON.stringify({ type: "thinking_level_change", thinkingLevel: "low", configured: "auto" }),
      JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
      "",
    ];
    await fs.writeFile(file, lines.join("\n"), "utf-8");

    expect(await readLatestThinkingLevel(dir)).toEqual({ level: "high", configured: undefined });
  });

  test("lists local sessions newest first across project directories", async () => {
    const root = await makeTempRoot();
    const older = await writeLocalSession(
      root,
      "-oss-a",
      "2026-12-20T10-00-00-000Z_aaaa1111.jsonl",
      sessionJsonl({ id: "aaaa1111", cwd: "/home/user/oss/a", messages: [{ role: "user", text: "old" }] }),
    );
    const newer = await writeLocalSession(
      root,
      "-oss-b",
      "2026-12-24T10-00-00-000Z_bbbb2222.jsonl",
      sessionJsonl({ id: "bbbb2222", cwd: "/home/user/oss/b", messages: [{ role: "user", text: "new" }] }),
    );
    const past = new Date("2026-12-20T10:00:00Z");
    await fs.utimes(older, past, past);

    const sessions = await listLocalSessions(root, 10);
    expect(sessions.map((session) => session.id)).toEqual(["bbbb2222", "aaaa1111"]);
    expect(sessions[0].path).toBe(newer);
  });

  test("finds a local session by id prefix", async () => {
    const root = await makeTempRoot();
    await writeLocalSession(
      root,
      "-oss-a",
      "2026-12-20T10-00-00-000Z_abcd1234.jsonl",
      sessionJsonl({ id: "abcd1234", cwd: "/home/user/oss/a", messages: [{ role: "user", text: "hi" }] }),
    );

    const match = await findLocalSession(root, "abcd");
    expect(match?.id).toBe("abcd1234");
    expect(await findLocalSession(root, "zzzz")).toBeUndefined();
  });

  test("archives and restores a Telegram conversation", async () => {
    const root = await makeTempRoot();
    const sessionDir = path.join(root, "telegram-sessions", "123");
    const archiveRoot = path.join(root, "telegram-sessions", ".archive");
    await fs.mkdir(sessionDir, { recursive: true });
    const fileName = "2026-12-24T09-38-21-938Z_01a2a76a.jsonl";
    await fs.writeFile(
      path.join(sessionDir, fileName),
      sessionJsonl({ id: "01a2a76a", title: "Chat one", cwd: sessionDir, messages: [{ role: "user", text: "hello" }] }),
      "utf-8",
    );

    const archivedDir = await archiveSessionDir(sessionDir, archiveRoot, "123");
    expect(archivedDir).toBeDefined();
    expect(await fs.readdir(sessionDir)).toEqual([]);

    const archived = await listArchivedSessions(archiveRoot, "123");
    expect(archived).toHaveLength(1);
    expect(archived[0].summary.title).toBe("Chat one");

    const restored = await restoreArchivedSession(archiveRoot, "123", archived[0].archiveId, sessionDir);
    expect(restored?.id).toBe("01a2a76a");
    expect(await fs.readdir(sessionDir)).toContain(fileName);
    expect(await listArchivedSessions(archiveRoot, "123")).toEqual([]);
  });

  test("builds an escaped HTML recap", () => {
    const recap = buildSessionRecap(
      {
        path: "/tmp/x.jsonl",
        id: "abc",
        title: "Fix <script> & bug",
        cwd: "/home/user/oss/demo",
        modified: new Date(),
        messageCount: 7,
        firstUserMessage: "First <b>request</b>",
        lastAssistantMessage: "Last answer",
      },
      "📥 Локальная сессия скопирована",
    );

    expect(recap).toContain("Локальная сессия скопирована");
    expect(recap).toContain("Fix &lt;script&gt; &amp; bug");
    expect(recap).toContain("First &lt;b&gt;request&lt;/b&gt;");
    expect(recap).toContain("Last answer");
    expect(recap).toContain("<code>7</code>");
  });
});

describe("AgentBridge session import and resume", () => {
  test("resetSession archives the current conversation instead of deleting it", async () => {
    const root = await makeTempRoot();
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
        ompSessionsRoot: path.join(root, "local-sessions"),
      }),
    );
    const session = await bridge.getOrCreateSession(123, 123);
    await fs.writeFile(
      path.join(session.sessionDir, "2026-12-24T09-38-21-938Z_01a2a76a.jsonl"),
      sessionJsonl({ id: "01a2a76a", title: "Old chat", cwd: session.workspaceDir, messages: [{ role: "user", text: "hi" }] }),
      "utf-8",
    );

    expect(await bridge.resetSession(123)).toBe(true);
    expect(await fs.readdir(session.sessionDir)).toEqual([]);
    const archived = await bridge.listArchivedSessions(123);
    expect(archived).toHaveLength(1);
    expect(archived[0].summary.title).toBe("Old chat");
  });

  test("imports a local session and resumes an archived Telegram conversation", async () => {
    const root = await makeTempRoot();
    const localRoot = path.join(root, "local-sessions");
    const localFile = await writeLocalSession(
      localRoot,
      "-oss-demo",
      "2026-12-24T09-38-21-938Z_local111.jsonl",
      sessionJsonl({
        id: "local111",
        title: "Local work",
        cwd: "/home/user/oss/demo",
        messages: [
          { role: "user", text: "local question" },
          { role: "assistant", text: "local answer" },
        ],
      }),
    );

    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
        ompSessionsRoot: localRoot,
      }),
    );
    const session = await bridge.getOrCreateSession(123, 123);
    await fs.writeFile(
      path.join(session.sessionDir, "2026-12-24T08-00-00-000Z_tg000001.jsonl"),
      sessionJsonl({ id: "tg000001", title: "Telegram chat", cwd: session.workspaceDir, messages: [{ role: "user", text: "tg" }] }),
      "utf-8",
    );

    const imported = await bridge.importLocalSession(123, 123, "owner", undefined, localFile);
    expect(imported.id).toBe("local111");
    expect(imported.title).toBe("Local work");
    // The local session is not copied: omp will fork it via --fork on the next prompt.
    expect(await fs.readdir(session.sessionDir)).toEqual([]);
    expect((await bridge.getOrCreateSession(123, 123)).pendingForkPath).toBe(localFile);
    expect((await bridge.getOrCreateSession(123, 123)).pendingForkCwd).toBe("/home/user/oss/demo");

    const archived = await bridge.listArchivedSessions(123);
    expect(archived).toHaveLength(1);
    expect(archived[0].summary.title).toBe("Telegram chat");

    const resumed = await bridge.resumeArchivedSession(123, 123, "owner", undefined, archived[0].archiveId);
    expect(resumed.id).toBe("tg000001");
    expect(resumed.title).toBe("Telegram chat");
    expect(await fs.readdir(session.sessionDir)).toContain("2026-12-24T08-00-00-000Z_tg000001.jsonl");
    expect((await bridge.getOrCreateSession(123, 123)).pendingForkPath).toBeUndefined();
  });

  test("imports a session that already lives inside the chat session dir", async () => {
    const root = await makeTempRoot();
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
        ompSessionsRoot: path.join(root, "local-sessions"),
      }),
    );
    const session = await bridge.getOrCreateSession(123, 123);
    const fileName = "2026-12-24T08-00-00-000Z_inside111.jsonl";
    const filePath = path.join(session.sessionDir, fileName);
    await fs.writeFile(
      filePath,
      sessionJsonl({ id: "inside111", title: "Inside", cwd: session.workspaceDir, messages: [{ role: "user", text: "hi" }] }),
      "utf-8",
    );

    const summary = await bridge.importLocalSession(123, 123, "owner", undefined, filePath);
    expect(summary.id).toBe("inside111");
    // The current session was archived and the fork source points at the archived copy.
    expect(await fs.readdir(session.sessionDir)).toEqual([]);
    const state = await bridge.getOrCreateSession(123, 123);
    expect(state.pendingForkPath).toBeDefined();
    expect(state.pendingForkPath).not.toBe(filePath);
    expect(state.pendingForkPath).toContain(".archive");
    expect(await fs.stat(state.pendingForkPath!).then((st) => st.isFile())).toBe(true);
  });

  test("uses topic-scoped archive directories", async () => {
    const root = await makeTempRoot();
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
        ompSessionsRoot: path.join(root, "local-sessions"),
      }),
    );
    const topicSession = await bridge.getOrCreateSession(-1001, 123, "owner", 42);
    await fs.writeFile(
      path.join(topicSession.sessionDir, "2026-12-24T09-38-21-938Z_topic111.jsonl"),
      sessionJsonl({ id: "topic111", title: "Topic chat", cwd: topicSession.workspaceDir, messages: [{ role: "user", text: "hi" }] }),
      "utf-8",
    );
    await bridge.resetSession(-1001, 42);

    expect(makeSessionDirectoryKey(-1001, 42)).toBe("-1001_topic_42");
    expect(await bridge.listArchivedSessions(-1001, 42)).toHaveLength(1);
    expect(await bridge.listArchivedSessions(-1001)).toHaveLength(0);
  });
});

describe("Projects from local omp sessions", () => {
  async function writeProjectSession(ompRoot: string, dirName: string, fileName: string, cwd: string, mtimeMs: number) {
    const dir = path.join(ompRoot, dirName);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, fileName);
    await fs.writeFile(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-12-24T10:00:00.000Z", cwd })}\n`,
    );
    const date = new Date(mtimeMs);
    await fs.utimes(file, date, date);
    return file;
  }

  test("lists existing project cwds sorted by most recent session", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-projects-"));
    temporaryRoots.push(root);
    const ompRoot = path.join(root, "sessions");
    const older = path.join(root, "work", "older-project");
    const newer = path.join(root, "work", "newer-project");
    await fs.mkdir(older, { recursive: true });
    await fs.mkdir(newer, { recursive: true });
    const missing = path.join(root, "work", "deleted-project");

    await writeProjectSession(ompRoot, "-older", "2026-12-20T08-00-00-000Z_a.jsonl", older, Date.parse("2026-12-20T08:00:00Z"));
    await writeProjectSession(ompRoot, "-older", "2026-12-21T08-00-00-000Z_b.jsonl", older, Date.parse("2026-12-21T08:00:00Z"));
    await writeProjectSession(ompRoot, "-newer", "2026-12-24T10-00-00-000Z_c.jsonl", newer, Date.parse("2026-12-24T10:00:00Z"));
    await writeProjectSession(ompRoot, "-missing", "2026-12-25T10-00-00-000Z_d.jsonl", missing, Date.parse("2026-12-25T10:00:00Z"));

    const projects = await listProjects(ompRoot);
    expect(projects.map((project) => project.cwd)).toEqual([newer, older]);
    expect(projects[0].name).toBe("newer-project");
    expect(projects[0].sessionCount).toBe(1);
    expect(projects[1].name).toBe("older-project");
    expect(projects[1].sessionCount).toBe(2);
    expect(projects[0].lastUsed.getTime()).toBeGreaterThan(projects[1].lastUsed.getTime());
  });

  test("returns no projects for a missing sessions root", async () => {
    expect(await listProjects("/nonexistent/omp/sessions")).toEqual([]);
  });

  test("createDetachedWorkspace creates a private directory in temp root", async () => {
    const dir = await createDetachedWorkspace();
    temporaryRoots.push(dir);
    expect(dir.startsWith("/tmp/omp-tg-")).toBe(true);
    expect((await fs.stat(dir)).isDirectory()).toBe(true);
  });
});

describe("Project-scoped local sessions", () => {
  test("encodes project cwds like omp session directory names", () => {
    expect(encodeSessionDirName(path.join(os.homedir(), "oss/corr-svc"))).toBe("-oss-corr-svc");
    expect(encodeSessionDirName(os.homedir())).toBe("-");
    expect(encodeSessionDirName("/opt/other")).toBe("--opt-other--");
  });

  test("lists all local sessions of one project, newest first", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-project-sessions-"));
    temporaryRoots.push(root);
    const ompRoot = path.join(root, "sessions");
    const projectCwd = path.join(root, "demo-project");
    await fs.mkdir(projectCwd, { recursive: true });
    const dir = path.join(ompRoot, encodeSessionDirName(projectCwd));
    await fs.mkdir(dir, { recursive: true });

    const write = async (name: string, id: string, title: string, mtime: string) => {
      const file = path.join(dir, `${name}.jsonl`);
      await fs.writeFile(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, timestamp: mtime, cwd: projectCwd, title })}\n`,
      );
      const date = new Date(mtime);
      await fs.utimes(file, date, date);
    };
    await write("2026-12-20T10-00-00-000Z_old", "old", "Older", "2026-12-20T10:00:00Z");
    await write("2026-12-24T10-00-00-000Z_new", "new", "Newest", "2026-12-24T10:00:00Z");
    await write("2026-12-22T10-00-00-000Z_mid", "mid", "Middle", "2026-12-22T10:00:00Z");
    await fs.writeFile(path.join(dir, "notes.txt"), "ignored");

    const sessions = await listProjectSessions(ompRoot, projectCwd);
    expect(sessions.map((session) => session.id)).toEqual(["new", "mid", "old"]);
    expect(sessions[0].title).toBe("Newest");
    expect(await listProjectSessions(ompRoot, "/home/user/oss/no-such-project")).toEqual([]);

    expect(await readLatestSessionCwd(dir)).toBe(projectCwd);
    expect(await readLatestSessionCwd(path.join(root, "missing"))).toBeUndefined();
  });
});
