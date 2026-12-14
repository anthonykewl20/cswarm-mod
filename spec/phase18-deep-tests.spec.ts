// v0.1.18 deep tests, failing-first. Each block reproduces a bug a user hits, from a real artifact
// (the v0.1.17 run-27 .swarm/ of /tmp/mightybox-v0117-live) or from a spec, and goes red when its
// fix is reverted.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { AgentTransport, AgentTransportRequest } from '../supervisor/transport'
import { formatChecksHeadline, formatProofsLine, proofGapLines, WAKE_PROSE_COLUMNS } from '../shared/ui-state'
import { summarizeProofLedger } from '../supervisor/proof-ledger'
import type { ProofLedger } from '../supervisor/proof-ledger'
import { SLOW, ScriptedTransport, anchorOf, cand, missionOf, planVia, repoWith, runMission, writeText } from './engine-fixtures'

describe('1. run 27 (turn-limit DONE claim): files_changed keeps the first path whole', () => {
  // Run 27, .swarm/results/w1-T1-missing-model-jobs.json and w1-T2a-app-health-confirm.json: the
  // supervisor's claim listed "ackend/app/Jobs/Monitoring/SyncSiteCronLastRunJob.php". The whole
  // `git status --porcelain` output was trimmed, so the first " M path" lost its leading space and
  // slice(3) ate the path's first character. The engine keeps these paths for the seam check.
  const MAX_TURNS = 'Claude Code returned an error result: Reached maximum number of turns (8)'
  const A = 'src/alpha.js'
  const B = 'src/beta.js'
  const VERIFY = `grep -q done ${A} && grep -q done ${B}`

  class TurnLimited implements AgentTransport {
    readonly inner = new ScriptedTransport({
      orchestrator: req => planVia(req, [{ ...cand('T1', { edit_targets: [A, B], verify_cmd: VERIFY, produces_proofs: ['PR-1'] }), task_mode: 'feature', test_seam: 'alpha' } as never]),
      worker: req => {
        for (const path of [A, B]) writeText(join(req.cwd, path), `${readFileSync(join(req.cwd, path), 'utf8')}export const done = 1\n`)
        return { outcome: 'FAILED', finalText: 'Now let me run verify.' }
      },
    })
    async runAgent(request: AgentTransportRequest) {
      const result = await this.inner.runAgent(request)
      return request.role === 'sonnet_coder' ? { ...result, error: MAX_TURNS } : result
    }
  }

  it('two tracked files modified, verify green at the turn limit: both paths are recorded exactly', { timeout: SLOW }, async () => {
    const repo = repoWith({ [A]: 'export const a = 1\n', [B]: 'export const b = 1\n' })
    const run = await runMission(repo, missionOf(anchorOf(['OC-1'], [{ id: 'PR-1', cmd: VERIFY }])), new TurnLimited())
    expect(run.board.decisions.some(item => item.decision.startsWith('TURN_LIMIT_CONTINUATION w1-T1:')), run.board.decisions.map(d => d.decision).join('\n')).toBe(true)
    const saved = JSON.parse(readFileSync(join(repo.root, '.swarm', 'results', 'w1-T1.json'), 'utf8')) as { packet: { files_changed: string[] } }
    expect([...saved.packet.files_changed].sort()).toEqual([A, B])
  })
})

describe('2. run 27 wake-up: every count says what it counts, and no gate gap is left unsaid', () => {
  // /tmp/mightybox-v0117-live/.swarm/proof-ledger.json, verbatim. The wake-up said "2/2 checks passed
  // (2 sampled · 0 waivers)" while the panel said "5/5 checks · 2/2 guards"; "red-on-base 1" with no
  // denominator (Main Chat: "The new proof failed on the base branch before the change, so it does
  // catch the bug", for both tickets; T2a-app-health-confirm had no red check); "mutants 9/9 killed
  // (9/10 sites · 2 self-healed)" read as "2 needed a retry"; BASE_REGRESSION_BROKEN SKIPPED in
  // waves 1-3 was not on any line.
  const RUN27 = JSON.parse(String.raw`{"anchor_hash":"5d7904f7fe7b85a8b6f72660936523e03657fafea32831bdf368ee4b92d8f0b5","cached_reuse_count":0,"coverage":{"checked_files":4,"uncovered":[]},"dispositions":[],"entries":[{"assurance_level":"sampled","command_sha256":"35cf6dcd336f86fe8ac9f2184ebbff25a44ad4734e9bc18eebce40415fbb76ea","commit":"0d3a18b72a8e81b163cda0ef72015c5113c08088","covered_tree_or_files_hash":"files:dfea6efeaecef47f65a8ae1e200674fc81903078b17d2f2993bfb3910cfbdb67","details":"exit 0 in 92158ms, sampled","duration_ms":92158,"exit_code":0,"files_sha256":"dfea6efeaecef47f65a8ae1e200674fc81903078b17d2f2993bfb3910cfbdb67","id":"PR-1","last_verified_wave":3,"log_path":".swarm/proofs/health-confirm-missing-site-jobs/wave-3/PR-1.log","proof_id":"PR-1","status":"VERIFIED"}],"gate_repairs_succeeded":2,"integration_checks":[{"cycle":1,"detail":"2 test file(s) clean","gate":"TEST_TAMPER_FOCUS_OR_SKIP","status":"PASS","wave":1},{"cycle":1,"detail":"the mission allows breaking test edits","gate":"BASE_REGRESSION_BROKEN","status":"SKIPPED","wave":1},{"cycle":1,"detail":"1 test file(s) clean","gate":"TEST_TAMPER_FOCUS_OR_SKIP","status":"PASS","wave":2},{"cycle":1,"detail":"the mission allows breaking test edits","gate":"BASE_REGRESSION_BROKEN","status":"SKIPPED","wave":2},{"cycle":1,"detail":"1 PR-* command(s) exit 0","gate":"PR_COMMANDS","status":"PASS","wave":3},{"cycle":1,"detail":"1 test file(s) clean","gate":"TEST_TAMPER_FOCUS_OR_SKIP","status":"PASS","wave":3},{"cycle":1,"detail":"the mission allows breaking test edits","gate":"BASE_REGRESSION_BROKEN","status":"SKIPPED","wave":3}],"mission_id":"health-confirm-missing-site-jobs","mutant_results":[{"killed":3,"red_on_base":true,"scope_id":"T1-missing-model-jobs","self_healed":true,"tested":3,"total_sites":3},{"killed":6,"red_on_base":false,"scope_id":"T2a-app-health-confirm","self_healed":false,"tested":6,"total_sites":7}],"mutation_summary":{"mutants_killed":9,"mutants_tested":9,"red_on_base_verified":1,"tasks_checked":2,"total_mutable_sites":10},"schema_version":1,"task_checks":[{"assurance_level":"sampled","files":["backend/app/Jobs/Monitoring/SyncSiteCronLastRunJob.php","backend/app/Jobs/Monitoring/SyncSiteMetadataJob.php","backend/app/Jobs/TrackableJob.php"],"mutants":{"killed":3,"self_healed":true,"tested":3,"total_sites":3},"mutants_killed":3,"red_on_base":true,"task_id":"T1-missing-model-jobs"},{"assurance_level":"sampled","files":["backend/app/Services/SiteHealthService.php"],"mutants":{"killed":6,"self_healed":false,"tested":6,"total_sites":7},"mutants_killed":6,"red_on_base":false,"task_id":"T2a-app-health-confirm"}],"waivers":[]}`) as ProofLedger
  const summary = summarizeProofLedger(RUN27, [{ id: 'PR-1' }])
  const text = [formatChecksHeadline(summary.checks, summary.waivers), formatProofsLine(summary, WAKE_PROSE_COLUMNS), ...proofGapLines(summary)].join('\n')

  it('the headline counts gate checks, not the plan checks the panel counts', () => {
    expect(formatChecksHeadline(summary.checks, summary.waivers)).toBe('2/2 gate checks passed (2 sampled · 0 waivers)')
  })
  it('red-on-base has its denominator and names the task without one', () => {
    expect(text).toContain('red-on-base 1/2 tasks')
    expect(text).toContain('No red-on-base proof (tests never shown failing without the change): T2a-app-health-confirm')
  })
  it('gate repairs are not read as mutants', () => {
    expect(text).toContain('mutants 9/9 killed (9/10 sites) · 2 gate repairs passed')
    expect(text).not.toContain('self-healed')
  })
  it('a skipped gate is named with its waves and reason', () => {
    expect(text).toContain('Skipped gates: BASE_REGRESSION_BROKEN in waves 1, 2, 3 (the mission allows breaking test edits)')
  })
})
