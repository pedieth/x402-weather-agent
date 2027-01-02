// Register this agent with Self Agent ID (proof-of-human, on Celo).
// Docs: https://docs.self.xyz/docs/agent-id/quickstart
//
// The passport scan is done by the owner in the Self app; this script only
// prepares it. Nothing here sends a transaction or spends money: the Self
// registry write happens when the owner's scan is verified by Self's hub.
//
// Usage:
//   npx tsx scripts/register-self-agent.ts
//       Dry run (default): prints, for Celo Sepolia and Celo mainnet, the
//       registry, the exact commands, and what to set afterwards. No network.
//   npx tsx scripts/register-self-agent.ts --network testnet --create [--wait]
//       Starts a testnet registration session with Self's API and prints the
//       scan URL and deep link. Testnet takes MOCK passports only (Self app:
//       Settings -> Manage ID documents -> Generate Mock Document). With --wait
//       it waits for the scan and saves the agent key to .self/agent-testnet.key (0600).
//   npx tsx scripts/register-self-agent.ts --network mainnet --create --confirm-mainnet [--wait]
//       The same on Celo mainnet with a real passport. Run by the owner only.
//
// Options: --mode wallet-free|linked (default wallet-free), --human 0x... (linked mode:
// the owner's wallet that will hold the agent NFT).
//
// Safer alternative that generates the agent key on your own machine (the
// CLI path from Self's quickstart) is printed in the dry run.
import { mkdirSync, writeFileSync } from "node:fs";
import { SELF_REGISTRY, selfAgentInfoUrl, type SelfNetwork } from "../src/kit.js";

type Args = { network?: SelfNetwork; create: boolean; wait: boolean; confirmMainnet: boolean; mode: "wallet-free" | "linked"; human?: string };

export function parseArgs(argv: string[]): Args {
  const get = (k: string) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const net = get("--network");
  const mode = get("--mode") === "linked" ? "linked" : "wallet-free";
  return {
    network: net === "mainnet" || net === "testnet" ? net : undefined,
    create: argv.includes("--create"),
    wait: argv.includes("--wait"),
    confirmMainnet: argv.includes("--confirm-mainnet"),
    mode,
    human: get("--human"),
  };
}

export function dryRunText(mode: Args["mode"] = "wallet-free", human?: string): string {
  const lines: string[] = [
    "Self Agent ID registration for the x402 Weather Agent (dry run: nothing was sent)",
    "",
  ];
  for (const network of ["testnet", "mainnet"] as const) {
    const reg = SELF_REGISTRY[network];
    const label = network === "testnet" ? "Celo Sepolia (testnet, MOCK passport only)" : "Celo mainnet (real passport; owner only)";
    const modeFlags = mode === "linked" ? `--mode linked --human-address ${human ?? "<owner wallet 0x...>"}` : "--mode wallet-free";
    lines.push(
      `== ${label}`,
      `Registry: eip155:${reg.chainId}:${reg.address}`,
      "A) Key generated on this machine (Self CLI):",
      `   npx -p @selfxyz/agent-sdk self-agent register init ${modeFlags} --network ${network} --out .self/session-${network}.json`,
      `   npx -p @selfxyz/agent-sdk self-agent register open --session .self/session-${network}.json    # prints the scan URL`,
      `   npx -p @selfxyz/agent-sdk self-agent register wait --session .self/session-${network}.json`,
      `   npx -p @selfxyz/agent-sdk self-agent register export --session .self/session-${network}.json --unsafe --out-key .self/agent-${network}.key`,
      "B) Session through Self's API (this script):",
      `   npx tsx scripts/register-self-agent.ts --network ${network} --create${network === "mainnet" ? " --confirm-mainnet" : ""} --wait`,
      `Check: curl -s ${selfAgentInfoUrl("<agentId>", network)}   -> "isVerified": true`,
      `Then on the host: SELF_AGENT_ID=<agentId> SELF_AGENT_NETWORK=${network} (and keep the agent key as a secret, never in git).`,
      "",
    );
  }
  lines.push(
    "Notes:",
    "- The SDK, A2A and MCP default to mainnet; the CLI defaults to testnet. A real passport fails on testnet (InvalidIdentityCommitmentRoot), a mock one fails on mainnet.",
    "- Proofs expire after at most 365 days; renew with requestProofRefresh({ agentId, network }).",
    "- Verifying calling agents needs no registration: it is on by default (SELF_AGENT_VERIFY), see src/self-agent.ts.",
  );
  return lines.join("\n");
}

async function create(a: Args) {
  const network = a.network!;
  if (network === "mainnet" && !a.confirmMainnet) {
    console.error("Refusing to start a mainnet registration without --confirm-mainnet (owner only, real passport).");
    process.exit(2);
  }
  if (a.mode === "linked" && !/^0x[0-9a-fA-F]{40}$/.test(a.human ?? "")) {
    console.error("--mode linked needs --human 0x<owner wallet>");
    process.exit(2);
  }
  const sdk: any = await import("@selfxyz/agent-sdk" as string).catch(() => null);
  if (!sdk?.requestRegistration) {
    console.error("@selfxyz/agent-sdk is not installed: npm install @selfxyz/agent-sdk");
    process.exit(1);
  }
  const session = await sdk.requestRegistration({ mode: a.mode, network, ...(a.mode === "linked" ? { humanAddress: a.human } : {}) });
  console.log(`Network: ${network} (registry ${SELF_REGISTRY[network].address})`);
  console.log(`Scan URL:  ${session.scanUrl}`);
  console.log(`Deep link: ${session.deepLink}`);
  console.log(`Agent address: ${session.agentAddress}`);
  console.log(`Expires: ${session.expiresAt}`);
  for (const s of session.humanInstructions ?? []) console.log(`- ${s}`);
  if (!a.wait) return;
  console.log("Waiting for the scan (up to 30 minutes)...");
  const { agentId, agentAddress } = await session.waitForCompletion();
  console.log(`Registered: agentId ${agentId}, address ${agentAddress}. Check: ${selfAgentInfoUrl(agentId, network)}`);
  if (a.mode === "wallet-free") {
    const key = await session.exportKey();
    mkdirSync(".self", { recursive: true, mode: 0o700 });
    writeFileSync(`.self/agent-${network}.key`, `${key}\n`, { mode: 0o600 });
    console.log(`Agent key saved to .self/agent-${network}.key (gitignored). Store it as a secret on the host.`);
  }
  console.log(`Set SELF_AGENT_ID=${agentId} SELF_AGENT_NETWORK=${network} on the host and redeploy.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = parseArgs(process.argv.slice(2));
  if (a.create && a.network) await create(a);
  else console.log(dryRunText(a.mode, a.human));
}
