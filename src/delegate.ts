import { rejectCancelledRun } from "./cancellation.js";
import type { InteractionRequest, InteractionResponse, Provider } from "./provider/provider.js";
import type { Repository } from "./repository.js";
import { collectWorktreeChanges, createSeededWorktree, type SnapshotOptions } from "./worktree.js";

export type DelegationResult = {
  baseline: string;
  changedFiles: string[];
  providerStderr: string;
  response: string;
};

export type DelegationRequest = {
  onActivity?(): void;
  prompt: string;
  provider: Provider;
  requestInteraction?(interaction: InteractionRequest): Promise<InteractionResponse>;
  repository: Repository;
  signal: AbortSignal;
  snapshotLimits?: SnapshotOptions;
  worktree: string;
};

export async function delegate(request: DelegationRequest): Promise<DelegationResult> {
  rejectCancelledRun(request.signal);
  const snapshot = createSeededWorktree(request.repository, request.worktree, request.snapshotLimits);

  request.onActivity?.();
  const providerResult = await request.provider.run({
    onActivity: request.onActivity,
    prompt: request.prompt,
    requestInteraction: request.requestInteraction,
    signal: request.signal,
    workspaceRoot: snapshot.worktree,
  });
  const changedFiles = collectWorktreeChanges(snapshot.worktree, snapshot.baseline);

  return {
    baseline: snapshot.baseline,
    changedFiles,
    providerStderr: providerResult.stderr,
    response: providerResult.response,
  };
}
