// Lifecycle tests: v2 signed receipts, refund path, dispute flag.
// Fixtures use real Stellar keypairs so signature checks are genuine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, Account, TransactionBuilder, Operation, Asset, Memo, Networks, BASE_FEE } from "@stellar/stellar-sdk";
import { auditJob, jobReceiptOf, completionReceiptOf, refundReceiptOf, receiptHashOf } from "../src/audit.mjs";

const buyer = Keypair.random(), escrow = Keypair.random(), worker = Keypair.random();
const sign = (kp, hashHex) => kp.sign(Buffer.from(hashHex, "hex")).toString("base64");
const memoB64 = (hashHex) => Buffer.from(hashHex, "hex").toString("base64");

function v2Job() {
  const receipt = jobReceiptOf({
    v: 2, id: "job00002", title: "signed-task", amount: "10",
    buyer: buyer.publicKey(), escrow: escrow.publicKey(), worker: worker.publicKey(),
    created: "2026-12-15T00:00:00.000Z", deadline: "2026-12-15T02:00:00.000Z",
    deliverable: "ab".repeat(32),
  });
  const receiptHash = receiptHashOf(receipt);
  const presign = new TransactionBuilder(new Account(escrow.publicKey(), "1"),
    { fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: Math.floor(Date.parse(receipt.deadline) / 1000), maxTime: 0 } })
    .addOperation(Operation.payment({ destination: buyer.publicKey(), asset: Asset.native(), amount: "10" }))
    .addMemo(Memo.hash(Buffer.from(receiptHash, "hex"))).build();
  presign.sign(escrow); presign.sign(buyer);
  const job = { ...receipt, receipt, receiptHash, multisig: true, refundPresignXdr: presign.toXDR(),
    buyerSig: sign(buyer, receiptHash), acceptanceSig: sign(worker, receiptHash),
    lockTx: "aa".repeat(32), status: "locked" };
  const txs = { [job.lockTx]: {
    tx: { successful: true, source_account: buyer.publicKey(), memo_type: "hash",
          memo: memoB64(receiptHash), ledger: 100, created_at: "2026-12-15T00:00:10Z" },
    ops: [{ type: "payment", from: buyer.publicKey(), to: escrow.publicKey(),
            amount: "10.0000000", asset_type: "native" }],
  } };
  return { job, txs };
}
export const goodAccount = async (pub) => ({ thresholds: { low_threshold: 2, med_threshold: 2, high_threshold: 2 },
  signers: [{ key: escrow.publicKey(), weight: 1 }, { key: buyer.publicKey(), weight: 1 }, { key: worker.publicKey(), weight: 1 }] });
const fetchFrom = (txs) => async (hash) => {
  if (!txs[hash]) throw new Error(`unknown tx ${hash}`);
  const r = txs[hash];
  return { tx: { ...r.tx }, ops: r.ops.map((o) => ({ ...o })) };
};
function addRelease(job, txs) {
  const completion = completionReceiptOf({ job: job.id, receiptHash: job.receiptHash,
    delivered: "2026-12-15T01:00:00.000Z", verdict: "accepted" });
  job.completion = completion;
  job.completionHash = receiptHashOf(completion);
  job.completionSig = sign(worker, job.completionHash);
  job.releaseTx = "bb".repeat(32); job.status = "released";
  txs[job.releaseTx] = {
    tx: { successful: true, source_account: escrow.publicKey(), memo_type: "hash",
          memo: memoB64(job.completionHash), ledger: 200, created_at: "2026-12-15T01:00:10Z" },
    ops: [{ type: "payment", from: escrow.publicKey(), to: worker.publicKey(),
            amount: "10.0000000", asset_type: "native" }],
  };
}
function addRefund(job, txs, refunded = "2026-12-15T03:00:00.000Z") {
  const refund = refundReceiptOf({ job: job.id, receiptHash: job.receiptHash,
    refunded, reason: "deadline-expired" });
  job.refund = refund;
  job.refundHash = receiptHashOf(refund);
  job.refundTx = "cc".repeat(32); job.status = "refunded";
  txs[job.refundTx] = {
    tx: { successful: true, source_account: escrow.publicKey(), memo_type: "hash",
          memo: memoB64(job.refundHash), ledger: 300, created_at: "2026-12-15T03:00:10Z" },
    ops: [{ type: "payment", from: escrow.publicKey(), to: buyer.publicKey(),
            amount: "10.0000000", asset_type: "native" }],
  };
}

test("v2 signed release passes, outcome=released", async () => {
  const { job, txs } = v2Job(); addRelease(job, txs);
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "PASS"); assert.equal(r.outcome, "released");
});

test("negative: forged acceptance signature fails", async () => {
  const { job, txs } = v2Job(); addRelease(job, txs);
  job.acceptanceSig = sign(buyer, job.receiptHash); // buyer, not worker
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.includes("acceptance")).detail, /Ed25519/);
});

test("negative: missing completion countersignature fails", async () => {
  const { job, txs } = v2Job(); addRelease(job, txs);
  delete job.completionSig;
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "FAIL");
});

test("refund after deadline passes, outcome=refunded", async () => {
  const { job, txs } = v2Job(); addRefund(job, txs);
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "PASS"); assert.equal(r.outcome, "refunded");
});

test("negative: refund before deadline fails", async () => {
  const { job, txs } = v2Job(); addRefund(job, txs, "2026-12-15T01:00:00.000Z");
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.startsWith("refund hash")).detail, /before deadline/);
});

test("negative: refund to worker instead of buyer fails", async () => {
  const { job, txs } = v2Job(); addRefund(job, txs);
  txs[job.refundTx].ops[0].to = worker.publicKey();
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "FAIL");
});

test("negative: release+refund double terminal fails", async () => {
  const { job, txs } = v2Job(); addRelease(job, txs); addRefund(job, txs);
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "FAIL");
  assert.ok(r.checks.some((c) => c.label.includes("exactly one terminal") && !c.ok));
});

test("dispute flags outcome and blocks clean release claim", async () => {
  const { job, txs } = v2Job();
  job.dispute = { reason: "deliverable hash mismatch", at: "2026-12-15T01:30:00.000Z" };
  job.status = "disputed";
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.outcome, "disputed"); assert.equal(r.verdict, "PASS");
  addRelease(job, txs);
  const r2 = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r2.verdict, "FAIL");
});

test("negative: invalid amount formats fail", async () => {
  for (const amount of ["0", "-5", "1e3", "10.12345678", "abc"]) {
    const { job, txs } = v2Job(); job.amount = amount;
    const r = await auditJob(job, fetchFrom(txs), goodAccount);
    assert.equal(r.checks.find((c) => c.label.startsWith("amount")).ok, false, amount);
  }
});

test("multisig escrow config verified; weak config fails", async () => {
  const { job, txs } = v2Job(); addRelease(job, txs); job.multisig = true;
  const good = async () => ({ thresholds: { low_threshold: 2, med_threshold: 2, high_threshold: 2 },
    signers: [{ key: job.escrow, weight: 1 }, { key: job.buyer, weight: 1 }, { key: job.worker, weight: 1 }] });
  const r = await auditJob(job, fetchFrom(txs), good);
  assert.equal(r.verdict, "PASS");
  const weak = async () => ({ thresholds: { med_threshold: 1 },
    signers: [{ key: job.escrow, weight: 1 }] });
  const r2 = await auditJob(job, fetchFrom(txs), weak);
  assert.equal(r2.verdict, "FAIL");
  const r3 = await auditJob(job, fetchFrom(txs)); // claimed but unverifiable
  assert.equal(r3.verdict, "FAIL");
});

test("negative: job fields diverging from hashed receipt fail", async () => {
  const { job, txs } = v2Job(); addRelease(job, txs);
  job.amount = "999"; // receipt still says 10; chain checks would use 999
  const r = await auditJob(job, fetchFrom(txs), goodAccount);
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.includes("match hashed")).detail, /amount/);
});

test("negative: weight-2 operator masquerading as 2-of-3 fails", async () => {
  const { job, txs } = v2Job(); addRelease(job, txs);
  const fake = async () => ({ thresholds: { low_threshold: 2, med_threshold: 2, high_threshold: 2 },
    signers: [{ key: job.escrow, weight: 2 }, { key: job.buyer, weight: 1 }, { key: job.worker, weight: 1 }] });
  const r = await auditJob(job, fetchFrom(txs), fake);
  assert.equal(r.verdict, "FAIL");
});
