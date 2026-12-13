// Points the ERC-8004 identity of agent 10170 at the registration file the
// service hosts itself (/.well-known/agent-registration.json), instead of the
// large data: URI set at registration.
//
// Dry run by default: fetches the live registration file and checks it, prints
// the agentURI and the setAgentURI calldata (with the ERC-8021 attribution
// suffix), simulates the call from the owner with eth_call and estimates gas.
// Nothing is signed or sent.
//
//   X402_NETWORK=mainnet npx tsx src/set-agent-uri.ts            # dry run, no key needed
//   X402_NETWORK=mainnet npx tsx src/set-agent-uri.ts --send     # sends ONE tx
//
// --send needs AGENT_ADMIN_PRIVATE_KEY (the owner key, as in setup.ts and
// tagged-ping.ts) in .env or the environment. It refuses to send when the key
// is not the token owner, the simulation fails, the fee estimate is at or above
// MAX_FEE_CELO (default 0.5), or the URI is already set. After sending it waits
// for the receipt and reads tokenURI back.
import { createPublicClient, createWalletClient, http, getAddress, encodeFunctionData, formatEther, formatGwei, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { celo, celoSepolia } from "viem/chains";
import { withAttribution, toDataSuffix } from "@celo/attribution-tags";
import { IS_MAINNET, RPC_URL, BUILDER_CODE, CANONICAL_ORIGIN } from "./config.js";
import { AGENT_ID, IDENTITY_REGISTRY, REGISTRATION_PATH } from "./registration.js";

export const REGISTRY_ABI = [
  { name: "setAgentURI", type: "function", stateMutability: "nonpayable", inputs: [{ name: "agentId", type: "uint256" }, { name: "newAgentURI", type: "string" }], outputs: [] },
  { name: "tokenURI", type: "function", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "string" }] },
  { name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
] as const;

export const AGENT_URI = `${CANONICAL_ORIGIN}${REGISTRATION_PATH}`;

// Checks a registration file before the registry is pointed at it.
export function checkRegistration(file: any, agentId: number, registry: string): string[] {
  const problems: string[] = [];
  if (file?.type !== "https://eips.ethereum.org/EIPS/eip-8004#registration-v1") problems.push("type is not registration-v1");
  if (file?.x402Support !== true) problems.push("x402Support is not true");
  if (file?.active !== true) problems.push("active is not true");
  if (typeof file?.image !== "string" || !file.image.startsWith("https://")) problems.push("image is not an https URL");
  const names = new Set((file?.services ?? []).map((s: any) => s?.name));
  for (const n of ["web", "MCP", "A2A"]) if (!names.has(n)) problems.push(`no ${n} service`);
  const reg = (file?.registrations ?? []).find((r: any) => Number(r?.agentId) === agentId);
  if (!reg || !String(reg.agentRegistry).toLowerCase().endsWith(registry.toLowerCase())) problems.push(`no registration entry for agent ${agentId} on ${registry}`);
  return problems;
}

export function setAgentUriCalldata(agentId: bigint, uri: string): { calldata: Hex; withSuffix: Hex } {
  const calldata = encodeFunctionData({ abi: REGISTRY_ABI, functionName: "setAgentURI", args: [agentId, uri] });
  const suffix = toDataSuffix(BUILDER_CODE) as Hex;
  return { calldata, withSuffix: (calldata + suffix.slice(2)) as Hex };
}

function envKey(): `0x${string}` | undefined {
  let key = process.env.AGENT_ADMIN_PRIVATE_KEY?.trim();
  if (!key) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("AGENT_ADMIN_PRIVATE_KEY is not a 32-byte hex key");
  return key as `0x${string}`;
}

async function main() {
  const send = process.argv.includes("--send");
  const maxFee = parseEther(process.env.MAX_FEE_CELO ?? "0.5");
  const chain = IS_MAINNET ? celo : celoSepolia;
  const registry = getAddress(IDENTITY_REGISTRY);
  const agentId = BigInt(AGENT_ID);
  const pub = createPublicClient({ chain, transport: http(RPC_URL, { timeout: 20_000 }) });

  // 1. The file the URI will point at must be live and complete.
  const res = await fetch(AGENT_URI, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(90_000) });
  if (!res.ok) throw new Error(`${AGENT_URI} answered ${res.status}; deploy first`);
  const file = await res.json();
  const problems = checkRegistration(file, AGENT_ID, registry);
  if (problems.length) throw new Error(`registration file not ready: ${problems.join("; ")}`);
  console.log("registration file ok:", AGENT_URI);

  // 2. Current state.
  const [owner, current] = await Promise.all([
    pub.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "ownerOf", args: [agentId] }),
    pub.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "tokenURI", args: [agentId] }),
  ]);
  console.log("registry:", registry, "| agentId:", agentId.toString(), "| owner:", owner);
  console.log("current tokenURI:", current.length > 120 ? `${current.slice(0, 120)}... (${current.length} chars)` : current);
  if (current === AGENT_URI) {
    console.log("tokenURI already points at the hosted file; nothing to do.");
    return;
  }

  // 3. Calldata, simulation and fee estimate from the owner.
  const { calldata, withSuffix } = setAgentUriCalldata(agentId, AGENT_URI);
  console.log("new agentURI:", AGENT_URI);
  console.log("to:", registry);
  console.log("calldata (setAgentURI):", calldata);
  console.log(`calldata with ERC-8021 suffix (${BUILDER_CODE}):`, withSuffix);
  await pub.call({ account: owner, to: registry, data: withSuffix });
  const gas = await pub.estimateGas({ account: owner, to: registry, data: withSuffix });
  const gasPrice = await pub.getGasPrice();
  const fee = gas * gasPrice;
  console.log(`simulation ok | gas ${gas} | gas price ${formatGwei(gasPrice)} gwei | est. fee ${formatEther(fee)} CELO`);
  if (fee >= maxFee) throw new Error(`estimated fee ${formatEther(fee)} CELO is not below the ${formatEther(maxFee)} CELO cap`);

  if (!send) {
    console.log("dry run: nothing signed or sent. Re-run with --send to submit this one transaction.");
    return;
  }

  // 4. Send exactly one transaction from the owner key.
  const key = envKey();
  if (!key) throw new Error("--send needs AGENT_ADMIN_PRIVATE_KEY");
  const account = privateKeyToAccount(key);
  if (getAddress(account.address) !== getAddress(owner)) throw new Error(`the key's address ${account.address} is not the token owner ${owner}`);
  const balance = await pub.getBalance({ address: account.address });
  if (balance < fee * 2n) throw new Error(`owner balance ${formatEther(balance)} CELO is too low for the estimated fee`);
  const wallet = createWalletClient({ account, chain, transport: http(RPC_URL) }).extend(withAttribution(BUILDER_CODE));
  const hash = await wallet.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: "setAgentURI", args: [agentId, AGENT_URI], gas: (gas * 12n) / 10n });
  console.log("sent:", hash);
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  console.log("status:", receipt.status, "| block:", receipt.blockNumber.toString(), "| gas used:", receipt.gasUsed.toString(), "| fee:", formatEther(receipt.gasUsed * receipt.effectiveGasPrice), "CELO");
  if (receipt.status !== "success") throw new Error("transaction reverted");
  const after = await pub.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "tokenURI", args: [agentId] });
  console.log("tokenURI now:", after, after === AGENT_URI ? "(matches)" : "(MISMATCH)");
  if (after !== AGENT_URI) process.exitCode = 1;
}

const isMain = !!process.argv[1] && /set-agent-uri\.(ts|js)$/.test(process.argv[1]);
if (isMain) {
  main().catch((e) => {
    console.error("error:", String(e?.shortMessage ?? e?.message ?? e).slice(0, 500));
    process.exit(1);
  });
}
