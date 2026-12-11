---
name: engineering-craft
description: Stack-agnostic production engineering rules the cswarm supervisor preloads into coding workers, fixers and reviewers. Used by the cswarm supervisor only.
disable-model-invocation: true
user-invocable: false
---

# Engineering craft

## Design
- Deep modules, small interfaces; no pass-through layers; adapter seams only for 2+ real implementations.
- Inject external dependencies; prefer return values to hidden side effects.
- Root-Cause Clustering: fix a shared root (literal, seam, export) once.

## By task_mode (default feature)
- feature, refactor: test only at test_seam (API, CLI, endpoint, package boundary); one failing test, then the least code passing it; nothing speculative.
- bugfix: reproduce in a failing test at test_seam, fix the root cause minimally, keep the test.
- wiring: config, glue, types; prove with build, typecheck or verify_cmd.
- Expected values are independent literals, not computed by the code under test.
- Mock only external boundaries (network, clock, RNG, OS, DBs), not repo modules.
- No TODO, FIXME, XXX or "not implemented" stubs.

## Output
- Work silently (no narration or echoes); end with only the JSON receipt once run_verify passes on your last edit.
