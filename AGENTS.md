# AGENTS.md — OrbitReceipts

For AI agents (and humans) working in this repo.

## What this is
Verifiable escrow receipts for agent jobs on Stellar testnet: lock XLM with
memo=sha256(job receipt), release with memo=sha256(completion), audit both
from Horizon with PASS/FAIL + score. Entry point: `src/orbit.mjs`.

## Rules
- Testnet only until Soroban escrow lands. Never commit `.orbit-state.json`
  or any secret key; it is gitignored — keep it that way.
- Receipt hashing: hash the canonical receipt object only (never include the
  hash field itself). The auditor must stay independent: it re-reads chain
  state from Horizon, never trusts local state for amounts/parties/memos.
- Every claim in README needs a tx hash or a runnable command behind it.
- No mocked chain data. If Horizon is unreachable, fail loudly.

## Verify
```bash
npm install
node src/orbit.mjs init
node src/orbit.mjs create-job 10 "verify"
node src/orbit.mjs release <jobId>
node src/orbit.mjs audit <jobId>   # expect score 100, exit 0
```

## Roadmap / milestones (Stellar Hacks: Full Orbit, deadline 2026-12-29 20:00 UTC)
- [x] 2026-12-15 v0.1: lock/release/audit on testnet, demo evidence committed
- [ ] 2026-12-19: refund path (timeout → buyer) + dispute flag in audit
- [ ] 2026-12-22: MCP server wrapper (audit_job / create_job tools) — kill
      checkpoint: if not runnable by 12-22, ship v0.1 as-is
- [ ] 2026-12-26: Soroban escrow contract on testnet (stretch; only if MCP
      wrapper is done) + README tx evidence refresh
- [ ] 2026-12-28: submission pack (description, demo evidence, optional video)
- [ ] 2026-12-29: submit on DoraHacks before 20:00 UTC

Kill criteria: testnet flow broken and unfixable in 2h → submit honest WIP;
total build effort cap 16 agent-hours.
