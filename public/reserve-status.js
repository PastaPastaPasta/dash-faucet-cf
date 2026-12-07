export function reserveCoverage(balance, dailyBudgetSats, currency, runway) {
    if (!Number.isFinite(balance) || balance < 0) {
        return { state: "unknown", label: "Balance unavailable" };
    }
    if (!Number.isFinite(dailyBudgetSats) || dailyBudgetSats <= 0) {
        return { state: "unknown", label: "Daily payout budget unavailable" };
    }
    const dailyBudget = dailyBudgetSats / 100_000_000;
    const budget = dailyBudget.toLocaleString(undefined, { maximumFractionDigits: 8 });
    const days = runway?.days;
    if (Number.isFinite(days) && days >= 0) {
        const left = `About ${days.toLocaleString(undefined, { maximumFractionDigits: 1 })} days left at the past week's rate`;
        const short = days < (Number.isFinite(runway.warnDays) ? runway.warnDays : 7);
        return { state: short || balance < dailyBudget ? "warn" : "good", label: left };
    }
    return balance >= dailyBudget
        ? { state: "good", label: `Covers a day of payouts · ${budget} ${currency}/day` }
        : { state: "warn", label: `Under a day of payouts · ${budget} ${currency}/day` };
}
