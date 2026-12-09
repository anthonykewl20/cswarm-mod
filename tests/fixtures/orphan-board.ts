// A board a SIGKILLed supervisor left mid-wave (captured from a scripted engine run): RUNNING, its
// pid gone, the orchestrator's row DONE and the worker's still ACTIVE. Pure data for the Mod tests.
import type { BoardState } from '../../shared/schemas'

export const ORPHAN_BOARD: BoardState = {
  "agent_ledger": [
    {
      "accounting_source": "RECONCILED_MODEL_USAGE",
      "agent_run_id": "orch-w1",
      "cache_creation_input_tokens": 500,
      "cache_read_input_tokens": 4000,
      "cap_status": "OK",
      "finished_at": "2026-12-09T09:30:37.103Z",
      "fresh_input_tokens": 1000,
      "hard_cap": 150000,
      "lifecycle_status": "DONE",
      "output_tokens": 300,
      "peak_step_context_tokens": 5500,
      "primary_model": "claude-opus-5-5",
      "role": "orchestrator",
      "soft_cap": 120000,
      "started_at": "2026-12-09T09:30:37.103Z",
      "task_title": "Plan mission waves",
      "tier": "opus_orchestrator",
      "total_tokens": 5800,
      "turns_completed": 1,
      "wave": 0
    },
    {
      "accounting_source": "LIVE_STREAM_ESTIMATE",
      "agent_run_id": "w1-T1",
      "cache_creation_input_tokens": 0,
      "cache_read_input_tokens": 0,
      "cap_status": "OK",
      "fresh_input_tokens": 0,
      "hard_cap": 150000,
      "lifecycle_status": "ACTIVE",
      "max_turns": 8,
      "output_tokens": 0,
      "peak_step_context_tokens": 0,
      "primary_model": "claude-sonnet-5-5",
      "role": "worker",
      "soft_cap": 120000,
      "started_at": "2026-12-09T09:30:37.207Z",
      "task_id": "T1",
      "task_title": "Build the T1 slice of CSV export",
      "tier": "sonnet",
      "total_tokens": 0,
      "turns_completed": 0,
      "wave": 1
    }
  ],
  "base_branch": "main",
  "base_commit": "b44509314f680afc898f767626138490a3516867",
  "completed_commits": [],
  "decisions": [],
  "deterministic_zero_token_steps": 2,
  "mission": {
    "acceptance": [
      "CSV opens in a spreadsheet"
    ],
    "constraints": [
      "No new dependencies"
    ],
    "goal": "Add CSV export to every report",
    "mission_id": "csv-export",
    "non_goals": [
      "PDF export"
    ],
    "open_questions": [],
    "outcome_anchor": {
      "anchor_hash": "7b372610e9ddc2ae07cef098cb5b7e407f1a6307a2b07fb42986bcbce6054cce",
      "final_outcome_summary": "Users can export any report as a valid CSV file",
      "must_be_true": [
        {
          "assertion": "Outcome OC-1 holds for every exported report",
          "id": "OC-1"
        }
      ],
      "must_not_break": [
        {
          "id": "INV-1",
          "invariant": "Existing JSON export output is unchanged"
        }
      ],
      "proof_contract": [
        {
          "cmd": "true",
          "expected": "PR-1 passes",
          "id": "PR-1",
          "type": "automated_test"
        }
      ]
    },
    "scope": [
      "src"
    ]
  },
  "outcome_anchor": {
    "anchor_hash": "7b372610e9ddc2ae07cef098cb5b7e407f1a6307a2b07fb42986bcbce6054cce",
    "final_outcome_summary": "Users can export any report as a valid CSV file",
    "must_be_true": [
      {
        "assertion": "Outcome OC-1 holds for every exported report",
        "id": "OC-1"
      }
    ],
    "must_not_break": [
      {
        "id": "INV-1",
        "invariant": "Existing JSON export output is unchanged"
      }
    ],
    "proof_contract": [
      {
        "cmd": "true",
        "expected": "PR-1 passes",
        "id": "PR-1",
        "type": "automated_test"
      }
    ]
  },
  "review_cycles": 0,
  "schema_version": 1,
  "staging_branch": "swarm/csv-export",
  "started_at": "2026-12-09T09:30:36.991Z",
  "status": "RUNNING",
  "supervisor_pid": 999999,
  "tasks": {
    "T1": {
      "current_action": "starting",
      "depends_on": [],
      "max_turns": 8,
      "measured_initial_tokens": 5109,
      "peak_step_context_tokens": 0,
      "produces_proofs": [
        "PR-1"
      ],
      "satisfies_outcomes": [
        "OC-1"
      ],
      "status": "ACTIVE",
      "step_context_tokens": 0,
      "task_id": "T1",
      "tier": "sonnet",
      "title": "Build the T1 slice of CSV export",
      "turn": 0,
      "wave": 1,
      "worker_id": "w1-T1"
    }
  },
  "total_waves": 1,
  "updated_at": "2026-12-09T09:30:37.207Z",
  "wave_number": 1,
  "waves": [
    {
      "phase": "CODING",
      "review_cycles": 0,
      "reviewer_id": "reviewer-w1",
      "task_ids": [
        "T1"
      ],
      "wave_number": 1
    }
  ]
}
