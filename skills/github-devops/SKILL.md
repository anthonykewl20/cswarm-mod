---
name: github-devops
description: Production GitHub and DevOps rules the cswarm supervisor preloads into the orchestrator, reviewer and workers when a task touches .github/, containers, release or merge scripts. Used by the cswarm supervisor only.
disable-model-invocation: true
user-invocable: false
---

# GitHub and production DevOps

## 1. Topology, rulesets and merge queues
- Find the integration branch first (`development` vs `main`): PRs target it, releases promote from it.
- Read `CODEOWNERS`, the PR template and any repo merge wrapper (`scripts/safe-merge`); use them, never bypass them.
- Active rules come from `api repos/{owner}/{repo}/rules/branches/<branch>`; classic protection from `/branches/<branch>/protection`.
- Required status-check job names are an API: keep them stable when refactoring a workflow.
- No workflow-level `paths:` on a required check (the PR then waits on Pending forever); run a fast path-filter job and skip steps instead.
- A branch behind a merge queue needs `on: merge_group` in every required workflow.

## 2. Actions security and supply chain
- `permissions: {}` at the workflow top; grant per job (`contents: read`; `id-token: write` only for OIDC cloud federation, which replaces static cloud keys; `attestations: write` with `actions/attest-build-provenance`).
- Pin third-party `uses:` to a 40-char commit SHA with a `# vX.Y.Z` comment; no `@main`/`@master` refs.
- `actions/checkout` gets `persist-credentials: false` unless a later step pushes.
- Untrusted text (`github.event.issue.*`, PR title/body/`head.ref`, comment and review bodies, commit messages) goes through `env:` and `"$VAR"`, never `${{ }}` inside `run:` or `github-script`.
- `pull_request_target`, `workflow_run` and `issue_comment` run with secrets: never check out or execute the PR head there (TOCTOU); split into an unprivileged build and a privileged follow-up.
- Verify provenance with `gh attestation verify <artifact> --repo owner/repo`.

## 3. Reliability, caching and environments
- Every job sets `timeout-minutes`.
- `concurrency` with `cancel-in-progress: true` on PR CI; `false` on deploy and release runs.
- No `actions/cache` in release or publish jobs (cache poisoning): build release artifacts clean.
- Build the artifact once; promote the reviewed SHA through `staging` then `production` GitHub Environments (required reviewers, deployment branch policies).
- Pin the runner image (`ubuntu-24.04`) for reproducible releases; `ubuntu-latest` moves.
- Containers: multi-stage builds, a non-root `USER`, pinned base digests, `.dockerignore` for secrets and `.git`.

## 4. Reading GitHub with gh_read (read-only, $0)
- One `cmd` string, quoted like a shell line: `cmd: 'issue list --milestone "Milestone 26" --state all --json number,title,state'`. No pipes; plain `--json` fields beat a `--jq` template (rows come back one per item under a count line).
- Multi-account: pass `gh_user` once when `CLAUDE.md` names the account (later calls reuse it); `repo` only for another repository.
- CI failures: `run list --workflow <file> --limit 5`, then `run view <id> --log-failed` or `--job <id> --log`.
- Projects v2 and sub-issues: `api graphql -f query='query($endCursor: String) { ... first: 100, after: $endCursor ... }' --paginate`.
- PR review threads: GraphQL `pullRequest(number: N) { reviewThreads(first: 50) { nodes { isResolved comments(first: 5) { nodes { body path } } } } }`.
- Caches and rulesets: `cache list`, `ruleset list`, `ruleset check <branch>`.

## 5. Proof for DevOps tasks
- The $0 workflow audit (DEVOPS-01..08) runs on every touched workflow, action, `dependabot.yml` and `CODEOWNERS`; fix blocking findings, or waive one with `# cswarm-waive: DEVOPS-0N <reason>`.
- Editing an existing workflow: fix blocking DEVOPS-01..06 and the requested items with minimal surgical diffs; add no unrequested `concurrency` block, trigger or unrelated step rewrite.
- Prefer a verify_cmd that parses what you changed (`actionlint` when present, `docker build --check`, `make -n`), not a live deploy.
