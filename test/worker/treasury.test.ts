import DashTx from "dashtx";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Treasury } from "../../src/treasury";
import { FakeChain, parseTx } from "./fakechain";
import { FAUCET_SCRIPT_TESTNET, RECIPIENT } from "../fixtures";

const chain = new FakeChain();

/** A distinct Treasury per test, so isolated storage really is isolated. */
let seq = 0;
function treasury() {
  seq += 1;
  return env.TREASURY.get(env.TREASURY.idFromName(`test-${seq}-${Math.random()}`));
}

const PAYOUT = 10_000_000; // matches PAYOUT_SATS in vitest.config.ts

function recipient(n = 0) {
  // Distinct 20-byte pubKeyHashes; only their uniqueness matters here.
  const suffix = n.toString(16).padStart(2, "0");
  return {
    address: `${RECIPIENT.testnet.address}-${n}`,
    pubKeyHash: RECIPIENT.testnet.pubKeyHash.slice(0, 38) + suffix,
    ip: `198.51.100.${10 + n}`,
  };
}

beforeEach(() => {
  chain.coins = [{ txid: "a".repeat(64), vout: 0, satoshis: 1_000_000_000 }];
  chain.broadcast = { kind: "accept" };
  chain.known.clear();
  chain.broadcastAttempts.length = 0;
  chain.txLookups.length = 0;
  chain.txLookupDown = false;
  chain.insightDown = false;
  chain.insightBlips = 0;
  chain.evonodes = null;
  chain.install();
});

describe("evonodes across a cold start", () => {
  // Addresses the compiled-in snapshot does not hold.
  const listed = Array.from({ length: 12 }, (_, i) => `1.0.0.${i + 1}:1443`);
  const asked = (snap: { providers: { name: string }[] }) =>
    snap.providers.map((p) => p.name).filter((name) => /^dapi:\d/.test(name));
  const isListed = (name: string) => listed.includes(`${name.replace("dapi:", "")}:1443`);
  const stored = (t: ReturnType<typeof treasury>) =>
    runInDurableObject(t, (_i, state) =>
      state.storage.sql.exec<{ source: string }>(`SELECT source FROM evonode_list`).toArray(),
    );

  /** A new instance on the same storage: what a request after an eviction gets. */
  const coldStart = <T>(t: ReturnType<typeof treasury>, use: (fresh: Treasury) => Promise<T>) =>
    runInDurableObject(t, (_i, state) => use(new Treasury(state, env)));

  it("keeps using the discovered evonodes with every list source down", async () => {
    const t = treasury();
    chain.evonodes = listed;
    await t.snapshot();
    await vi.waitFor(async () => expect(await stored(t)).toEqual([{ source: "quorums" }]));

    chain.evonodes = null;
    // Due for a refresh, so the cold start asks the sources and finds them down.
    await runInDurableObject(t, (_i, state) =>
      void state.storage.sql.exec(`UPDATE evonode_list SET fetched_at = fetched_at - 7200000`),
    );
    await coldStart(t, async (fresh) => {
      const names = asked(await fresh.snapshot());
      expect(names).toHaveLength(3);
      expect(names.every(isListed)).toBe(true);
      expect((await fresh.payout(recipient(40))).ok).toBe(true);
    });
  });

  it("falls back to the compiled-in snapshot when no list was ever found", async () => {
    const t = treasury();
    await t.snapshot();
    const snap = await coldStart(t, (fresh) => fresh.snapshot());
    expect(asked(snap)).toHaveLength(3);
    expect(asked(snap).some(isListed)).toBe(false);
    expect(snap.providers.every((p) => p.ok)).toBe(true);
    expect(await stored(t)).toEqual([]);
  });
});

describe("an insight outage", () => {
  it("survives one dropped status request with a second height probe", async () => {
    const t = treasury();
    chain.insightBlips = 1;
    const snap = await t.snapshot();
    expect(snap.source).toBe("insight");
    expect(snap.utxosCachedAt).toBeNull();
    expect((await t.payout(recipient(30))).ok).toBe(true);
  });

  it("keeps status and payouts on the last UTXO set, and says so", async () => {
    const t = treasury();
    const before = await t.snapshot();
    expect(before.utxosCachedAt).toBeNull();

    chain.insightDown = true;
    const during = await t.snapshot();
    expect(during.source).toBe("cache:insight");
    expect(during.utxosCachedAt).not.toBeNull();
    expect(during.balanceSats).toBe(before.balanceSats);
    expect(during.providers.find((p) => p.name === "insight")).toMatchObject({ ok: false });

    const paid = await t.payout(recipient(31));
    expect(paid.ok).toBe(true);
    // The coin it spent stays spent: the old set is never trusted over our ledger.
    const after = await t.snapshot();
    expect(after.balanceSats).toBeLessThan(before.balanceSats - PAYOUT);
    expect(after.source).toBe("cache:insight");

    chain.insightDown = false;
    expect((await t.snapshot()).source).toBe("insight");
  });

  it("spends different coins on consecutive payouts from the same old set", async () => {
    const t = treasury();
    await t.snapshot();
    chain.insightDown = true;
    const one = await t.payout(recipient(33));
    const two = await t.payout(recipient(34));
    if (!one.ok || !two.ok) throw new Error("both payouts should succeed");
    const inputsOf = async (txid: string) => {
      for (const attempt of chain.broadcastAttempts) {
        if ((await DashTx.getId(attempt.hex)) === txid) {
          return parseTx(attempt.hex).inputs.map((input) => `${input.txid}:${input.vout}`);
        }
      }
      throw new Error(`no broadcast for ${txid}`);
    };
    const first = await inputsOf(one.txid);
    const second = await inputsOf(two.txid);
    expect(first.length).toBeGreaterThan(0);
    expect(second.filter((input) => first.includes(input))).toEqual([]);
  });

  it("keeps the ledger an older cached set needs when the cache cannot be updated", async () => {
    const t = treasury();
    await t.snapshot();
    const paid = await t.payout(recipient(35));
    if (!paid.ok) throw new Error("payout should succeed");
    await chain.confirm(chain.lastBroadcast, FAUCET_SCRIPT_TESTNET);
    const change = chain.coins.reduce((acc, c) => acc + c.satoshis, 0);
    expect(change).toBeGreaterThan(0);

    await runInDurableObject(t, (_i, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER utxo_cache_full BEFORE UPDATE ON utxo_cache BEGIN SELECT RAISE(ABORT, 'full'); END`,
      );
      state.storage.sql.exec(
        `CREATE TRIGGER utxo_cache_full_insert BEFORE INSERT ON utxo_cache BEGIN SELECT RAISE(ABORT, 'full'); END`,
      );
      state.storage.sql.exec(
        `CREATE TRIGGER utxo_cache_full_delete BEFORE DELETE ON utxo_cache BEGIN SELECT RAISE(ABORT, 'full'); END`,
      );
    });
    // Live, but the cache still holds the set from before the payout.
    expect((await t.snapshot()).balanceSats).toBe(change);

    chain.insightDown = true;
    const during = await t.snapshot();
    expect(during.source).toBe("cache:insight");
    // The spent coin stays masked and the change is still counted.
    expect(during.balanceSats).toBe(change);
  });

  it("drops the old set when it cannot be replaced, and reconciles as usual", async () => {
    const t = treasury();
    await t.snapshot();
    expect((await t.payout(recipient(36))).ok).toBe(true);
    await chain.confirm(chain.lastBroadcast, FAUCET_SCRIPT_TESTNET);
    await runInDurableObject(t, (_i, state) => {
      state.storage.sql.exec(
        `CREATE TRIGGER utxo_cache_full_insert BEFORE INSERT ON utxo_cache BEGIN SELECT RAISE(ABORT, 'full'); END`,
      );
    });
    await t.snapshot();
    await runInDurableObject(t, async (instance, state) => {
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM utxo_cache`).one().n).toBe(0);
      expect(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM pending`).one().n).toBe(0);
      chain.insightDown = true;
      await expect(instance.snapshot()).rejects.toThrow(/insight/);
    });
  });

  it("still fails with no set from the last 15 minutes", async () => {
    const fresh = treasury();
    chain.insightDown = true;
    await runInDurableObject(fresh, async (instance) => {
      await expect(instance.snapshot()).rejects.toThrow(/insight/);
    });
    expect(await fresh.payout(recipient(32))).toMatchObject({ ok: false, code: "chain_unavailable" });

    chain.insightDown = false;
    const t = treasury();
    await t.snapshot();
    await runInDurableObject(t, (_i, state) => {
      state.storage.sql.exec(`UPDATE utxo_cache SET fetched_at = ?`, Date.now() - 16 * 60_000);
    });
    chain.insightDown = true;
    await runInDurableObject(t, async (instance) => {
      await expect(instance.snapshot()).rejects.toThrow(/insight/);
    });
  });
});

describe("payout", () => {
  it("pays, then replays instead of paying twice", async () => {
    const t = treasury();
    const who = recipient(1);

    const first = await t.payout(who);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.replay).toBe(false);
    expect(first.satoshis).toBe(PAYOUT);

    const second = await t.payout(who);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.replay).toBe(true);
    expect(second.txid).toBe(first.txid);
  });

  it("enforces the per-IP hourly limit", async () => {
    const t = treasury();
    const ip = "203.0.113.9";
    // RATE_LIMIT_PER_HOUR is 2 in the test config, and an unspecified tier is
    // the weakest one.
    for (let i = 0; i < 2; i += 1) {
      const r = await t.payout({ ...recipient(20 + i), ip });
      expect(r.ok).toBe(true);
    }
    const blocked = await t.payout({ ...recipient(99), ip });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.code).toBe("rate_limited");
    if (blocked.code !== "rate_limited") return;
    expect(blocked.retryAfter).toBeGreaterThan(0);
  });

  it("measures the same per-IP hit count against the tier's own ceiling", async () => {
    const t = treasury();
    const ip = "203.0.113.10";
    // Soft is 2, hard is 4 in the test config. The hits are tier-blind: a
    // stronger proof raises the ceiling the *same* count is compared against,
    // rather than opening a second, independent quota.
    for (let i = 0; i < 2; i += 1) {
      expect((await t.payout({ ...recipient(60 + i), ip, tier: "soft" })).ok).toBe(true);
    }
    const soft = await t.payout({ ...recipient(62), ip, tier: "soft" });
    expect(soft.ok).toBe(false);
    if (soft.ok) return;
    expect(soft.code).toBe("rate_limited");

    // Same IP, same two hits, stronger proof: allowed.
    expect((await t.payout({ ...recipient(63), ip, tier: "hard" })).ok).toBe(true);
  });

  it("stops at the daily budget even from fresh IPs", async () => {
    const t = treasury();
    // DAILY_BUDGET_SATS is 45_000_000 — four payouts of 10_000_000 fit, a
    // fifth does not, no matter which IP asks.
    for (let i = 0; i < 4; i += 1) {
      expect((await t.payout(recipient(30 + i))).ok).toBe(true);
    }

    const blocked = await t.payout(recipient(35));
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.code).toBe("budget_exhausted");
  });

  it("logs what leaves the faucet, fees included, over a trailing week", async () => {
    const t = treasury();
    expect((await t.snapshot()).outflow.sats).toBe(0);
    expect((await t.payout(recipient(50))).ok).toBe(true);
    expect((await t.payout(recipient(51))).ok).toBe(true);

    const young = (await t.snapshot()).outflow;
    // Two payouts plus their fees; the change that came back is not spend.
    expect(young.sats).toBeGreaterThan(2 * PAYOUT);
    expect(young.sats).toBeLessThan(2 * PAYOUT + 10_000);
    // A log this young is averaged over a day, not over its few seconds.
    expect(young.windowMs).toBe(86_400_000);

    const DAY = 86_400_000;
    const age = (rowDays: [number, number], startedDays: number) =>
      runInDurableObject(t, (_instance, state) => {
        const sql = state.storage.sql;
        const rows = sql.exec<{ rowid: number }>(`SELECT rowid FROM outflow_log ORDER BY rowid`).toArray();
        rows.forEach((row, i) =>
          sql.exec(`UPDATE outflow_log SET created_at = ? WHERE rowid = ?`, Date.now() - rowDays[i] * DAY, row.rowid),
        );
        sql.exec(`UPDATE outflow_start SET started_at = ?`, Date.now() - startedDays * DAY);
      });

    // Logging began 3 days ago: two payouts over 3 days.
    await age([3, 2], 3);
    const young3 = (await t.snapshot()).outflow;
    expect(young3.sats).toBeGreaterThan(2 * PAYOUT);
    expect(young3.windowMs).toBeGreaterThanOrEqual(3 * DAY);
    expect(young3.windowMs).toBeLessThan(3 * DAY + 60_000);

    // A month of logging, the 8-day-old payout aged out, and the week's only
    // spend 3 days ago: that is one payout over a week, not over 3 days.
    await age([8, 3], 30);
    const aged = (await t.snapshot()).outflow;
    expect(aged.sats).toBeGreaterThan(PAYOUT);
    expect(aged.sats).toBeLessThan(PAYOUT + 10_000);
    expect(aged.windowMs).toBe(7 * DAY);
  });

  it("serialises concurrent payouts onto distinct coins", async () => {
    const t = treasury();
    // One coin, three simultaneous requests: each must chain off the previous
    // one's change rather than all selecting the same input.
    const results = await Promise.all([
      t.payout(recipient(40)),
      t.payout(recipient(41)),
      t.payout(recipient(42)),
    ]);

    expect(results.every((r) => r.ok)).toBe(true);
    const txids = results.flatMap((r) => (r.ok ? [r.txid] : []));
    expect(new Set(txids).size).toBe(3);

    const snap = await t.snapshot();
    // The original coin is spent; only the newest change remains spendable.
    expect(snap.availableUtxos).toBe(1);
    expect(snap.spentToday).toBe(3 * PAYOUT);
  });
});

describe("broadcast settlement", () => {
  it("does not record a claim when the broadcast is unresolved", async () => {
    const t = treasury();
    const who = recipient(50);
    chain.broadcast = { kind: "silence" };

    const result = await t.payout(who);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("chain_unavailable");

    // The coin must be locked, not handed back for immediate reuse: a retry
    // that picked a different coin would be a second, real payment.
    chain.broadcast = { kind: "accept" };
    const snap = await t.snapshot();
    expect(snap.availableUtxos).toBe(0);
    expect(snap.spentToday).toBe(0);
    // It may have landed, so the runway counts it.
    expect(snap.outflow.sats).toBeGreaterThanOrEqual(PAYOUT);
  });

  it("retries an unresolved broadcast before giving up", async () => {
    const t = treasury();
    chain.broadcast = { kind: "silence" };
    await t.payout(recipient(51));
    // Each of two attempts asks insight and three sampled evonodes and, with
    // none of them accepting, the three DAPI seed fallbacks as well: 2 x 7.
    // They wrap the transaction differently, but the transaction itself must
    // be byte-identical every time — a rebroadcast of the same bytes has the
    // same txid and so can never double-pay.
    expect(chain.broadcastAttempts.length).toBe(14);
    expect(new Set(chain.broadcastAttempts.map((a) => a.relay))).toEqual(
      new Set(["insight", "dapi"]),
    );
    expect(new Set(chain.broadcastAttempts.map((a) => a.hex)).size).toBe(1);
  });

  it("treats a silent broadcast as success once the tx is observed on-chain", async () => {
    const t = treasury();
    const who = recipient(52);
    chain.broadcast = { kind: "silent-but-live" };

    const result = await t.payout(who);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // It really did land, so the claim and the budget must both reflect it.
    const replay = await t.payout(who);
    expect(replay.ok && replay.replay).toBe(true);
    const snap = await t.snapshot();
    expect(snap.spentToday).toBe(PAYOUT);
  });

  it("locks the coin when the network says the inputs are already gone", async () => {
    const t = treasury();
    chain.broadcast = { kind: "reject", message: "bad-txns-inputs-missingorspent" };

    const result = await t.payout(recipient(53));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("chain_unavailable");

    chain.broadcast = { kind: "accept" };
    const snap = await t.snapshot();
    expect(snap.availableUtxos).toBe(0);
  });

  it("keeps the coin when the rejection is our own fault", async () => {
    const t = treasury();
    chain.broadcast = { kind: "reject", message: "dust" };

    expect((await t.payout(recipient(54))).ok).toBe(false);

    // The inputs were never consumed, so they must stay spendable.
    chain.broadcast = { kind: "accept" };
    const snap = await t.snapshot();
    expect(snap.availableUtxos).toBe(1);
    expect(snap.outflow.sats).toBe(0);
  });
});

describe("maintenance", () => {
  it("splits a single large coin into a pool", async () => {
    const t = treasury();
    const result = await t.maintain();
    expect(result.action).toBe("split");

    const snap = await t.snapshot();
    expect(snap.poolUtxos).toBeGreaterThanOrEqual(2);
  });

  it("does nothing when the pool is already deep enough", async () => {
    const t = treasury();
    chain.coins = [
      { txid: "b".repeat(64), vout: 0, satoshis: 500_000_000 },
      { txid: "c".repeat(64), vout: 0, satoshis: 500_000_000 },
    ];
    const result = await t.maintain();
    expect(result.action).toBe("none");
  });

  it("does not record a split whose broadcast was unresolved", async () => {
    const t = treasury();
    chain.broadcast = { kind: "silence" };
    const result = await t.maintain();
    expect(result.action).toBe("blocked");
  });
});

describe("ledger reconciliation", () => {
  it("drops a pending change output when the spend that consumed it settles", async () => {
    const t = treasury();

    // The first payout records its change in `pending`. The second spends that
    // change before the explorers ever list it as unspent — the burst path
    // `pending` exists to enable — so the outpoint goes straight from unknown
    // to consumed without ever entering the confirmed UTXO set, which is why
    // the `confirmed` check in reconcile can never clear it.
    expect((await t.payout(recipient(7))).ok).toBe(true);
    expect((await t.payout(recipient(8))).ok).toBe(true);

    const before = await t.snapshot();

    // Age only the `spent` rows past SPENT_SETTLED_MS (30 min), leaving
    // `pending` timestamps alone so this exercises reconcile rather than the
    // PENDING_TTL_MS backstop.
    await runInDurableObject(t, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE spent SET created_at = ?`,
        Date.now() - 31 * 60_000,
      );
    });

    // Settling a spend must not change what we think we own. Before the fix the
    // `spent` row was dropped here while its `pending` twin survived, so the
    // consumed change reappeared as a phantom coin and the balance went *up*.
    const after = await t.snapshot();
    expect(after.balanceSats).toBe(before.balanceSats);
    expect(after.availableUtxos).toBe(before.availableUtxos);
  });
});

describe("Treasury coinbase maturity", () => {
  // Txids are byte-palindromes, so they read the same in the raw tx's
  // little-endian prevouts and `spends` can match them as hex substrings.
  const REWARD = { txid: "c".repeat(64), vout: 0, satoshis: 500_000_000, coinbase: true };
  const COIN = { txid: "e".repeat(64), vout: 0, satoshis: 1_000_000_000 };
  const spends = (txid: string) => chain.broadcastAttempts.some((a) => a.hex.includes(txid));

  // The reward is the smallest coin that covers the payout, so coin selection
  // would pick it first if it were let through. Depth 100 (tip + 1 - height)
  // would already satisfy Core; one block of margin keeps it out until 101.
  it.each([17, 99])("never spends a block reward %i blocks below the tip", async (below) => {
    chain.coins = [{ ...REWARD, height: chain.height - below }, COIN];
    const result = await treasury().payout(recipient(70));
    expect(result.ok).toBe(true);
    expect(spends(REWARD.txid)).toBe(false);
    expect(spends(COIN.txid)).toBe(true);
  });

  it("spends a block reward once it has matured", async () => {
    chain.coins = [{ ...REWARD, height: chain.height - 100 }];
    expect((await treasury().payout(recipient(71))).ok).toBe(true);
    expect(spends(REWARD.txid)).toBe(true);
    // Old enough that nobody needed to ask what it was.
    expect(chain.txLookups).not.toContain(REWARD.txid);
  });

  it("looks up a bounded number of young transactions per view", async () => {
    const t = treasury();
    chain.coins = Array.from({ length: 10 }, (_, i) => ({
      txid: i.toString(16).repeat(64),
      vout: 0,
      satoshis: 1_000_000_000,
    }));
    // The rest sit out this view and are classified on the next.
    expect((await t.snapshot()).availableUtxos).toBe(6);
    expect((await t.snapshot()).availableUtxos).toBe(10);
    expect(chain.txLookups).toHaveLength(10);
  });

  it("asks about each young transaction once", async () => {
    const t = treasury();
    chain.coins = [{ ...REWARD, height: chain.height - 17 }, COIN];
    expect((await t.snapshot()).availableUtxos).toBe(1);
    expect((await t.snapshot()).availableUtxos).toBe(1);
    expect(chain.txLookups.filter((x) => x === REWARD.txid)).toHaveLength(1);
  });

  it("sits out a young coin nobody can classify, and asks again later", async () => {
    const t = treasury();
    chain.coins = [{ ...COIN, height: chain.height - 3 }];
    chain.txLookupDown = true;
    expect((await t.snapshot()).availableUtxos).toBe(0);
    chain.txLookupDown = false;
    expect((await t.snapshot()).availableUtxos).toBe(1);
  });

  it("never looks up its own transactions", async () => {
    const t = treasury();
    chain.coins = [COIN];
    const paid = await t.payout(recipient(72));
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    // The payout confirms, and its change shows up in the explorer's listing.
    chain.coins = [{ txid: paid.txid, vout: 0, satoshis: 989_000_000, height: chain.height }];
    chain.txLookups.length = 0;
    await t.snapshot();
    expect(chain.txLookups).toEqual([]);
  });
});
