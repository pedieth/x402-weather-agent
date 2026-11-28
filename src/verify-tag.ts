// Verify an ERC-8021 attribution tag on a Celo mainnet tx.
// Run: npx tsx src/verify-tag.ts <tx-hash>
import { createPublicClient, http } from "viem";
import { celo } from "viem/chains";
import { verifyTx } from "@celo/attribution-tags";

async function main() {
  const hash = process.argv[2] as `0x${string}`;
  if (!hash) throw new Error("usage: npx tsx src/verify-tag.ts <tx-hash>");
  const client = createPublicClient({ chain: celo, transport: http("https://forno.celo.org") });
  const receipt = await client.waitForTransactionReceipt({ hash });
  console.log("mined in block", receipt.blockNumber, "status", receipt.status);
  const decoded = await verifyTx({ client, hash });
  console.log("verifyTx:", JSON.stringify(decoded));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
