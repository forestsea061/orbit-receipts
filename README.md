# OrbitReceipts

Public repo: https://github.com/forestsea061/orbit-receipts — built during Stellar Hacks: Full Orbit (Dec 14–29, 2026); commit history is the provenance record.

**Verifiable escrow receipts for agent jobs on Stellar.**

Agent marketplaces have a trust gap: a buyer pays, a worker agent claims
delivery, and neither side can prove what was agreed or what happened.
OrbitReceipts anchors the agreement, the worker's signed acceptance, and
the outcome (release, refund, or dispute) on Stellar, so any third party
can audit the whole job from public chain data plus an evidence file —
no platform trust, no account, no secrets required.

## Lifecycle

```
                 worker signs acceptance (Ed25519 over receipt hash)
                                  │
 buyer ──lock XLM, memo=sha256(job receipt v2)──▶ escrow
                                  │
        ┌─────────────────────────┼──────────────────────────┐
        ▼ accepted                ▼ deadline passes          ▼ contested
 escrow ──release──▶ worker   escrow ──refund──▶ buyer    dispute flag:
 memo=sha256(completion),     memo=sha256(refund),        funds stay locked,
 worker countersigns          chained, ≥ deadline         no clean-release claim
        └─────────────────────────┼──────────────────────────┘
                                  ▼
        anyone: audit-evidence <file>  →  PASS/FAIL + score + outcome
```

**Pre-signed time-locked refund.** At lock time the escrow (plus buyer
co-signature under multisig) signs a refund transaction valid only at/after
the deadline (`timebounds.minTime`), memo-bound to the receipt hash. The
buyer holds this XDR in the evidence file and can broadcast it
unilaterally (`refund-broadcast`) if the operator disappears — the
operator cannot withhold a deadline refund. The auditor decodes and
verifies the pre-signed tx (destination, amount, memo, minTime, signature
count). Sequence-pinned by design: a release first invalidates it.

Receipt v2 binds: job id, title, amount, buyer/escrow/worker accounts,
creation time, **deadline**, and an optional **deliverable sha256** (hash of
the expected artifact/spec, so "what was ordered" is pinned before lock).

## The auditor (the product)

`src/audit.mjs` is a deterministic, dependency-light verifier. It treats
every input file as an untrusted claim and checks, independently:

1. Receipt/completion/refund hashes **recomputed from fields** — stored
   hashes are never trusted; terminal receipts must chain to the job hash.
2. **Worker signatures**: acceptance of the receipt hash, buyer signature, and countersignature
   of the completion hash, Ed25519-verified against the worker account.
3. Amount is a valid positive XLM amount (≤7dp, no exponent tricks).
4. Both transactions re-read from Horizon: successful, exactly one payment
   op, native XLM, correct sender/recipient/source, exact amount,
   memo == recomputed hash.
5. Terminal tx is distinct from and after the lock tx (ledger ordering).
6. Refund only at/after the receipt deadline **by chain time**, back to the buyer; pre-signed refund XDR verified.
7. Escrow signer set is 2-of-3 multisig (when claimed), verified from Horizon.
8. Release XOR refund (double-terminal claims fail); a disputed job cannot
   claim a clean release.

Output: `score` (passed/total checks), `verdict` PASS only at 100, and
`outcome`: `released | refunded | disputed | locked | inconsistent`.

Negative fixtures proving rejection of tampered amounts, memos, accounts,
assets, failed txs, reordering, duplicate payments, forged/missing
signatures, early refunds, wrong refund recipient, double-terminal and
dispute+release claims: `npm test` — **22 tests, 16 negative**.

## Run it (Stellar testnet)

```bash
npm install
node src/orbit.mjs init                                # buyer/escrow/worker + friendbot
node src/orbit.mjs init-multisig                       # escrow -> 2-of-3 (operator+buyer+worker)
node src/orbit.mjs create-job 10 "my-task" 1440        # lock 10 XLM, 24h deadline
node src/orbit.mjs release <jobId>                     # pay worker on acceptance
node src/orbit.mjs refund <jobId>                      # after deadline: back to buyer
node src/orbit.mjs dispute <jobId> "hash mismatch"     # freeze + flag
node src/orbit.mjs export <jobId> evidence.json        # portable evidence file
node src/orbit.mjs audit-evidence evidence.json        # third-party audit, exit 0 = PASS
npm test                                               # 22 tests, no network
```

Secrets for the three testnet accounts live in `.orbit-state.json`
(gitignored, testnet only — never reuse on mainnet). In production the
worker signs acceptance/countersignature with its own key; the buyer locks
only after verifying `acceptanceSig`.

## MCP server (agent-native audit)

Any MCP-speaking agent can audit a job before trusting a counterparty:

```bash
npm run mcp    # stdio JSON-RPC; tools: audit_evidence, verify_receipt
```

`audit_evidence` takes the evidence object and returns the full audit
result; `verify_receipt` recomputes a receipt's canonical sha256 so an
agent can check a memo hash before locking funds.

## Verified demos (testnet, 2026-12-15)

**Release path** — job `2768d918` ("orbit-v2-multisig", 10 XLM), signed
acceptance + countersigned completion, audit **100 PASS / released**:

- Lock: [`9ead080b4d453a945865861b509ff94b78268cf5095b94f2912fa987b03ed61b`](https://stellar.expert/explorer/testnet/tx/9ead080b4d453a945865861b509ff94b78268cf5095b94f2912fa987b03ed61b)
- Release: [`77d1626353b8d1b985f9dcdbf9e0192abe6358c74ec02a0d72ad2c9afff2b3e8`](https://stellar.expert/explorer/testnet/tx/77d1626353b8d1b985f9dcdbf9e0192abe6358c74ec02a0d72ad2c9afff2b3e8)
- Evidence: [demo-evidence-v2.json](demo-evidence-v2.json) — reproduce with
  `node src/orbit.mjs audit-evidence demo-evidence-v2.json`

**Refund path** — job `ed486fb9` ("orbit-presign-refund", 5 XLM, deadline
expired), audit **100 PASS / refunded**:

- Lock: [`496c86d3342da954108bcbd657ec4531395b1117af628eaa112473545d7fd6fb`](https://stellar.expert/explorer/testnet/tx/496c86d3342da954108bcbd657ec4531395b1117af628eaa112473545d7fd6fb)
- Refund (pre-signed, buyer-broadcast): [`da9cd6f0504d366f24ad44dfe79c909cf9ee68174e85f1754b9e8eab6b764727`](https://stellar.expert/explorer/testnet/tx/da9cd6f0504d366f24ad44dfe79c909cf9ee68174e85f1754b9e8eab6b764727)
- Evidence: [demo-evidence-refund.json](demo-evidence-refund.json)

v1 demo (job `5746d90f`, unsigned) remains auditable:
[demo-evidence.json](demo-evidence.json).

## Threat model & limits (read before trusting a score)

**What a 100 PASS means.** Two successful, distinct, correctly ordered
transactions move the agreed native XLM buyer→escrow→worker (or →buyer on
refund), each memo equals the sha256 of the claimed receipt, terminal
receipts chain to the job receipt, and the worker's signatures verify.
It proves the *record* is consistent and anchored. It does **not** prove
the work was done well — delivery quality is an off-chain judgment the
receipt only timestamps (bind a deliverable hash to narrow that gap).

**Custody in v0.2.** Escrow is a **2-of-3 multisig account** (operator +
buyer + worker, med threshold 2; `init-multisig`). No single party can move
locked funds: release/refund transactions need operator + buyer
co-signatures, and the auditor verifies the signer set and threshold from
Horizon before passing a job that claims multisig. Remaining trust: any
two of the three can collude; arbitration of a dispute still needs an
off-chain decision by two signers. Not yet a Soroban contract — that is
the next milestone to encode release/refund rules themselves on-chain.
Testnet only; do not lock real value against this version.

**Signature boundary.** Acceptance + countersignature close the v1 gap
where the worker signed nothing. The buyer is bound by signing the lock tx.
Completion *quality* remains asserted, not proven.

**Other limits.** Receipts are public-by-hash; fields leak to anyone you
share evidence with. Native XLM only. Horizon is trusted for chain reads —
point `HORIZON_URL` at your own node to remove that trust.

## How a marketplace integrates (15 lines)

```js
import { auditJob } from "./src/audit.mjs"; // or call the MCP audit_evidence tool
// On "job completed" webhook: never trust your own DB row — audit the evidence.
const result = await auditJob(evidenceFromWorker, fetchTxFromHorizon, fetchAccount);
if (result.verdict !== "PASS") holdPayout(result.checks.filter(c => !c.ok));
// result.outcome: released | refunded | disputed | locked | inconsistent
```

Or zero-code: the worker agent calls the MCP `audit_evidence` tool and
attaches the result to its delivery claim; the buyer re-runs the same call
and compares — deterministic, so both sides get identical verdicts.

## Why not just use an existing escrow?

| Approach | Who can move funds | Proof for third parties | Agent-native |
|---|---|---|---|
| Platform escrow (DB) | platform alone | none — trust the platform | API keys, webhooks |
| Plain multisig wallet | any threshold set | signatures only, no job terms | no |
| Soroban escrow contract | contract rules | on-chain state, custom indexer | contract calls |
| **OrbitReceipts** | **2-of-3 multisig** | **signed receipts + deterministic audit anyone replays** | **MCP tool + evidence file** |

The receipt/audit layer is the missing piece in the other three: binding
*what was agreed* (deadline, deliverable hash, signed acceptance) to *what
moved*, in a form an arbitrator verifies in one command. It composes with
a Soroban escrow later instead of competing with it.

## Who it's for / why Stellar

Agent marketplaces, bounty platforms and agent-to-agent commerce that
settle on Stellar and need receipts a buyer, worker, or arbitrator can
verify without trusting the platform's database. Stellar fits: ~5s
finality, sub-cent fees, native hash memos, and Horizon reads anyone can
replay. The audit layer is chain-data-only, so it ports to any marketplace
that anchors receipts the same way.

Built for Stellar Hacks: Full Orbit (Dec 2026). MIT licensed.
