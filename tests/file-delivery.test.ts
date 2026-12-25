import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  extractArtifactDirectives,
  getDeliverableFile,
  listDirectory,
  resolveConfinedPath,
} from "../src/services/file-delivery";

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp("/tmp/omp-file-delivery-");
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("Outbound file confinement", () => {
  test("resolves files inside root and rejects traversal or symlink escape", async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await fs.writeFile(path.join(root, "ok.txt"), "ok");
    await fs.writeFile(path.join(outside, "secret.txt"), "secret");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));

    expect(await resolveConfinedPath(root, "ok.txt")).toBe(
      await fs.realpath(path.join(root, "ok.txt")),
    );
    await expect(resolveConfinedPath(root, "../secret.txt")).rejects.toThrow("вне разрешённой папки");
    await expect(resolveConfinedPath(root, "escape.txt")).rejects.toThrow("вне разрешённой папки");
  });

  test("rejects oversized files and returns metadata for valid files", async () => {
    const root = await makeRoot();
    await fs.writeFile(path.join(root, "small.txt"), "123456");
    await fs.writeFile(path.join(root, "large.txt"), "1234567890");

    const small = await getDeliverableFile(root, "small.txt", 10);
    expect(small.name).toBe("small.txt");
    expect(small.size).toBe(6);
    await expect(getDeliverableFile(root, "large.txt", 5)).rejects.toThrow("превышает лимит");
    await expect(getDeliverableFile(root, "missing.txt")).rejects.toThrow("не найдены");
  });

  test("lists directories first and keeps relative paths", async () => {
    const root = await makeRoot();
    await fs.mkdir(path.join(root, "sub"));
    await fs.writeFile(path.join(root, "b.txt"), "b");
    await fs.writeFile(path.join(root, "sub", "nested.txt"), "nested");

    const entries = await listDirectory(root);
    expect(entries.map((entry) => entry.name)).toEqual(["sub", "b.txt"]);
    expect(entries[0]).toMatchObject({ kind: "dir", relative: "sub" });
    const nested = await listDirectory(root, "sub");
    expect(nested).toEqual([
      { name: "nested.txt", relative: path.join("sub", "nested.txt"), kind: "file", size: 6 },
    ]);
    await expect(listDirectory(root, "../")).rejects.toThrow("вне разрешённой папки");
  });

  test("extracts SEND_FILE directives and strips them from visible text", () => {
    const result = extractArtifactDirectives(
      "Done\n\n[SEND_FILE:reports/a.txt|Отчёт] and more\n[SEND_FILE:b.txt]",
    );
    expect(result.cleanText).toBe("Done\n\n and more");
    expect(result.artifacts).toEqual([
      { path: "reports/a.txt", caption: "Отчёт" },
      { path: "b.txt", caption: undefined },
    ]);
    expect(extractArtifactDirectives("Plain answer").artifacts).toEqual([]);
  });
});
