// Which networks the daily data purchase is paid on.
//
// The job makes one purchase PER NETWORK per UTC day: one on Celo (USDT, from
// the agent wallet under its session key) and one on Base (USDC, from the
// dedicated Base buyer EOA), at most $0.01 each, so at most $0.02 a day in
// total. Each network is handled on its own: before paying, its chain is
// checked for a payment already made today (so a restart or a retry never
// pays twice on the same network), and a failure on one network never stops
// the other. A network that cannot pay right now (Base buying off, or the
// wallet's balance below the price) is skipped, not failed.
export type BuyNetwork = "celo" | "base";

// The order the networks are handled in within one run.
export const BUY_NETWORKS: readonly BuyNetwork[] = ["celo", "base"];
