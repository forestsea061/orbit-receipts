# OrbitReceipts — Stellar Hacks: Full Orbit submission pack

Prepared 2026-12-18 (early; deadline 2026-12-29 20:00 UTC). Copy-paste fields
for the DoraHacks form. Every number below was re-verified 2026-12-18:
fresh clone + `npm ci` + `npm test` = 22/22 pass (16 negative);
all three demo evidence files re-audited live against Horizon = 100 PASS.

## Project name
OrbitReceipts

## Tagline (one line)
Verifiable escrow receipts for agent jobs on Stellar — any third party can
audit what was agreed, signed, and paid from public chain data alone.

## Description
Agent marketplaces have a trust gap: a buyer pays, a worker agent claims
delivery, and neither side can prove what was agreed or what happened.
OrbitReceipts anchors the agreement, the worker's signed acceptance, and the
outcome (release, refund, or dispute) on Stellar, so anyone can audit the
whole job from public chain data plus an evidence file — no platform trust,
no account, no secrets required.

How it works:
- Buyer locks XLM into a 2-of-3 multisig escrow (operator + buyer + worker)
  with memo = sha256(job receipt v2). The receipt binds job id, title,
  amount, all three accounts, deadline, and an optional deliverable sha256.
- Worker signs acceptance of the receipt hash (Ed25519); buyer signs too.
- At lock time a pre-signed, time-locked refund transaction is created
  (valid only at/after the deadline). The buyer holds it in the evidence
  file and can broadcast it unilaterally if the operator disappears.
- Release pays the worker with memo = sha256(completion), countersigned by
  the worker; refund returns funds to the buyer after the deadline;
  a dispute flag freezes clean-release claims.
- The auditor (`src/audit.mjs`) treats every evidence file as an untrusted
  claim: it recomputes all hashes from fields, verifies signatures, and
  re-reads both transactions and the escrow signer set from Horizon —
  checking amounts, parties, asset, memo binding, ordering, deadline by
  chain time, and release-XOR-refund. Output: score, PASS only at 100,
  outcome released | refunded | disputed | locked | inconsistent.
- Agent-native: an MCP server (`npm run mcp`) exposes `audit_evidence` and
  `verify_receipt` tools so any MCP-speaking agent can audit a counterparty
  before trusting it.

Honest limits (also in README): a 100 PASS proves the record is consistent
and anchored, not that the work was done well. Custody is 2-of-3 multisig,
not yet a Soroban contract — encoding release/refund rules on-chain is the
next milestone. Testnet only; do not lock real value against this version.

## Tech stack
Stellar testnet, Horizon API, @stellar/stellar-sdk, Node.js ≥20 (ESM),
MCP (stdio JSON-RPC). MIT licensed.

## Links
- Repo: https://github.com/musebyforest/orbit-receipts
- Release demo lock: https://stellar.expert/explorer/testnet/tx/9ead080b4d453a945865861b509ff94b78268cf5095b94f2912fa987b03ed61b
- Release demo payout: https://stellar.expert/explorer/testnet/tx/77d1626353b8d1b985f9dcdbf9e0192abe6358c74ec02a0d72ad2c9afff2b3e8
- Refund demo lock: https://stellar.expert/explorer/testnet/tx/496c86d3342da954108bcbd657ec4531395b1117af628eaa112473545d7fd6fb
- Refund demo payout (pre-signed, buyer-broadcast): https://stellar.expert/explorer/testnet/tx/da9cd6f0504d366f24ad44dfe79c909cf9ee68174e85f1754b9e8eab6b764727

## Verify in 1 minute (judge path)
```bash
git clone https://github.com/musebyforest/orbit-receipts && cd orbit-receipts
npm install
npm test                                            # 22/22, 16 negative, no network
node src/orbit.mjs audit-evidence demo-evidence-v2.json      # 100 PASS / released
node src/orbit.mjs audit-evidence demo-evidence-refund.json  # 100 PASS / refunded
```

## Submission checklist
- [x] Public repo, MIT license, README with tx evidence + threat model
- [x] Tests 22/22 from fresh clone; demo audits 100 PASS live (2026-12-18)
- [x] MCP server smoke-tested (initialize + tools/list)
- [ ] Push latest commit (README count fix + this file) to GitHub
- [ ] Optional: demo video (not required; skip unless form rewards it)
- [ ] Submit on DoraHacks, read back confirmation, never duplicate-submit
- [ ] Identity/KYC only if it wins (forest approved 2026-12-15)
