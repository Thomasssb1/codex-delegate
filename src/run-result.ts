import type { DelegationResult } from "./delegate.js";

export type RunResult = {
  baseline?: string;
  changedFiles?: string[];
  error?: string;
  response?: string;
  stderr: string;
};

export function createRunResult(delegation: DelegationResult): RunResult {
  return {
    baseline: delegation.baseline,
    changedFiles: delegation.changedFiles,
    response: delegation.response,
    stderr: delegation.providerStderr,
  };
}

export function createFailedRunResult(error: string, stderr = ""): RunResult {
  return { error, stderr };
}
