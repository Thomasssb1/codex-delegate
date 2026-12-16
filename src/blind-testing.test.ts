import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createBlindWorktree } from "./worktree.js";

test("creates an empty git checkout with no source history when called from inside a project", () => {
  const project = mkdtempSync(join(tmpdir(), "blind-proj-"));
  execFileSync("git", ["init", "--quiet"], { cwd: project });
  writeFileSync(join(project, "secret.txt"), "secret");
  execFileSync("git", ["add", "."], { cwd: project });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"], { cwd: project });
  const callerSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: project }).toString().trim();
  const parent = mkdtempSync(join(tmpdir(), "blind-parent-"));
  const target = join(parent, "checkout");
  const cwd = process.cwd();
  process.chdir(project);
  try {
    const result = createBlindWorktree(target);
    assert.equal(result.blind, true);
    assert.equal(result.worktree, target);
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: target, encoding: "utf8" }).trim(), result.baseline);
    assert.equal(execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: target }).toString().trim(), "true");
    assert.equal(execFileSync("git", ["ls-files"], { cwd: target }).toString().trim(), "");
    assert.deepEqual(readdirSync(target).filter((f) => f !== ".git"), []);
    assert.throws(() => execFileSync("git", ["cat-file", "-e", callerSha], { cwd: target, stdio: "pipe" }));
  } finally {
    process.chdir(cwd);
    rmSync(project, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
  }
});

test("refuses an existing directory without modifying it", () => {
  const dir = mkdtempSync(join(tmpdir(), "blind-exists-"));
  try {
    const existing = join(dir, "taken");
    mkdirSync(existing);
    writeFileSync(join(existing, "keep.txt"), "keep");
    const before = readdirSync(existing).sort();
    assert.throws(() => createBlindWorktree(existing));
    assert.deepEqual(readdirSync(existing).sort(), before);
    assert.equal(readFileSync(join(existing, "keep.txt"), "utf8"), "keep");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
