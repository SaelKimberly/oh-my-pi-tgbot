/**
 * Git helpers and review focus text for the /review command.
 * Telegram builds the modal-like picker; OMP runs the review via `/review <focus>`.
 */

export interface ReviewCommit {
  hash: string;
  subject: string;
}

export const UNCOMMITTED_REVIEW_FOCUS =
  "Review uncommitted changes (staged and unstaged) using git diff and git diff --cached.";

async function runGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) return undefined;
    return stdout;
  } catch {
    return undefined;
  }
}

export function buildBaseReviewFocus(baseBranch: string, currentBranch: string): string {
  return `Review changes between ${baseBranch} and ${currentBranch} (PR-style) using git diff ${baseBranch}...${currentBranch}.`;
}

export function buildCommitReviewFocus(commit: ReviewCommit): string {
  return `Review commit ${commit.hash} using git show ${commit.hash}.`;
}

export async function listReviewBranches(cwd: string): Promise<string[]> {
  const output = await runGit(cwd, ["branch", "--all", "--format=%(refname:short)"]);
  if (!output) return [];
  return [...new Set(
    output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== "HEAD" && !line.endsWith("/HEAD")),
  )];
}

export async function getCurrentReviewBranch(cwd: string): Promise<string> {
  const current = (await runGit(cwd, ["branch", "--show-current"]))?.trim();
  if (current) return current;
  const detached = (await runGit(cwd, ["rev-parse", "--short", "HEAD"]))?.trim();
  return detached || "HEAD";
}

export async function listReviewCommits(cwd: string, limit = 20): Promise<ReviewCommit[]> {
  const output = await runGit(cwd, ["log", "-n", String(limit), "--pretty=format:%h%x09%s"]);
  if (!output) return [];
  const commits: ReviewCommit[] = [];
  for (const line of output.split("\n")) {
    const separator = line.indexOf("\t");
    if (separator <= 0) continue;
    const hash = line.slice(0, separator).trim();
    const subject = line.slice(separator + 1).trim();
    if (!hash) continue;
    commits.push({ hash, subject });
  }
  return commits;
}
