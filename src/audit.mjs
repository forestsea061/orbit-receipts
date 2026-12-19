// Deterministic auditor for OrbitReceipts.
//
// Trust model: local state / evidence files are treated as untrusted
// *claims*. Every hash is recomputed from the receipt fields, signatures are
// verified against the claimed worker account, and every chain fact
// (parties, amount, asset, memo, success, ordering) is re-read via the
// injected fetchTx function (Horizon in production, fixtures in tests).
// A stored hash that disagrees with the recomputed hash fails the audit.
import { createHash } from "node:crypto";
import { Keypair, TransactionBuilder, Networks } from "@stellar/stellar-sdk";

export const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

// Canonical receipt shapes — key order is part of the hash preimage.
// v1 receipts (no `v` field) keep their original shape so historical demo
// evidence still audits; v2 adds deadline + deliverable hash binding.
export const jobReceiptOf = (j) => {
  const base = {
    id: j.id, title: j.title, amount: j.amount,
    buyer: j.buyer, escrow: j.escrow, worker: j.worker, created: j.created,
  };
  if (j.v >= 2) {
    return { v: 2, ...base, deadline: j.deadline, deliverable: j.deliverable ?? null };
  }
  return base;
};
export const completionReceiptOf = (c) => ({
  job: c.job, receiptHash: c.receiptHash, delivered: c.delivered, verdict: c.verdict,
});
export const refundReceiptOf = (r) => ({
  job: r.job, receiptHash: r.receiptHash, refunded: r.refunded, reason: r.reason,
});
// v2 receipts hash over canonical JSON (sorted keys, JCS-style) so any
// implementation reproduces the preimage; v1 keeps legacy JSON.stringify.
export const canonicalJson = (v) =>
  v === null || typeof v !== "object" ? JSON.stringify(v)
  : Array.isArray(v) ? "[" + v.map(canonicalJson).join(",") + "]"
  : "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
export const receiptHashOf = (receipt) =>
  sha256hex(receipt.v >= 2 ? canonicalJson(receipt) : JSON.stringify(receipt));

// Exact stroop comparison (1 XLM = 10^7 stroops) via BigInt — no floats.
export const toStroops = (a) => {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(String(a));
  return m ? BigInt(m[1]) * 10000000n + BigInt((m[2] || "").padEnd(7, "0")) : null;
};
const amountEq = (a, b) => toStroops(a) !== null && toStroops(a) === toStroops(b);
const memoHex = (tx) =>
  tx.memo_type === "hash" && tx.memo ? Buffer.from(tx.memo, "base64").toString("hex") : null;

function verifySig(pub, hashHex, sigB64) {
  try {
    return Keypair.fromPublicKey(pub).verify(
      Buffer.from(hashHex, "hex"), Buffer.from(sigB64, "base64"));
  } catch { return false; }
}

/**
 * Audit one job.
 * @param job  claimed job record (receipt fields, tx hashes, stored hashes,
 *             optional acceptance/completion signatures, refund/dispute)
 * @param fetchTx  async (hash) => { tx, ops } Horizon-shaped records
 * @returns { job, status, outcome, score, verdict, checks }
 *   outcome: released | refunded | disputed | locked | inconsistent
 */
export async function auditJob(job, fetchTx, fetchAccount = null) {
  const checks = [];
  const add = (label, ok, detail) => checks.push({ label, ok: !!ok, detail });

  // 1. Recompute hashes from receipt fields; never trust stored hashes.
  const receipt = job.receipt ? jobReceiptOf(job.receipt) : jobReceiptOf(job);
  // The hashed receipt terms must be the terms checked against the chain:
  // top-level job fields may not diverge from the receipt object.
  if (job.receipt) {
    const fields = ["id","title","amount","buyer","escrow","worker","created","deadline","deliverable"];
    const diverged = fields.filter((f) => (job[f] ?? null) !== (receipt[f] ?? null));
    add("job fields match hashed receipt terms", diverged.length === 0,
      diverged.length ? `diverged fields: ${diverged.join(", ")}` : "all terms identical");
  }
  const receiptHash = receiptHashOf(receipt);
  add("receipt hash recomputed from fields",
    !job.receiptHash || job.receiptHash === receiptHash,
    job.receiptHash === receiptHash ? receiptHash.slice(0, 16) + "…"
      : `stored ${String(job.receiptHash).slice(0, 16)}… != recomputed ${receiptHash.slice(0, 16)}…`);

  add("buyer/escrow/worker are distinct accounts",
    new Set([job.buyer, job.escrow, job.worker]).size === 3,
    "self-dealing evidence rejected");
  // Amount sanity: positive, ≤7dp (Stellar precision), no exponent tricks.
  const amtOk = /^\d+(\.\d{1,7})?$/.test(String(job.amount)) && Number(job.amount) > 0;
  add("amount is a valid positive XLM amount", amtOk, `amount=${job.amount}`);

  // 2. Buyer + worker signatures over the receipt hash (v2 required).
  if (receipt.v >= 2 || job.buyerSig) {
    add("buyer signed job receipt hash",
      !!job.buyerSig && verifySig(job.buyer, receiptHash, job.buyerSig),
      job.buyerSig ? "Ed25519 verify vs buyer account" : "buyer signature missing");
  }
  // Worker-signed acceptance (v2 required; v1 legacy has none).
  if (receipt.v >= 2 || job.acceptanceSig) {
    add("worker signed acceptance of receipt hash",
      !!job.acceptanceSig && verifySig(job.worker, receiptHash, job.acceptanceSig),
      job.acceptanceSig ? "Ed25519 verify vs worker account" : "acceptance signature missing");
  }

  // 3. Terminal receipt: completion (release) XOR refund.
  let terminalHash = null, terminalKind = null;
  if (job.releaseTx && job.refundTx) {
    add("exactly one terminal path (release xor refund)", false,
      "both releaseTx and refundTx present — double-spend claim");
  }
  if (job.releaseTx) {
    terminalKind = "release";
    if (job.completion) {
      const completion = completionReceiptOf(job.completion);
      terminalHash = receiptHashOf(completion);
      add("completion hash recomputed from fields",
        (!job.completionHash || job.completionHash === terminalHash) &&
          completion.job === job.id && completion.receiptHash === receiptHash,
        completion.receiptHash === receiptHash
          ? terminalHash.slice(0, 16) + "… chained to receipt"
          : "completion does not chain to recomputed receipt hash");
      if (receipt.v >= 2 || job.completionSig) {
        add("worker countersigned completion hash",
          !!job.completionSig && verifySig(job.worker, terminalHash, job.completionSig),
          job.completionSig ? "Ed25519 verify vs worker account" : "countersignature missing");
      }
    } else {
      add("completion hash recomputed from fields", false,
        "completion receipt not stored (legacy job); hash cannot be recomputed, refusing to trust stored hash");
    }
  }
  if (job.refundTx) {
    terminalKind = "refund";
    if (job.refundViaPresign) {
      terminalHash = receiptHash; // pre-signed refund memo binds job receipt
      add("refund via pre-signed time-locked tx", !!job.refundPresignXdr,
        "memo=receipt hash; presign verified below");
    } else if (job.refund) {
      const refund = refundReceiptOf(job.refund);
      terminalHash = receiptHashOf(refund);
      const afterDeadline = receipt.deadline
        ? Date.parse(refund.refunded) >= Date.parse(receipt.deadline) : false;
      add("refund hash recomputed + chained + at/after deadline",
        (!job.refundHash || job.refundHash === terminalHash) &&
          refund.job === job.id && refund.receiptHash === receiptHash && afterDeadline,
        !afterDeadline ? `refunded ${refund.refunded} before deadline ${receipt.deadline}`
          : terminalHash.slice(0, 16) + "… chained, deadline respected");
    } else {
      add("refund hash recomputed + chained + at/after deadline", false,
        "refund receipt not stored; refusing to trust stored hash");
    }
  }

  // 4. Chain checks per transaction.
  const checkTx = async (hash, from, to, expectMemoHex, label) => {
    let tx, ops;
    try {
      ({ tx, ops } = await fetchTx(hash));
    } catch (e) {
      add(label, false, `fetch failed: ${e.message || e}`);
      return null;
    }
    const payments = ops.filter((o) => o.type === "payment");
    const op = payments[0];
    const problems = [];
    if (tx.successful !== true) problems.push("tx not successful");
    if (payments.length !== 1 || ops.length !== 1) problems.push(`${ops.length} ops/${payments.length} payments (want exactly 1 payment, no other ops)`);
    if (op) {
      if (op.asset_type !== "native") problems.push(`asset_type=${op.asset_type} (want native XLM)`);
      if (op.from !== from) problems.push("sender account mismatch");
      if (op.to !== to) problems.push("recipient account mismatch");
      if (!amountEq(op.amount, job.amount)) problems.push(`amount ${op.amount} != ${job.amount}`);
    }
    if (tx.source_account && tx.source_account !== from) problems.push("tx source_account mismatch");
    if (memoHex(tx) !== expectMemoHex) problems.push("memo != recomputed receipt hash");
    add(label, problems.length === 0,
      problems.length ? problems.join("; ")
        : `${op.amount} XLM native ${op.from.slice(0, 6)}→${op.to.slice(0, 6)} memo=recomputed hash, successful, single payment op`);
    return tx;
  };

  const lockTx = await checkTx(job.lockTx, job.buyer, job.escrow, receiptHash,
    "lock: buyer→escrow native XLM, memo=sha256(job receipt)");
  let terminalTx = null;
  if (terminalKind === "release") {
    terminalTx = await checkTx(job.releaseTx, job.escrow, job.worker, terminalHash,
      "release: escrow→worker native XLM, memo=sha256(completion)");
  } else if (terminalKind === "refund") {
    terminalTx = await checkTx(job.refundTx, job.escrow, job.buyer, terminalHash,
      "refund: escrow→buyer native XLM, memo=sha256(refund receipt)");
  }

  // 5. Ordering + uniqueness.
  const ledgerOf = (tx) =>
    typeof tx.ledger_attr === "number" ? tx.ledger_attr
    : typeof tx.ledger === "number" ? tx.ledger : null;
  const terminalHashTx = job.releaseTx || job.refundTx;
  if (terminalHashTx) {
    const distinct = job.lockTx !== terminalHashTx;
    const lockLedger = lockTx && ledgerOf(lockTx);
    const termLedger = terminalTx && ledgerOf(terminalTx);
    const ordered = lockTx && terminalTx && lockLedger != null && termLedger != null &&
      (termLedger > lockLedger ||
        (termLedger === lockLedger && terminalTx.created_at >= lockTx.created_at));
    add("terminal tx is distinct and after lock", distinct && ordered,
      !distinct ? "lock and terminal share a tx hash"
        : ordered ? `lock ledger ${lockLedger} → terminal ledger ${termLedger}`
        : "terminal ledger/created_at is not after lock");
  }

  // Refund deadline enforced against CHAIN time, not evidence timestamps.
  if (terminalKind === "refund" && receipt.deadline) {
    const chainTime = terminalTx?.created_at;
    add("refund tx chain time at/after deadline",
      !!chainTime && Date.parse(chainTime) >= Date.parse(receipt.deadline),
      chainTime ? `chain ${chainTime} vs deadline ${receipt.deadline}`
                : "no chain created_at available");
  }

  // 6. Dispute flag: a disputed job must not also claim a clean release.
  if (job.dispute) {
    add("dispute recorded, no clean-release claim",
      !job.releaseTx && !job.refundTx && typeof job.dispute.reason === "string" && job.dispute.reason.length > 0,
      (job.releaseTx || job.refundTx) ? "disputed but terminal tx present"
        : `disputed: ${job.dispute.reason} (funds stay locked pending arbitration)`);
  }

  // 7. Multisig escrow config (v2 jobs claiming multisig): escrow account
  // must require 2-of-3 among operator master + buyer + worker signers, so
  // no single party can move locked funds unilaterally.
  if (receipt.v >= 2 || job.multisig) {
    if (!fetchAccount) {
      add("escrow is 2-of-3 multisig (buyer/worker/operator)", false,
        "v2 job but no account fetcher supplied; multisig cannot verify");
    } else {
      try {
        const acct = await fetchAccount(job.escrow);
        const signers = Object.fromEntries((acct.signers || []).map((x) => [x.key, x.weight]));
        // Exact 2-of-3: threshold 2, exactly the three named signers, each
        // weight exactly 1 — a weight-2 operator alone must not pass.
        const ok = acct.thresholds?.med_threshold === 2 &&
          acct.thresholds?.low_threshold === 2 && acct.thresholds?.high_threshold === 2 &&
          Object.keys(signers).length === 3 &&
          signers[job.escrow] === 1 && signers[job.buyer] === 1 && signers[job.worker] === 1;
        add("escrow is 2-of-3 multisig (buyer/worker/operator)", ok,
          ok ? `med_threshold=${acct.thresholds.med_threshold}, signers=${Object.keys(signers).length}`
             : `thresholds=${JSON.stringify(acct.thresholds)} signers=${JSON.stringify(signers)}`);
      } catch (e) {
        add("escrow is 2-of-3 multisig (buyer/worker/operator)", false, `account fetch failed: ${e.message || e}`);
      }
    }
  }

  // 8. Pre-signed time-locked refund (v2 guarantee): buyer holds a fully
  // signed refund tx valid only at/after deadline; operator cannot withhold.
  if (receipt.v >= 2 && !job.refundPresignXdr) {
    add("pre-signed time-locked refund held by buyer", false,
      "v2 job missing refundPresignXdr — guarantee cannot be omitted");
  } else if (job.refundPresignXdr) {
    try {
      const tx = TransactionBuilder.fromXDR(job.refundPresignXdr, Networks.TESTNET);
      const op = tx.operations[0];
      const memoOk = tx.memo?.type === "hash" &&
        Buffer.from(tx.memo.value).toString("hex") === receiptHash;
      const minTime = Number(tx.timeBounds?.minTime || 0);
      const deadlineEpoch = receipt.deadline ? Math.floor(Date.parse(receipt.deadline) / 1000) : 0;
      const needSigs = 2;
      const { StrKey } = await import("@stellar/stellar-sdk").catch(() => ({}));
      const hintOf = (pub) => { try { return Buffer.from(StrKey.decodeEd25519PublicKey(pub)).subarray(-4); } catch { return null; } };
      const sigHints = tx.signatures.map((sg) => sg.hint());
      const hasSigFrom = (pub) => { const h = hintOf(pub); return h && sigHints.some((x) => Buffer.from(x).equals(h)); };
      const sigsOk = hasSigFrom(job.escrow) && hasSigFrom(job.buyer);
      const ok = tx.operations.length === 1 && op.type === "payment" &&
        op.destination === job.buyer && amountEq(op.amount, job.amount) &&
        op.asset?.isNative?.() && memoOk && minTime >= deadlineEpoch &&
        sigsOk && tx.source === job.escrow && !op.source;
      add("pre-signed time-locked refund held by buyer", ok,
        ok ? `valid from ${new Date(minTime * 1000).toISOString()}, ${tx.signatures.length} sigs, memo=receipt hash`
           : `op=${op?.type} dest ok=${op?.destination === job.buyer} memoOk=${memoOk} minTime=${minTime} deadline=${deadlineEpoch} sigs=${tx.signatures.length}/${needSigs}`);
    } catch (e) {
      add("pre-signed time-locked refund held by buyer", false, `XDR decode failed: ${e.message || e}`);
    }
  }

  const passed = checks.filter((c) => c.ok).length;
  const score = checks.length ? Math.round((passed / checks.length) * 100) : 0;
  const outcome = score !== 100 ? "inconsistent"
    : job.dispute ? "disputed"
    : terminalKind === "release" ? "released"
    : terminalKind === "refund" ? "refunded"
    : score === 100 ? "locked" : "inconsistent";
  return { job: job.id, status: job.status, outcome, score,
           verdict: score === 100 ? "PASS" : "FAIL", checks };
}
