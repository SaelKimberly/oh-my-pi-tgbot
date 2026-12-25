/**
 * Outbound project-file confinement, browsing, export and artifact delivery.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

export const MAX_OUTBOUND_FILE_BYTES = 20 * 1024 * 1024;

export interface ArtifactRequest {
  path: string;
  caption?: string;
}

export interface DeliverableFile {
  path: string;
  name: string;
  size: number;
}

export interface DirectoryEntry {
  name: string;
  relative: string;
  kind: "dir" | "file" | "other";
  size?: number;
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

/** Resolve a path inside root and reject traversal or symlink escape. */
export async function resolveConfinedPath(root: string, candidate: string): Promise<string> {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, candidate);
  if (!isInside(resolvedRoot, target)) {
    throw new Error("Путь находится вне разрешённой папки.");
  }

  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await fs.realpath(resolvedRoot);
    realTarget = await fs.realpath(target);
  } catch {
    throw new Error("Файл или папка не найдены.");
  }
  if (!isInside(realRoot, realTarget)) {
    throw new Error("Путь находится вне разрешённой папки.");
  }
  return realTarget;
}

export async function getDeliverableFile(
  root: string,
  candidate: string,
  maxBytes = MAX_OUTBOUND_FILE_BYTES,
): Promise<DeliverableFile> {
  const target = await resolveConfinedPath(root, candidate);
  const stat = await fs.stat(target);
  if (!stat.isFile()) {
    throw new Error("Это не файл.");
  }
  if (stat.size > maxBytes) {
    throw new Error(`Файл превышает лимит ${Math.floor(maxBytes / (1024 * 1024))} МБ.`);
  }
  return { path: target, name: path.basename(target), size: stat.size };
}

export async function listDirectory(root: string, relative = ""): Promise<DirectoryEntry[]> {
  const directory = await resolveConfinedPath(root, relative || ".");
  const stat = await fs.stat(directory);
  if (!stat.isDirectory()) {
    throw new Error("Это не папка.");
  }
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const result: DirectoryEntry[] = [];
  for (const entry of entries) {
    const entryRelative = relative ? path.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      result.push({ name: entry.name, relative: entryRelative, kind: "dir" });
    } else if (entry.isFile()) {
      const fileStat = await fs.stat(path.join(directory, entry.name)).catch(() => undefined);
      result.push({ name: entry.name, relative: entryRelative, kind: "file", size: fileStat?.size });
    } else {
      result.push({ name: entry.name, relative: entryRelative, kind: "other" });
    }
  }
  return result.sort((a, b) => {
    if (a.kind === "dir" && b.kind !== "dir") return -1;
    if (a.kind !== "dir" && b.kind === "dir") return 1;
    return a.name.localeCompare(b.name);
  });
}

/** Strip explicit [SEND_FILE:path|caption] directives from visible answer text. */
export function extractArtifactDirectives(text: string): {
  cleanText: string;
  artifacts: ArtifactRequest[];
} {
  const artifacts: ArtifactRequest[] = [];
  const cleanText = text
    .replace(/\[SEND_FILE:([^\]\r\n]+)\]/g, (_match, raw: string) => {
      const separator = raw.indexOf("|");
      const filePath = (separator >= 0 ? raw.slice(0, separator) : raw).trim();
      const caption = separator >= 0 ? raw.slice(separator + 1).trim() : undefined;
      if (filePath) {
        artifacts.push({ path: filePath, caption: caption || undefined });
      }
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanText, artifacts };
}
