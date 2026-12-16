---
name: implement-and-test-code
description: Add or update automated tests, including tests-only requests and changes to existing assertions, or implement a feature or bug fix that needs coverage. Delegate test writing to Muse through codex-delegate.
---

Identify the public behavior and the coverage it needs. Whenever the task calls for adding or changing tests, have Muse propose those changes through `codex-delegate` with the bundled `test-writer` profile before writing tests yourself. This includes small changes to existing tests and tests-only requests. For tests-only requests, leave production code untouched. Honor explicit requests about testing, test order and delegation. Respect repository sharing restrictions and the `CODEX_DELEGATE_ACTIVE` nesting guard.

Choose a testing skill without asking the user to name one.

- Default to `write-blind-tests` when you can state the API, preconditions and expected outcomes independently of the implementation. This includes well-defined features and reproducible bugs. Start Muse before editing, then implement while it works. Keep your implementation independent of the proposed tests until it is ready.
- Use `write-informed-tests` after implementation when the task depends on existing behavior, integration details or gaps in the current suite. Prefer it for refactors and existing code without a separate specification. Surface ambiguous product requirements instead of treating the implementation as the specification.
- For complex changes with an independent contract, complete the blind pass first. If concrete risks remain, use an informed pass against the implementation and accepted tests. Give it only the remaining gaps. Skip this pass if the user requested blind testing only.

Use the selected skill's verification and disagreement workflow. If delegation fails or yields no useful tests, report that and cover the gaps locally unless the user requested delegation only. Never silently switch an explicitly blind task to an informed run. Report checks you ran separately from Muse's claims.
