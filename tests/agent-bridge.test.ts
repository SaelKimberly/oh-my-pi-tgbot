import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig } from "../src/core/config";
import { AgentBridge, makeSessionKey } from "../src/services/agent-bridge";
import type { TelegramStreamConsumer } from "../src/services/streamer";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("AgentBridge session isolation", () => {
  test("uses independent sessions for different Telegram topics", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );

    const first = await bridge.getOrCreateSession(-1001, 123, "owner", 10);
    const second = await bridge.getOrCreateSession(-1001, 123, "owner", 20);
    expect(makeSessionKey(-1001, 10)).not.toBe(makeSessionKey(-1001, 20));
    expect(first.sessionDir).not.toBe(second.sessionDir);
    expect(first.workspaceDir).not.toBe(second.workspaceDir);
  });

  test("cancellation keeps the session locked until the process exits", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );
    const session = await bridge.getOrCreateSession(123, 123);
    const controller = new AbortController();
    session.isRunning = true;
    session.currentProcessAbortController = controller;

    expect(bridge.cancelTask(123)).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(session.isRunning).toBe(true);
    expect(await bridge.resetSession(123)).toBe(false);
  });

  test("parses omp 19 built-in tools help", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const executable = path.join(root, "fake-omp.sh");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
cat <<'EOF'
Built-in Tools (names accepted by --tools):
  # Enabled by default
  read          - Read files, directories, URLs
  bash          - Execute shell commands

  # Optional (off by default; enable in settings)
  ast_grep      - Search code with AST patterns

Useful Commands:
  omp agents unpack - Export bundled subagents
EOF
`,
      { mode: 0o700 },
    );

    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        ompExecutable: executable,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );

    expect(await bridge.listTools()).toEqual([
      { name: "read", description: "Read files, directories, URLs" },
      { name: "bash", description: "Execute shell commands" },
      { name: "ast_grep", description: "Search code with AST patterns" },
    ]);
  });

  test("passes prompts over stdin and strips Telegram credentials from the OMP child", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const executable = path.join(root, "fake-omp.sh");
    const argsFile = path.join(root, "args.txt");
    const promptFile = path.join(root, "prompt.txt");
    const tokenFile = path.join(root, "token.txt");
    const modelsFile = path.join(root, "models.txt");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "models" ]; then
  printf 'loaded\n' >> "\${OMP_TEST_MODELS_FILE}"
  printf '%s\\n' '{"models":[{"provider":"test","id":"model","selector":"test/model","name":"Test Model","reasoning":true,"thinking":["low"],"input":["text"]}]}'
  exit 0
fi
printf '%s|%s' "\${TELEGRAM_BOT_TOKEN-unset}" "\${UNRELATED_TEST_SECRET-unset}" > "\${OMP_TEST_TOKEN_FILE}"
printf '%s\\n' "$@" > "\${OMP_TEST_ARGS_FILE}"
payload="$(cat)"
printf '%s' "\${payload}" > "\${OMP_TEST_PROMPT_FILE}"
printf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
`,
      { mode: 0o700 },
    );

    process.env.OMP_TEST_ARGS_FILE = argsFile;
    process.env.OMP_TEST_PROMPT_FILE = promptFile;
    process.env.OMP_TEST_TOKEN_FILE = tokenFile;
    process.env.OMP_TEST_MODELS_FILE = modelsFile;
    process.env.UNRELATED_TEST_SECRET = "must-not-reach-child";
    try {
      const bridge = new AgentBridge(
        loadConfig({
          telegramToken: "mock-token",
          botOwnerId: 123,
          defaultModel: "test/model",
          defaultThinkingLevel: "low",
          systemPrompt: "",
          ompExecutable: executable,
          workspaceRoot: path.join(root, "workspaces"),
          sessionRoot: path.join(root, "sessions"),
        }),
      );
      const streamer = {
        start: async () => undefined,
        onTurnStart: () => undefined,
        onToolStart: () => undefined,
        onToolEnd: () => undefined,
        onTextDelta: () => undefined,
        prependText: () => undefined,
        finalize: async () => undefined,
      } as unknown as TelegramStreamConsumer;
      const prompt = "private prompt sent through stdin";

      await bridge.initializeModelCatalog();
      await bridge.executePrompt(123, 123, "owner", prompt, streamer);
      expect(await fs.readFile(promptFile, "utf-8")).toBe(prompt);

      const followUp = "second prompt reuses the startup catalog";
      await bridge.executePrompt(123, 123, "owner", followUp, streamer);

      expect(await fs.readFile(modelsFile, "utf-8")).toBe("loaded\n");
      expect(await fs.readFile(promptFile, "utf-8")).toBe(followUp);
      expect(await fs.readFile(tokenFile, "utf-8")).toBe("unset|unset");
      expect(await fs.readFile(argsFile, "utf-8")).not.toContain(prompt);
    } finally {
      delete process.env.OMP_TEST_ARGS_FILE;
      delete process.env.OMP_TEST_PROMPT_FILE;
      delete process.env.OMP_TEST_TOKEN_FILE;
      delete process.env.OMP_TEST_MODELS_FILE;
      delete process.env.UNRELATED_TEST_SECRET;
    }
  });

  test("reports the resolved auto thinking level in the footer, not in the body", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const executable = path.join(root, "fake-omp.sh");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "models" ]; then
  printf '%s\\n' '{"models":[{"provider":"test","id":"model","selector":"test/model","name":"Test Model","reasoning":true,"thinking":["low","high"],"input":["text"]}]}'
  exit 0
fi
cat > /dev/null
printf '%s\\n' '{"type":"thinking_level_changed","thinkingLevel":"high","configured":"auto","resolved":"high"}'
printf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
`,
      { mode: 0o700 },
    );

    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        defaultModel: "test/model",
        defaultThinkingLevel: "auto",
        systemPrompt: "",
        ompExecutable: executable,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );
    const prepends: string[] = [];
    const footers: Array<Record<string, unknown>> = [];
    const streamer = {
      start: async () => undefined,
      onTurnStart: () => undefined,
      onToolStart: () => undefined,
      onToolEnd: () => undefined,
      onTextDelta: () => undefined,
      recordBlock: () => undefined,
      onThinkingStart: () => undefined,
      onThinkingDelta: () => undefined,
      onThinkingEnd: () => undefined,
      prependText: (prefix: string) => {
        prepends.push(prefix);
      },
      setFooterMeta: (meta: Record<string, unknown>) => {
        footers.push(meta);
      },
      finalize: async () => undefined,
    } as unknown as TelegramStreamConsumer;

    await bridge.initializeModelCatalog();
    await bridge.executePrompt(123, 123, "owner", "first", streamer);
    expect(prepends).toEqual([]);
    expect(footers[0].thinking).toBe("high");
    expect(footers[0].thinkingAuto).toBe(true);

    await bridge.executePrompt(123, 123, "owner", "second", streamer);
    expect(prepends).toEqual([]);
    expect(footers).toHaveLength(2);
  });

  test("forks an imported local session via --fork on the first prompt, then continues", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const projectDir = path.join(root, "project");
    await fs.mkdir(projectDir, { recursive: true });
    const localRoot = path.join(root, "local-sessions");
    const localFile = path.join(localRoot, "-oss-project", "2026-12-24T09-38-21-938Z_fork111.jsonl");
    await fs.mkdir(path.dirname(localFile), { recursive: true });
    const sourceContent = [
      JSON.stringify({ type: "session", version: 3, id: "fork111", timestamp: "2026-12-24T09:38:21.938Z", cwd: projectDir }),
      JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
      "",
    ].join("\n");
    await fs.writeFile(localFile, sourceContent, "utf-8");

    const executable = path.join(root, "fake-omp.sh");
    const argsFile = path.join(root, "args.txt");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "models" ]; then
  printf '%s\\n' '{"models":[{"provider":"test","id":"model","selector":"test/model","name":"Test Model","reasoning":true,"thinking":["low","high"],"input":["text"]}]}'
  exit 0
fi
cat > /dev/null
printf '%s\\n' "$@" > "\${OMP_TEST_ARGS_FILE}"
printf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
`,
      { mode: 0o700 },
    );

    process.env.OMP_TEST_ARGS_FILE = argsFile;
    try {
      const bridge = new AgentBridge(
        loadConfig({
          telegramToken: "mock-token",
          botOwnerId: 123,
          defaultModel: "test/model",
          defaultThinkingLevel: "auto",
          systemPrompt: "",
          ompExecutable: executable,
          workspaceRoot: path.join(root, "workspaces"),
          sessionRoot: path.join(root, "sessions"),
          ompSessionsRoot: localRoot,
        }),
      );
      const streamer = {
        start: async () => undefined,
        onTurnStart: () => undefined,
        onToolStart: () => undefined,
        onToolEnd: () => undefined,
        onTextDelta: () => undefined,
        prependText: () => undefined,
        finalize: async () => undefined,
      } as unknown as TelegramStreamConsumer;

      await bridge.initializeModelCatalog();
      await bridge.importLocalSession(123, 123, "owner", undefined, localFile);
      // Importing records the source project as the current project for /resume.
      expect((await bridge.getOrCreateSession(123, 123, "owner")).projectCwd).toBe(projectDir);
      await bridge.executePrompt(123, 123, "owner", "first", streamer);

      const firstArgs = (await fs.readFile(argsFile, "utf-8")).trim().split("\n");
      expect(firstArgs).toContain("--fork");
      expect(firstArgs[firstArgs.indexOf("--fork") + 1]).toBe(localFile);
      expect(firstArgs).not.toContain("--continue");
      expect(firstArgs[firstArgs.indexOf("--cwd") + 1]).toBe(projectDir);
      // The original local session is untouched.
      expect(await fs.readFile(localFile, "utf-8")).toBe(sourceContent);

      await bridge.executePrompt(123, 123, "owner", "second", streamer);
      const secondArgs = (await fs.readFile(argsFile, "utf-8")).trim().split("\n");
      expect(secondArgs).toContain("--continue");
      expect(secondArgs).not.toContain("--fork");
    } finally {
      delete process.env.OMP_TEST_ARGS_FILE;
    }
  });

  test("reports turn footer metadata (tokens, model, thinking, duration)", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const executable = path.join(root, "fake-omp.sh");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "models" ]; then
  printf '%s\\n' '{"models":[{"provider":"test","id":"model","selector":"test/model","name":"Test Model","reasoning":true,"thinking":["low","high"],"input":["text"]}]}'
  exit 0
fi
cat > /dev/null
printf '%s\\n' '{"type":"thinking_level_changed","thinkingLevel":"low","configured":"auto","resolved":"low"}'
printf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
printf '%s\\n' '{"type":"turn_end","message":{"role":"assistant","usage":{"totalTokens":1234,"cost":{"total":0.0012}}}}'
`,
      { mode: 0o700 },
    );

    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        defaultModel: "test/model",
        defaultThinkingLevel: "auto",
        systemPrompt: "",
        ompExecutable: executable,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );
    let footer: Record<string, unknown> | undefined;
    const streamer = {
      start: async () => undefined,
      onTurnStart: () => undefined,
      onToolStart: () => undefined,
      onToolEnd: () => undefined,
      onTextDelta: () => undefined,
      prependText: () => undefined,
      recordBlock: () => undefined,
      onThinkingStart: () => undefined,
      onThinkingDelta: () => undefined,
      onThinkingEnd: () => undefined,
      setFooterMeta: (meta: Record<string, unknown>) => {
        footer = meta;
      },
      finalize: async () => undefined,
    } as unknown as TelegramStreamConsumer;

    await bridge.initializeModelCatalog();
    await bridge.executePrompt(123, 123, "owner", "hello", streamer);

    expect(footer).toBeDefined();
    expect(footer?.tokens).toBe(1234);
    expect(footer?.cost).toBeCloseTo(0.0012, 5);
    expect(footer?.model).toBe("test/model");
    expect(footer?.thinking).toBe("low");
    expect(footer?.thinkingAuto).toBe(true);
    expect(Number(footer?.durationMs)).toBeGreaterThanOrEqual(0);
  });
});

describe("Project-rooted sessions", () => {
  test("passes the chosen project root as --cwd and clears it on reset", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const projectDir = path.join(root, "project");
    await fs.mkdir(projectDir, { recursive: true });
    const executable = path.join(root, "fake-omp.sh");
    const argsFile = path.join(root, "args.txt");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "models" ]; then
  printf '%s\n' '{"models":[{"provider":"test","id":"model","selector":"test/model","name":"Test Model","reasoning":true,"thinking":["low","high"],"input":["text"]}]}'
  exit 0
fi
cat > /dev/null
printf '%s\n' "$@" > "\${OMP_TEST_ARGS_FILE}"
printf '%s\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
`,
      { mode: 0o700 },
    );

    process.env.OMP_TEST_ARGS_FILE = argsFile;
    try {
      const bridge = new AgentBridge(
        loadConfig({
          telegramToken: "mock-token",
          botOwnerId: 123,
          defaultModel: "test/model",
          defaultThinkingLevel: "auto",
          systemPrompt: "",
          ompExecutable: executable,
          workspaceRoot: path.join(root, "workspaces"),
          sessionRoot: path.join(root, "sessions"),
        }),
      );
      const streamer = {
        start: async () => undefined,
        onTurnStart: () => undefined,
        onToolStart: () => undefined,
        onToolEnd: () => undefined,
        onTextDelta: () => undefined,
        recordBlock: () => undefined,
        onThinkingStart: () => undefined,
        onThinkingDelta: () => undefined,
        onThinkingEnd: () => undefined,
        setFooterMeta: () => undefined,
        finalize: async () => undefined,
      } as unknown as TelegramStreamConsumer;

      await bridge.initializeModelCatalog();
      const session = await bridge.getOrCreateSession(123, 123, "owner");
      session.projectCwd = projectDir;

      await bridge.executePrompt(123, 123, "owner", "hi", streamer);
      const args = (await fs.readFile(argsFile, "utf-8")).trim().split("\n");
      expect(args[args.indexOf("--cwd") + 1]).toBe(projectDir);
      expect(session.projectCwd).toBe(projectDir);

      expect(await bridge.resetSession(123)).toBe(true);
      expect(session.projectCwd).toBeUndefined();
    } finally {
      delete process.env.OMP_TEST_ARGS_FILE;
    }
  });
});

describe("Advisor notes capture", () => {
  test("collects advisor notes from custom advisor message_end events", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const executable = path.join(root, "fake-omp.sh");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "models" ]; then
  printf '%s\n' '{"models":[{"provider":"test","id":"model","selector":"test/model","name":"Test Model","reasoning":true,"thinking":["low","high"],"input":["text"]}]}'
  exit 0
fi
cat > /dev/null
printf '%s\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}'
printf '%s\n' '{"type":"agent_end","messages":[]}'
printf '%s\n' '{"type":"advisor_yielded"}'
printf '%s\n' '{"type":"message_start","message":{"role":"custom","customType":"advisor","display":true,"details":{"notes":[{"note":"Broken build","severity":"blocker","advisor":"reviewer"}]}}}'
printf '%s\\n' '{"type":"message_end","message":{"role":"custom","customType":"advisor","display":true,"content":"advisory","details":{"notes":[{"note":"Broken build","severity":"blocker","advisor":"reviewer"}]}}}'
`,
      { mode: 0o700 },
    );

    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        defaultModel: "test/model",
        defaultThinkingLevel: "auto",
        systemPrompt: "",
        ompExecutable: executable,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );
    const captured: Array<Array<{ note: string; severity?: string; advisor?: string }>> = [];
    const streamer = {
      start: async () => undefined,
      onTurnStart: () => undefined,
      onToolStart: () => undefined,
      onToolEnd: () => undefined,
      onTextDelta: () => undefined,
      recordBlock: () => undefined,
      onThinkingStart: () => undefined,
      onThinkingDelta: () => undefined,
      onThinkingEnd: () => undefined,
      setFooterMeta: () => undefined,
      onAdvisorNotes: (notes: Array<{ note: string; severity?: string; advisor?: string }>) => {
        captured.push(notes);
      },
      finalize: async () => undefined,
    } as unknown as TelegramStreamConsumer;

    await bridge.initializeModelCatalog();
    await bridge.executePrompt(123, 123, "owner", "hi", streamer);

    expect(captured).toEqual([[{ note: "Broken build", severity: "blocker", advisor: "reviewer" }]]);
  });
});

describe("Prompt queue and terminal outcome", () => {
  test("queue is FIFO, bounded, withdrawable, and cleared by cancelActiveAndQueue", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );
    const session = await bridge.getOrCreateSession(123, 123, "owner");
    expect(bridge.reservePrompt(123)).toBe(true);
    expect(bridge.reservePrompt(123)).toBe(false);
    session.isRunning = false;
    session.currentProcessAbortController = new AbortController();

    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const result = bridge.enqueuePrompt(123, undefined, {
        prompt: `p${i}`,
        userId: 123,
        username: "owner",
        messageId: i,
      });
      expect(result.status).toBe("queued");
      if (result.status === "queued") ids.push(result.id);
    }
    expect(
      bridge.enqueuePrompt(123, undefined, {
        prompt: "overflow",
        userId: 123,
        username: "owner",
        messageId: 9,
      }),
    ).toEqual({ status: "full", max: 5 });
    expect(bridge.withdrawQueuedPrompt(123, undefined, ids[1])).toEqual({
      removed: true,
      remaining: 4,
    });
    session.isRunning = true;
    const controller = session.currentProcessAbortController;
    const cancelled = bridge.cancelActiveAndQueue(123);
    expect(cancelled).toEqual({ active: true, cleared: 4 });
    expect(controller?.signal.aborted).toBe(true);
    expect(session.queuedPrompts).toEqual([]);
  });

  test("submitPrompt atomically starts when idle and queues when busy", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );
    await bridge.getOrCreateSession(123, 123, "owner");
    const first = bridge.submitPrompt(123, undefined, {
      prompt: "first",
      userId: 123,
      username: "owner",
      messageId: 1,
    });
    expect(first).toEqual({ status: "started" });
    const second = bridge.submitPrompt(123, undefined, {
      prompt: "second",
      userId: 123,
      username: "owner",
      messageId: 2,
    });
    expect(second.status).toBe("queued");
  });

  test("provider failure records terminal status instead of appending error text to the answer", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tgbot-test-"));
    temporaryRoots.push(root);
    const executable = path.join(root, "fake-omp.sh");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "models" ]; then
  printf '%s\\n' '{"models":[{"provider":"test","id":"model","selector":"test/model","name":"Test Model","reasoning":true,"thinking":["low"],"input":["text"]}]}'
  exit 0
fi
cat > /dev/null
printf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"partial"}}'
exit 7
`,
      { mode: 0o700 },
    );
    const bridge = new AgentBridge(
      loadConfig({
        telegramToken: "mock-token",
        botOwnerId: 123,
        defaultModel: "test/model",
        defaultThinkingLevel: "low",
        systemPrompt: "",
        ompExecutable: executable,
        workspaceRoot: path.join(root, "workspaces"),
        sessionRoot: path.join(root, "sessions"),
      }),
    );
    const deltas: string[] = [];
    let footer: Record<string, unknown> | undefined;
    const streamer = {
      start: async () => undefined,
      onTurnStart: () => undefined,
      onToolStart: () => undefined,
      onToolEnd: () => undefined,
      onTextDelta: (delta: string) => deltas.push(delta),
      recordBlock: () => undefined,
      onThinkingStart: () => undefined,
      onThinkingDelta: () => undefined,
      onThinkingEnd: () => undefined,
      setFooterMeta: (meta: Record<string, unknown>) => {
        footer = meta;
      },
      finalize: async () => undefined,
    } as unknown as TelegramStreamConsumer;

    await bridge.initializeModelCatalog();
    await bridge.executePrompt(123, 123, "owner", "hello", streamer);

    expect(deltas).toEqual(["partial"]);
    expect(footer?.status).toBe("error");
    expect(String(footer?.statusMessage)).toContain("ошибкой");
  });
});
