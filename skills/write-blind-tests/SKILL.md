---
name: write-blind-tests
description: Ask Muse to write independent tests from a clear behavioral contract, public API or bug reproduction without seeing source. Use for blind or test-first requests and well-specified new behavior. Use write-informed-tests for implementation-specific coverage.
---

Use the `codex-delegate` skill for its delegation checks, interaction handling and test review. Respect user and repository restrictions on testing and sharing data. If delegation is unavailable, explain the limitation and respect requests for independent tests only.

Prepare a self-contained contract with the public import or entry point, signature, preconditions, inputs, observable outcomes, errors, edge cases, test framework and a new test file path. Distinguish required behavior from unspecified choices. Omit source, diffs, proposed algorithms, private helpers and expected values derived from the implementation. Give only public setup instructions needed to write runnable tests.

Run `codex-delegate run "CONTRACT" test-writer --blind --background`. Never include untracked files in the blind run. Muse gets an empty checkout. Do not approve attempts to find the implementation. Answer questions using the contract alone.

For implementation requests, implement independently in the caller while Muse works. If the user explicitly requests tests first, wait for and review the tests before editing production code. Where feasible, confirm that they fail for the expected reason first. For tests-only requests leave production code untouched.

Collect the proposal with `codex-delegate wait RUN_ID` and handle any interactions. Inspect the staged tests. Validate against the current implementation with `codex-delegate validate RUN_ID -- COMMAND ARGS...`. The blind worktree itself lacks the implementation. Include required untracked inputs only in local validation.

Follow the shared test review steps in `codex-delegate`. Keep feedback limited to the specification and relevant observations. Never copy the implementation into the blind worker. If the implementation is unavailable, report what remains unverified.
