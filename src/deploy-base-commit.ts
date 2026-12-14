// Deploy PredictionCommit on Base mainnet. Dry run by default.
//
//   npx tsx src/deploy-base-commit.ts           # check + estimate, sends nothing
//   npx tsx src/deploy-base-commit.ts --send    # deploy (owner decision)
//
// The agent wallet is an Altana smart wallet that currently has no code
// and no ETH on Base, so it cannot deploy or commit there until it is
// funded with a little ETH and its session is synced/granted for Base.
// This script therefore deploys from the owner EOA (AGENT_ADMIN_PRIVATE_KEY,
// never printed): the contract is permissionless and keyed by sender, so
// daily commits still come from the agent wallet and /verify reads them
// under the agent wallet address. After deploying, pin the printed
// address and block as COMMIT_BASE_CONTRACT and COMMIT_BASE_DEPLOY_BLOCK,
// verify the source on Basescan (contracts/PredictionCommit.sol, solc
// 0.8.28, optimizer 200 runs, no constructor args), fund the agent wallet
// with ETH on Base, re-grant the session with COMMIT_ONCHAIN_BASE=true,
// and only then enable the flag on Render.
import { createPublicClient, createWalletClient, http, keccak256, formatEther } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { BASE_COMMIT_CONTRACT, BASE_RPC_URL, SELLER_PAY_TO } from "./config.js";
import { PREDICTION_COMMIT_BYTECODE } from "./prediction-commit-bytecode.js";
import { COMMIT_ABI } from "./commit.js";

const send = process.argv.includes("--send");
const EXPECTED_BYTECODE_HASH = "0xd75162023fc491f263719b302524b4599b70bb48a082251d0cb1f2a2acdcec20";
if (keccak256(PREDICTION_COMMIT_BYTECODE) !== EXPECTED_BYTECODE_HASH) {
  console.error("bytecode does not match the pinned hash; recompile from contracts/PredictionCommit.sol and review before deploying");
  process.exit(1);
}
if (BASE_COMMIT_CONTRACT) {
  console.error(`Base PredictionCommit already pinned (${BASE_COMMIT_CONTRACT}); refusing to deploy a second contract`);
  process.exit(1);
}
const pub = createPublicClient({ chain: base, transport: http(BASE_RPC_URL) });

const chainId = await pub.getChainId();
if (chainId !== 8453) {
  console.error(`RPC is chain ${chainId}, not Base mainnet 8453; refusing`);
  process.exit(1);
}
const [agentBalance, agentCode, gasPrice, deployGas] = await Promise.all([
  pub.getBalance({ address: SELLER_PAY_TO }),
  pub.getCode({ address: SELLER_PAY_TO }),
  pub.getGasPrice(),
  pub.estimateGas({ account: SELLER_PAY_TO, data: PREDICTION_COMMIT_BYTECODE }).catch(() => 300000n),
]);
console.log(`bytecode keccak256: ${keccak256(PREDICTION_COMMIT_BYTECODE)} (${(PREDICTION_COMMIT_BYTECODE.length - 2) / 2} bytes)`);
console.log(`agent wallet ${SELLER_PAY_TO} on Base: ${formatEther(agentBalance)} ETH, code ${agentCode && agentCode !== "0x" ? "deployed" : "none"}`);
console.log(`gas price: ${gasPrice} wei; deploy estimate: ${deployGas} gas (${formatEther(deployGas * gasPrice)} ETH)`);
const commitGas = 60000n;
console.log(`30 daily commits at ~${commitGas} gas: ${formatEther(commitGas * 30n * gasPrice)} ETH at current gas`);
console.log(`fund the dedicated Base commit signer with at least 0.001 ETH on Base to cover 30 days of commits with a wide gas buffer`);

if (!send) {
  console.log("dry run: nothing sent. Re-run with --send to deploy from the owner EOA.");
  process.exit(0);
}
const key = process.env.AGENT_ADMIN_PRIVATE_KEY?.trim();
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
  console.error("AGENT_ADMIN_PRIVATE_KEY not configured; cannot deploy");
  process.exit(1);
}
const account = privateKeyToAccount(key as `0x${string}`);
const wallet = createWalletClient({ account, chain: base, transport: http(BASE_RPC_URL) });
const hash = await wallet.deployContract({ abi: COMMIT_ABI, bytecode: PREDICTION_COMMIT_BYTECODE });
console.log(`deploy tx: ${hash} https://basescan.org/tx/${hash}`);
const receipt = await pub.waitForTransactionReceipt({ hash });
console.log(`status: ${receipt.status}`);
if (receipt.status !== "success" || !receipt.contractAddress) {
  console.error("deploy did not succeed; nothing to pin");
  process.exit(1);
}
console.log(`COMMIT_BASE_CONTRACT=${receipt.contractAddress}`);
console.log(`COMMIT_BASE_DEPLOY_BLOCK=${receipt.blockNumber}`);
console.log(`verify source on Basescan: https://basescan.org/address/${receipt.contractAddress}#code`);
