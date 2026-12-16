---
name: codex-delegate
description: Run a bounded coding task in an isolated Muse worktree when a Codex workflow needs a subagent. Skip this skill inside a codex-delegate run.
---

Use this skill when another workflow needs an isolated subagent run.

Check `CODEX_DELEGATE_ACTIVE` in the current process. The CLI sets it to `1` inside a delegated worker. If it is `1`, do the work directly. Never bypass the nesting guard.

Check `command -v codex-delegate` and `codex-delegate agents`. Use the installed CLI from the target repository. If it is missing, report that and return to the calling workflow.

Use the installed `muse` on the user's PATH. Only pass `--allow-repo-muse-binary` if the user explicitly approves the specific executable configured by the repository.

Use `codex-delegate run "TASK" AGENT` or `codex-delegate run AGENT --task FILE`. Respect restrictions on sharing code with external providers. For blind testing use `--blind` with the bundled test writer and supply only the contract. For ordinary runs, tracked edits are visible in the isolated worktree. If required inputs are new, check `git ls-files --others --exclude-standard` first. Use `--include-untracked` only when all inputs are appropriate to share. Check repository snapshot settings too. Do not stage files in the caller for delegation.

With `--background`, save the `runId` from `run_status`. Use `codex-delegate wait RUN_ID` when ready for the next event. A pending interaction can pause the worker.

Each call prints one JSON event. For `interaction_required`, keep the `runId` and answer with `codex-delegate respond RUN_ID --response JSON`. Inspect `interaction.rawArgs` and the offered choices before approving a tool call. Prefer a one-time choice for actions within the user's request. A compound command can require several separate approvals. Ask the user when their input or approval is needed. Repeat until `final_result`. If a reply is lost, check `codex-delegate status RUN_ID`.

Read the final event's `status`, `worktree`, `worktreeRetained` and `result`. Recover it with `codex-delegate result RUN_ID` if needed. Keep the original checkout as your command base.

If the run failed, inspect `result.error` and `result.stderr`. Never apply a failed run. Report the failure and continue the calling workflow. If Muse usage, quota or credits are exhausted, complete the task yourself unless the user requested delegation only or told you otherwise.

For a completed run, read `result.response` and `result.changedFiles`. Use the retained worktree for review and validation.

1. Inspect the files there. Run `git -C "$worktree" diff --cached "$baseline"` using the event's `worktree` and `result.baseline`. The worker's edits, including new files, are staged in that worktree. The baseline includes the caller's initial edits.
2. For proposed tests, follow the test review below before accepting changes. For other edits, run relevant checks in the worker. If you revise files, stage only intended edits in the worker, review again and repeat the checks.
3. Only when the calling workflow accepts the changes, run `codex-delegate apply RUN_ID --check` and then `codex-delegate apply RUN_ID` from the original checkout. On conflict, preserve the worktree and resolve the discrepancy before retrying. Never apply empty or findings-only runs.
4. After verifying the applied changes in the original checkout or deciding to discard the work, run `codex-delegate cleanup RUN_ID` there. This removes the entire retained worktree. If recovery or review is still needed, keep it and report the run ID and path.

## Test review

Read the proposed tests before running them. Reject unrelated edits. Run `codex-delegate validate RUN_ID -- COMMAND ARGS...` from the caller to test the staged proposal against current code in a disposable checkout. For new inputs, review `git ls-files --others --exclude-standard` and add `--include-untracked` before `--` when appropriate. This copy stays local. Ignored dependencies may need setup in the same command. Distinguish setup errors from assertion failures.

Evaluate passing and failing tests against the agreed behavior. Keep useful tests. For a genuine failure on an implementation task, fix the caller's code and validate again. On tests-only tasks, report the bug and respect the requested scope.

For unsupported expectations, redundant coverage or faulty tests, identify the assertion and explain why using the contract and evidence. Group objections in `codex-delegate follow-up RUN_ID "FEEDBACK"` before applying. In blind mode omit implementation details and raw logs. Muse should revise or remove the disputed tests only if it agrees. Handle interactions as usual, read its reasoning, inspect the updated files and revalidate.

Allow at most two follow-ups per run. If disagreement remains, Codex decides using the requirements and evidence. Explain the decision and any unresolved ambiguity. Never drop a test solely to get a green run. Keep an unresolved proposal available for review if necessary. Apply only accepted changes, verify locally, then clean up.
