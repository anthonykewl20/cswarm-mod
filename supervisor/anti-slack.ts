// Mechanical anti-slacking checks (0 model tokens): a worker's last edit must be followed by a
// passing verify, a test command that exits 0 must actually have run tests, and newly added lines
// of the owned edit targets must carry no unfinished-stub marker.
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { TaskMode } from '../shared/schemas'
import { stripAnsi } from './deterministic-runner'
import { isTestFile } from '../shared/edit-slices'
import { CswarmError, git } from './support'

export type AntiSlackCode = 'UNVERIFIED_FINAL_EDIT' | 'VACUOUS_VERIFY_NO_TESTS' | 'UNFINISHED_STUB_MARKER'
export const ANTI_SLACK_CODES: readonly AntiSlackCode[] = ['UNVERIFIED_FINAL_EDIT', 'VACUOUS_VERIFY_NO_TESTS', 'UNFINISHED_STUB_MARKER']

// ---------------------------------------------------------------------------------------------
// Edit / verify ordering

/**
 * Sequence numbers of one worker run: every mutate or verify call takes the next number. A
 * mutation is surgical_edit / write_target succeeding; a passing verify is run_verify exiting 0
 * with real tests (a vacuous run never counts).
 */
export type EditVerifyLedger = { last_mutation_seq: number; last_passing_verify_seq: number }

export class EditVerifyTracker {
  private seq = 0
  private lastMutation = 0
  private lastPassingVerify = 0

  noteMutation(): void {
    this.lastMutation = ++this.seq
  }

  noteVerify(passed: boolean): void {
    this.seq += 1
    if (passed) this.lastPassingVerify = this.seq
  }

  ledger(): EditVerifyLedger {
    return { last_mutation_seq: this.lastMutation, last_passing_verify_seq: this.lastPassingVerify }
  }
}

/** The worker edited after its last passing verify (or never verified an edit at all). */
export function isUnverifiedFinalEdit(ledger: EditVerifyLedger | undefined): boolean {
  return ledger !== undefined && ledger.last_mutation_seq > 0 && ledger.last_passing_verify_seq < ledger.last_mutation_seq
}

// ---------------------------------------------------------------------------------------------
// Vacuous test runs

/** A command (or one link of a `&&` / `;` chain) that runs a test runner, in any common stack. */
const TEST_RUNNER =
  /(?:^|[\s;&|(/])(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+|bunx\s+)?(?:vitest|jest|mocha|ava|tap|pytest|py\.test|phpunit|pest|rspec|ctest|nextest)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w:-]+)?\b|\bnode\s+(?:[^;&|]*\s)?--test\b|\bpython[\d.]*\s+-m\s+(?:pytest|unittest)\b|\b(?:go|cargo|dotnet|swift|deno|mix|zig\s+build)\s+test\b|\bcargo\s+nextest\b|\b(?:mvn|mvnw|gradle|gradlew)\b[^;&|]*\btest\b|\b(?:rake|bundle\s+exec\s+rake)\s+(?:test|spec)\b|\bphp\s+artisan\s+test\b|\bmake\s+(?:-\S+\s+)*test\b|\bcomposer\s+(?:run(?:-script)?\s+)?test\b|(?:^|[\s;&|(])(?:(?:php|python[\d.]*|node|ruby|perl|bash|sh)\s+|\.\/)(?:[\w.-]+\/)*(?:run[-_]?)?tests?(?:\.[a-z]+)?(?=$|[\s;&|)])/

export function isTestRunnerCommand(cmd: string): boolean {
  return TEST_RUNNER.test(cmd)
}

/** Output that says no test ran (Vitest, Jest, Mocha, pytest, unittest, node:test, Go, Cargo, .NET, PHPUnit, RSpec, ...). */
const VACUOUS_MARKERS: readonly RegExp[] = [
  /\bNo test files found\b/i,
  /\bNo tests found\b/i,
  /\bno tests ran\b/i,
  /\bcollected 0 items\b/i,
  /\[no test files\]/,
  /\[no tests to run\]/,
  /\btesting: warning: no tests to run\b/,
  /\brunning 0 tests\b/,
  /\bRan 0 tests?\b/,
  /^(?:#|ℹ) tests 0$/m,
  /\bTests run: 0\b/,
  /(?:^|\s)0 passing\b/m,
  /\bNo tests executed\b/i,
  /\bNo test is available\b/i,
  /(?:^|\s)0 examples\b/m,
  /\bTests:\s+0 total\b/,
  /(?:^|\s)0 tests?\b(?! (?:failed|skipped))/m,
]

/** Output that proves at least one test ran, so a vacuous marker elsewhere (one empty package) does not count. */
const RAN_TESTS: readonly RegExp[] = [
  // `go test ./...`: `ok  <pkg>  0.01s` without `[no tests to run]`.
  /^ok\s+\S+\s+(?:[\d.]+s|\(cached\))(?![^\n]*\[no tests to run\])/m,
  /^--- PASS: /m,
  /\brunning [1-9]\d* tests?\b/,
  /\btest result: ok\. [1-9]\d* passed\b/,
  /\b[1-9]\d* (?:passed|passing)\b/,
  /\bRan [1-9]\d* tests?\b/,
  /^(?:#|ℹ) (?:tests|pass) [1-9]\d*$/m,
  /\bcollected [1-9]\d* items?\b/,
  /\b[1-9]\d* examples?, 0 failures\b/,
  /\bTests run: [1-9]\d*/,
  /\bOK \([1-9]\d* tests?/,
  /\bPassed!\s+-\s+Failed:\s+0, Passed:\s+[1-9]/,
]

export type VacuousVerdict = { vacuous: false } | { vacuous: true; marker: string }

/** Did a test command that exited 0 run no test at all? Wiring tasks and non-test commands are never vacuous. */
export function detectVacuousVerify(input: { cmd: string; output: string; taskMode: TaskMode }): VacuousVerdict {
  if (input.taskMode === 'wiring' || !isTestRunnerCommand(input.cmd)) return { vacuous: false }
  const text = stripAnsi(input.output)
  if (RAN_TESTS.some(pattern => pattern.test(text))) return { vacuous: false }
  for (const pattern of VACUOUS_MARKERS) {
    const hit = pattern.exec(text)
    if (hit !== null) return { vacuous: true, marker: hit[0].trim() }
  }
  return { vacuous: false }
}

/** Up to `max` bytes of a log: all of it, or its head and its tail. '' when it cannot be read. */
export function readLogForScan(path: string, max = 1024 * 1024): string {
  let fd: number | undefined
  try {
    const size = statSync(path).size
    fd = openSync(path, 'r')
    const read = (at: number, length: number): string => {
      const buffer = Buffer.alloc(length)
      const got = readSync(fd as number, buffer, 0, length, at)
      return buffer.subarray(0, got).toString('utf8')
    }
    if (size <= max) return read(0, size)
    const half = Math.floor(max / 2)
    return `${read(0, half)}\n${read(size - half, half)}`
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// ---------------------------------------------------------------------------------------------
// Unfinished-stub markers in added lines

export type AddedLine = { file: string; line: number; text: string }
export type StubHit = AddedLine & { marker: string }

/** The `+` lines of a unified diff (headers excluded), with their new-file line numbers. */
export function addedLinesOfDiff(diff: string): AddedLine[] {
  const out: AddedLine[] = []
  let file = ''
  let next = 0
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('+++ ')) {
      file = raw.slice(4).replace(/^b\//, '').trim()
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk !== null) {
      next = Number(hunk[1])
      continue
    }
    if (raw.startsWith('+')) out.push({ file, line: next++, text: raw.slice(1) })
    else if (raw.startsWith(' ')) next += 1
  }
  return out
}

/** Every line of a new file, as added lines. */
export function addedLinesOfNewFile(file: string, content: string): AddedLine[] {
  const lines = content.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines.map((text, index) => ({ file, line: index + 1, text }))
}

/**
 * The lines a worker added to its edit targets, against the staging commit it forked from (a new
 * file: every line; a missing target: none). #26: the gates' copy of the engine's helper of the same
 * name; the engine keeps its own until the executor wiring (#41) removes it.
 */
export function addedLinesOfTargets(worktree: string, base: string, targets: readonly string[]): AddedLine[] {
  const out: AddedLine[] = []
  for (const path of targets) {
    const abs = join(worktree, ...path.split('/'))
    if (!existsSync(abs)) continue
    if (git(worktree, ['cat-file', '-e', `${base}:${path}`]).status !== 0) {
      out.push(...addedLinesOfNewFile(path, readFileSync(abs, 'utf8')))
      continue
    }
    const diff = git(worktree, ['diff', '--no-color', '--no-ext-diff', '-U0', base, '--', path])
    if (diff.status !== 0) throw new CswarmError('GIT_FAILED', `git diff ${base} -- ${path} failed: ${diff.stderr}`)
    out.push(...addedLinesOfDiff(diff.stdout.toString('utf8')))
  }
  return out
}

/** A reader of repo paths under `root` (undefined: unreadable). */
export function readUnder(root: string): (path: string) => string | undefined {
  return path => {
    try {
      return readFileSync(join(root, ...path.split('/')), 'utf8')
    } catch {
      return undefined
    }
  }
}

const STUB_MARKERS: readonly RegExp[] = [
  /\bTODO:/,
  /\bFIXME:/,
  /\bXXX:/,
  /throw\s+new\s+Error\(\s*(['"`])not implemented\1\s*\)/i,
  /\bpanic\(\s*"not implemented"\s*\)/i,
  /\bBadMethodCallException\(\s*(['"])not implemented\1\s*\)/i,
]

/** A test's description line (`it('...')`, `test("...")`, `describe(...)`, `t.Run("...")`): its text is data, not a marker. */
const TEST_DESCRIPTION = /^\s*(?:(?:it|test|describe|context|suite|specify)(?:\.\w+)*\s*\(\s*['"`]|t\.Run\(\s*"|#\s*\[test\])/

export function scanStubMarkers(lines: readonly AddedLine[]): StubHit[] {
  const hits: StubHit[] = []
  for (const line of lines) {
    if (TEST_DESCRIPTION.test(line.text)) continue
    for (const pattern of STUB_MARKERS) {
      const hit = pattern.exec(line.text)
      if (hit === null) continue
      hits.push({ ...line, marker: hit[0] })
      break
    }
  }
  return hits
}

// ---------------------------------------------------------------------------------------------
// v0.1.13 zero-trust proof gates: test files and explicit waivers

/**
 * v0.1.17: the one polyglot rule (shared/edit-slices isTestFile): `*.test.*`, `*.spec.*`,
 * `*Test.php` / `*Tests.php` (and Java/Kotlin/C#/Swift/Scala), `*_test.go|py|rb`, `test_*.py`,
 * `conftest.py`, `*_spec.rb`, or any path under tests/, test/, specs/, spec/ or __tests__/ at any
 * depth (backend/tests/Unit/...). Rust's inline `#[cfg(test)]` modules have no file of their own:
 * put the regression test in `tests/` for the red-on-base gate.
 */
export function isTestFilePath(path: string): boolean {
  return isTestFile(path)
}

export type WaivableGate = 'regression_test' | 'mutation'

const WAIVER_PHRASES: Readonly<Record<WaivableGate, readonly RegExp[]>> = {
  regression_test: [
    /\bwaive[sd]?\s+(?:the\s+)?(?:regression|unit)[- ]tests?(?:\s+additions?)?\b/gi,
    /\bno\s+(?:new\s+|additional\s+|added\s+)?(?:regression|unit)[- ]tests?\s+(?:are\s+|is\s+)?(?:required|needed)\b/gi,
    /\b(?:regression|unit)[- ]tests?(?:\s+additions?)?\s+(?:is\s+|are\s+)?(?:waived|not\s+required|not\s+needed|exempt(?:ed)?)\b/gi,
  ],
  // "mutation" alone is not enough: the phrase must name mutation testing ("no mutation" never waives).
  mutation: [
    /\b(?:waive[sd]?|skip(?:s|ped)?|disable[sd]?)\s+(?:the\s+)?mutation[- ]test(?:ing|s)?\b/gi,
    /\bmutation[- ]test(?:ing|s)?\s+(?:is\s+|are\s+)?(?:waived|skipped|disabled|not\s+required|not\s+needed|exempt(?:ed)?|off)\b/gi,
  ],
}

const NEGATION = /\b(?:no|not|never|without|nor|unless|except|cannot)\b|n't\b/i

/**
 * Does a mission CONSTRAINT explicitly waive a proof gate ("regression tests are waived", "no new
 * unit tests required", "skip mutation testing")? Only the constraints the person approved count:
 * the anchor's assertions and invariants never waive anything. Fail-closed: a sentence that is a
 * question, or that holds any other negation outside the matched phrase ("must not skip mutation
 * testing", "regression tests are waived unless ..."), does not waive.
 */
export function constraintsWaiveGate(constraints: readonly string[], gate: WaivableGate): boolean {
  for (const text of constraints) {
    for (const phrase of WAIVER_PHRASES[gate]) {
      for (const hit of text.matchAll(phrase)) {
        const at = hit.index ?? 0
        const start = Math.max(...['.', ';', '!', '?', '\n'].map(mark => text.lastIndexOf(mark, at - 1))) + 1
        const ends = ['.', ';', '!', '?', '\n'].map(mark => text.indexOf(mark, at + hit[0].length)).filter(index => index !== -1)
        const end = ends.length === 0 ? text.length : Math.min(...ends)
        const rest = `${text.slice(start, at)} ${text.slice(at + hit[0].length, end)}`
        if (text[end] === '?' || NEGATION.test(rest)) continue
        return true
      }
    }
  }
  return false
}

/**
 * Does the mission anchor explicitly allow placeholders? Only a phrase that pairs a permission word
 * with placeholders / stubs / TODOs counts ("placeholders are allowed", "may leave TODO stubs"),
 * and never one negated in its own clause ("no placeholders are allowed", "stubs are not ok").
 */
export function anchorPermitsPlaceholders(texts: readonly string[]): boolean {
  const noun = String.raw`(?:placeholders?|stubs?|stubbed|todos?|todo markers?|fixmes?|not[- ]implemented)`
  const permit = String.raw`(?:allowed|permitted|acceptable|ok|okay|fine)`
  const phrases = [
    new RegExp(String.raw`\b${noun}\b[^.;\n]{0,40}?\b${permit}\b`, 'gi'),
    new RegExp(String.raw`\b(?:allow|allows|permit|permits|may (?:leave|keep|use|add))\b[^.;\n]{0,40}?\b${noun}\b`, 'gi'),
  ]
  const negated = /\b(?:no|not|never|without|nor)\b|n't\b/i
  for (const text of texts) {
    for (const phrase of phrases) {
      for (const hit of text.matchAll(phrase)) {
        const before = text.slice(0, hit.index).split(/[.;\n]/).pop()?.slice(-24) ?? ''
        if (!negated.test(`${before} ${hit[0]}`.replace(/\bnot[- ]implemented\b/gi, ''))) return true
      }
    }
  }
  return false
}
