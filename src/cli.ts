#!/usr/bin/env node

import { Command, CommanderError, InvalidArgumentError } from "commander";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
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
import { applyWorktreeChanges, cleanupWorktree } from "./worktree.js";

type RunOptions = Omit<RunConfigurationOverrides, "timeoutMs"> & {
  allowNested?: boolean;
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
      onActivity: cancellation.onActivity,
      prompt: request.prompt,
      provider: new MuseProvider(request.configuration.muse),
      requestInteraction: createInteractionResponder(store, cancellation),
      repository: request.repository,
      signal: cancellation.signal,
      snapshotLimits: request.configuration.snapshotLimits,
      worktree: request.worktree,
    });
    store.finish(createRunResult(result));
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
  return { repository, store, event };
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

      const repository = discoverRunRepository();
      let profile;

      try {
        profile = loadAgent(repository.root, agent);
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
          includeUntracked: options.includeUntracked,
        });
      } catch (error) {
        throw new CliError(errorMessage(error), error instanceof ConfigurationError ? 2 : 1);
      }

      worktree = join(tmpdir(), `codex-delegate-${runId}`);
      const store = RunStore.create(runId, {
        configuration,
        prompt: createPrompt(profile.instructions, task),
        repository,
        worktree,
      });
      const executable = process.argv[1];
      if (executable === undefined) {
        throw new Error("Could not start the persistent run worker.");
      }
      const worker = spawn(process.execPath, [executable, "run-worker", runId], {
        cwd: repository.root,
        detached: true,
        stdio: "ignore",
      });
      worker.unref();
      const event = await store.waitForNextEvent();
      writeEvent(event);
      if (event.type === "final_result" && event.status === "failed") {
        process.exitCode = 4;
      }
    } catch (error) {
      const event = failedEvent(runId, error, worktree);
      process.stderr.write(`${event.result.error}\n`);
      writeEvent(event);
      process.exitCode = exitCodeFor(error);
    }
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
      const next = await store.waitForNextEvent(event.sequence);
      writeEvent(next);
      if (next.type === "final_result" && next.status === "failed") {
        process.exitCode = 4;
      }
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
  .command("apply <run-id>")
  .description("Apply reviewed worker changes to the original checkout without staging them.")
  .option("--check", "Check whether the changes apply without writing them.")
  .action((runId: string, options: { check?: boolean }) => {
    const { repository, event } = openFinishedRun(runId);
    const { baseline } = event.result;
    if (event.status !== "completed" || !event.worktreeRetained || !baseline || !existsSync(event.worktree)) {
      throw new CliError(`Run ${runId} has no completed worktree to apply.`, 2);
    }
    const checkOnly = options.check === true;
    applyWorktreeChanges(repository, { worktree: event.worktree, baseline }, checkOnly);
    process.stdout.write(`${JSON.stringify({ runId, status: checkOnly ? "checked" : "applied" })}\n`);
  });

program
  .command("cleanup <run-id>")
  .description("Discard a finished run's worktree and keep its result metadata.")
  .action((runId: string) => {
    const { repository, store, event } = openFinishedRun(runId);
    if (event.worktreeRetained) {
      cleanupWorktree(repository, event.worktree, event.result.baseline);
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

  const runCommand = process.argv.slice(2).some((argument) => argument === "run" || argument === "respond");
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
