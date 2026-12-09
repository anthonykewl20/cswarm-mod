# cswarm execution plan · {{mission_id}}

**Nothing is needed from you right now.** The swarm runs on its own and stays quiet until it is done, blocked, or needs a decision from you.

- **Plan:** {{total_waves}} wave(s), at most {{max_per_wave}} task(s) per wave, {{total_tasks}} task(s) in all
- **Staging branch:** {{staging_branch}}, cut from {{base_branch}} at {{base_commit_short}}; your branch is untouched until you merge
- **Isolation:** every worker edits only its own git worktree under `.swarm/wt/`
- **Review:** each wave is reviewed by a fresh Opus 5.5 reviewer ({{reviewer_model}}) that starts with no history
- **Context caps (soft/hard):** Haiku {{haiku_caps}} · Sonnet {{sonnet_caps}} · Opus {{opus_caps}}
- **Admission:** every task carries a signed budget receipt measured at {{base_commit_short}} under policy {{policy_hash_short}}

{{wave_sections}}

---

**Silence contract.** The main chat is woken only on `DONE`, `BLOCKED` or `NEEDS_USER`. Everything else shows in the pane and the status line.

Zero-token commands, any time: `/swarm-status` (progress) · `/swarm-tokens` (token ledger) · `/swarm-abort` (stop the swarm)
