import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Connection, Session } from "@muse-code/sdk";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { loadAcceptedProviders } from "./providers.js";
import { discoverRepository } from "./repository.js";
import { DEFAULT_SNAPSHOT_LIMITS, createSeededWorktree, removeWorktree, runWorktreePath } from "./worktree.js";
import { delegate } from "./delegate.js";
import type { Provider } from "./provider/provider.js";
import { ProviderRunError } from "./provider/provider.js";
import { createPrompt } from "./prompt.js";
import { listAgents, loadAgent } from "./agents/loader.js";
import {
  DEFAULT_INACTIVITY_TIMEOUT_MS,
  createRunCancellation,
  rejectCancelledRun,
  RunCancelledError,
} from "./cancellation.js";
import { createInteractionResponder, parseInteractionResponse } from "./interaction.js";
import { toMuseApprovalMode } from "./approval-mode.js";
import { parseInactivityTimeout, resolveRunConfiguration } from "./config.js";
import { NESTING_ENV_VAR, isNestedRun, nestedRunRefusal, nestedWorkerEnv } from "./nesting.js";
import { createFailedRunResult, createRunResult } from "./run-result.js";
import {
  failWhenMuseDisconnects,
  failWhenMuseExits,
  museAuthFailureMessage,
  museFailureMessage,
  MuseProvider,
  toApprovalRequest,
} from "./provider/muse.js";
import { resolveTask } from "./task.js";
import { installCodexSkills } from "./codex-skills.js";
import { RunStore, type FinalRunEvent } from "./run-store.js";

const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));

function runGit(cwd: string, arguments_: string[]): void {
  execFileSync("git", arguments_, { cwd, encoding: "utf8" });
}

function createRepository(): string {
  const repository = mkdtempSync(join(tmpdir(), "codex-delegate-"));

  runGit(repository, ["init", "--quiet"]);
  runGit(repository, ["config", "user.email", "test@example.com"]);
  runGit(repository, ["config", "user.name", "Codex Delegate Test"]);
  writeFileSync(join(repository, "README.md"), "Initial commit\n");
  runGit(repository, ["add", "README.md"]);
  runGit(repository, ["commit", "--quiet", "-m", "Initial commit"]);

  return repository;
}

type RepositoryState = {
  head: string;
  indexDiff: Buffer;
  status: string;
  worktreeDiff: Buffer;
};

function captureRepositoryState(repository: string): RepositoryState {
  return {
    head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repository, encoding: "utf8" }),
    indexDiff: execFileSync("git", ["diff", "--cached", "--binary"], { cwd: repository }),
    status: execFileSync("git", ["status", "--porcelain=v1"], { cwd: repository, encoding: "utf8" }),
    worktreeDiff: execFileSync("git", ["diff", "--binary"], { cwd: repository }),
  };
}

function assertRepositoryState(repository: string, expected: RepositoryState): void {
  assert.deepEqual(captureRepositoryState(repository), expected);
}

function createDirtyRepository(): string {
  const repository = createRepository();

  writeFileSync(join(repository, "README.md"), "Staged change\n");
  runGit(repository, ["add", "README.md"]);
  writeFileSync(join(repository, "README.md"), "Staged and unstaged change\n");
  writeFileSync(join(repository, "untracked.txt"), "Caller change\n");

  return repository;
}

function createRepositoryWithTrackedChanges(): string {
  const repository = createRepository();

  writeFileSync(join(repository, "delete.txt"), "Delete me\n");
  writeFileSync(join(repository, "rename-me.txt"), "Rename me\n");
  writeFileSync(join(repository, "binary.bin"), Buffer.from([0x00, 0x01, 0x02]));
  writeFileSync(join(repository, "script.sh"), "#!/bin/sh\necho initial\n");
  runGit(repository, ["add", "delete.txt", "rename-me.txt", "binary.bin", "script.sh"]);
  runGit(repository, ["commit", "--quiet", "-m", "Tracked fixture files"]);

  writeFileSync(join(repository, "README.md"), "Staged change\n");
  runGit(repository, ["add", "README.md"]);
  writeFileSync(join(repository, "README.md"), "Staged and unstaged change\n");
  runGit(repository, ["mv", "rename-me.txt", "renamed.txt"]);
  rmSync(join(repository, "delete.txt"));
  writeFileSync(join(repository, "binary.bin"), Buffer.from([0x00, 0xff, 0x02]));
  chmodSync(join(repository, "script.sh"), 0o755);

  return repository;
}

function runCli(cwd: string, ...arguments_: string[]) {
  return spawnSync(process.execPath, [cliPath, ...arguments_], {
    cwd,
    encoding: "utf8",
  });
}

test("loads accepted providers from JSON", () => {
  assert.deepEqual(loadAcceptedProviders(), ["muse"]);
});

test("creates a prompt from loaded instructions", () => {
  const prompt = createPrompt("Review changes for regressions.", "Review the current changes.");

  assert.match(prompt, /Review changes for regressions\./);
  assert.match(prompt, /Task:\nReview the current changes\./);
});

test("returns baseline and changed files without a patch", () => {
  const result = createRunResult({
    baseline: "abc123",
    changedFiles: ["src/cli.test.ts"],
    providerStderr: "provider diagnostic\n",
    response: "Added a test.",
  });

  assert.deepEqual(result, {
    baseline: "abc123",
    changedFiles: ["src/cli.test.ts"],
    response: "Added a test.",
    stderr: "provider diagnostic\n",
  });
});

test("returns raw diagnostics with a failed JSON result", () => {
  const result = createFailedRunResult("Muse did not complete the turn successfully.", "host warning\n");

  assert.deepEqual(result, {
    error: "Muse did not complete the turn successfully.",
    stderr: "host warning\n",
  });
});

test("preserves a Muse terminal failure's details", () => {
  assert.equal(
    museFailureMessage({
      kind: "completed",
      params: {
        error: {
          kind: "modelError",
          message: "Usage limit exhausted.",
        },
        terminal: "failed",
      },
    }),
    "Muse run failed (modelError): Usage limit exhausted.",
  );
});

test("turn failure reports a Muse transport that closes before completion", async () => {
  let hostExited = false;

  await assert.rejects(
    failWhenMuseDisconnects(Promise.resolve(), () => {
      hostExited = true;
    }),
    /Muse disconnected before the turn completed/,
  );

  assert.equal(hostExited, true);
});

test("turn failure reports a Muse process that exits before completion", async () => {
  let observed: string | undefined;

  await assert.rejects(
    failWhenMuseExits(Promise.resolve({ kind: "cleanShutdown" }), (classification) => {
      observed = classification.kind;
    }),
    /Muse exited before the turn completed \(cleanShutdown\)/,
  );

  assert.equal(observed, "cleanShutdown");
});

test("installs the bundled Codex skills", (context) => {
  const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
  context.after(() => rmSync(codexHome, { force: true, recursive: true }));

  const installation = installCodexSkills({ codexHome });

  assert.deepEqual(installation, {
    installed: ["codex-delegate", "implement-and-test-code", "review-code", "write-blind-tests", "write-informed-tests"],
    skillsDirectory: join(codexHome, "skills"),
  });
  const bundledFile = (name: string, file: string) =>
    readFileSync(new URL(`../skills/${name}/${file}`, import.meta.url), "utf8");
  for (const name of installation.installed) {
    assert.equal(readFileSync(join(installation.skillsDirectory, name, "SKILL.md"), "utf8"), bundledFile(name, "SKILL.md"));
    assert.equal(
      readFileSync(join(installation.skillsDirectory, name, "agents", "openai.yaml"), "utf8"),
      bundledFile(name, "agents/openai.yaml"),
    );
  }
  assert.throws(() => installCodexSkills({ codexHome }), /Codex skills already installed/);

  writeFileSync(join(codexHome, "skills", "codex-delegate", "SKILL.md"), "outdated instructions\n");
  installCodexSkills({ codexHome, force: true });
  assert.equal(
    readFileSync(join(codexHome, "skills", "codex-delegate", "SKILL.md"), "utf8"),
    bundledFile("codex-delegate", "SKILL.md"),
  );
});

test("loads the bundled test-writer agent", () => {
  const agent = loadAgent("/not-a-repository", "test-writer");

  assert.equal(agent.source, "bundled");
  assert.equal(agent.description, "Write tests from a behavioral contract or an existing implementation.");
  assert.equal(agent.provider, "muse");
  assert.equal(agent.approvalMode, "approveForMe");
  assert.match(agent.instructions, /Write tests for the behaviour described in the task\./);
  assert.match(agent.instructions, /"summary": "What you changed"/);
});

test("loads the bundled reviewer agent", () => {
  const agent = loadAgent("/not-a-repository", "reviewer");

  assert.equal(agent.source, "bundled");
  assert.equal(agent.description, "Review the current changes for correctness and regressions.");
  assert.equal(agent.provider, "muse");
  assert.equal(agent.approvalMode, "approveForMe");
  assert.match(agent.instructions, /Do not modify files or commit\./);
  assert.match(agent.instructions, /"verdict": "approved" \| "changes_requested"/);
});

test("lists bundled agents", () => {
  assert.deepEqual(
    listAgents().map(({ name, source }) => ({ name, source })),
    [
      { name: "reviewer", source: "bundled" },
      { name: "test-writer", source: "bundled" },
    ],
  );
});

test("lists available agents through the CLI", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));

  const result = runCli(directory, "agents");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    agents: [
      {
        description: "Review the current changes for correctness and regressions.",
        name: "reviewer",
        source: "bundled",
      },
      {
        description: "Write tests from a behavioral contract or an existing implementation.",
        name: "test-writer",
        source: "bundled",
      },
    ],
  });
});

test("lists a project agent's model", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\nmodel: muse-spark-1.3\n---\nProject instructions\n",
  );

  const result = runCli(repository, "agents");

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { agents: { model?: string; name: string }[] };
  assert.equal(output.agents.find((agent) => agent.name === "test-writer")?.model, "muse-spark-1.3");
});

test("reports invalid project agent profiles with exit code 2", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\nprovider: other\n---\nProject instructions\n",
  );

  const result = runCli(repository, "agents");

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Invalid agent profile .*provider is unsupported: other/);
  const output = JSON.parse(result.stdout) as { error: string };
  assert.match(output.error, /Invalid agent profile .*provider is unsupported: other/);
});

test("uses a project agent before its bundled counterpart", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\n---\nProject instructions\n",
  );

  const agent = loadAgent(repository, "test-writer");

  assert.equal(agent.source, "project");
  assert.equal(agent.instructions, "Project instructions");
});

test("lists project agents and overrides", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\n---\nProject instructions\n",
  );
  writeFileSync(
    join(repository, ".codex-agents", "accessibility.md"),
    "---\nname: accessibility\ndescription: Review accessibility.\n---\nReview the change.\n",
  );

  assert.deepEqual(
    listAgents(repository).map(({ description, name, source }) => ({ description, name, source })),
    [
      { description: "Review accessibility.", name: "accessibility", source: "project" },
      { description: "Review the current changes for correctness and regressions.", name: "reviewer", source: "bundled" },
      { description: "Project test instructions.", name: "test-writer", source: "project" },
    ],
  );
});

test("lists symlinked project agent profiles", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  const profilePath = join(repository, "accessibility-profile.md");
  writeFileSync(
    profilePath,
    "---\nname: accessibility\ndescription: Review accessibility.\n---\nReview the change.\n",
  );
  symlinkSync("../accessibility-profile.md", join(repository, ".codex-agents", "accessibility.md"));

  assert.deepEqual(
    listAgents(repository).map(({ name, source }) => ({ name, source })),
    [
      { name: "accessibility", source: "project" },
      { name: "reviewer", source: "bundled" },
      { name: "test-writer", source: "bundled" },
    ],
  );
});

test("rejects an unknown agent profile", () => {
  assert.throws(() => loadAgent("/not-a-repository", "missing-agent"), /Agent profile not found: missing-agent/);
});

test("rejects removed output metadata", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  const profilePath = join(repository, ".codex-agents", "test-writer.md");

  writeFileSync(
    profilePath,
    "---\nname: test-writer\ndescription: Project test instructions.\noutput: change\n---\nProject instructions\n",
  );
  assert.throws(() => loadAgent(repository, "test-writer"), /unknown front matter key: output/);
});

test("rejects unknown profile metadata", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\nmode: write\n---\nProject instructions\n",
  );

  assert.throws(() => loadAgent(repository, "test-writer"), /unknown front matter key: mode/);
});

test("rejects agent profiles whose name does not match their filename", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: another-agent\ndescription: Project test instructions.\n---\nProject instructions\n",
  );

  assert.throws(() => loadAgent(repository, "test-writer"), /name must match the requested agent: test-writer/);
});

test("rejects agent profiles with an unsupported provider", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\nprovider: other\n---\nProject instructions\n",
  );

  assert.throws(() => loadAgent(repository, "test-writer"), /provider is unsupported: other/);
});

test("accepts Codex approval modes and rejects Muse mode names", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  const profilePath = join(repository, ".codex-agents", "test-writer.md");
  writeFileSync(
    profilePath,
    "---\nname: test-writer\ndescription: Project test instructions.\napprovalMode: alwaysAsk\n---\nProject instructions\n",
  );

  assert.equal(loadAgent(repository, "test-writer").approvalMode, "alwaysAsk");

  writeFileSync(
    profilePath,
    "---\nname: test-writer\ndescription: Project test instructions.\napprovalMode: denyUnmatched\n---\nProject instructions\n",
  );

  assert.equal(loadAgent(repository, "test-writer").approvalMode, "denyUnmatched");
});

test("maps the denyUnmatched approval mode to Muse", () => {
  assert.equal(toMuseApprovalMode("denyUnmatched"), "denyUnmatched");
});

test("defaults a run to approveForMe", () => {
  const configuration = resolveRunConfiguration("/not-a-repository", {
    description: "Profile instructions.",
    instructions: "Do the task.",
    name: "test-writer",
    source: "project",
  });

  assert.equal(configuration.muse.approvalMode, "approveForMe");
});

function approvalRequest() {
  return {
    approvalId: "approval",
    choices: [
      { choiceId: "allow", decision: "approved", label: "Allow" },
      { acceptsFeedback: true, choiceId: "deny", decision: "denied", label: "Deny" },
    ],
    kind: "approval" as const,
    requirementId: { approvalId: "approval", sourceIndex: 1 },
    toolName: "shell",
    turnId: "turn",
  };
}

function userInputRequest() {
  return {
    kind: "userInput" as const,
    questions: [
      {
        header: "Colour",
        id: "colour",
        options: [{ label: "Blue" }, { label: "Red" }],
        question: "Which colour?",
        selection: { mode: "single" as const },
      },
      {
        header: "Features",
        id: "features",
        options: [{ label: "Fast" }, { label: "Small" }],
        question: "Which features?",
        selection: { maxSelections: 2, minSelections: 1, mode: "multiple" as const },
      },
    ],
    toolName: "ask_user",
    turnId: "turn",
    userInputId: "input",
  };
}

function createRunStore(context: TestContext, repositoryRoot = createRepository()) {
  const repository = discoverRepository(repositoryRoot);
  const runId = randomUUID();
  const worktree = runWorktreePath(runId);
  context.after(() => {
    rmSync(worktree, { force: true, recursive: true });
    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  const store = RunStore.create(runId, {
    configuration: resolveRunConfiguration(repositoryRoot, loadAgent(repositoryRoot, "test-writer")),
    prompt: "Write a test.",
    repository,
    worktree,
  });
  return { repository, runId, store, worktree };
}

test("queues simultaneous requests and recovers each answer by run ID", async (context) => {
  const { repository, runId, store } = createRunStore(context);
  const cancellation = createRunCancellation();
  context.after(() => cancellation.dispose());
  const request = createInteractionResponder(store, cancellation);
  const caller = RunStore.open(repository, runId);
  const approval = request(approvalRequest());
  const question = request(userInputRequest());

  const first = await caller.waitForNextEvent();
  assert.equal(first.type, "interaction_required");
  assert.deepEqual(first.interaction, approvalRequest());
  caller.writeResponse(first.sequence, parseInteractionResponse('{"choiceId":"deny","feedback":"Try again."}', first.interaction));
  assert.deepEqual(await approval, { choiceId: "deny", feedback: "Try again.", kind: "approval" });

  const second = await caller.waitForNextEvent(first.sequence);
  assert.equal(second.type, "interaction_required");
  assert.deepEqual(second.interaction, userInputRequest());
  assert.ok(second.sequence > first.sequence);
  const answers = [
    { questionId: "colour", selectedLabel: "Blue" },
    { questionId: "features", selectedLabels: ["Fast", "Small"] },
  ];
  caller.writeResponse(second.sequence, parseInteractionResponse(JSON.stringify({ answers }), second.interaction));
  assert.deepEqual(await question, { answers, kind: "userInput" });
  assert.equal(caller.event().status, "running");
});

for (const interaction of [approvalRequest(), userInputRequest()]) {
  test(`worker exits when Muse disconnects with a pending ${interaction.kind} request`, (context) => {
    const { repository, runId, store, worktree } = createRunStore(context);
    context.after(() => rmSync(worktree, { force: true, recursive: true }));

    // Only replace Muse. The real worker must publish the failure and exit without a reply.
    const disconnect = join(store.directory, "disconnect.mjs");
    writeFileSync(disconnect, `
      import { MuseProvider } from "${new URL("./provider/muse.js", import.meta.url)}";
      import { RunStore } from "${new URL("./run-store.js", import.meta.url)}";
      const store = RunStore.open(${JSON.stringify(repository)}, "${runId}");
      MuseProvider.prototype.run = async ({ requestInteraction }) => {
        void requestInteraction(${JSON.stringify(interaction)}).catch(() => {});
        await store.waitForNextEvent();
        throw new Error("Muse disconnected during interaction");
      };
    `);

    const worker = spawnSync(process.execPath, ["--import", disconnect, cliPath, "run-worker", runId], {
      cwd: repository.root,
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.ifError(worker.error);
    assert.equal(worker.status, 4, worker.stderr);
    const event = store.event();
    assert.equal(event.status, "failed");
    assert.equal(event.result.error, "Muse disconnected during interaction");
  });
}

test("forwards each stage of a compound Muse command with its arguments and current choices", async (context) => {
  const incoming = new PassThrough({ encoding: "utf8" });
  const connection = new Connection({
    incoming,
    async write(chunk) {
      const { id, params } = JSON.parse(chunk);
      incoming.write(JSON.stringify({ jsonrpc: "2.0", id, result: { ...params, terminal: false } }) + "\n");
    },
  });
  context.after(() => { incoming.end(); });
  const session = new Session({ sessionId: "session", connection, durability: { kind: "durable" } });
  const requests: ReturnType<typeof toApprovalRequest>[] = [];
  session.onApproval((approval) => {
    const request = toApprovalRequest(approval);
    requests.push(request);
    return { choiceId: request.choices[0].choiceId };
  });

  const position = { id: "event", sequence: 1 };
  const command = "ls | head";
  const common = {
    approvalId: "approval",
    sessionId: "session",
    sourceRange: { first: position, last: position, stream: { id: "session", kind: "session" } },
    subject: { kind: "shell", command },
  };
  const first = { approvalId: common.approvalId, sourceIndex: 0 };
  const second = { ...first, sourceIndex: 1 };
  const choice = { choiceId: "allow_once", decision: "approved", label: "Allow once", scope: "once" };
  const rawArgs = JSON.stringify({ command });
  await session.apply({
    method: "approval/requested",
    params: {
      ...common, currentRequirementId: first, availableChoices: [choice], rawArgs, toolName: "bash",
      itemId: "item", turnId: "turn", taskId: "task", toolCallId: "call", viewCursor: "1",
      judgeEscalated: false, protectedWrite: false,
    },
  }).io;
  const nextChoice = { ...choice, choiceId: "reject", decision: "denied", label: "Reject" };
  await session.apply({
    method: "approval/updated",
    params: {
      ...common, currentRequirementId: second, availableChoices: [nextChoice], viewCursor: "2",
      change: { kind: "stageResolved", requirementId: first },
    },
  }).io;
  assert.deepEqual(requests.map(({ requirementId, rawArgs, choices }) => ({ requirementId, rawArgs, choices })), [
    { requirementId: first, rawArgs, choices: [choice] },
    { requirementId: second, rawArgs, choices: [nextChoice] },
  ]);
});

async function createCompletedRun(
  context: TestContext,
  edit = (worker: string) => writeFileSync(join(worker, "worker.txt"), "worker\n"),
  repositoryRoot = createRepository(),
) {
  const run = createRunStore(context, repositoryRoot);
  const result = await delegate({
    prompt: "Write a test.",
    provider: {
      async run({ workspaceRoot }) {
        edit(workspaceRoot);
        return { response: "Done.", stderr: "" };
      },
    },
    repository: run.repository,
    signal: new AbortController().signal,
    worktree: run.worktree,
  });
  return { ...run, final: run.store.finish(createRunResult(result)) };
}

function runWorkerTest(cwd: string, file: string) {
  // Avoid inheriting the outer Node test runner's child process context.
  execFileSync(process.execPath, ["--test", file], { cwd, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
}

test("leaves completed work inspectable and testable before apply", async (context) => {
  const repositoryRoot = createRepository();
  writeFileSync(join(repositoryRoot, "double.mjs"), "export const double = n => n * 2;\n");
  runGit(repositoryRoot, ["add", "double.mjs"]);
  const sourceState = captureRepositoryState(repositoryRoot);
  const { final, store, worktree, runId } = await createCompletedRun(context, (worker) => {
    writeFileSync(
      join(worker, "double.test.mjs"),
      'import assert from "node:assert/strict";\nimport { double } from "./double.mjs";\nassert.equal(double(3), 6);\n',
    );
  }, repositoryRoot);

  assert.equal(final.worktreeRetained, true);
  assert.deepEqual(final.result.changedFiles, ["double.test.mjs"]);
  assert.equal("patch" in final.result, false);
  assert.deepEqual(JSON.parse(readFileSync(join(store.directory, "result.json"), "utf8")), final);
  assert.deepEqual(JSON.parse(runCli(repositoryRoot, "result", runId).stdout), final);
  runWorkerTest(final.worktree, "double.test.mjs");

  const check = runCli(repositoryRoot, "apply", runId, "--check");

  assert.equal(check.status, 0, check.stderr);
  assert.deepEqual(JSON.parse(check.stdout), { runId, status: "checked" });
  assertRepositoryState(repositoryRoot, sourceState);
  assert.equal(existsSync(worktree), true);
});

test("applies only the worker delta without staging caller changes", async (context) => {
  const repositoryRoot = createDirtyRepository();
  const sourceState = captureRepositoryState(repositoryRoot);
  const { runId, worktree } = await createCompletedRun(context, (worker) => {
    writeFileSync(join(worker, "worker.txt"), "worker\n");
    writeFileSync(join(worker, "binary.bin"), Buffer.from([0, 1, 255]));
  }, repositoryRoot);
  writeFileSync(join(worktree, "test-report.txt"), "generated during verification\n");

  const applied = runCli(repositoryRoot, "apply", runId);

  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout), { runId, status: "applied" });
  assert.equal(readFileSync(join(repositoryRoot, "worker.txt"), "utf8"), "worker\n");
  assert.deepEqual(readFileSync(join(repositoryRoot, "binary.bin")), Buffer.from([0, 1, 255]));
  assert.equal(existsSync(join(repositoryRoot, "test-report.txt")), false);
  assert.equal(readFileSync(join(repositoryRoot, "untracked.txt"), "utf8"), "Caller change\n");
  const after = captureRepositoryState(repositoryRoot);
  assert.deepEqual(after.indexDiff, sourceState.indexDiff);
  assert.deepEqual(after.worktreeDiff, sourceState.worktreeDiff);
  assert.equal(after.head, sourceState.head);
  assert.equal(existsSync(worktree), true);
});

test("requires review of unstaged worker edits before applying revised files", async (context) => {
  const { repository, runId, worktree } = await createCompletedRun(context);
  writeFileSync(join(worktree, "worker.txt"), "revised\n");
  assert.notEqual(runCli(repository.root, "apply", runId).status, 0);
  assert.equal(existsSync(join(repository.root, "worker.txt")), false);

  runGit(worktree, ["add", "worker.txt"]);
  assert.equal(runCli(repository.root, "apply", runId).status, 0);
  assert.equal(readFileSync(join(repository.root, "worker.txt"), "utf8"), "revised\n");
});

test("removes the retained worktree on cleanup after completion", async (context) => {
  const { repository, runId, worktree, final } = await createCompletedRun(context);
  const cleanup = runCli(repository.root, "cleanup", runId);

  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.equal(existsSync(worktree), false);
  const cleaned = JSON.parse(cleanup.stdout) as FinalRunEvent;
  assert.equal(cleaned.worktreeRetained, false);
  assert.deepEqual(cleaned.result, final.result);
  assert.equal(runCli(repository.root, "apply", runId).status, 2);
  assert.equal(runCli(repository.root, "cleanup", runId).status, 0);
  assert.deepEqual(JSON.parse(runCli(repository.root, "result", runId).stdout), cleaned);
});

test("cleans up Git's locked registration if the temporary directory disappears", async (context) => {
  const { repository, runId, worktree } = await createCompletedRun(context);
  const registrations = () => execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repository.root,
    encoding: "utf8",
  });
  rmSync(worktree, { recursive: true });
  assert.ok(registrations().includes(runId));
  assert.equal(runCli(repository.root, "apply", runId).status, 2);
  assert.equal(runCli(repository.root, "cleanup", runId).status, 0);
  assert.ok(!registrations().includes(runId));
});

test("refuses to apply or remove a replacement checkout at the worker path", async (context) => {
  const { repository, runId, worktree, final, store } = await createCompletedRun(context);
  removeWorktree(repository, worktree);
  runGit(repository.root, ["worktree", "add", "--quiet", "--detach", worktree, "HEAD"]);
  writeFileSync(join(worktree, "keep.txt"), "unrelated\n");

  for (const action of ["apply", "cleanup"]) {
    assert.notEqual(runCli(repository.root, action, runId).status, 0);
  }
  assert.equal(readFileSync(join(worktree, "keep.txt"), "utf8"), "unrelated\n");
  assert.deepEqual(store.event(), final);
});

test("cleans up an already unlocked retained worktree with the recorded baseline and preserves the final result", async (context) => {
  const { repository, runId, worktree, final } = await createCompletedRun(context);
  runGit(repository.root, ["worktree", "unlock", worktree]);

  const cleanup = runCli(repository.root, "cleanup", runId);

  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.equal(existsSync(worktree), false);
  const cleaned = JSON.parse(cleanup.stdout) as FinalRunEvent;
  assert.equal(cleaned.worktreeRetained, false);
  assert.deepEqual(cleaned.result, final.result);
  assert.deepEqual(JSON.parse(runCli(repository.root, "result", runId).stdout), cleaned);
});

test("cleans up a retained worktree directory with a stale .git after Git drops its registration", async (context) => {
  const { repository, runId, worktree, final } = await createCompletedRun(context);
  const aside = `${worktree}-aside`;
  context.after(() => rmSync(aside, { force: true, recursive: true }));
  runGit(repository.root, ["worktree", "unlock", worktree]);
  renameSync(worktree, aside);
  try {
    runGit(repository.root, ["worktree", "prune", "--expire", "now"]);
  } finally {
    renameSync(aside, worktree);
  }
  assert.equal(existsSync(join(worktree, ".git")), true);
  assert.ok(!execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repository.root,
    encoding: "utf8",
  }).includes(runId));

  const cleanup = runCli(repository.root, "cleanup", runId);

  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.equal(existsSync(worktree), false);
  const cleaned = JSON.parse(cleanup.stdout) as FinalRunEvent;
  assert.equal(cleaned.worktreeRetained, false);
  assert.deepEqual(cleaned.result, final.result);
});

test("refuses to remove a fresh standalone repository at the retained worktree path and keeps the saved event", async (context) => {
  const { repository, runId, worktree, final, store } = await createCompletedRun(context);
  removeWorktree(repository, worktree);
  mkdirSync(worktree);
  runGit(worktree, ["init", "--quiet"]);
  writeFileSync(join(worktree, "keep.txt"), "unrelated\n");

  const cleanup = runCli(repository.root, "cleanup", runId);

  assert.equal(cleanup.status, 4);
  assert.match(cleanup.stderr, /Git repository/);
  assert.equal(readFileSync(join(worktree, "keep.txt"), "utf8"), "unrelated\n");
  assert.ok(existsSync(join(worktree, ".git")));
  assert.deepEqual(store.event(), final);
});

test("only allows cleanup after a failed run finishes", (context) => {
  const { repository, runId, store, worktree } = createRunStore(context);
  createSeededWorktree(repository, worktree);
  writeFileSync(join(worktree, "partial.txt"), "partial\n");
  assert.equal(runCli(repository.root, "cleanup", runId).status, 2);
  assert.equal(existsSync(worktree), true);
  const failed = {
    result: { error: "The provider failed.", stderr: "diagnostic\n" },
    runId,
    status: "failed" as const,
    type: "final_result" as const,
    worktree,
    worktreeRetained: true,
  };
  store.writeFinal(failed);
  assert.equal(runCli(repository.root, "apply", runId).status, 2);

  const cleanup = runCli(repository.root, "cleanup", runId);

  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.equal(existsSync(worktree), false);
  const cleaned = JSON.parse(cleanup.stdout) as FinalRunEvent;
  assert.equal(cleaned.worktreeRetained, false);
  assert.equal(cleaned.result.error, "The provider failed.");
  assert.deepEqual(JSON.parse(runCli(repository.root, "result", runId).stdout), cleaned);
});

test("rejects apply when caller changes conflict", async (context) => {
  const { repository, runId, worktree } = await createCompletedRun(context, (worker) => {
    writeFileSync(join(worker, "README.md"), "worker\n");
    writeFileSync(join(worker, "another.txt"), "otherwise applicable\n");
  });
  const repositoryRoot = repository.root;
  writeFileSync(join(repositoryRoot, "README.md"), "caller\n");
  const sourceState = captureRepositoryState(repositoryRoot);

  const check = runCli(repositoryRoot, "apply", runId, "--check");

  assert.notEqual(check.status, 0);
  assert.match(check.stderr, /README\.md/);

  const applied = runCli(repositoryRoot, "apply", runId);

  assert.notEqual(applied.status, 0);
  assertRepositoryState(repositoryRoot, sourceState);
  assert.equal(existsSync(worktree), true);
});

test("rejects handoff from another checkout", async (context) => {
  const { repository, runId, worktree } = await createCompletedRun(context);
  const sibling = join(tmpdir(), `codex-delegate-sibling-${randomUUID()}`);
  context.after(() => rmSync(sibling, { recursive: true, force: true }));
  runGit(repository.root, ["worktree", "add", "--quiet", "--detach", sibling, "HEAD"]);

  const applied = runCli(sibling, "apply", runId);

  assert.equal(applied.status, 2);
  assert.match(applied.stderr, /Use the original checkout/);

  const cleanup = runCli(sibling, "cleanup", runId);

  assert.equal(cleanup.status, 2);
  assert.match(cleanup.stderr, /Use the original checkout/);
  assert.equal(existsSync(worktree), true);
});

test("validate runs the command with current tracked edits and proposed tests together", async (context) => {
  const repositoryRoot = createRepository();
  writeFileSync(join(repositoryRoot, "double.mjs"), "export const double = n => n * 2;\n");
  runGit(repositoryRoot, ["add", "double.mjs"]);
  runGit(repositoryRoot, ["commit", "--quiet", "-m", "Add implementation"]);
  const { runId, worktree } = await createCompletedRun(
    context,
    (worker) => {
      writeFileSync(
        join(worker, "double.test.mjs"),
        'import assert from "node:assert/strict";\nimport { double } from "./double.mjs";\nassert.equal(double(3), 9);\n',
      );
    },
    repositoryRoot,
  );

  writeFileSync(join(repositoryRoot, "double.mjs"), "export const double = n => n * 3;\n");
  assert.match(readFileSync(join(worktree, "double.mjs"), "utf8"), /n \* 2/);
  const callerState = captureRepositoryState(repositoryRoot);
  const workerState = captureRepositoryState(worktree);
  const registrations = () =>
    execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repositoryRoot, encoding: "utf8" });
  const beforeWorktrees = registrations();

  const result = runCli(repositoryRoot, "validate", runId, "--", process.execPath, "double.test.mjs");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { runId, status: "passed", exitCode: 0 });
  assertRepositoryState(repositoryRoot, callerState);
  assertRepositoryState(worktree, workerState);
  assert.equal(existsSync(join(repositoryRoot, "double.test.mjs")), false);
  assert.equal(registrations(), beforeWorktrees);
});

test("validate propagates a nonzero exit and cleans up without touching caller or worker", async (context) => {
  const { repository, runId, worktree } = await createCompletedRun(context);
  const repositoryRoot = repository.root;
  const callerState = captureRepositoryState(repositoryRoot);
  const workerState = captureRepositoryState(worktree);
  const registrations = () =>
    execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repositoryRoot, encoding: "utf8" });
  const beforeWorktrees = registrations();

  const result = runCli(repositoryRoot, "validate", runId, "--", process.execPath, "-e", "process.exit(3)");

  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { runId, status: "failed", exitCode: 3 });
  assertRepositoryState(repositoryRoot, callerState);
  assertRepositoryState(worktree, workerState);
  assert.equal(existsSync(join(repositoryRoot, "worker.txt")), false);
  assert.equal(existsSync(worktree), true);
  assert.equal(registrations(), beforeWorktrees);
});

test("rejects removed change rules", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));

  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\nchanges:\n  allow:\n    - src/**/*.test.ts\n---\nProject instructions\n",
  );
  assert.throws(() => loadAgent(repository, "test-writer"), /unknown front matter key: changes/);
});

test("resolves repository configuration with CLI and profile precedence", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  writeFileSync(
    join(repository, ".codex-delegate.yml"),
    [
      "defaultProvider: muse",
      "inactivityTimeout: 45s",
      "snapshot:",
      "  includeUntracked: false",
      "  maxFiles: 7",
      "  maxBytes: 4096",
      "muse:",
      "  binary: ./configured-muse",
      "  model: configured-model",
      "  approvalMode: denyUnmatched",
      "",
    ].join("\n"),
  );

  const profile = {
    approvalMode: "denyUnmatched" as const,
    description: "Profile instructions.",
    instructions: "Do the task.",
    model: "profile-model",
    name: "test-writer",
    provider: "muse",
    source: "project" as const,
  };
  const configured = resolveRunConfiguration(repository, profile);
  const overridden = resolveRunConfiguration(repository, profile, {
    allowAll: true,
    approvalMode: "fullAccess",
    model: "cli-model",
    provider: "muse",
    timeoutMs: parseInactivityTimeout("2m"),
  });

  assert.deepEqual(configured, {
    inactivityTimeoutMs: 45_000,
    muse: {
      approvalMode: "denyUnmatched",
      binary: "muse",
      model: "profile-model",
    },
    provider: "muse",
    snapshotLimits: {
      includeUntracked: false,
      maxBytes: 4096,
      maxFiles: 7,
    },
  });
  assert.equal(overridden.inactivityTimeoutMs, 120_000);
  assert.equal(overridden.muse.approvalMode, "fullAccess");
  assert.equal(overridden.muse.binary, "muse");
  assert.equal(overridden.muse.model, "cli-model");

  const trusted = resolveRunConfiguration(repository, profile, { allowRepoMuseBinary: true });
  assert.equal(trusted.muse.binary, "./configured-muse");
});

test("rejects invalid configuration and unguarded full access", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  const profile = {
    description: "Profile instructions.",
    instructions: "Do the task.",
    name: "test-writer",
    source: "project" as const,
  };

  assert.throws(
    () => resolveRunConfiguration(repository, profile, { approvalMode: "fullAccess" }),
    /approvalMode=fullAccess requires --allow-all/,
  );
  assert.throws(() => parseInactivityTimeout("20"), /positive duration/);

  writeFileSync(join(repository, ".codex-delegate.yml"), "unknown: value\n");

  assert.throws(() => resolveRunConfiguration(repository, profile), /unknown root key: unknown/);
});

test("cancels a run after its inactivity deadline elapses", async () => {
  const cancellation = createRunCancellation(1, new EventEmitter());
  cancellation.onActivity();

  await new Promise<void>((resolve) => cancellation.signal.addEventListener("abort", () => resolve(), { once: true }));

  assert.equal(cancellation.signal.reason instanceof RunCancelledError, true);
  assert.equal(cancellation.signal.reason.cause, "inactivity");
  cancellation.dispose();
});

test("resets the inactivity deadline when the provider reports activity", async () => {
  const cancellation = createRunCancellation(100, new EventEmitter());
  await new Promise((resolve) => setTimeout(resolve, 60));
  cancellation.onActivity();
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(cancellation.signal.aborted, false);
  cancellation.dispose();
});

test("pauses the inactivity deadline while Codex answers Muse", async () => {
  const cancellation = createRunCancellation(10, new EventEmitter());
  cancellation.onActivity();
  cancellation.pause();

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(cancellation.signal.aborted, false);
  cancellation.dispose();
});

test("waits for every pending Muse interaction before resuming the inactivity deadline", async () => {
  const cancellation = createRunCancellation(10, new EventEmitter());
  cancellation.onActivity();
  cancellation.pause();
  cancellation.pause();
  cancellation.resume();

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(cancellation.signal.aborted, false);
  cancellation.resume();
  await new Promise<void>((resolve) => cancellation.signal.addEventListener("abort", () => resolve(), { once: true }));
  assert.equal(cancellation.signal.reason instanceof RunCancelledError, true);
  assert.equal(cancellation.signal.reason.cause, "inactivity");
  cancellation.dispose();
});

test("preserves cancellation when closing Muse makes a session operation fail", async () => {
  for (const cause of ["inactivity", "signal"] as const) {
    const controller = new AbortController();
    const provider = new MuseProvider();
    const unsafeProvider = provider as unknown as { runTurn(): Promise<never> };
    unsafeProvider.runTurn = async () => {
      controller.abort(new RunCancelledError(cause));
      throw new Error("Muse transport closed.");
    };

    await assert.rejects(
      provider.run({
        prompt: "Do the task.",
        signal: controller.signal,
        workspaceRoot: process.cwd(),
      }),
      (error: unknown) => error instanceof RunCancelledError && error.cause === cause,
    );
  }
});

test("cancels a run when it receives SIGINT", () => {
  const signals = new EventEmitter();
  const cancellation = createRunCancellation(60_000, signals);

  signals.emit("SIGINT");

  assert.equal(cancellation.signal.reason instanceof RunCancelledError, true);
  assert.equal(cancellation.signal.reason.cause, "signal");
  cancellation.dispose();
});

test("rejects unsafe agent names", () => {
  assert.throws(() => loadAgent("/not-a-repository", "../outside"), /Invalid agent name: \.\.\/outside/);
});

test("rejects providers other than Muse", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));

  const result = runCli(repository, "run", "Write a test", "--provider", "other");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported provider: other\. Supported providers: muse\./);
  const output = JSON.parse(result.stdout) as { result: Record<string, unknown>; type: string };
  assert.equal(output.type, "final_result");
  assert.match(output.result.error as string, /Unsupported provider: other\. Supported providers: muse\./);
  assert.equal(output.result.stderr, "");
});

test("shows run help without a JSON error result", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));

  const result = runCli(repository, "run", "--help");

  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage: codex-delegate run/);
  assert.doesNotMatch(result.stdout, /"error"/);
  assert.equal(result.stderr, "");
});

test("requires one non-empty task source", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));

  const result = runCli(repository, "run", "--provider", "muse");

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Supply a task as a positional argument or --task file/);
});

test("resolves positional and file task input", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  const taskPath = join(directory, "task.md");
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  writeFileSync(taskPath, "A task from a file.\n");

  assert.deepEqual(
    resolveTask({
      agent: "custom-agent",
      positional: "A positional task.",
    }),
    { agent: "custom-agent", task: "A positional task." },
  );
  assert.deepEqual(
    resolveTask({
      positional: "custom-agent",
      taskPath,
    }),
    { agent: "custom-agent", task: "A task from a file.\n" },
  );
});

test("rejects ambiguous, empty, and invalid task sources", () => {
  assert.throws(
    () => resolveTask({ positional: "task", agent: "agent", taskPath: "task.md" }),
    /only one positional agent name/,
  );
  assert.throws(
    () => resolveTask({}),
    /positional argument or --task file/,
  );
  assert.throws(
    () => resolveTask({ positional: "   " }),
    /must be non-empty/,
  );
});

test("accepts file task input before repository discovery", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  const taskPath = join(directory, "task.md");
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  writeFileSync(taskPath, "A task from a file.\n");

  const fileResult = runCli(directory, "run", "test-writer", "--task", taskPath, "--provider", "muse");

  assert.equal(fileResult.status, 5);
  assert.match(fileResult.stderr, /Run codex-delegate from inside a non-bare Git worktree/);
});

test("does not drain stdin when a task is supplied outside stdin", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));

  for (const arguments_ of [
    ["run", "A positional task.", "--provider", "muse"],
    ["run", "test-writer", "--task", join(directory, "task.md"), "--provider", "muse"],
  ]) {
    writeFileSync(join(directory, "task.md"), "A task from a file.\n");
    const child = spawn(process.execPath, [cliPath, ...arguments_], {
      cwd: directory,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error("CLI waited for EOF on stdin."));
      }, 1_000);
      child.once("close", (code) => {
        clearTimeout(timeout);
        resolve(code);
      });
    });

    assert.equal(exitCode, 5);
    assert.match(stderr, /Run codex-delegate from inside a non-bare Git worktree/);
  }
});

test("discovers the Git root from a nested directory", (context) => {
  const repository = createRepository();
  const nestedDirectory = join(repository, "nested");
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(nestedDirectory);

  assert.equal(discoverRepository(nestedDirectory).root, realpathSync(repository));
});

test("rejects a Git repository without a HEAD commit", (context) => {
  const repository = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  runGit(repository, ["init", "--quiet"]);

  const result = runCli(repository, "run", "Write a test", "--provider", "muse");

  assert.equal(result.status, 5);
  assert.match(result.stderr, /The Git repository must have a valid HEAD commit\./);
});

test("returns a JSON failure result by default when repository discovery fails", (context) => {
  const repository = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  runGit(repository, ["init", "--quiet"]);

  const result = runCli(repository, "run", "Write a test", "--provider", "muse");

  assert.equal(result.status, 5);
  const output = JSON.parse(result.stdout) as { result: Record<string, unknown>; type: string };
  assert.equal(output.type, "final_result");
  assert.equal(output.result.error, "The Git repository must have a valid HEAD commit.");
  assert.equal(output.result.stderr, "");
  assert.match(result.stderr, /The Git repository must have a valid HEAD commit\./);
});

test(
  "runs real Muse tests in the worker before applying them to the caller",
  { skip: process.env.MUSE_E2E !== "1" },
  (context) => {
    const repository = createRepository();
    writeFileSync(join(repository, "double.mjs"), "export const double = n => n * 2;\n");
    runGit(repository, ["add", "double.mjs"]);
    const initialState = captureRepositoryState(repository);

    const result = runCli(
      repository,
      "run",
      "Use your file editor to create only double.test.mjs. Use node:test to check that the named export double from ./double.mjs returns 6 for 3. No shell commands or questions are needed.",
      "test-writer",
      "--provider",
      "muse",
      "--approval-mode",
      "denyUnmatched",
      "--timeout",
      "90s",
    );

    const output = JSON.parse(result.stdout) as FinalRunEvent;
    const { runId } = output;
    context.after(() => {
      if (output.worktreeRetained && existsSync(output.worktree)) {
        runCli(repository, "cleanup", runId);
      }
      rmSync(repository, { force: true, recursive: true });
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(output.type, "final_result", result.stdout);
    assert.equal(output.status, "completed");
    assert.equal(output.worktreeRetained, true);
    assert.equal(existsSync(output.worktree), true);
    assert.equal(output.result.error, undefined);
    assert.equal(typeof output.result.response, "string");
    assert.equal(typeof output.result.stderr, "string");
    assert.deepEqual(output.result.changedFiles, ["double.test.mjs"]);
    runWorkerTest(output.worktree, "double.test.mjs");
    assert.equal(runCli(repository, "apply", runId, "--check").status, 0);
    assert.deepEqual(JSON.parse(runCli(repository, "result", output.runId).stdout), output);
    assertRepositoryState(repository, initialState);
    assert.equal(runCli(repository, "apply", runId).status, 0);
    runWorkerTest(repository, "double.test.mjs");
    assert.equal(runCli(repository, "cleanup", runId).status, 0);
    assert.equal(
      execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repository, encoding: "utf8" })
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length,
      1,
    );
  },
);

test("accepts uncommitted changes for a later worker snapshot", (context) => {
  const repository = createDirtyRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));

  assert.equal(discoverRepository(repository).root, realpathSync(repository));
});

test("seeds a worker with caller changes without changing the caller", (context) => {
  const repositoryRoot = createDirtyRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  const sourceState = captureRepositoryState(repositoryRoot);

  const snapshot = createSeededWorktree(repository, worktree);

  assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "Staged and unstaged change\n");
  assert.equal(existsSync(join(worktree, "untracked.txt")), false);
  assert.notEqual(snapshot.baseline, repository.head);
  assertRepositoryState(repositoryRoot, sourceState);

  writeFileSync(join(worktree, "agent.test.ts"), "export {};\n");
  runGit(worktree, ["add", "agent.test.ts"]);
  const workerPatch = execFileSync("git", ["diff", "--binary", snapshot.baseline], {
    cwd: worktree,
    encoding: "utf8",
  });

  assert.match(workerPatch, /agent\.test\.ts/);
  assert.doesNotMatch(workerPatch, /Staged and unstaged change/);
  assert.doesNotMatch(workerPatch, /untracked\.txt/);
});

test("seeds staged and unstaged tracked changes into the worker", (context) => {
  const repositoryRoot = createRepositoryWithTrackedChanges();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  const sourceState = captureRepositoryState(repositoryRoot);

  createSeededWorktree(repository, worktree, { includeUntracked: true, maxBytes: 52_428_800, maxFiles: 10_000 });

  assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "Staged and unstaged change\n");
  assert.equal(existsSync(join(worktree, "delete.txt")), false);
  assert.equal(existsSync(join(worktree, "rename-me.txt")), false);
  assert.equal(readFileSync(join(worktree, "renamed.txt"), "utf8"), "Rename me\n");
  assert.deepEqual(readFileSync(join(worktree, "binary.bin")), Buffer.from([0x00, 0xff, 0x02]));
  assert.equal(statSync(join(worktree, "script.sh")).mode & 0o111, 0o111);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("copies non-ignored untracked files and safe symlinks into the worker", (context) => {
  const repositoryRoot = createRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  writeFileSync(join(repositoryRoot, ".gitignore"), "ignored.txt\n");
  runGit(repositoryRoot, ["add", ".gitignore"]);
  runGit(repositoryRoot, ["commit", "--quiet", "-m", "Ignore fixture file"]);
  mkdirSync(join(repositoryRoot, "nested"));
  writeFileSync(join(repositoryRoot, "nested", "included.txt"), "Included\n");
  writeFileSync(join(repositoryRoot, "ignored.txt"), "Ignored\n");
  symlinkSync("nested/included.txt", join(repositoryRoot, "included-link"));
  const sourceState = captureRepositoryState(repositoryRoot);

  createSeededWorktree(repository, worktree, { includeUntracked: true, maxBytes: 52_428_800, maxFiles: 10_000 });

  assert.equal(readFileSync(join(worktree, "nested", "included.txt"), "utf8"), "Included\n");
  assert.equal(readlinkSync(join(worktree, "included-link")), "nested/included.txt");
  assert.equal(existsSync(join(worktree, "ignored.txt")), false);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("can exclude untracked files from a worker snapshot", (context) => {
  const repositoryRoot = createDirtyRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  createSeededWorktree(repository, worktree, { includeUntracked: false, maxBytes: 52_428_800, maxFiles: 10_000 });

  assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "Staged and unstaged change\n");
  assert.equal(existsSync(join(worktree, "untracked.txt")), false);
});

test("copies an untracked symlink to a tracked file whose name starts with two dots", (context) => {
  const repositoryRoot = createRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  writeFileSync(join(repositoryRoot, "..config"), "Configuration\n");
  runGit(repositoryRoot, ["add", "..config"]);
  runGit(repositoryRoot, ["commit", "--quiet", "-m", "Add configuration fixture"]);
  symlinkSync("..config", join(repositoryRoot, "config-link"));
  const sourceState = captureRepositoryState(repositoryRoot);

  createSeededWorktree(repository, worktree, { includeUntracked: true, maxBytes: 52_428_800, maxFiles: 10_000 });

  assert.equal(readlinkSync(join(worktree, "config-link")), "..config");
  assert.equal(readFileSync(join(worktree, "config-link"), "utf8"), "Configuration\n");
  assertRepositoryState(repositoryRoot, sourceState);
});

test("rejects untracked snapshots that exceed a file or byte limit", (context) => {
  const repositoryRoot = createRepository();
  const fileLimitWorktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const byteLimitWorktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(fileLimitWorktree)) {
      removeWorktree(repository, fileLimitWorktree);
    }

    if (existsSync(byteLimitWorktree)) {
      removeWorktree(repository, byteLimitWorktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  writeFileSync(join(repositoryRoot, "one.txt"), "one\n");
  writeFileSync(join(repositoryRoot, "two.txt"), "two\n");
  const sourceState = captureRepositoryState(repositoryRoot);

  assert.throws(
    () => createSeededWorktree(repository, fileLimitWorktree, { includeUntracked: true, maxBytes: 10, maxFiles: 1 }),
    /Untracked snapshot has 2 files, exceeding the limit of 1\./,
  );
  assert.equal(existsSync(fileLimitWorktree), false);

  assert.throws(
    () => createSeededWorktree(repository, byteLimitWorktree, { includeUntracked: true, maxBytes: 7, maxFiles: 2 }),
    /Untracked snapshot has 8 bytes, exceeding the limit of 7\./,
  );
  assert.equal(existsSync(byteLimitWorktree), false);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("rejects an untracked symlink that escapes the repository", (context) => {
  const repositoryRoot = createRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const outsideFile = join(tmpdir(), `codex-delegate-outside-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(outsideFile, { force: true });
    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  writeFileSync(outsideFile, "Outside\n");
  symlinkSync(`../${basename(outsideFile)}`, join(repositoryRoot, "outside-link"));
  const sourceState = captureRepositoryState(repositoryRoot);

  assert.throws(
    () => createSeededWorktree(repository, worktree, { includeUntracked: true, maxBytes: 52_428_800, maxFiles: 10_000 }),
    /Unsafe untracked symlink target/,
  );
  assert.equal(existsSync(worktree), false);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("does not run repository hooks for the baseline commit", (context) => {
  const repositoryRoot = createRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const prepareCommitMsgMarker = join(tmpdir(), `codex-delegate-prepare-commit-msg-${randomUUID()}`);
  const postCommitMarker = join(tmpdir(), `codex-delegate-post-commit-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(prepareCommitMsgMarker, { force: true });
    rmSync(postCommitMarker, { force: true });
    rmSync(repositoryRoot, { force: true, recursive: true });
  });

  const hooksDirectory = join(repositoryRoot, ".git", "hooks");
  writeFileSync(
    join(hooksDirectory, "prepare-commit-msg"),
    `#!/bin/sh\ntouch ${JSON.stringify(prepareCommitMsgMarker)}\nexit 1\n`,
  );
  writeFileSync(join(hooksDirectory, "post-commit"), `#!/bin/sh\ntouch ${JSON.stringify(postCommitMarker)}\nexit 1\n`);
  chmodSync(join(hooksDirectory, "prepare-commit-msg"), 0o755);
  chmodSync(join(hooksDirectory, "post-commit"), 0o755);

  const snapshot = createSeededWorktree(repository, worktree);

  assert.notEqual(snapshot.baseline, repository.head);
  assert.equal(existsSync(prepareCommitMsgMarker), false);
  assert.equal(existsSync(postCommitMarker), false);
});

test("stages only the worker delta in the retained worktree", async (context) => {
  const repositoryRoot = createDirtyRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }
    rmSync(repositoryRoot, { force: true, recursive: true });
  });
  const sourceState = captureRepositoryState(repositoryRoot);
  const provider: Provider = {
    async run({ workspaceRoot }) {
      writeFileSync(join(workspaceRoot, "agent.test.ts"), "export {};\n");

      return {
        response: "Added a test.",
        stderr: "provider diagnostic\n",
      };
    },
  };

  const result = await delegate({
    prompt: "Write a test",
    provider,
    repository,
    signal: new AbortController().signal,
    worktree,
  });

  assert.deepEqual(result.changedFiles, ["agent.test.ts"]);
  assert.equal("patch" in result, false);
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim(),
    result.baseline,
  );
  const staged = execFileSync("git", ["diff", "--cached", "--binary", result.baseline, "--"], {
    cwd: worktree,
    encoding: "utf8",
  });
  assert.match(staged, /agent\.test\.ts/);
  assert.doesNotMatch(staged, /Staged and unstaged change/);
  assert.doesNotMatch(staged, /untracked\.txt/);
  assert.equal(execFileSync("git", ["diff", "--name-only"], { cwd: worktree, encoding: "utf8" }), "");
  assert.equal(result.response, "Added a test.");
  assert.equal(result.providerStderr, "provider diagnostic\n");
  assert.equal(existsSync(join(repositoryRoot, "agent.test.ts")), false);
  assertRepositoryState(repositoryRoot, sourceState);
});


test("retains the worker after a provider is cancelled", async (context) => {
  const repositoryRoot = createDirtyRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  const controller = new AbortController();
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });
  const sourceState = captureRepositoryState(repositoryRoot);
  const provider: Provider = {
    async run({ signal }) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw signal.reason;
    },
  };

  const run = delegate({
    prompt: "Write a test",
    provider,
    repository,
    signal: controller.signal,
    worktree,
  });
  controller.abort(new RunCancelledError("signal"));

  await assert.rejects(run, RunCancelledError);
  assert.equal(existsSync(worktree), true);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("retains the worker after a provider failure without changing the caller", async (context) => {
  const repositoryRoot = createDirtyRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }

    rmSync(repositoryRoot, { force: true, recursive: true });
  });
  const sourceState = captureRepositoryState(repositoryRoot);
  const provider: Provider = {
    async run() {
      throw new Error("The provider failed.");
    },
  };

  await assert.rejects(
    delegate({
      prompt: "Write a test",
      provider,
      repository,
      signal: new AbortController().signal,
      worktree,
    }),
    /The provider failed\./,
  );

  assert.equal(existsSync(worktree), true);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("rejects a directory outside a Git repository", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));

  const result = runCli(directory, "run", "Write a test", "--provider", "muse");

  assert.equal(result.status, 5);
  assert.match(result.stderr, /Run codex-delegate from inside a non-bare Git worktree\./);
});

test("maps every Codex approval mode to its Muse counterpart", () => {
  assert.equal(toMuseApprovalMode("alwaysAsk"), "onRequest");
  assert.equal(toMuseApprovalMode("approveForMe"), "promptUnmatched");
  assert.equal(toMuseApprovalMode("denyUnmatched"), "denyUnmatched");
  assert.equal(toMuseApprovalMode("fullAccess"), "allowAll");
});

test("parses millisecond, second, minute and hour inactivity timeouts", () => {
  assert.equal(parseInactivityTimeout("500ms"), 500);
  assert.equal(parseInactivityTimeout("30s"), 30_000);
  assert.equal(parseInactivityTimeout("20m"), 1_200_000);
  assert.equal(parseInactivityTimeout("1h"), 3_600_000);
  assert.throws(() => parseInactivityTimeout("0s"), /positive safe duration/);
  assert.throws(() => parseInactivityTimeout("20"), /positive duration/);
  assert.throws(() => parseInactivityTimeout("10d"), /positive duration/);
});

test("falls back to default run configuration without a repository config file", () => {
  const configuration = resolveRunConfiguration("/not-a-repository", {
    description: "Profile instructions.",
    instructions: "Do the task.",
    name: "test-writer",
    source: "project",
  });

  assert.deepEqual(configuration, {
    inactivityTimeoutMs: DEFAULT_INACTIVITY_TIMEOUT_MS,
    muse: {
      approvalMode: "approveForMe",
      binary: "muse",
      model: "muse-ember-1.1",
    },
    provider: "muse",
    snapshotLimits: {
      includeUntracked: false,
      maxBytes: DEFAULT_SNAPSHOT_LIMITS.maxBytes,
      maxFiles: DEFAULT_SNAPSHOT_LIMITS.maxFiles,
    },
  });
});

test("rejects --allow-all unless approval mode is fullAccess", () => {
  const repository = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  try {
    assert.throws(
      () =>
        resolveRunConfiguration(
          repository,
          { description: "d", instructions: "i", name: "test-writer", source: "project" },
          { allowAll: true, approvalMode: "approveForMe" },
        ),
      /--allow-all can only be used with approvalMode=fullAccess/,
    );
  } finally {
    rmSync(repository, { force: true, recursive: true });
  }
});

test("rejects invalid repository configuration values", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  const profile = { description: "d", instructions: "i", name: "test-writer", source: "project" as const };

  writeFileSync(join(repository, ".codex-delegate.yml"), "snapshot:\n  unknownKey: 1\n");
  assert.throws(() => resolveRunConfiguration(repository, profile), /unknown snapshot key: unknownKey/);

  writeFileSync(join(repository, ".codex-delegate.yml"), "snapshot:\n  maxFiles: -1\n");
  assert.throws(() => resolveRunConfiguration(repository, profile), /snapshot\.maxFiles must be a non-negative safe integer/);

  writeFileSync(join(repository, ".codex-delegate.yml"), "muse:\n  approvalMode: sometimes\n");
  assert.throws(() => resolveRunConfiguration(repository, profile), /muse\.approvalMode must be one of/);

  writeFileSync(join(repository, ".codex-delegate.yml"), "defaultProvider: other\n");
  assert.throws(() => resolveRunConfiguration(repository, profile), /defaultProvider is unsupported: other/);

  writeFileSync(join(repository, ".codex-delegate.yml"), "inactivityTimeout: 10d\n");
  assert.throws(() => resolveRunConfiguration(repository, profile), /Timeout must be a positive duration/);
});

test("rejects repository configuration that is not a mapping", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  const profile = { description: "d", instructions: "i", name: "test-writer", source: "project" as const };

  writeFileSync(join(repository, ".codex-delegate.yml"), "- just\n- a\n- list\n");
  assert.throws(() => resolveRunConfiguration(repository, profile), /root must be a mapping/);
});

test("throws when discovering a repository outside Git", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));

  assert.throws(() => discoverRepository(directory), /Run codex-delegate from inside a non-bare Git worktree/);
});

test("defaults to the test-writer agent for file task input without a positional name", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  const taskPath = join(directory, "task.md");
  writeFileSync(taskPath, "A task from a file.\n");

  assert.deepEqual(resolveTask({ taskPath }), { agent: "test-writer", task: "A task from a file.\n" });
});

test("rejects missing, empty and non-UTF8 task files", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));

  assert.throws(
    () => resolveTask({ positional: "test-writer", taskPath: join(directory, "missing.md") }),
    /Could not read task file/,
  );

  const emptyPath = join(directory, "empty.md");
  writeFileSync(emptyPath, "   \n");
  assert.throws(() => resolveTask({ positional: "test-writer", taskPath: emptyPath }), /must be non-empty/);

  const binaryPath = join(directory, "binary.md");
  writeFileSync(binaryPath, Buffer.from([0xff, 0xfe, 0x00]));
  assert.throws(() => resolveTask({ positional: "test-writer", taskPath: binaryPath }), /not valid UTF-8/);
});

test("rejects an empty agent name for positional and file tasks", () => {
  assert.throws(() => resolveTask({ positional: "   " }), /must be non-empty/);
  assert.throws(() => resolveTask({ agent: "  ", positional: "A task." }), /agent name must be non-empty/);
});

test("keeps the checkout guard in every delegated prompt", () => {
  const prompt = createPrompt("Do the thing.", "The task.");

  assert.match(prompt, /Work only in the current checkout\. Do not commit or modify \.git\./);
});

test("explains Muse terminal failures with reason and fallback messages", () => {
  assert.equal(
    museFailureMessage({ kind: "completed", params: { reason: "turn ended early", terminal: "failed" } }),
    "Muse did not complete the turn successfully: turn ended early",
  );
  assert.equal(museFailureMessage({ kind: "completed", params: { terminal: "completed" } }), "Muse did not complete the turn successfully.");
  assert.equal(museFailureMessage({ kind: "aborted" }), "Muse did not complete the turn successfully.");
});

test("wraps unexpected Muse failures in ProviderRunError while preserving cancellation", async () => {
  const controller = new AbortController();
  const provider = new MuseProvider();
  const unsafeProvider = provider as unknown as { runTurn(): Promise<never> };
  unsafeProvider.runTurn = async () => {
    throw new Error("Transport boom.");
  };

  await assert.rejects(
    provider.run({ prompt: "Do the task.", signal: controller.signal, workspaceRoot: process.cwd() }),
    (error: unknown) => error instanceof ProviderRunError && error.message === "Transport boom." && error.stderr === "",
  );
});

test("throws from rejectCancelledRun only after the signal aborts", () => {
  const controller = new AbortController();

  assert.doesNotThrow(() => rejectCancelledRun(controller.signal));

  const expected = new RunCancelledError("signal");
  controller.abort(expected);
  assert.throws(() => rejectCancelledRun(controller.signal), (error: unknown) => error === expected);

  const genericController = new AbortController();
  genericController.abort(new Error("generic"));
  assert.throws(() => rejectCancelledRun(genericController.signal), /generic/);
});

test("reports distinct messages for inactivity and interruption cancellations", () => {
  assert.equal(new RunCancelledError("inactivity").message, "The provider stopped reporting activity.");
  assert.equal(new RunCancelledError("signal").message, "The run was interrupted.");
});

test("rejects malformed Codex approval replies", () => {
  for (const [line, pattern] of [
    ["not-json", /Codex must reply with a JSON object/],
    ['"just-a-string"', /Codex must reply with a JSON object/],
    ['{"choiceId":"unknown"}', /Codex selected an approval choice Muse did not offer/],
    ['{"choiceId":"allow","feedback":42}', /Codex approval feedback must be a string/],
  ] as const) {
    assert.throws(() => parseInteractionResponse(line, approvalRequest()), pattern);
  }
});

test("rejects Codex input replies without an answers array", () => {
  for (const line of ['{"answers":"nope"}', '{}']) {
    assert.throws(() => parseInteractionResponse(line, userInputRequest()), /Codex input answers must be an array/);
  }
});

test("rejects agent profiles without front matter or instructions", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));

  writeFileSync(join(repository, ".codex-agents", "test-writer.md"), "No front matter here.\n");
  assert.throws(() => loadAgent(repository, "test-writer"), /expected YAML front matter delimited by ---/);

  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: test-writer\ndescription: Project test instructions.\n---\n   \n",
  );
  assert.throws(() => loadAgent(repository, "test-writer"), /instructions are empty/);
});

test("rejects agent profiles with invalid names", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));

  writeFileSync(
    join(repository, ".codex-agents", "test-writer.md"),
    "---\nname: Bad_Name\ndescription: Project test instructions.\n---\nProject instructions\n",
  );
  assert.throws(() => loadAgent(repository, "test-writer"), /name is invalid: Bad_Name/);
});

test("ignores non-profile files and broken symlinks when listing agents", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  mkdirSync(join(repository, ".codex-agents"));
  writeFileSync(join(repository, ".codex-agents", "notes.txt"), "not an agent\n");
  mkdirSync(join(repository, ".codex-agents", "directory.md"));
  symlinkSync(join(repository, "missing-target.md"), join(repository, ".codex-agents", "broken.md"));

  assert.deepEqual(
    listAgents(repository).map(({ name }) => name),
    ["reviewer", "test-writer"],
  );
});

test("rejects untracked snapshots with negative limits or an existing worktree path", (context) => {
  const repositoryRoot = createRepository();
  context.after(() => rmSync(repositoryRoot, { force: true, recursive: true }));
  const repository = discoverRepository(repositoryRoot);
  const existingWorktree = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(existingWorktree, { force: true, recursive: true }));

  assert.throws(
    () => createSeededWorktree(repository, existingWorktree),
    /The worktree path already exists/,
  );
  assert.throws(
    () =>
      createSeededWorktree(repository, join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`), {
        includeUntracked: true,
        maxBytes: 10,
        maxFiles: -1,
      }),
    /Snapshot limit maxFiles must be a non-negative safe integer/,
  );
});

test("includes Git exit status and stderr when worktree cleanup fails", (context) => {
  const repositoryRoot = createRepository();
  const repository = discoverRepository(repositoryRoot);
  const missingWorktree = join(tmpdir(), `codex-delegate-missing-${randomUUID()}`);
  context.after(() => rmSync(repositoryRoot, { force: true, recursive: true }));

  assert.throws(
    () => removeWorktree(repository, missingWorktree),
    new RegExp(`Git command failed \\(exit [0-9]+\\): git worktree remove --force --force ${missingWorktree}\\n.+`),
  );
});

test("rejects absolute untracked symlink targets", (context) => {
  const repositoryRoot = createRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }
    rmSync(repositoryRoot, { force: true, recursive: true });
  });
  symlinkSync("/etc/passwd", join(repositoryRoot, "absolute-link"));
  const sourceState = captureRepositoryState(repositoryRoot);

  assert.throws(
    () => createSeededWorktree(repository, worktree, { includeUntracked: true, maxBytes: 52_428_800, maxFiles: 10_000 }),
    /Unsafe untracked symlink target/,
  );
  assert.equal(existsSync(worktree), false);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("returns no worker changes when the provider leaves the checkout untouched", async (context) => {
  const repositoryRoot = createRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => {
    if (existsSync(worktree)) {
      removeWorktree(repository, worktree);
    }
    rmSync(repositoryRoot, { force: true, recursive: true });
  });
  const provider: Provider = {
    async run() {
      return { response: "No changes needed.", stderr: "" };
    },
  };

  const result = await delegate({
    prompt: "Write a test",
    provider,
    repository,
    signal: new AbortController().signal,
    worktree,
  });

  assert.deepEqual(result.changedFiles, []);
  assert.equal("patch" in result, false);
  assert.equal(
    execFileSync("git", ["diff", "--cached", "--name-only", result.baseline, "--"], {
      cwd: worktree,
      encoding: "utf8",
    }),
    "",
  );
  assert.equal(result.response, "No changes needed.");
  assert.equal(existsSync(worktree), true);
});

test("refuses to seed a worker after cancellation without touching Git", async (context) => {
  const repositoryRoot = createRepository();
  const worktree = join(tmpdir(), `codex-delegate-worktree-${randomUUID()}`);
  const repository = discoverRepository(repositoryRoot);
  context.after(() => rmSync(repositoryRoot, { force: true, recursive: true }));
  const sourceState = captureRepositoryState(repositoryRoot);
  const controller = new AbortController();
  controller.abort(new RunCancelledError("signal"));
  const provider: Provider = {
    async run() {
      throw new Error("Provider must not run after cancellation.");
    },
  };

  await assert.rejects(
    delegate({ prompt: "Write a test", provider, repository, signal: controller.signal, worktree }),
    RunCancelledError,
  );
  assert.equal(existsSync(worktree), false);
  assertRepositoryState(repositoryRoot, sourceState);
});

test("installs Codex skills through the CLI and refuses without --force", (context) => {
  const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
  const repository = createRepository();
  const previousCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  context.after(() => {
    if (previousCodexHome === undefined) {
      delete process.env.CODEX_HOME;
    } else {
      process.env.CODEX_HOME = previousCodexHome;
    }
    rmSync(codexHome, { force: true, recursive: true });
    rmSync(repository, { force: true, recursive: true });
  });

  const first = runCli(repository, "install-skills");
  assert.equal(first.status, 0, first.stderr);
  const installed = JSON.parse(first.stdout) as { installed: string[] };
  assert.equal(installed.installed.includes("write-blind-tests"), true);
  assert.equal(installed.installed.includes("write-informed-tests"), true);

  const second = runCli(repository, "install-skills");
  assert.equal(second.status, 2);
  assert.match(JSON.parse(second.stdout).error as string, /already installed/);

  const forced = runCli(repository, "install-skills", "--force");
  assert.equal(forced.status, 0, forced.stderr);
});

test("rejects unknown agents through the run command", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));

  const result = runCli(repository, "run", "Do the task.", "missing-agent", "--provider", "muse");

  assert.equal(result.status, 2);
  assert.match(result.stderr, /Agent profile not found: missing-agent/);
  assert.match((JSON.parse(result.stdout).result as { error: string }).error, /Agent profile not found: missing-agent/);
});

test("rejects invalid timeout and approval-mode flags through the run command", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));

  const timeoutResult = runCli(repository, "run", "Do the task.", "--timeout", "bogus");
  assert.notEqual(timeoutResult.status, 0);
  assert.match(timeoutResult.stderr, /Timeout must be a positive duration/);

  const approvalResult = runCli(repository, "run", "Do the task.", "--approval-mode", "sometimes");
  assert.notEqual(approvalResult.status, 0);
  assert.match(approvalResult.stderr, /Unsupported approval mode/);
});

test("sends the bundled test-writer instructions to Muse when a project overrides the agent", (context) => {
  const root = createRepository();
  const repository = discoverRepository(root);
  const provider = join(repository.gitDir, "capture-agent-prompt.mjs");
  const override = "Use the project's test-writing instructions.";
  mkdirSync(join(root, ".codex-agents"));
  writeFileSync(join(root, ".codex-agents", "test-writer.md"), [
    "---", "name: test-writer", "description: Project override.", "---", override, "",
  ].join("\n"));
  writeFileSync(provider, `
    import { MuseProvider } from "${new URL("./provider/muse.js", import.meta.url)}";
    MuseProvider.prototype.run = async ({ prompt }) => ({ response: prompt, stderr: "" });
  `);
  const result = spawnSync(process.execPath, [cliPath, "run", "Cover the retry", "test-writer", "--bundled-agent"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: `--import=${JSON.stringify(provider)}` },
    timeout: 10_000,
  });
  const event = JSON.parse(result.stdout) as FinalRunEvent;
  context.after(() => {
    runCli(root, "cleanup", event.runId);
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(result.status, 0, result.stderr || event.result.error);
  assert.equal(event.result.response, createPrompt(loadAgent(undefined, "test-writer").instructions, "Cover the retry"));
});

test("a background blind run stays blind through validation and two rounds of feedback", (context) => {
  const root = createRepository();
  const repository = discoverRepository(root);
  const provider = join(repository.gitDir, "contract-only.mjs");
  const proposal = "double.test.mjs";
  mkdirSync(join(root, ".codex-agents"));
  writeFileSync(join(root, ".codex-agents", "test-writer.md"), "invalid project override");
  writeFileSync(join(root, ".codex-delegate.yml"), "snapshot:\n  includeUntracked: true\n");
  writeFileSync(join(root, "double.mjs"), "export const double = n => n * 3;\n");
  writeFileSync(provider, `
    import { MuseProvider } from "${new URL("./provider/muse.js", import.meta.url)}";
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import assert from "node:assert/strict";
    MuseProvider.prototype.run = async ({ prompt, resumeSessionId, workspaceRoot }) => {
      const test = join(workspaceRoot, "${proposal}");
      for (const file of ["README.md", "double.mjs", ".codex-agents"]) {
        assert.equal(existsSync(join(workspaceRoot, file)), false);
      }
      if (resumeSessionId === undefined) {
        assert.equal(existsSync(test), false);
        writeFileSync(test, "import { double } from './double.mjs'; if (double(3) !== 6) process.exit(7);");
      } else {
        assert.equal(resumeSessionId, "original-session");
        assert.equal(existsSync(test), true);
        if (prompt.includes("replace the example")) {
          writeFileSync(test, "import { double } from './double.mjs'; if (double(4) !== 8) process.exit(7);");
        }
      }
      return { response: prompt, sessionId: "original-session", stderr: "" };
    };
  `);
  const cli = (...args: string[]) => spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_DIR: repository.gitDir,
      GIT_WORK_TREE: repository.root,
      NODE_OPTIONS: `--import=${JSON.stringify(provider)}`,
    },
    timeout: 10_000,
  });

  assert.equal(cli("run", "Double integers", "--blind", "--include-untracked").status, 2);
  const started = cli("run", "Double integers", "--blind", "--background");
  assert.equal(started.status, 0, started.stderr);
  const id: string = JSON.parse(started.stdout).runId;
  context.after(() => {
    runCli(root, "cleanup", id);
    rmSync(root, { recursive: true, force: true });
  });
  const first = JSON.parse(cli("wait", id).stdout) as FinalRunEvent;
  assert.equal(first.status, "completed", first.result.error);
  assert.deepEqual(first.result.changedFiles, [proposal]);
  const validate = () => runCli(root, "validate", id, "--include-untracked", "--", process.execPath, proposal);
  assert.equal(validate().status, 7);
  writeFileSync(join(root, "double.mjs"), "export const double = n => n * 2;\n");
  assert.equal(validate().status, 0);
  const localOutput = join(first.worktree, "test-report.txt");
  writeFileSync(localOutput, "local output");
  assert.match(cli("follow-up", id, "reconsider").stderr, /untracked files/);
  rmSync(localOutput);
  for (const feedback of ["replace the example", "justify keeping this case"]) {
    const next = JSON.parse(cli("follow-up", id, feedback).stdout) as FinalRunEvent;
    assert.equal(next.status, "completed", next.result.error);
    assert.equal(next.worktree, first.worktree);
    assert.equal(next.result.baseline, first.result.baseline);
    assert.ok(next.result.response?.includes(feedback));
  }
  assert.match(cli("follow-up", id, "one more").stderr, /limit of two follow-ups/);
  assert.equal(existsSync(join(root, proposal)), false);
  assert.equal(runCli(root, "apply", id).status, 0);
  assert.match(readFileSync(join(root, proposal), "utf8"), /double\(4\)/);
  assert.equal(runCli(root, "cleanup", id).status, 0);
  assert.equal(existsSync(first.worktree), false);
});

test("marks worker environments so nested runs refuse by default", () => {
  const workerEnv = nestedWorkerEnv({ PATH: "/usr/bin" });

  assert.equal(workerEnv[NESTING_ENV_VAR], "1");
  assert.equal(workerEnv.PATH, "/usr/bin");
  assert.equal(isNestedRun(workerEnv), true);
  assert.equal(isNestedRun({}), false);
  assert.equal(isNestedRun({ [NESTING_ENV_VAR]: "0" }), false);
  assert.match(nestedRunRefusal(), /--allow-nested/);
});

test("leaves the parent environment unchanged when marking a worker environment", () => {
  const parentEnv = { PATH: "/usr/bin" };
  nestedWorkerEnv(parentEnv);

  assert.deepEqual(parentEnv, { PATH: "/usr/bin" });
});

test("refuses nested runs without --allow-nested", (context) => {
  const repository = createRepository();
  context.after(() => rmSync(repository, { force: true, recursive: true }));
  const previousMarker = process.env[NESTING_ENV_VAR];
  process.env[NESTING_ENV_VAR] = "1";
  context.after(() => {
    if (previousMarker === undefined) {
      delete process.env[NESTING_ENV_VAR];
    } else {
      process.env[NESTING_ENV_VAR] = previousMarker;
    }
  });

  const result = runCli(repository, "run", "Do the task.", "--provider", "muse");

  assert.equal(result.status, 2);
  assert.match(result.stderr, /nested delegation is blocked/);
  assert.match(result.stderr, /--allow-nested/);
  assert.match((JSON.parse(result.stdout).result as { error: string }).error, /nested delegation is blocked/);
});

test("allows nested runs with --allow-nested", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "codex-delegate-"));
  context.after(() => rmSync(directory, { force: true, recursive: true }));
  const previousMarker = process.env[NESTING_ENV_VAR];
  process.env[NESTING_ENV_VAR] = "1";
  context.after(() => {
    if (previousMarker === undefined) {
      delete process.env[NESTING_ENV_VAR];
    } else {
      process.env[NESTING_ENV_VAR] = previousMarker;
    }
  });

  const result = runCli(directory, "run", "Do the task.", "--provider", "muse", "--allow-nested");

  assert.equal(result.status, 5);
  assert.match(result.stderr, /Run codex-delegate from inside a non-bare Git worktree/);
});

test("tells delegated workers not to delegate again", () => {
  for (const name of ["reviewer", "test-writer"]) {
    assert.match(
      loadAgent("/not-a-repository", name).instructions,
      /Do not spawn subagents and do not use any `codex-delegate` skills/,
    );
  }
});

test("explains blocked Muse credential access as an environment problem", async () => {
  const controller = new AbortController();
  const provider = new MuseProvider();
  const unsafeProvider = provider as unknown as { runTurn(request: unknown, stderr: string[]): Promise<never> };
  unsafeProvider.runTurn = async (_request, stderr) => {
    stderr.push(
      "compose serve model client: failed to read auth file at /Users/thoma/.config/muse/auth.json: Operation not permitted (os error 1)\n",
    );
    throw new Error("connection reached EOF");
  };

  await assert.rejects(
    provider.run({ prompt: "Do the task.", signal: controller.signal, workspaceRoot: process.cwd() }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderRunError);
      assert.match(error.message, /could not be read in this environment/);
      assert.match(error.message, /unsandboxed/);
      assert.match(error.stderr, /failed to read auth file/);
      return true;
    },
  );
});

test("explains a missing Muse auth file as missing authentication", () => {
  const message = museAuthFailureMessage(
    "compose serve model client: failed to read auth file at /home/user/.config/muse/auth.json: No such file or directory (os error 2)\n",
  );

  assert.match(message as string, /not authenticated/);
  assert.match(message as string, /muse login/);
  assert.match(message as string, /META_API_KEY/);
});

test("leaves non-auth Muse failures unmapped", async () => {
  const controller = new AbortController();
  const provider = new MuseProvider();
  const unsafeProvider = provider as unknown as { runTurn(request: unknown, stderr: string[]): Promise<never> };
  unsafeProvider.runTurn = async (_request, stderr) => {
    stderr.push("transport exploded\n");
    throw new Error("connection reached EOF");
  };

  assert.equal(museAuthFailureMessage("transport exploded\n"), undefined);

  await assert.rejects(
    provider.run({ prompt: "Do the task.", signal: controller.signal, workspaceRoot: process.cwd() }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderRunError);
      assert.equal((error as ProviderRunError).message, "connection reached EOF");
      assert.equal((error as ProviderRunError).stderr, "transport exploded\n");
      return true;
    },
  );
});
