---
name: review-code
description: Review code changes for bugs, regressions and missing coverage with an independent Muse reviewer. Use for code review requests.
---

Identify the changes and expected behavior to review. Respect the requested scope and any restrictions on sharing code.

If `CODEX_DELEGATE_ACTIVE=1` marks this process as a worker or delegation is disallowed, review the changes directly.

Otherwise use the `codex-delegate` skill to run Muse's `reviewer`. Give it the review scope, relevant requirements and the changes to inspect, including related tests. Request findings only.

Verify findings against the code before reporting them. Include file locations and explain the impact. Clean up the review worktree after verification. Never apply reviewer edits. Only edit files if the user requested fixes. If delegation fails, disclose that and complete the review locally unless the user requested delegation only.
