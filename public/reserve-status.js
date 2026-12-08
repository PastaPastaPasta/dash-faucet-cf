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
    const lowReserve = Number.isFinite(runway?.warnBelowSats) && balance * 100_000_000 < runway.warnBelowSats;
    const alarm = lowReserve
        ? `Below the ${(runway.warnBelowSats / 100_000_000).toLocaleString(undefined, { maximumFractionDigits: 8 })} ${currency} reserve alarm`
        : "";
    if (Number.isFinite(days) && days >= 0) {
        const left = `About ${days.toLocaleString(undefined, { maximumFractionDigits: 1 })} days left at the past week's rate`;
        const short = days < (Number.isFinite(runway.warnDays) ? runway.warnDays : 7);
        return { state: short || lowReserve || balance < dailyBudget ? "warn" : "good", label: alarm ? `${left} · ${alarm}` : left };
    }
    if (balance < dailyBudget) return { state: "warn", label: `Under a day of payouts · ${budget} ${currency}/day` };
    if (lowReserve) return { state: "warn", label: alarm };
    return { state: "good", label: `Covers a day of payouts · ${budget} ${currency}/day` };
}
