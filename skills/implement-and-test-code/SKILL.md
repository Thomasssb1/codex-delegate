---
name: implement-and-test-code
description: Implement functions, features and bug fixes in a Git checkout and delegate missing test coverage to Muse. Use for implementation requests even when the user does not mention tests. Skip explanations, documentation, review and tests-only requests.
---

Implement the requested behavior in the caller's checkout. Check which parts of the change still need test coverage.

When coverage is missing, use the `codex-delegate` skill to run Muse's `test-writer` before writing tests yourself. Give it the changed files, observable behavior, relevant edge cases, test runner and where the tests belong. Make sure the worker can see any new source files.

Skip delegation when `CODEX_DELEGATE_ACTIVE=1` marks this process as a worker, when the user opts out of testing or delegation, or when repository instructions prohibit it. Respect restrictions on sharing code with external providers.

Review and run the proposed tests in the retained worktree before applying them. Judge each test against the requested behavior, including when it fails. Fix genuine implementation bugs and keep the tests that exposed them. Accept only useful tests with no unrelated edits. If delegation fails or yields no useful tests, report that and cover the gaps locally unless the user requested delegation only.

Use the `codex-delegate` skill's apply and cleanup steps. Rerun the relevant checks in the caller's checkout before cleanup. Report local results separately from Muse's response.
