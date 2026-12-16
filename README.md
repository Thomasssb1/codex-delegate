# Codex Delegate

Codex Delegate lets Codex hand a bounded coding task to a Muse agent. The agent works in an isolated Git worktree, so it does not change your checkout. Run commands emit one JSON Lines event, making the protocol safe for callers that cannot hold stdin open.

It includes agents for writing tests and reviewing changes.

## Setup

You need Node.js 20 or later and a working `muse` command.

By default, the CLI runs `muse` from your `PATH`. To use a custom `muse.binary` from `.codex-delegate.yml`, verify the executable first and pass `--allow-repo-muse-binary` to `run` for that invocation. This executable starts before Muse can ask for approval.

To use this checkout during development:

```sh
npm install
npm run build
npm link
codex-delegate install-skills
```

`npm link` puts `codex-delegate` on your global PATH. If you use a Node version manager, link it in the environment Codex uses. `install-skills` installs the bundled Codex skills under `~/.codex/skills`, so Codex can use them from any repository.

After updating a linked checkout, rebuild the CLI and refresh its installed skills together.

```sh
npm run build
codex-delegate install-skills --force
```

If you installed an older version, move the old `codex-delegate-test` and `codex-delegate-review` folders out of your skills directory after updating. The installer leaves them in place to preserve any local edits.

## Automatic testing and review

Ask Codex to implement a function, feature or bug fix in a Git checkout. Codex can select `implement-and-test-code` even when you don't mention tests. After implementing the change, Codex asks Muse's `test-writer` for missing coverage, reviews and runs the tests in Muse's worktree, then applies the accepted changes and verifies them in your checkout.

For code review requests, `review-code` asks Muse's `reviewer` for findings and checks them against the code. Both skills use `codex-delegate` to run Muse in an isolated worktree.

Automatic selection needs no changes to Codex settings or repository instructions. Selection can vary between runs. To choose a workflow explicitly, mention `$implement-and-test-code` or `$review-code`. If a newly installed skill is missing from the skill list, start a fresh Codex session.

The worker sees tracked edits by default. For a new file, the skill checks which untracked files would be included before sharing them.

## Use it

From inside a Git repository, list the available agents:

```sh
codex-delegate agents
```

Run the test writer:

```sh
codex-delegate run "Add focused tests for the current changes." test-writer
```

`run` waits until Muse either finishes or requests input, then prints one event. Both events carry `runId`:

```json
{"type":"interaction_required","runId":"...","sequence":1,"interaction":{}}
```

Inspect `interaction.rawArgs` and choose one of the offered `interaction.choices`. If `allow_once` is offered and the operation is appropriate, reply in a new command.

```sh
codex-delegate respond RUN_ID --response '{"choiceId":"allow_once"}'
```

Each `respond` call prints the next interaction event or a `final_result` event. Use `codex-delegate status RUN_ID` to read the current event or `codex-delegate result RUN_ID` to recover the final event without contacting Muse again.

## Review and apply a run

A completed run leaves a locked, detached Git worktree available for inspection. The final event gives you its path and a summary of the changes.

```json
{
  "type": "final_result",
  "status": "completed",
  "runId": "...",
  "worktree": "/path/to/worker",
  "worktreeRetained": true,
  "result": {
    "baseline": "...",
    "changedFiles": ["double.test.mjs"],
    "response": "Added tests for double.",
    "stderr": ""
  }
}
```

The baseline captures your checkout at the start of the run, including tracked edits. Muse's changes are staged only in the worker. Use the returned `worktree` and `result.baseline` to review the files and run the project's checks there. Ignored directories such as `node_modules` may need to be installed first.

```sh
git -C "$worktree" diff --cached "$baseline"
(cd "$worktree" && npm test)
```

If you revise the worker's files, stage the intended edits there and review them again. Apply uses the worker's current index, skips new untracked files from validation and refuses unstaged changes to tracked files. From the original checkout, check the transfer and apply it when ready.

```sh
codex-delegate apply RUN_ID --check
codex-delegate apply RUN_ID
```

`apply` checks for conflicts before writing. It leaves your index and branch untouched. Verify the changes locally, then run `codex-delegate cleanup RUN_ID` to discard the entire worker directory. You can also clean up a run without applying it, including a review with no edits. Cleanup keeps the result metadata and sets `worktreeRetained` to `false`.

For a failed run, check `result.error` and `result.stderr`. If `worktreeRetained` is true, inspect the partial work before cleanup. Failed runs cannot be applied.

## Worker inputs

Untracked files are not sent to Muse by default. Pass `--include-untracked` for a specific run, or set `snapshot.includeUntracked: true` in `.codex-delegate.yml` when that is intentional.

Delegated workers run with `CODEX_DELEGATE_ACTIVE=1` in their environment, and `codex-delegate run` refuses to nest inside a worker unless you pass `--allow-nested`. Worker agent profiles also instruct the subagent to do the work directly instead of delegating again.

## Project agents

Codex Delegate defaults to `muse-ember-1.1`. Set `muse.model` in `.codex-delegate.yml` for a repository-wide default, `model` in an agent profile for that agent, or `--model` to override both for one run.

Add a file such as `.codex-agents/api-tester.md` to give a project its own agent. Project agents override bundled agents with the same name.

```md
---
name: api-tester
description: Test the API changes.
provider: muse
model: muse-spark-1.3
---

Write focused tests for the requested API behaviour. Do not change production code.
```
