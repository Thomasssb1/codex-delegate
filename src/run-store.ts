import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RunConfiguration } from "./config.js";
import type { InteractionRequest, InteractionResponse } from "./provider/provider.js";
import type { Repository } from "./repository.js";
import type { RunResult } from "./run-result.js";

const POLL_INTERVAL_MS = 50;
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type FinalRunEvent = {
  result: RunResult;
  runId: string;
  status: "completed" | "failed";
  type: "final_result";
  worktree: string;
  worktreeRetained: boolean;
};

export type InteractionEvent = {
  interaction: InteractionRequest;
  runId: string;
  sequence: number;
  status: "interaction_required";
  type: "interaction_required";
};

export type RunStatusEvent = {
  runId: string;
  status: "running";
  type: "run_status";
};

export type RunEvent = FinalRunEvent | InteractionEvent | RunStatusEvent;

type StoredRun = {
  final?: FinalRunEvent;
  pending?: InteractionEvent;
  runId: string;
  sequence: number;
  status: RunEvent["status"];
  worktree: string;
};

type StoredRunRequest = {
  configuration: RunConfiguration;
  prompt: string;
  repository: Repository;
  worktree: string;
};

function readJson<T>(path: string): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    throw new Error(`Could not read run data at ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function writeJsonAtomically(path: string, value: unknown): void {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, path);
}

export class RunStore {
  readonly directory: string;

  constructor(
    repository: Repository,
    readonly runId: string,
  ) {
    if (!RUN_ID_PATTERN.test(runId)) {
      throw new Error(`Invalid run ID: ${runId}`);
    }
    this.directory = join(repository.gitDir, "codex-delegate", "runs", runId);
  }

  static create(runId: string, request: StoredRunRequest): RunStore {
    const store = new RunStore(request.repository, runId);
    mkdirSync(store.directory, { mode: 0o700, recursive: true });
    writeJsonAtomically(join(store.directory, "request.json"), request);
    writeJsonAtomically(join(store.directory, "state.json"), {
      runId,
      sequence: 0,
      status: "running",
      worktree: request.worktree,
    } satisfies StoredRun);
    return store;
  }

  static open(repository: Repository, runId: string): RunStore {
    const store = new RunStore(repository, runId);
    if (!existsSync(store.directory)) {
      throw new Error(`Unknown run ID: ${runId}`);
    }
    return store;
  }

  readRequest(): StoredRunRequest {
    return readJson<StoredRunRequest>(join(this.directory, "request.json"));
  }

  private readState(): StoredRun {
    return readJson<StoredRun>(join(this.directory, "state.json"));
  }

  event(): RunEvent {
    const state = this.readState();
    if (state.final !== undefined) {
      return state.final;
    }
    if (state.pending !== undefined) {
      return { ...state.pending, type: "interaction_required" };
    }
    return { runId: state.runId, status: "running", type: "run_status" };
  }

  setPendingInteraction(interaction: InteractionRequest): InteractionEvent {
    const state = this.readState();
    if (state.final !== undefined) {
      throw new Error(`Run ${this.runId} has already finished.`);
    }
    const event: InteractionEvent = {
      interaction,
      runId: this.runId,
      sequence: state.sequence + 1,
      status: "interaction_required",
      type: "interaction_required",
    };
    this.writeState({ ...state, pending: event, sequence: event.sequence, status: event.status });
    return event;
  }

  clearPendingInteraction(sequence: number): void {
    const state = this.readState();
    if (state.pending?.sequence !== sequence) {
      throw new Error(`Run ${this.runId} is no longer waiting for that interaction.`);
    }
    this.writeState({ ...state, pending: undefined, status: "running" });
  }

  writeResponse(sequence: number, response: InteractionResponse): void {
    const state = this.readState();
    if (state.pending?.sequence !== sequence) {
      throw new Error(`Run ${this.runId} is not waiting for that interaction.`);
    }
    writeJsonAtomically(join(this.directory, `response-${sequence}.json`), { response, sequence });
  }

  async waitForResponse(sequence: number, signal: AbortSignal): Promise<InteractionResponse> {
    const path = join(this.directory, `response-${sequence}.json`);
    while (!existsSync(path)) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Run was aborted.");
      }
      await sleep(POLL_INTERVAL_MS);
    }
    const value = readJson<{ response: InteractionResponse; sequence: number }>(path);
    if (value.sequence !== sequence) {
      throw new Error(`Run ${this.runId} received a response for the wrong interaction.`);
    }
    rmSync(path, { force: true });
    return value.response;
  }

  async waitForNextEvent(afterSequence = 0): Promise<FinalRunEvent | InteractionEvent> {
    while (true) {
      const event = this.event();
      if (event.type === "final_result" || (event.type === "interaction_required" && event.sequence > afterSequence)) {
        return event;
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  finish(result: RunResult, cleanup: () => void): FinalRunEvent {
    const { runId, worktree } = this.readState();
    const final: FinalRunEvent = {
      type: "final_result",
      status: "completed",
      runId,
      worktree,
      worktreeRetained: true,
      result,
    };

    // Keep the patch recoverable before cleanup. Only publish a terminal event
    // to run, respond, status and result once we know whether cleanup worked.
    this.saveResult(final);
    try {
      cleanup();
      final.worktreeRetained = false;
    } catch (error) {
      final.status = "failed";
      final.worktreeRetained = existsSync(worktree);
      final.result = {
        ...result,
        error: `Muse completed, but worktree cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    this.writeFinal(final);
    return final;
  }

  private saveResult(final: FinalRunEvent): void {
    writeJsonAtomically(join(this.directory, "result.json"), final);
  }

  writeFinal(final: FinalRunEvent): void {
    this.saveResult(final);
    const state = this.readState();
    this.writeState({ ...state, final, pending: undefined, status: final.status });
  }

  private writeState(state: StoredRun): void {
    writeJsonAtomically(join(this.directory, "state.json"), state);
  }
}
