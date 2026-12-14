// Base Builder Codes (ERC-8021) on the Base commit tx: optional
// BASE_BUILDER_CODE appends the schema 0 data suffix to the commit
// calldata; unset means the tx is byte-for-byte unchanged. Fully offline:
// a local mock JSON-RPC server captures the signed tx, nothing is broadcast.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodeFunctionData, parseTransaction, keccak256, stringToHex, toHex, type Hex } from "viem";
import { setTestEnv } from "./helpers.js";

// Throwaway key generated per run, never funded, never leaves this process.
const KEY = generatePrivateKey();
const SIGNER = privateKeyToAccount(KEY).address;

// Mock Base RPC: answers what viem needs to prepare, sign and confirm one
// tx, and records every raw tx it is handed.
const rawTxs: Hex[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const reqs = JSON.parse(body);
    const one = (r: any) => {
      const ok = (result: unknown) => ({ jsonrpc: "2.0", id: r.id, result });
      switch (r.method) {
        case "eth_chainId": return ok("0x2105");
        case "eth_getTransactionCount": return ok("0x0");
        case "eth_estimateGas": return ok("0x186a0");
        case "eth_gasPrice": return ok("0x3b9aca00");
        case "eth_maxPriorityFeePerGas": return ok("0x1");
        case "eth_blockNumber": return ok("0x10");
        case "eth_getBlockByNumber":
          return ok({ number: "0x10", hash: "0x" + "11".repeat(32), baseFeePerGas: "0x3b9aca00", timestamp: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0", transactions: [] });
        case "eth_sendRawTransaction": {
          rawTxs.push(r.params[0]);
          return ok(keccak256(r.params[0]));
        }
        case "eth_getTransactionReceipt":
          return ok({
            transactionHash: r.params[0], blockHash: "0x" + "11".repeat(32), blockNumber: "0x10", status: "0x1",
            from: SIGNER, to: null, cumulativeGasUsed: "0x5208", gasUsed: "0x5208", effectiveGasPrice: "0x1",
            logs: [], logsBloom: "0x" + "00".repeat(256), transactionIndex: "0x0", type: "0x2", contractAddress: null,
          });
        default: return { jsonrpc: "2.0", id: r.id, error: { code: -32601, message: `mock: ${r.method}` } };
      }
    };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(Array.isArray(reqs) ? reqs.map(one) : one(reqs)));
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());

setTestEnv("mainnet");
process.env.BASE_RPC_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.COMMIT_BASE_CONTRACT = "0x1111111111111111111111111111111111111111";
process.env.COMMIT_BASE_DEPLOY_BLOCK = "40000000";
process.env.COMMIT_BASE_SENDER = SIGNER;
const { baseBuilderCodeSuffix, sendBaseCommitTx, COMMIT_ABI } = await import("../src/commit.js");

const MARKER = "80218021802180218021802180218021";
const DAY = "2026-12-13";
const HASH = ("0x" + "ab".repeat(32)) as Hex;

// Independent schema 0 encoder straight from ERC-8021: codes ASCII joined
// by comma, 1-byte length, schema 0x00, 16-byte marker.
function schema0(codes: string[]): Hex {
  const ascii = stringToHex(codes.join(","));
  const len = (ascii.length - 2) / 2;
  return (ascii + toHex(len, { size: 1 }).slice(2) + "00" + MARKER) as Hex;
}

test("code baseapp: spec order is codes, length, schema 0x00, marker", () => {
  // ERC-8021 schema 0 and ox/erc8021: codes || codesLength || schemaId || marker.
  const spec = "0x62617365617070070080218021802180218021802180218021";
  assert.equal(schema0(["baseapp"]), spec);
  assert.equal(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "baseapp" } as any), spec);
  // The Builder Codes overview page shows 0x07 || "baseapp" || 0x00 || marker
  // as a sendCalls capability value. Same bytes, length first. Read
  // backwards per the spec (marker, schema, then the length byte), its
  // length byte is 0x70 ("p"), longer than the data, so a spec decoder
  // rejects it. We follow the spec, ox and the app developer page.
  const overview = "0x07626173656170700080218021802180218021802180218021";
  assert.notEqual(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "baseapp" } as any), overview);
  assert.equal(overview.slice(-36, -34), "70");
});

test("suffix matches the docs bc_ example and the hand-rolled schema 0 encoder", () => {
  assert.equal(
    baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "bc_b7k3p9da" } as any),
    "0x62635f62376b33703964610b0080218021802180218021802180218021",
  );
  assert.equal(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "  bc_b7k3p9da  " } as any), schema0(["bc_b7k3p9da"]));
});

test("unset, empty or invalid code means no suffix", () => {
  assert.equal(baseBuilderCodeSuffix({} as any), undefined);
  assert.equal(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "" } as any), undefined);
  assert.equal(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "   " } as any), undefined);
  assert.equal(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "a,b" } as any), undefined);
  assert.equal(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "bc x" } as any), undefined);
  assert.equal(baseBuilderCodeSuffix({ BASE_BUILDER_CODE: "é" } as any), undefined);
});

const COMMIT_DATA = encodeFunctionData({ abi: COMMIT_ABI, functionName: "commit", args: [DAY, HASH] });

test("Base commit tx calldata is byte-for-byte unchanged when BASE_BUILDER_CODE is unset", async () => {
  rawTxs.length = 0;
  await sendBaseCommitTx(DAY, HASH, { COMMIT_BASE_SIGNER_PRIVATE_KEY: KEY } as any);
  assert.equal(rawTxs.length, 1);
  const tx = parseTransaction(rawTxs[0]);
  assert.equal(tx.data, COMMIT_DATA);
  assert.equal(tx.to?.toLowerCase(), "0x1111111111111111111111111111111111111111");
  assert.equal(tx.chainId, 8453);
});

test("Base commit tx carries the ERC-8021 suffix when BASE_BUILDER_CODE is set", async () => {
  rawTxs.length = 0;
  await sendBaseCommitTx(DAY, HASH, { COMMIT_BASE_SIGNER_PRIVATE_KEY: KEY, BASE_BUILDER_CODE: "bc_b7k3p9da" } as any);
  assert.equal(rawTxs.length, 1);
  const tx = parseTransaction(rawTxs[0]);
  assert.equal(tx.data, COMMIT_DATA + schema0(["bc_b7k3p9da"]).slice(2));
  assert.ok(tx.data!.endsWith(MARKER));
});
