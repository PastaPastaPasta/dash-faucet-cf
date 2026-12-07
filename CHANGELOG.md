# Changelog

## 2026-12-07: masternode payouts and dash.org sign-ins are uncapped

Funding masternodes is what the testnet faucet is for, so the Dec 6
masternode payouts were intended use.

- The `MASTERNODE` code is back: re-enabled at 1,005 tDASH, and in the README
  again.
- Masternode-level payouts (1,000 to 1,010 tDASH) are neither blocked nor
  counted by any daily budget: codes of that amount, and every `mn` key
  collateral. Codes may be created at that amount again.
- A verified dash.org sign-in, and keys its person created, skip every daily
  cap (`UNCAPPED_EMAIL_DOMAIN`). Plain keys, GitHub org members without a
  verified dash.org address, codes and the public keep the limits of
  2026-12-07.
- `reserveWarning` is `low_reserve` below 2,500 tDASH (`RESERVE_WARN_SATS`),
  room for two masternode payouts. The faucet keeps paying, and the hourly
  watch asks for a 4,000 tDASH refill.

## 2026-12-07: caps on signed-in and key payouts

- Signed-in and API-key payouts now count against `DAILY_BUDGET_SATS`, which
  makes it the ceiling on every payout. Before this, the only limit on them
  was `KEY_RESERVE_SATS`.
- Each identity may take at most `AUTH_DAILY_SATS` per UTC day (100 tDASH
  on testnet). A signed-in person and their own keys share that allowance;
  each admin-minted key has its own.
- All of them together may take at most `AUTH_TOTAL_DAILY_SATS` (200 of the
  500 on testnet). With the codes' 250, the public keeps at least 50 a day.
- Admins can give a named key its own limit, up to that share, with
  `PATCH /api/admin/keys/<id>` `{"dailyLimit": <DASH> | null}`. A rotated key
  keeps it, and what it already took that day.
- `mn` keys (1,000 tDASH each) are refused until the limits are raised to
  allow it.

## 2026-12-07: testnet drain guardrails

- The public event code `MASTERNODE` is retired: it was disabled in the
  admin API, and the README no longer uses a real code as its example. It paid
  1,005 tDASH per fresh address, and on 2026-12-06 it was redeemed twice for
  masternode collateral.
- Code redemptions now count against `DAILY_BUDGET_SATS`, and together they may
  take at most `CODE_DAILY_BUDGET_SATS` a day.
- Testnet limits are tighter. After a farm of 54 fresh addresses collected
  717 tDASH in two hours, the testnet values are now:
  - daily budget: 500 tDASH (was 1,000)
  - codes: 250 tDASH a day
  - asks above 2 tDASH: 200 tDASH a day (was 600)
  - one IP: 25 tDASH a day (was 100)
  - proof of work alone: up to 2 tDASH (was 10)
  - Turnstile: up to 25 tDASH (was 100)
- `/api/status` reports `avgDailySpendSats`, `runwayDays` and
  `reserveWarning`. The home page shows the runway, and the hourly
  `Watch faucet reserve` workflow fails while a warning is set.
