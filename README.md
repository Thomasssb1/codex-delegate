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

The `implement-and-test-code` skill chooses a Muse testing workflow for features and fixes that need coverage, and for tasks that add or change tests on their own.

| Skill | When Codex uses it | What Muse sees |
| --- | --- | --- |
| `write-blind-tests` | A clear public contract or reproducible bug | The contract, public interfaces and test setup you supply |
| `write-informed-tests` | Existing behavior, a refactor or a gap in coverage | The current implementation and existing tests |

For complex changes Codex can follow a blind pass with an informed pass covering remaining risks. Both start Muse in the background using the bundled `agents/test-writer.md` profile. To choose one explicitly, mention `$write-blind-tests` or `$write-informed-tests`.

For code review requests, `review-code` asks Muse's `reviewer` for findings and checks them against the code. All workflows use `codex-delegate` to run Muse in an isolated worktree.

Codex can select the installed skills automatically for matching requests. To activate the testing workflow explicitly, mention `$implement-and-test-code` or the specific testing skill.

## Use it

From inside a Git repository, list the available agents:

```sh
codex-delegate agents
```

Run the informed test writer:

```sh
codex-delegate run "Add focused tests for the current changes." test-writer --bundled-agent --background
```

`--background` returns a run ID immediately. Use `codex-delegate wait RUN_ID` to collect a completed result or an interaction request. Both events carry `runId`:

```json
{"type":"interaction_required","runId":"...","sequence":1,"interaction":{}}
```

Inspect `interaction.rawArgs` and choose one of the offered `interaction.choices`. If `allow_once` is offered and the operation is appropriate, reply in a new command.

```sh
codex-delegate respond RUN_ID --response '{"choiceId":"allow_once"}'
```

Each `respond` call prints the next interaction event or a `final_result` event. Use `codex-delegate status RUN_ID` to read the current event or `codex-delegate result RUN_ID` to recover the final event without contacting Muse again.

## Blind testing

Give the test writer a self-contained contract and a new test path. Start it before implementation so both can proceed independently.

```sh
codex-delegate run "Use node:test in double.test.mjs. Import the named export double from ./double.mjs. For integers between -100 and 100 inclusive it returns twice the input." test-writer --blind --background
```

`--background` returns a run ID immediately. Implement the feature in your checkout, then use `codex-delegate wait RUN_ID` to collect the next interaction or final result. Review the staged tests before executing them.

`--blind` uses the bundled test writer in an empty, independent Git repository. It excludes project agent overrides, source files, untracked inputs and the caller's Git history. It rejects `run --blind --include-untracked`. Keep implementation details out of the task and any follow-ups. Workspace separation does not sandbox the provider process.

## Validate and discuss tests

For either workflow, validate the proposal against the latest implementation before applying. If the example's `double.mjs` is still untracked, include it locally.

```sh
codex-delegate validate RUN_ID --include-untracked -- node --test double.test.mjs
```

Validation creates a temporary checkout with current tracked edits and the proposed tests, runs the command there and removes the checkout on success or failure. The caller and retained worker stay unchanged. Test output goes to stderr and a JSON summary goes to stdout. The command's exit code is preserved. For projects with ignored dependencies, include setup in the command, for example `-- sh -c 'npm ci && npm test'`.

Keep useful tests even when they expose a bug. Fix the implementation and validate again. If an assertion is unsupported or redundant, give Muse the reason before applying.

```sh
codex-delegate follow-up RUN_ID "The contract only covers integers. Please reconsider the assertion about null input."
```

This resumes the same Muse session and worktree. Muse can revise the test or explain its reasoning. Review the updated proposal and validate it again. Each run allows two follow-ups. Codex makes the final decision using the requirements and the evidence.

## Review and apply a run

A completed run leaves its worktree available for inspection. The final event gives you its path and a summary of the changes.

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

The informed baseline includes your tracked edits at the start of the run. The blind baseline is empty. Muse's changes are staged only in the worker. Use the returned `worktree` and `result.baseline` to inspect them.

```sh
git -C "$worktree" diff --cached "$baseline"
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
