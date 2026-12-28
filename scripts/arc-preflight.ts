// Read-only readiness check for Arc payments (Circle grant Milestone 1).
// Sends no transaction, signs nothing, asks no faucet. Safe to run anytime.
//
//   npx tsx scripts/arc-preflight.ts [testnet|mainnet]
//   (optional) ARC_PAY_TO=0x... to also read that address's USDC balance.
//
// Checks: the RPC answers with the expected chain id; the USDC contract's
// EIP-712 name/version/decimals match what the 402 advertises; Circle
// Facilitator Service lists scheme "exact" on the network.
import { createPublicClient, http, getAddress, isAddress, parseAbi, formatUnits } from "viem";
import { ARC_CHAINS, ARC_USDC, ARC_USDC_DOMAIN, CIRCLE_FACILITATOR_URL, type ArcMode } from "../src/arc.js";

const mode = (process.argv[2] ?? "testnet") as ArcMode;
const chain = ARC_CHAINS[mode];
if (!chain) {
  console.error("usage: arc-preflight.ts [testnet|mainnet]");
  process.exit(2);
}
const abi = parseAbi(["function name() view returns (string)", "function version() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"]);
const client = createPublicClient({ transport: http(process.env.ARC_RPC_URL || chain.rpcUrl, { timeout: 15_000 }) });
let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

const id = await client.getChainId();
check(id === chain.chainId, `${chain.name} RPC chain id ${id} (want ${chain.chainId})`);
const [name, version, decimals] = await Promise.all([
  client.readContract({ address: ARC_USDC, abi, functionName: "name" }),
  client.readContract({ address: ARC_USDC, abi, functionName: "version" }),
  client.readContract({ address: ARC_USDC, abi, functionName: "decimals" }),
]);
check(name === ARC_USDC_DOMAIN.name && version === ARC_USDC_DOMAIN.version, `USDC ${ARC_USDC} EIP-712 domain "${name}" v${version}`);
check(decimals === 6, `USDC ERC-20 decimals ${decimals}`);
const sup: any = await (await fetch(`${CIRCLE_FACILITATOR_URL}/supported`, { signal: AbortSignal.timeout(15_000) })).json();
const kind = (sup?.kinds ?? []).find((k: any) => k.scheme === "exact" && k.network === chain.network);
check(!!kind && String(kind.asset ?? ARC_USDC).toLowerCase() === ARC_USDC.toLowerCase(), `Circle Facilitator Service lists exact on ${chain.network}`);
const payTo = process.env.ARC_PAY_TO?.trim();
if (payTo && isAddress(payTo)) {
  const bal = await client.readContract({ address: ARC_USDC, abi, functionName: "balanceOf", args: [getAddress(payTo)] });
  console.log(`info payTo ${getAddress(payTo)} holds ${formatUnits(bal, 6)} USDC on ${chain.name} (a seller needs none to receive)`);
}
console.log(failed ? `${failed} check(s) failed` : `ready: set ARC_PAYMENTS=${mode} with ARC_PAY_TO and ARC_SELLER_PRIVATE_KEY (see docs/ARC.md)`);
process.exit(failed ? 1 : 0);
