// v0.1.18 deep tests, failing-first. Each block reproduces a bug a user hits, from a real artifact
// (the v0.1.17 run-27 .swarm/ of /tmp/mightybox-v0117-live) or from a spec, and goes red when its
// fix is reverted.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { AgentTransport, AgentTransportRequest } from '../supervisor/transport'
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
