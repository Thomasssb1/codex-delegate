import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Repository } from "./repository.js";

export type WorkerSnapshot = {
  baseline: string;
  worktree: string;
};

export type SnapshotLimits = {
  maxBytes: number;
  maxFiles: number;
};

export type SnapshotOptions = SnapshotLimits & {
  includeUntracked?: boolean;
};

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotOptions = {
  includeUntracked: false,
  maxBytes: 52_428_800,
  maxFiles: 10_000,
};

type UntrackedFile = {
  path: string;
  size: number;
  symlinkTarget?: string;
};

function runGit(cwd: string, arguments_: string[], input?: Buffer): Buffer {
  const result = spawnSync("git", arguments_, { cwd, input });

  if (result.error !== undefined) {
    throw new Error(`Could not run Git: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const stderr = result.stderr.toString("utf8").trim();
    const exitCode = result.status ?? "unknown";
    throw new Error(
      `Git command failed (exit ${exitCode}): git ${arguments_.join(" ")}${stderr === "" ? "" : `\n${stderr}`}`,
    );
  }

  return result.stdout;
}

function listUntrackedFiles(repository: Repository): string[] {
  const output = runGit(repository.root, ["ls-files", "--others", "--exclude-standard", "-z"]);

  return output
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "");
}

function assertRepositoryPath(root: string, absolutePath: string, description: string): void {
  const pathFromRoot = relative(root, absolutePath);

  if (pathFromRoot === "" || pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error(`Unsafe untracked ${description}: ${absolutePath}`);
  }
}

function resolveRepositoryPath(root: string, path: string): string {
  const absolutePath = resolve(root, path);
  assertRepositoryPath(root, absolutePath, "path");

  return absolutePath;
}

function validateSnapshotLimits(limits: SnapshotLimits): void {
  for (const [name, value] of Object.entries({ maxBytes: limits.maxBytes, maxFiles: limits.maxFiles })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Snapshot limit ${name} must be a non-negative safe integer.`);
    }
  }
}

function collectUntrackedFiles(repository: Repository, limits: SnapshotLimits): UntrackedFile[] {
  validateSnapshotLimits(limits);
  const paths = listUntrackedFiles(repository);

  if (paths.length > limits.maxFiles) {
    throw new Error(`Untracked snapshot has ${paths.length} files, exceeding the limit of ${limits.maxFiles}.`);
  }

  let totalBytes = 0;
  const files = paths.map((path) => {
    const sourcePath = resolveRepositoryPath(repository.root, path);
    const sourceStat = lstatSync(sourcePath);
    const file: UntrackedFile = { path, size: sourceStat.size };

    if (sourceStat.isSymbolicLink()) {
      const symlinkTarget = readlinkSync(sourcePath);

      if (isAbsolute(symlinkTarget)) {
        throw new Error(`Unsafe untracked symlink target: ${path}`);
      }

      assertRepositoryPath(repository.root, resolve(dirname(sourcePath), symlinkTarget), "symlink target");
      file.symlinkTarget = symlinkTarget;
    } else if (!sourceStat.isFile()) {
      throw new Error(`Unsupported untracked file type: ${path}`);
    }

    totalBytes += file.size;
    if (totalBytes > limits.maxBytes) {
      throw new Error(`Untracked snapshot has ${totalBytes} bytes, exceeding the limit of ${limits.maxBytes}.`);
    }

    return file;
  });

  return files;
}

function assertSafeDestinationParent(worktree: string, path: string): void {
  const destinationPath = resolveRepositoryPath(worktree, path);
  let currentPath = worktree;

  for (const segment of relative(worktree, dirname(destinationPath)).split("/")) {
    if (segment === "") {
      continue;
    }

    currentPath = join(currentPath, segment);
    if (existsSync(currentPath) && lstatSync(currentPath).isSymbolicLink()) {
      throw new Error(`Unsafe symlink in untracked destination path: ${path}`);
    }
  }
}

function copyUntrackedFile(repository: Repository, worktree: string, file: UntrackedFile): void {
  const sourcePath = resolveRepositoryPath(repository.root, file.path);
  const destinationPath = resolveRepositoryPath(worktree, file.path);
  const sourceStat = lstatSync(sourcePath);

  assertSafeDestinationParent(worktree, file.path);
  mkdirSync(dirname(destinationPath), { recursive: true });

  if (file.symlinkTarget !== undefined && sourceStat.isSymbolicLink()) {
    symlinkSync(file.symlinkTarget, destinationPath);
    return;
  }

  if (!sourceStat.isFile()) {
    throw new Error(`Unsupported untracked file type: ${file.path}`);
  }

  copyFileSync(sourcePath, destinationPath);
  chmodSync(destinationPath, sourceStat.mode);
}

export function collectWorktreeChanges(worktree: string, baseline: string): {
  changedFiles: string[];
  patch: Buffer;
} {
  runGit(worktree, ["add", "--all"]);

  const changedFiles = runGit(worktree, ["diff", "--cached", "--name-only", "-z", baseline])
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "");
  const patch = runGit(worktree, ["diff", "--cached", "--binary", baseline]);

  return { changedFiles, patch };
}

export function createSeededWorktree(
  repository: Repository,
  worktree: string,
  limits: SnapshotOptions = DEFAULT_SNAPSHOT_LIMITS,
): WorkerSnapshot {
  if (existsSync(worktree)) {
    throw new Error(`The worktree path already exists: ${worktree}`);
  }

  const trackedChanges = runGit(repository.root, ["diff", "--binary", repository.head]);
  const untrackedFiles = limits.includeUntracked === true ? collectUntrackedFiles(repository, limits) : [];
  runGit(repository.root, [
    "worktree",
    "add",
    "--detach",
    "--lock",
    "--reason",
    "codex-delegate run",
    worktree,
    repository.head,
  ]);

  if (trackedChanges.length > 0) {
    runGit(worktree, ["apply", "--binary"], trackedChanges);
  }

  for (const file of untrackedFiles) {
    copyUntrackedFile(repository, worktree, file);
  }

  runGit(worktree, ["add", "--all"]);
  const hooksPath = mkdtempSync(join(worktree, ".codex-delegate-hooks-"));

  try {
    runGit(worktree, [
      "-c",
      "user.name=codex-delegate",
      "-c",
      "user.email=codex-delegate@localhost",
      "-c",
      "commit.gpgSign=false",
      "-c",
      `core.hooksPath=${hooksPath}`,
      "commit",
      "--allow-empty",
      "--no-verify",
      "-m",
      "codex-delegate baseline",
    ]);
  } finally {
    rmSync(hooksPath, { force: true, recursive: true });
  }

  const baseline = runGit(worktree, ["rev-parse", "--verify", "HEAD^{commit}"])
    .toString("utf8")
    .trim();

  return { baseline, worktree };
}

export function runWorktreePath(runId: string): string {
  return join(tmpdir(), `codex-delegate-${runId}`);
}

export function removeWorktree(repository: Repository, worktree: string): void {
  runGit(repository.root, ["worktree", "remove", "--force", "--force", "--", worktree]);
}

export function cleanupRetainedWorktree(repository: Repository, worktree: string, runId: string): void {
  const entry = lstatSync(worktree, { throwIfNoEntry: false });
  if (entry === undefined) {
    return;
  }
  if (!entry.isDirectory() || !isAbsolute(worktree) || basename(worktree) !== basename(runWorktreePath(runId))) {
    throw new Error(`Unexpected worktree path for run ${runId}: ${worktree}`);
  }

  const worktreePath = realpathSync(worktree);
  const registrations = runGit(repository.root, ["worktree", "list", "--porcelain", "-z"])
    .toString("utf8")
    .split("\0");
  if (registrations.some((line) => line.startsWith("worktree ") && resolve(line.slice("worktree ".length)) === worktreePath)) {
    removeWorktree(repository, worktreePath);
    return;
  }

  // Git can drop the registration before it finishes deleting the directory.
  // A stale .git file may remain, but a live Git directory means the path is in use.
  const gitPath = join(worktreePath, ".git");
  const gitDirectory = spawnSync("git", ["rev-parse", "--resolve-git-dir", gitPath], { cwd: repository.root });
  if (gitDirectory.error !== undefined) {
    throw new Error(`Could not run Git: ${gitDirectory.error.message}`);
  }
  if (gitDirectory.status !== 128) {
    throw new Error(`Could not verify that no Git repository uses this worktree path: ${worktreePath}`);
  }
  rmSync(worktreePath, { force: true, recursive: true });
}
