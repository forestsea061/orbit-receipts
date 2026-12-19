// Negative-fixture tests for the deterministic auditor (no network).
// Each fixture mutates exactly one fact of a known-good job and asserts the
// audit FAILs; the unmutated fixture must PASS with score 100.
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditJob, jobReceiptOf, completionReceiptOf, receiptHashOf } from "../src/audit.mjs";

const BUYER = "GBUYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ESCROW = "GESCROWAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const WORKER = "GWORKERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "GOTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function goodJob() {
  const receipt = {
    id: "job00001", title: "fixture-task", amount: "10",
    buyer: BUYER, escrow: ESCROW, worker: WORKER,
    created: "2026-12-15T00:00:00.000Z",
  };
  const receiptHash = receiptHashOf(jobReceiptOf(receipt));
  const completion = {
    job: receipt.id, receiptHash,
    delivered: "2026-12-15T01:00:00.000Z", verdict: "accepted",
  };
  const completionHash = receiptHashOf(completionReceiptOf(completion));
  const job = {
    ...receipt, receipt, completion, receiptHash, completionHash,
    lockTx: "aa".repeat(32), releaseTx: "bb".repeat(32), status: "released",
  };
  const txs = {
    [job.lockTx]: {
      tx: { successful: true, source_account: BUYER, memo_type: "hash",
            memo: Buffer.from(receiptHash, "hex").toString("base64"),
            ledger: 100, created_at: "2026-12-15T00:00:10Z" },
      ops: [{ type: "payment", from: BUYER, to: ESCROW, amount: "10.0000000", asset_type: "native" }],
    },
    [job.releaseTx]: {
      tx: { successful: true, source_account: ESCROW, memo_type: "hash",
            memo: Buffer.from(completionHash, "hex").toString("base64"),
            ledger: 200, created_at: "2026-12-15T01:00:10Z" },
      ops: [{ type: "payment", from: ESCROW, to: WORKER, amount: "10.0000000", asset_type: "native" }],
    },
  };
  return { job, txs };
}

const fetchFrom = (txs) => async (hash) => {
  if (!txs[hash]) throw new Error(`unknown tx ${hash}`);
  const rec = txs[hash];
  return { tx: { ...rec.tx }, ops: rec.ops.map((o) => ({ ...o })) };
};

test("known-good job passes with score 100", async () => {
  const { job, txs } = goodJob();
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "PASS");
  assert.equal(r.score, 100);
});

test("negative: wrong amount on release fails", async () => {
  const { job, txs } = goodJob();
  txs[job.releaseTx].ops[0].amount = "9.0000000";
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.startsWith("release")).detail, /amount/);
});

test("negative: wrong memo hash fails", async () => {
  const { job, txs } = goodJob();
  txs[job.lockTx].tx.memo = Buffer.alloc(32, 7).toString("base64");
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.startsWith("lock")).detail, /memo/);
});

test("negative: failed transaction fails", async () => {
  const { job, txs } = goodJob();
  txs[job.lockTx].tx.successful = false;
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.startsWith("lock")).detail, /not successful/);
});

test("negative: wrong recipient account fails", async () => {
  const { job, txs } = goodJob();
  txs[job.releaseTx].ops[0].to = OTHER;
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.startsWith("release")).detail, /recipient/);
});

test("negative: non-native asset fails", async () => {
  const { job, txs } = goodJob();
  txs[job.lockTx].ops[0].asset_type = "credit_alphanum4";
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.startsWith("lock")).detail, /asset_type/);
});

test("negative: tampered stored hash fails (recompute, don't trust)", async () => {
  const { job, txs } = goodJob();
  job.receiptHash = "ff".repeat(32);
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.checks.find((c) => c.label.startsWith('receipt hash')).ok, false);
});

test("negative: release before lock / same tx fails ordering", async () => {
  const { job, txs } = goodJob();
  txs[job.releaseTx].tx.ledger = 50;
  txs[job.releaseTx].tx.created_at = "2026-12-14T23:00:00Z";
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.at(-1).detail, /not after lock/);
});

test("stellar-sdk shape: ledger_attr number + ledger function passes", async () => {
  const { job, txs } = goodJob();
  for (const rec of Object.values(txs)) {
    rec.tx.ledger_attr = rec.tx.ledger;
    rec.tx.ledger = () => {};
  }
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "PASS");
});

test("negative: duplicate payment ops fail uniqueness", async () => {
  const { job, txs } = goodJob();
  txs[job.lockTx].ops.push({ ...txs[job.lockTx].ops[0] });
  const r = await auditJob(job, fetchFrom(txs));
  assert.equal(r.verdict, "FAIL");
  assert.match(r.checks.find((c) => c.label.startsWith("lock")).detail, /ops/);
});
