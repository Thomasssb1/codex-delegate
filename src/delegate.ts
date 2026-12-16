import { rejectCancelledRun } from "./cancellation.js";
import type { InteractionRequest, InteractionResponse, Provider } from "./provider/provider.js";
import type { Repository } from "./repository.js";
import { collectWorktreeChanges, createBlindWorktree, createSeededWorktree, type SnapshotOptions } from "./worktree.js";

export type DelegationResult = {
  baseline: string;
  changedFiles: string[];
  providerStderr: string;
  response: string;
  sessionId?: string;
};

export type FollowUp = { baseline: string; prompt: string; sessionId: string };

export type DelegationRequest = {
  blind?: boolean;
  followUp?: FollowUp;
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
  const baseline = request.followUp?.baseline ?? (request.blind
    ? createBlindWorktree(request.worktree)
    : createSeededWorktree(request.repository, request.worktree, request.snapshotLimits)).baseline;

  request.onActivity?.();
  const providerResult = await request.provider.run({
    onActivity: request.onActivity,
    prompt: request.followUp?.prompt ?? request.prompt,
    resumeSessionId: request.followUp?.sessionId,
    requestInteraction: request.requestInteraction,
    signal: request.signal,
    workspaceRoot: request.worktree,
  });
  const changedFiles = collectWorktreeChanges(request.worktree, baseline);

  return {
    baseline,
    changedFiles,
    providerStderr: providerResult.stderr,
    response: providerResult.response,
    sessionId: providerResult.sessionId,
  };
}
