---
name: codex-delegate
description: Run a bounded coding task in an isolated Muse worktree when a Codex workflow needs a subagent. Skip this skill inside a codex-delegate run.
---

Use this skill when another workflow needs an isolated subagent run.

Check `CODEX_DELEGATE_ACTIVE` in the current process. The CLI sets it to `1` inside a delegated worker. If it is `1`, do the work directly. Never bypass the nesting guard.

Check `command -v codex-delegate` and `codex-delegate agents`. Use the installed CLI from the target repository. If it is missing, report that and return to the calling workflow.

Use the installed `muse` on the user's PATH. Only pass `--allow-repo-muse-binary` if the user explicitly approves the specific executable configured by the repository.

Use `codex-delegate run "TASK" AGENT` or `codex-delegate run AGENT --task FILE`. Tracked edits are visible in the isolated worktree. If required inputs are new, check `git ls-files --others --exclude-standard` first. Add `--include-untracked` only if every listed file is appropriate to share. Otherwise leave the flag off and supply the required implementation in the task text. Do not stage files for delegation.

Each call prints one JSON event. For `interaction_required`, keep the `runId` and answer with `codex-delegate respond RUN_ID --response JSON`. Inspect `interaction.rawArgs` and the offered choices before approving a tool call. Prefer a one-time choice for actions within the user's request. A compound command can require several separate approvals. Ask the user when their input or approval is needed. Repeat until `final_result`. If a reply is lost, check `codex-delegate status RUN_ID`.

Read the final event's `status`, `worktree`, `worktreeRetained` and `result`. Recover it with `codex-delegate result RUN_ID` if needed. Keep the original checkout as your command base.

If the run failed, inspect `result.error` and `result.stderr`. Never apply a failed run. Report the failure and continue the calling workflow. If Muse usage, quota or credits are exhausted, complete the task yourself unless the user requested delegation only or told you otherwise.

For a completed run, read `result.response` and `result.changedFiles`. Use the retained worktree for review and validation.

1. Inspect the files there. Run `git -C "$worktree" diff --cached "$baseline"` using the event's `worktree` and `result.baseline`. The worker's edits, including new files, are staged in that worktree. The baseline includes the caller's initial edits.
2. Run relevant checks with the worktree as the working directory. Ignored dependencies may need setup. Investigate failures. If you revise files, stage only the intended edits in the worker, review again and repeat the checks.
3. Only when the calling workflow accepts the changes, run `codex-delegate apply RUN_ID --check` and then `codex-delegate apply RUN_ID` from the original checkout. On conflict, preserve the worktree and resolve the discrepancy before retrying. Never apply empty or findings-only runs.
4. After verifying the applied changes in the original checkout or deciding to discard the work, run `codex-delegate cleanup RUN_ID` there. This removes the entire retained worktree. If recovery or review is still needed, keep it and report the run ID and path.
