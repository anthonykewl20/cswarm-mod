---
name: engineering-craft
description: Stack-agnostic production engineering rules the cswarm supervisor preloads into coding workers, fixers and reviewers. Used by the cswarm supervisor only.
disable-model-invocation: true
user-invocable: false
---

# Engineering craft

## Design
- Deep modules: much capability behind a small interface.
- Deletion test: no wrapper whose removal loses nothing; no pass-through layers.
- Cut an adapter seam only for 2+ real implementations.
- Pass external dependencies in as parameters.
- Return values over hidden side effects.

## Execute by task_mode (default feature)
- feature, refactor: test only at test_seam (public API, CLI, endpoint, package boundary), never internal helpers. Red-green slices: one failing test for the missing behavior, then the least code that passes it. No speculative extras.
- bugfix: reproduce with a failing test or command at test_seam, minimize it, confirm the root cause, apply the smallest fix, keep the test green as a regression.
- wiring: config, glue, types. Prove with build, typecheck or verify_cmd; no invented unit mocks.
- Expected values come from independent literals, never from the code under test.
- Mock only external boundaries (network, clock, randomness, OS, external DB); never this repo's own modules.
- No TODO:, FIXME:, XXX: or "not implemented" stubs in delivered code.

## Output
- Work silently: no narration ("Let me read...", "Now I'll update..."), no prose echo of code, files or diffs.
- End with the compact JSON receipt only, after run_verify passes on your last edit.
