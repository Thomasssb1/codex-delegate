#!/usr/bin/env node

import { Command, CommanderError, InvalidArgumentError } from "commander";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalModes, type ApprovalMode } from "./approval-mode.js";
import { listAgents, loadAgent } from "./agents/loader.js";
import { createRunCancellation, RunCancelledError } from "./cancellation.js";
import { installCodexSkills } from "./codex-skills.js";
import { ConfigurationError, parseInactivityTimeout, resolveRunConfiguration, type RunConfigurationOverrides } from "./config.js";
import { delegate } from "./delegate.js";
import { loadAcceptedProviders } from "./providers.js";
import { MuseProvider } from "./provider/muse.js";
import { ProviderRunError } from "./provider/provider.js";
import { createPrompt } from "./prompt.js";
import { discoverRepository, type Repository } from "./repository.js";
import { isNestedRun, nestedRunRefusal } from "./nesting.js";
import { createFailedRunResult, createRunResult } from "./run-result.js";
import { resolveTask, TaskSourceError } from "./task.js";
import { createInteractionResponder, parseInteractionResponse } from "./interaction.js";
import { RunStore, type FinalRunEvent, type RunEvent } from "./run-store.js";
import { applyWorktreeChanges, cleanupWorktree, verifyFollowUp } from "./worktree.js";
import { validateRun } from "./validation.js";

type RunOptions = Omit<RunConfigurationOverrides, "timeoutMs"> & {
  allowNested?: boolean;
  background?: boolean;
  blind?: boolean;
  bundledAgent?: boolean;
  task?: string;
  timeout?: number;
};

const acceptedProviders = loadAcceptedProviders();

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

function parseProvider(value: string): string {
  if (!acceptedProviders.includes(value)) {
    throw new InvalidArgumentError(
      `Unsupported provider: ${value}. Supported providers: ${acceptedProviders.join(", ")}.`,
    );
  }

  return value;
}

function parseApprovalMode(value: string): ApprovalMode {
  if (!approvalModes.includes(value as ApprovalMode)) {
    throw new InvalidArgumentError(`Unsupported approval mode: ${value}. Supported modes: ${approvalModes.join(", ")}.`);
  }

  return value as ApprovalMode;
}

function parseTimeout(value: string): number {
  try {
    return parseInactivityTimeout(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function discoverRunRepository(): Repository {
  try {
    // A caller launched from a Git hook may otherwise redirect the worker's
    // git init, index or object lookup into the caller's repository.
    if (Object.keys(process.env).some((key) => key.startsWith("GIT_"))) {
      const localKeys = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
      for (const key of localKeys.trim().split("\n")) delete process.env[key];
    }
    return discoverRepository(process.cwd());
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error), 5);
  }
}

function discoverAgentRepository(): Repository | undefined {
  try {
    return discoverRepository(process.cwd());
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function exitCodeFor(error: unknown): number {
  if (error instanceof CliError) {
    return error.exitCode;
  }

  if (error instanceof TaskSourceError) {
    return 2;
  }

  if (error instanceof CommanderError) {
    return error.exitCode;
  }

  return error instanceof RunCancelledError && error.cause === "signal" ? 130 : 4;
}

function writeEvent(event: RunEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function writeProgress(event: RunEvent): void {
  writeEvent(event);
  if (event.status === "failed") process.exitCode = 4;
}

function failedEvent(runId: string, error: unknown, worktree: string, retained = false): FinalRunEvent {
  return {
    result: createFailedRunResult(errorMessage(error), error instanceof ProviderRunError ? error.stderr : undefined),
    runId,
    status: "failed",
    type: "final_result",
    worktree,
    worktreeRetained: retained,
  };
}

async function runWorker(repository: Repository, runId: string): Promise<void> {
  const store = RunStore.open(repository, runId);
  const request = store.readRequest();
  const cancellation = createRunCancellation(request.configuration.inactivityTimeoutMs);

  try {
    const result = await delegate({
      blind: request.blind,
      followUp: store.currentFollowUp(),
      onActivity: cancellation.onActivity,
      prompt: request.prompt,
      provider: new MuseProvider(request.configuration.muse),
      requestInteraction: createInteractionResponder(store, cancellation),
      repository: request.repository,
      signal: cancellation.signal,
      snapshotLimits: request.configuration.snapshotLimits,
      worktree: request.worktree,
    });
    store.finish(createRunResult(result), result.sessionId);
  } catch (error) {
    store.writeFinal(failedEvent(runId, error, request.worktree, existsSync(request.worktree)));
    process.exitCode = exitCodeFor(error);
  } finally {
    cancellation.dispose();
  }
}

function openFinishedRun(runId: string) {
  const repository = discoverRunRepository();
  const store = RunStore.open(repository, runId);
  const event = store.event();
  if (event.type !== "final_result") {
    throw new CliError(`Run ${runId} has not finished.`, 2);
  }

  // Sibling checkouts share the same run store.
  const request = store.readRequest();
  if (repository.root !== request.repository.root) {
    throw new CliError(`Use the original checkout at ${request.repository.root} for this run.`, 2);
  }
  if (event.worktree !== request.worktree || event.runId !== runId) {
    throw new CliError(`Run ${runId} has inconsistent worktree metadata.`, 2);
  }
  return { repository, store, event, request };
}

function openCompletedRun(runId: string) {
  const run = openFinishedRun(runId);
  const { event, request } = run;
  const { baseline } = event.result;
  if (event.status !== "completed" || !event.worktreeRetained || !baseline || !existsSync(event.worktree)) {
    throw new CliError(`Run ${runId} has no completed worktree to apply.`, 2);
  }
  return { ...run, snapshot: { baseline, worktree: event.worktree, blind: request.blind } };
}

async function launchWorker(store: RunStore, background = false): Promise<void> {
  const request = store.readRequest();
  const worker = spawn(process.execPath, [process.argv[1], "run-worker", store.runId], {
    cwd: request.repository.root,
    detached: true,
    stdio: "ignore",
  });
  try {
    await once(worker, "spawn");
  } catch (error) {
    store.writeFinal(failedEvent(store.runId, error, request.worktree, existsSync(request.worktree)));
  }
  worker.unref();
  writeProgress(background ? store.event() : await store.waitForNextEvent());
}

const program = new Command();
program.exitOverride();

program
  .name("codex-delegate")
  .description("Delegate bounded coding tasks to external agents.")
  .showSuggestionAfterError()
  .showHelpAfterError()

  .command("agents")
  .description("List available agents.")
  .action(() => {
    const repository = discoverAgentRepository();
    let agents;

    try {
      agents = listAgents(repository?.root).map(({ description, model, name, source }) => ({ description, model, name, source }));
    } catch (error) {
      throw new CliError(errorMessage(error), 2);
    }

    process.stdout.write(`${JSON.stringify({ agents })}\n`);
  });

program
  .command("install-skills")
  .description("Install bundled Codex skills for this user.")
  .option("--force", "Overwrite existing codex-delegate skills.")
  .action((options: { force?: boolean }) => {
    try {
      const installation = installCodexSkills({ force: options.force });
      process.stdout.write(`${JSON.stringify(installation)}\n`);
    } catch (error) {
      throw new CliError(errorMessage(error), 2);
    }
  });

program
  .command("run [task-or-agent] [agent]")
  .description("Start a persisted delegation run and print its next JSON Lines event.")
  .option("--provider <provider>", "Override the profile and repository provider.", parseProvider)
  .option("--task <path>", "Read the task from a UTF-8 file.")
  .option("--timeout <duration>", "Abort after this much provider inactivity.", parseTimeout)
  .option("--approval-mode <mode>", "Select alwaysAsk, approveForMe, denyUnmatched, or fullAccess.", parseApprovalMode)
  .option("--allow-all", "Required with approval mode fullAccess.")
  .option("--allow-repo-muse-binary", "Trust the repository's muse.binary setting for this run.")
  .option("--allow-nested", "Allow this run inside a delegated worker (overrides the nesting guard).")
  .option("--model <name>", "Ask the provider for a specific model.")
  .option("--include-untracked", "Copy non-ignored untracked files into the worker.")
  .option("--blind", "Give the bundled test writer only the supplied contract in an empty checkout.")
  .option("--bundled-agent", "Use the bundled agent profile even if the project defines an override.")
  .option("--background", "Return a run ID immediately. Use wait or status to collect the result.")
  .allowExcessArguments(false)
  .action(async (taskOrAgent: string | undefined, positionalAgent: string | undefined, options: RunOptions) => {
    const runId = randomUUID();
    let worktree = "";

    try {
      if (options.allowNested !== true && isNestedRun()) {
        throw new CliError(nestedRunRefusal(), 2);
      }

      const { agent, task } = resolveTask({
        agent: positionalAgent,
        positional: taskOrAgent,
        taskPath: options.task,
      });

      if (options.blind && (agent !== "test-writer" || options.includeUntracked)) {
        throw new CliError("--blind requires test-writer and cannot include untracked files.", 2);
      }
      const repository = discoverRunRepository();
      let profile;

      try {
        const profileRoot = options.blind || options.bundledAgent ? undefined : repository.root;
        profile = loadAgent(profileRoot, agent);
      } catch (error) {
        throw new CliError(errorMessage(error), 2);
      }

      let configuration;
      try {
        configuration = resolveRunConfiguration(repository.root, profile, {
          allowAll: options.allowAll,
          allowRepoMuseBinary: options.allowRepoMuseBinary,
          approvalMode: options.approvalMode,
          model: options.model,
          provider: options.provider,
          timeoutMs: options.timeout,
          includeUntracked: options.blind ? false : options.includeUntracked,
        });
      } catch (error) {
        throw new CliError(errorMessage(error), error instanceof ConfigurationError ? 2 : 1);
      }

      worktree = join(tmpdir(), `codex-delegate-${runId}`);
      const store = RunStore.create(runId, {
        blind: options.blind,
        configuration,
        prompt: createPrompt(profile.instructions, task, options.blind),
        repository,
        worktree,
      });
      await launchWorker(store, options.background);
    } catch (error) {
      const event = failedEvent(runId, error, worktree);
      process.stderr.write(`${event.result.error}\n`);
      writeEvent(event);
      process.exitCode = exitCodeFor(error);
    }
  });

program
  .command("wait <run-id>")
  .description("Wait for the next interaction or final result of a background run.")
  .action(async (runId: string) => {
    writeProgress(await RunStore.open(discoverRunRepository(), runId).waitForNextEvent());
  });

program
  .command("follow-up <run-id> <feedback>")
  .description("Resume a retained Muse session to reconsider tests, up to twice.")
  .allowExcessArguments(false)
  .action(async (runId: string, feedback: string) => {
    if (isNestedRun()) throw new CliError(nestedRunRefusal(), 2);
    if (!feedback.trim()) throw new CliError("Provide feedback about the disputed tests.", 2);
    const { repository, store, snapshot } = openCompletedRun(runId);
    verifyFollowUp(repository, snapshot);
    store.startFollowUp(createPrompt(
      "Reconsider the disputed tests against the original contract. If you agree, remove or revise only those tests. " +
      "Otherwise leave them intact and explain which requirement they protect. Preserve unrelated work.",
      feedback,
      snapshot.blind,
    ));
    await launchWorker(store);
  });

program
  .command("respond <run-id>")
  .description("Reply to a pending interaction and print the next JSON Lines event.")
  .requiredOption("--response <json>", "JSON response to the pending Muse interaction.")
  .action(async (runId: string, options: { response: string }) => {
    try {
      const store = RunStore.open(discoverRunRepository(), runId);
      const event = store.event();
      if (event.type !== "interaction_required") {
        throw new CliError(`Run ${runId} is not waiting for a response.`, 2);
      }
      store.writeResponse(event.sequence, parseInteractionResponse(options.response, event.interaction));
      writeProgress(await store.waitForNextEvent(event.sequence));
    } catch (error) {
      throw new CliError(errorMessage(error), error instanceof CliError ? error.exitCode : 2);
    }
  });

program
  .command("status <run-id>")
  .description("Print the current JSON Lines event for a persisted run.")
  .action((runId: string) => writeEvent(RunStore.open(discoverRunRepository(), runId).event()));

program
  .command("result <run-id>")
  .description("Read a durable final result without contacting Muse.")
  .action((runId: string) => {
    const event = RunStore.open(discoverRunRepository(), runId).event();
    if (event.type !== "final_result") {
      throw new CliError(`Run ${runId} has not finished.`, 2);
    }
    writeEvent(event);
  });

program
  .command("validate <run-id> <command...>")
  .description("Run a check on the proposed edits and current code in a disposable checkout.")
  .option("--include-untracked", "Include non-ignored untracked inputs in the local validation checkout.")
  .action((runId: string, command: string[], options: { includeUntracked?: boolean }) => {
    const { repository, snapshot, request } = openCompletedRun(runId);
    const limits = request.configuration.snapshotLimits;
    const exitCode = validateRun(repository, snapshot, {
      ...limits,
      includeUntracked: options.includeUntracked ?? limits.includeUntracked,
    }, command);
    const status = exitCode === 0 ? "passed" : "failed";
    process.stdout.write(`${JSON.stringify({ runId, status, exitCode })}\n`);
    process.exitCode = exitCode;
  });

program
  .command("apply <run-id>")
  .description("Apply reviewed worker changes to the original checkout without staging them.")
  .option("--check", "Check whether the changes apply without writing them.")
  .action((runId: string, options: { check?: boolean }) => {
    const { repository, snapshot } = openCompletedRun(runId);
    const checkOnly = options.check === true;
    applyWorktreeChanges(repository, snapshot, checkOnly);
    process.stdout.write(`${JSON.stringify({ runId, status: checkOnly ? "checked" : "applied" })}\n`);
  });

program
  .command("cleanup <run-id>")
  .description("Discard a finished run's worktree and keep its result metadata.")
  .action((runId: string) => {
    const { repository, store, event, request } = openFinishedRun(runId);
    if (event.worktreeRetained) {
      cleanupWorktree(repository, event.worktree, event.result.baseline, request.blind);
    }
    const cleaned = { ...event, worktreeRetained: false };
    store.writeFinal(cleaned);
    writeEvent(cleaned);
  });

program
  .command("run-worker <run-id>", { hidden: true })
  .description("Run one persisted delegation session.")
  .action(async (runId: string) => {
    await runWorker(discoverRunRepository(), runId);
  });

program.parseAsync().catch((error: unknown) => {
  if (error instanceof CommanderError && error.code === "commander.helpDisplayed") {
    return;
  }

  const runCommand = process.argv[2] === "run" || process.argv[2] === "respond";
  if (runCommand) {
    const event = failedEvent(randomUUID(), error, "");
    process.stderr.write(`${event.result.error}\n`);
    writeEvent(event);
  } else {
    const runResult = createFailedRunResult(errorMessage(error));
    process.stderr.write(`${runResult.error}\n`);
    process.stdout.write(`${JSON.stringify(runResult)}\n`);
  }
  process.exitCode = exitCodeFor(error);
});
