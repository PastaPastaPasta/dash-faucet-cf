import { runInDurableObject } from "cloudflare:test";

interface DailyLimits {
  dailyBudgetSats?: number;
  authDailySats?: number;
  authTotalDailySats?: number;
}

type Mutable = {
  config: { dailyBudgetSats: number; apiKeys: { dailySats: number; totalDailySats: number } };
};

/**
 * Retune one Treasury's daily ceilings in place. The config lives on the
 * instance, so this holds for as long as the Durable Object does.
 */
export async function setDailyLimits(stub: DurableObjectStub, limits: DailyLimits): Promise<void> {
  await runInDurableObject(stub, (instance) => {
    const { config } = instance as unknown as Mutable;
    if (limits.dailyBudgetSats !== undefined) config.dailyBudgetSats = limits.dailyBudgetSats;
    if (limits.authDailySats !== undefined) config.apiKeys.dailySats = limits.authDailySats;
    if (limits.authTotalDailySats !== undefined) config.apiKeys.totalDailySats = limits.authTotalDailySats;
  });
}

/** Room for the large key payouts tests make: no daily ceiling in the way. */
export const ROOMY: DailyLimits = { dailyBudgetSats: 1e15, authDailySats: 1e15, authTotalDailySats: 1e15 };

/** vitest.config.ts: DAILY_BUDGET_SATS, AUTH_DAILY_SATS and AUTH_TOTAL_DAILY_SATS. */
export const DEFAULT_LIMITS: DailyLimits = {
  dailyBudgetSats: 45_000_000,
  authDailySats: 20_000_000,
  authTotalDailySats: 30_000_000,
};
