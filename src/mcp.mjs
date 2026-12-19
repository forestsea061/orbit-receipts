#!/usr/bin/env node
// OrbitReceipts MCP server (stdio, JSON-RPC 2.0, no extra dependencies).
// Lets any MCP-speaking agent audit an escrow job or verify a receipt
// without trusting the marketplace that produced it.
//
// Tools:
//   audit_evidence  { evidence: <job object> } -> deterministic audit result
//   verify_receipt  { receipt: <object> }      -> recomputed sha256 + shape
//   audit_tx_pair   { evidence }               -> alias of audit_evidence
// Chain reads go to HORIZON_URL (default Stellar testnet Horizon).
import { Horizon } from "@stellar/stellar-sdk";
import { createInterface } from "node:readline";
import { auditJob, jobReceiptOf, receiptHashOf } from "./audit.mjs";

const server = new Horizon.Server(process.env.HORIZON_URL || "https://horizon-testnet.stellar.org");
const fetchTx = async (hash) => {
  const tx = await server.transactions().transaction(hash).call();
  const ops = await server.operations().forTransaction(hash).call();
  return { tx, ops: ops.records };
};

const TOOLS = [
  {
    name: "audit_evidence",
    description: "Deterministically audit an OrbitReceipts job evidence object against Stellar Horizon: recomputes receipt hashes, verifies worker signatures, parties, amount, native-XLM asset, memo binding, ordering, refund/dispute state. Returns score, verdict, outcome and per-check detail.",
    inputSchema: { type: "object", properties: { evidence: { type: "object" } }, required: ["evidence"] },
  },
  {
    name: "verify_receipt",
    description: "Recompute the canonical sha256 of a job receipt (v1 or v2 shape) so an agent can check a memo hash before locking funds.",
    inputSchema: { type: "object", properties: { receipt: { type: "object" } }, required: ["receipt"] },
  },
];

async function callTool(name, args) {
  if (name === "audit_evidence" || name === "audit_tx_pair") {
    const fetchAccount = async (pub) => { const a = await server.loadAccount(pub); return { signers: a.signers, thresholds: a.thresholds }; };
    return await auditJob(args.evidence, fetchTx, fetchAccount);
  }
  if (name === "verify_receipt") {
    const canonical = jobReceiptOf(args.receipt);
    return { canonical, sha256: receiptHashOf(canonical) };
  }
  throw new Error(`unknown tool ${name}`);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  const reply = (result) => process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result }) + "\n");
  const fail = (code, message) => process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } }) + "\n");
  try {
    if (msg.method === "initialize") {
      reply({ protocolVersion: msg.params?.protocolVersion || "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "orbit-receipts", version: "0.2.0" } });
    } else if (msg.method === "notifications/initialized") {
      // no reply
    } else if (msg.method === "tools/list") {
      reply({ tools: TOOLS });
    } else if (msg.method === "tools/call") {
      const out = await callTool(msg.params.name, msg.params.arguments || {});
      reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
    } else if (msg.id != null) {
      fail(-32601, `method not found: ${msg.method}`);
    }
  } catch (e) {
    if (msg.id != null) fail(-32000, String(e.message || e));
  }
}
