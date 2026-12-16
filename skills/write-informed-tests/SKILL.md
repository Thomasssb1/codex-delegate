---
name: write-informed-tests
description: Write or update unit, integration, or regression tests for existing code. Use for tests-only requests, refactors, and coverage gaps after implementation or blind testing. Delegate to Muse through codex-delegate.
---

Use the `codex-delegate` skill for its delegation checks, interaction handling and test review. Respect user and repository restrictions on sharing code. For tests-only requests leave production code untouched.

Work from the implementation in the caller's checkout. Identify the specific behaviors or risks that still lack coverage. Include tests accepted in an earlier blind pass when assessing gaps. Skip a redundant run when all requested behavior is covered.

Give Muse the public contract, relevant source and test paths, uncovered scenarios, project test command and where tests belong. Ask it to inspect the code and existing tests, add only meaningful missing coverage, and flag discrepancies with requirements. Avoid assertions tied to private implementation details or reproducing a bug as expected behavior.

Make sure needed new files are visible using the sharing checks in `codex-delegate`. Run `codex-delegate run "TASK" test-writer --bundled-agent --background` to send the bundled `agents/test-writer.md` instructions. While Muse works, continue independent checks. Use `codex-delegate wait RUN_ID` to collect the proposal, then follow the shared test review steps. Revalidate against current code after any fix or follow-up.
