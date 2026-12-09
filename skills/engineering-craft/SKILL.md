---
name: engineering-craft
description: Stack-agnostic production engineering rules the cswarm supervisor preloads into coding workers, fixers and reviewers. Used by the cswarm supervisor only.
disable-model-invocation: true
user-invocable: false
---

# Engineering craft

## Design
- Deep modules behind small interfaces; no pass-through layers; an adapter seam only for 2+ real implementations.
- Pass external dependencies in; prefer return values to hidden side effects.

## By task_mode (default feature)
- feature, refactor: test only at test_seam (public API, CLI, endpoint, package boundary); one failing test, then the least code that passes it; no speculative extras.
- bugfix: reproduce with a failing test at test_seam, fix the root cause minimally, keep the test.
- wiring: config, glue, types; prove with build, typecheck or verify_cmd.
- Expected values are independent literals, never computed by the code under test.
- Mock only external boundaries (network, clock, randomness, OS, external DB), never this repo's modules.
- Deliver no TODO, FIXME, XXX or "not implemented" stubs.

## Output
- Work silently (no narration, no prose echo of code); end with the JSON receipt only, after run_verify passes on your last edit.
