// Which network the daily data purchase is paid on.
//
// The job buys once per UTC day. When both Celo and Base can pay, the day
// decides deterministically (no state, so a restart picks the same network):
// odd days since 1970-01-01 (UTC) prefer Base, even days prefer Celo, so the
// purchases alternate (2026-12-20 is a Base day, 2026-12-21 a Celo day). A network that cannot pay right now (Base buyer not
// configured, balance below the price) is left out. A network whose attempt
// already failed today is moved to the end, so the next attempt falls back to
// the other one. The caller only falls back within one run when the failed
// attempt sent nothing signed (see BuyError.beforePayment), and always checks
// both chains for a payment made today before any attempt, so a fallback can
// never pay twice.
export type BuyNetwork = "celo" | "base";

export interface NetworkAvailability {
  celo: boolean;
  base: boolean;
}

export function dayNumber(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

export function preferredNetwork(date: string): BuyNetwork {
  return dayNumber(date) % 2 === 1 ? "base" : "celo";
}

export function chooseBuyNetworks(date: string, available: NetworkAvailability, failedToday: ReadonlySet<BuyNetwork> = new Set()): BuyNetwork[] {
  const first = preferredNetwork(date);
  const order: BuyNetwork[] = first === "base" ? ["base", "celo"] : ["celo", "base"];
  const usable = order.filter((n) => available[n]);
  return [...usable.filter((n) => !failedToday.has(n)), ...usable.filter((n) => failedToday.has(n))];
}
