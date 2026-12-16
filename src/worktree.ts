import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { discoverRepository, type Repository } from "./repository.js";

export type WorkerSnapshot = {
  baseline: string;
  blind?: boolean;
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
  const result = spawnSync("git", arguments_, { cwd, input, maxBuffer: Infinity });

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

export function collectWorktreeChanges(worktree: string, baseline: string): string[] {
  runGit(worktree, ["add", "--all"]);

  return runGit(worktree, ["diff", "--cached", "--no-renames", "--name-only", "-z", baseline, "--"])
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "");
}

const binaryDiff = [
  "diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/",
];
const lockReason = "codex-delegate run";

function verifyWorktree(repository: Repository, worktree: string, baseline?: string, blind = false): void {
  const worker = discoverRepository(worktree);
  if (
    lstatSync(worktree).isSymbolicLink() ||
    worker.root !== realpathSync(worktree) ||
    worker.root === repository.root ||
    worker.gitDir !== (blind ? join(worker.root, ".git") : repository.gitDir) ||
    (baseline !== undefined && worker.head !== baseline)
  ) {
    throw new Error(`The worktree no longer matches this run: ${worktree}`);
  }
  if (blind && (
    lstatSync(worker.gitDir).isSymbolicLink() ||
    readFileSync(join(worker.gitDir, "codex-delegate-owner"), "utf8") !== worktree
  )) {
    throw new Error("The blind worktree has been replaced.");
  }
}

function verifyReviewedChanges(repository: Repository, snapshot: WorkerSnapshot): void {
  const { worktree, baseline } = snapshot;
  verifyWorktree(repository, worktree, baseline, snapshot.blind);
  if (runGit(worktree, ["diff", "--name-only", "-z"]).length > 0) {
    throw new Error("The worker has unstaged edits. Review and stage or restore them in the worker before applying.");
  }
}

export function verifyFollowUp(repository: Repository, snapshot: WorkerSnapshot): void {
  verifyReviewedChanges(repository, snapshot);
  // Collection after the next turn would otherwise stage unrelated artifacts.
  if (runGit(snapshot.worktree, ["ls-files", "--others", "--exclude-standard", "-z"]).length) {
    throw new Error("Review untracked files in the worker before starting a follow-up.");
  }
}

export function applyWorktreeChanges(repository: Repository, snapshot: WorkerSnapshot, checkOnly: boolean): void {
  const { worktree, baseline } = snapshot;
  verifyReviewedChanges(repository, snapshot);

  // Transfer only the reviewed index. Files created by validation stay in the worker.
  const changes = runGit(worktree, [...binaryDiff, "--cached", baseline, "--"]);
  if (changes.length === 0) {
    return;
  }

  runGit(repository.root, ["apply", "--check", "--binary", "--whitespace=nowarn"], changes);
  if (!checkOnly) {
    runGit(repository.root, ["apply", "--binary", "--whitespace=nowarn"], changes);
  }
}

// A linked checkout would expose the implementation through shared Git history.
export function createBlindWorktree(worktree: string): WorkerSnapshot {
  mkdirSync(worktree, { mode: 0o700 });
  try {
    runGit(worktree, ["init", "--quiet", "--template="]);
    writeFileSync(join(worktree, ".git", "codex-delegate-owner"), worktree);
    return { ...commitBaseline(worktree), blind: true };
  } catch (error) {
    rmSync(worktree, { recursive: true, force: true });
    throw error;
  }
}

export function createSeededWorktree(
  repository: Repository,
  worktree: string,
  limits: SnapshotOptions = DEFAULT_SNAPSHOT_LIMITS,
): WorkerSnapshot {
  if (existsSync(worktree)) {
    throw new Error(`The worktree path already exists: ${worktree}`);
  }

  const trackedChanges = runGit(repository.root, [...binaryDiff, repository.head, "--"]);
  const untrackedFiles = limits.includeUntracked === true ? collectUntrackedFiles(repository, limits) : [];
  runGit(repository.root, [
    "worktree",
    "add",
    "--detach",
    "--lock",
    "--reason",
    lockReason,
    worktree,
    repository.head,
  ]);

  if (trackedChanges.length > 0) {
    runGit(worktree, ["apply", "--binary", "--whitespace=nowarn"], trackedChanges);
  }

  for (const file of untrackedFiles) {
    copyUntrackedFile(repository, worktree, file);
  }

  runGit(worktree, ["add", "--all"]);
  return commitBaseline(worktree);
}

function commitBaseline(worktree: string): WorkerSnapshot {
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

export function removeWorktree(repository: Repository, worktree: string): void {
  // Git requires two --force flags for a locked worktree. Keep it locked until removal.
  runGit(repository.root, ["worktree", "remove", "--force", "--force", worktree]);
}

export function runWorktreePath(runId: string): string {
  return join(tmpdir(), `codex-delegate-${runId}`);
}

export function cleanupWorktree(
  repository: Repository,
  worktree: string,
  runId?: string,
  baseline?: string,
  blind = false,
): void {
  if (blind) {
    if (existsSync(worktree)) {
      verifyWorktree(repository, worktree, baseline, true);
      rmSync(worktree, { recursive: true });
    }
    return;
  }

  // Temporary directories can disappear while Git still holds a locked registration.
  const path = join(realpathSync(dirname(worktree)), basename(worktree));
  const registration = runGit(repository.root, ["worktree", "list", "--porcelain", "-z"])
    .toString("utf8")
    .split("\0\0")
    .find((entry) => entry.startsWith(`worktree ${path}\0`));
  const directory = lstatSync(worktree, { throwIfNoEntry: false });

  if (registration === undefined) {
    if (directory === undefined) {
      return;
    }
    // Disposable validation checkouts have no run ID to prove ownership without Git.
    if (runId === undefined) {
      throw new Error(`Refusing to remove an unregistered worktree: ${worktree}`);
    }
    if (!directory.isDirectory() || !isAbsolute(worktree) || basename(path) !== basename(runWorktreePath(runId))) {
      throw new Error(`Unexpected worktree path for run ${runId}: ${worktree}`);
    }

    // An interrupted Git removal can leave a directory with a stale .git file.
    const gitDirectory = spawnSync("git", ["rev-parse", "--resolve-git-dir", join(path, ".git")], { cwd: repository.root });
    if (gitDirectory.error !== undefined) {
      throw new Error(`Could not run Git: ${gitDirectory.error.message}`);
    }
    if (gitDirectory.status !== 128) {
      throw new Error(`Could not verify that no Git repository uses this worktree path: ${path}`);
    }
    rmSync(path, { force: true, recursive: true });
    return;
  }

  const lock = registration.split("\0").find((field) => field === "locked" || field.startsWith("locked "));
  // Older cleanup attempts unlocked before removing the worktree. Require its
  // recorded baseline as proof of ownership when the lock is gone.
  if (lock !== `locked ${lockReason}` && (lock !== undefined || directory === undefined || baseline === undefined)) {
    throw new Error(`Refusing to remove a worktree without the codex-delegate lock: ${worktree}`);
  }
  if (directory !== undefined) {
    verifyWorktree(repository, worktree, baseline);
  }
  removeWorktree(repository, worktree);
}
