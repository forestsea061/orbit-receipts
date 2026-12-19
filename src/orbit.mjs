#!/usr/bin/env node
// OrbitReceipts — verifiable escrow receipts for agent jobs on Stellar testnet.
// Buyer locks XLM in an escrow account with memo=sha256(job receipt);
// worker signs acceptance of the receipt hash before lock; release pays the
// worker with memo=sha256(completion) countersigned by the worker; refund
// after deadline returns funds to the buyer with memo=sha256(refund receipt).
// Anyone can audit from Horizon — or from an exported evidence file alone.
import { Keypair, Horizon, TransactionBuilder, Operation, Asset, Memo, Networks, BASE_FEE } from "@stellar/stellar-sdk";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { auditJob, jobReceiptOf, completionReceiptOf, refundReceiptOf, receiptHashOf } from "./audit.mjs";

const HORIZON = process.env.HORIZON_URL || "https://horizon-testnet.stellar.org";
if (process.env.HORIZON_URL) console.error(`warning: non-default HORIZON_URL=${HORIZON} — a lying endpoint can feed false chain records`);
const server = new Horizon.Server(HORIZON);
const STATE = process.env.ORBIT_STATE || ".orbit-state.json";

function load() { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { jobs: {} }; }
function save(s) { writeFileSync(STATE, JSON.stringify(s, null, 2)); }
const signHash = (kp, hashHex) => kp.sign(Buffer.from(hashHex, "hex")).toString("base64");

async function fund(pub) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`);
}
async function pay(fromKp, to, amount, memoHashHex, coSigners = []) {
  const acct = await server.loadAccount(fromKp.publicKey());
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: to, asset: Asset.native(), amount: String(amount) }))
    .addMemo(Memo.hash(Buffer.from(memoHashHex, "hex"))).setTimeout(120).build();
  tx.sign(fromKp);
  for (const kp of coSigners) tx.sign(kp);
  return (await server.submitTransaction(tx)).hash;
}
const fetchAccount = async (pub) => {
  const a = await server.loadAccount(pub);
  return { signers: a.signers, thresholds: a.thresholds };
};
const fetchTx = async (hash) => {
  const tx = await server.transactions().transaction(hash).call();
  const ops = await server.operations().forTransaction(hash).call();
  return { tx, ops: ops.records };
};
async function runAudit(job) {
  const result = await auditJob(job, fetchTx, fetchAccount);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.verdict === "PASS" ? 0 : 1);
}

const [cmd, ...args] = process.argv.slice(2);
const state = load();

if (cmd === "init") {
  for (const role of ["buyer", "escrow", "worker"]) {
    if (!state[role]) { const kp = Keypair.random(); state[role] = { pub: kp.publicKey(), secret: kp.secret() }; }
    await fund(state[role].pub);
    console.log(role, state[role].pub);
  }
  save(state);
} else if (cmd === "init-multisig") {
  // Turn escrow into 2-of-3: operator master + buyer + worker, med threshold 2.
  // After this, no single party can move locked funds; release/refund need
  // operator + buyer co-signatures.
  const escrowKp = Keypair.fromSecret(state.escrow.secret);
  const acct = await server.loadAccount(state.escrow.pub);
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.setOptions({
      signer: { ed25519PublicKey: state.buyer.pub, weight: 1 },
    }))
    .addOperation(Operation.setOptions({
      signer: { ed25519PublicKey: state.worker.pub, weight: 1 },
      masterWeight: 1, lowThreshold: 2, medThreshold: 2, highThreshold: 2,
    }))
    .setTimeout(120).build();
  tx.sign(escrowKp);
  console.log("multisig tx", (await server.submitTransaction(tx)).hash);
  state.multisig = true; save(state);
} else if (cmd === "create-job") {
  // create-job [amount] [title] [deadlineMinutes] [deliverableSha256]
  const [amount = "10", title = "agent-task", mins = "1440", deliverable = null] = args;
  if (!/^\d+(\.\d{1,7})?$/.test(amount) || Number(amount) <= 0) throw new Error("invalid amount");
  const receipt = jobReceiptOf({
    v: 2, id: randomUUID().slice(0, 8), title, amount,
    buyer: state.buyer.pub, escrow: state.escrow.pub, worker: state.worker.pub,
    created: new Date().toISOString(),
    deadline: new Date(Date.now() + Number(mins) * 60000).toISOString(),
    deliverable,
  });
  const receiptHash = receiptHashOf(receipt);
  // Worker accepts the exact terms by signing the receipt hash before lock.
  // (Demo: all keys in one state file. Production: worker signs with own key,
  //  buyer only locks after verifying acceptanceSig — see README.)
  const acceptanceSig = signHash(Keypair.fromSecret(state.worker.secret), receiptHash);
  const buyerSig = signHash(Keypair.fromSecret(state.buyer.secret), receiptHash);
  const job = { ...receipt, receipt, receiptHash, buyerSig, acceptanceSig, multisig: !!state.multisig, status: "locked" };
  job.lockTx = await pay(Keypair.fromSecret(state.buyer.secret), state.escrow.pub, amount, receiptHash);
  // Pre-signed time-locked refund: escrow (+buyer co-sign under multisig)
  // signs a refund tx valid only at/after deadline. Buyer can broadcast it
  // unilaterally if the operator disappears. Sequence-pinned: any other
  // escrow tx first (e.g. release) invalidates it — by design.
  {
    const escrowKp = Keypair.fromSecret(state.escrow.secret);
    const acct = await server.loadAccount(state.escrow.pub);
    const refundTx = new TransactionBuilder(acct, {
      fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
      timebounds: { minTime: Math.floor(Date.parse(receipt.deadline) / 1000), maxTime: 0 },
    }).addOperation(Operation.payment({ destination: state.buyer.pub, asset: Asset.native(), amount: String(amount) }))
      .addMemo(Memo.hash(Buffer.from(receiptHash, "hex"))).build();
    refundTx.sign(escrowKp);
    if (state.multisig) refundTx.sign(Keypair.fromSecret(state.buyer.secret));
    job.refundPresignXdr = refundTx.toXDR();
  }
  state.jobs[job.id] = job; save(state);
  console.log(JSON.stringify(job, null, 2));
} else if (cmd === "release") {
  const job = state.jobs[args[0]];
  if (!job || job.status !== "locked") throw new Error("job not locked");
  const completion = completionReceiptOf({
    job: job.id, receiptHash: job.receiptHash,
    delivered: new Date().toISOString(), verdict: "accepted",
  });
  job.completion = completion;
  job.completionHash = receiptHashOf(completion);
  job.completionSig = signHash(Keypair.fromSecret(state.worker.secret), job.completionHash);
  job.releaseTx = await pay(Keypair.fromSecret(state.escrow.secret), state.worker.pub, job.amount, job.completionHash, state.multisig ? [Keypair.fromSecret(state.buyer.secret)] : []);
  job.status = "released"; save(state);
  console.log(JSON.stringify(job, null, 2));
} else if (cmd === "refund") {
  const job = state.jobs[args[0]];
  if (!job || job.status !== "locked") throw new Error("job not locked");
  if (job.receipt?.deadline && Date.now() < Date.parse(job.receipt.deadline))
    throw new Error(`deadline ${job.receipt.deadline} not reached; refund locked until then`);
  const refund = refundReceiptOf({
    job: job.id, receiptHash: job.receiptHash,
    refunded: new Date().toISOString(), reason: args[1] || "deadline-expired",
  });
  job.refund = refund;
  job.refundHash = receiptHashOf(refund);
  job.refundTx = await pay(Keypair.fromSecret(state.escrow.secret), state.buyer.pub, job.amount, job.refundHash, state.multisig ? [Keypair.fromSecret(state.buyer.secret)] : []);
  job.status = "refunded"; save(state);
  console.log(JSON.stringify(job, null, 2));
} else if (cmd === "refund-broadcast") {
  // Buyer broadcasts the pre-signed refund after deadline; no operator needed.
  const job = state.jobs[args[0]];
  if (!job?.refundPresignXdr) throw new Error("no pre-signed refund for job");
  const tx = TransactionBuilder.fromXDR(job.refundPresignXdr, Networks.TESTNET);
  job.refundTx = (await server.submitTransaction(tx)).hash;
  job.refundViaPresign = true; job.status = "refunded"; save(state);
  console.log("refund-broadcast tx", job.refundTx);
} else if (cmd === "dispute") {
  const job = state.jobs[args[0]];
  if (!job || job.status !== "locked") throw new Error("job not locked");
  job.dispute = { reason: args.slice(1).join(" ") || "unspecified", at: new Date().toISOString() };
  job.status = "disputed"; save(state);
  console.log(JSON.stringify(job, null, 2));
} else if (cmd === "export") {
  const job = state.jobs[args[0]];
  if (!job) throw new Error("unknown job");
  writeFileSync(args[1] || `evidence-${job.id}.json`, JSON.stringify(job, null, 2));
  console.log(`evidence written: ${args[1] || `evidence-${job.id}.json`}`);
} else if (cmd === "audit") {
  const job = state.jobs[args[0]];
  if (!job) throw new Error("unknown job");
  await runAudit(job);
} else if (cmd === "audit-evidence") {
  // Third-party audit: no state file, no secrets — evidence JSON + Horizon.
  const job = JSON.parse(readFileSync(args[0], "utf8"));
  await runAudit(job);
} else {
  console.log("usage: orbit init | init-multisig | create-job [amount] [title] [deadlineMinutes] [deliverableSha256] | release <jobId> | refund <jobId> [reason] | dispute <jobId> <reason> | export <jobId> [file] | audit <jobId> | audit-evidence <file>");
}
