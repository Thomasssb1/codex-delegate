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

Inspect `final_result.result` before changing the source checkout. You can recover the event with `codex-delegate result RUN_ID`. Only use a patch from a completed run.

- If it has `error`, do not apply a patch. If `error` or `stderr` clearly says that Muse usage, quota, or credits are exhausted, complete the task yourself unless the user explicitly asked for delegation only or told you not to. Otherwise, report the failed delegation and continue the calling workflow without pretending it succeeded.
- If `patch` is absent or empty, inspect `response` and continue the calling workflow.
- If `patch` is present, read it. Check the exact patch with `git apply --check --binary` before applying it with `git apply --binary`. Preserve unrelated changes.

Do not commit, push, or apply a patch merely because the response says it is correct.
