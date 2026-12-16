import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverRepository, type Repository } from "./repository.js";
import {
  applyWorktreeChanges,
  cleanupWorktree,
  createSeededWorktree,
  type SnapshotOptions,
  type WorkerSnapshot,
} from "./worktree.js";

// Each attempt sees the current implementation. Keep both the caller and the
// retained worker untouched, including during failed checks and follow-ups.
export function validateRun(
  repository: Repository,
  snapshot: WorkerSnapshot,
  options: SnapshotOptions,
  command: string[],
): number {
  applyWorktreeChanges(repository, snapshot, true);
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-validation-"));
  const worktree = join(directory, "checkout");
  try {
    createSeededWorktree(repository, worktree, options);
    applyWorktreeChanges(discoverRepository(worktree), snapshot, false);
    const result = spawnSync(command[0], command.slice(1), {
      cwd: worktree,
      env: { ...process.env, PWD: worktree, INIT_CWD: worktree },
      stdio: ["ignore", 2, 2],
    });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    cleanupWorktree(repository, worktree);
    rmdirSync(directory);
  }
}
