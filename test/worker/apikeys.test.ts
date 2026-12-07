import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashApiKey } from "../../src/apikeys";
import { TREASURY_ID } from "../../src/treasury";
import { FakeChain } from "./fakechain";
import { DEFAULT_LIMITS, ROOMY, setDailyLimits } from "./limits";
import { RECIPIENT } from "../fixtures";

const chain = new FakeChain();
const COIN = 100_000_000;
const PAYOUT = 10_000_000; // PAYOUT_SATS in vitest.config.ts
const ADMIN = { Authorization: "Bearer test-admin-token" };

let seq = 0;
/** A fresh Treasury, by default with no daily ceiling in the way of large key payouts. */
async function treasury(limits = ROOMY) {
  seq += 1;
  const stub = env.TREASURY.get(env.TREASURY.idFromName(`keys-${seq}-${Math.random()}`));
  await setDailyLimits(stub, limits);
  return stub;
}

function recipient(n = 0) {
  const suffix = n.toString(16).padStart(2, "0");
  return {
    address: `${RECIPIENT.testnet.address}-${n}`,
    pubKeyHash: RECIPIENT.testnet.pubKeyHash.slice(0, 38) + suffix,
    ip: "203.0.113.50",
  };
}

beforeEach(() => {
  chain.height = 100;
  chain.coins = [{ txid: "a".repeat(64), vout: 0, satoshis: 2000 * COIN }];
  chain.broadcast = { kind: "accept" };
  chain.known.clear();
  chain.broadcastAttempts.length = 0;
  chain.install();
});

describe("trusted key payouts", () => {
  it("skip the per-IP limit and the address replay, but not the day's budget", async () => {
    const t = await treasury();
    const { token } = await t.createApiKey({ label: "dcg", tier: "trusted" });
    const apiKeyHash = hashApiKey(token);

    // RATE_LIMIT_PER_HOUR is 2 and DAILY_BUDGET_SATS covers 4 payouts; one IP
    // and one address go well past both.
    const txids = new Set<string>();
    for (let i = 0; i < 6; i += 1) {
      const r = await t.payout({ ...recipient(1), apiKeyHash });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.replay).toBe(false);
      expect(r.satoshis).toBe(PAYOUT);
      txids.add(r.txid);
    }
    expect(txids.size).toBe(6);

    // None of it was charged to the per-IP or per-address ledgers...
    const pub = await t.payout({ ...recipient(2) });
    expect(pub.ok).toBe(true);
    // ...but all of it was charged to the day.
    expect((await t.snapshot()).spentToday).toBe(7 * PAYOUT);
  });

  it("pay the requested amount, up to the per-request cap", async () => {
    const t = await treasury();
    const { token } = await t.createApiKey({ label: "dcg", tier: "trusted" });
    const apiKeyHash = hashApiKey(token);

    const big = await t.payout({ ...recipient(3), apiKeyHash, requestedSats: 1500 * COIN });
    expect(big.ok && big.satoshis).toBe(1500 * COIN);

    const over = await t.payout({ ...recipient(4), apiKeyHash, requestedSats: 2001 * COIN });
    expect(over.ok).toBe(false);
    if (over.ok) return;
    expect(over.code).toBe("bad_request");
  });

  it("never take the balance below the public reserve", async () => {
    const t = await treasury();
    const { token } = await t.createApiKey({ label: "dcg", tier: "trusted" });
    // 2000 tDASH balance, 1 tDASH reserve.
    const r = await t.payout({ ...recipient(5), apiKeyHash: hashApiKey(token), requestedSats: 1999.5 * COIN });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("insufficient_funds");
    expect(chain.broadcastAttempts).toHaveLength(0);
  });

  it("refuse a payout that needs more inputs than one request may sign", async () => {
    // Deep coins, so all twelve count without a coinbase lookup each.
    chain.height = 500;
    chain.coins = Array.from({ length: 12 }, (_, i) => ({
      txid: (i + 1).toString(16).padStart(64, "0"),
      vout: 0,
      satoshis: 100 * COIN,
      height: 10,
    }));
    const t = await treasury();
    const { token } = await t.createApiKey({ label: "dcg", tier: "trusted" });
    const r = await t.payout({ ...recipient(6), apiKeyHash: hashApiKey(token), requestedSats: 900 * COIN });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("fragmented");
  });

  it("stop working once revoked", async () => {
    const t = await treasury();
    const { token, key } = await t.createApiKey({ label: "dcg", tier: "trusted" });
    expect(await t.revokeApiKey(key.id)).toBe(true);
    expect(await t.revokeApiKey(key.id)).toBe(false);
    const r = await t.payout({ ...recipient(7), apiKeyHash: hashApiKey(token) });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("unauthorized");
  });

  it("reject an unknown key", async () => {
    const r = await (await treasury()).payout({ ...recipient(8), apiKeyHash: hashApiKey("dfk_nope") });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("unauthorized");
  });
});

describe("mn key payouts", () => {
  it("pay exactly one 1000 DASH collateral, once per day by default", async () => {
    const t = await treasury();
    const { token, key } = await t.createApiKey({ label: "mn-op", tier: "mn" });
    expect(key.perDay).toBe(1);
    const apiKeyHash = hashApiKey(token);

    const r = await t.payout({ ...recipient(9), apiKeyHash });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.satoshis).toBe(1000 * COIN);
    expect(r.keyId).toBe(key.id);

    const again = await t.payout({ ...recipient(10), apiKeyHash });
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.code).toBe("rate_limited");

    const [listed] = await t.listApiKeys();
    expect(listed.payouts).toBe(1);
    expect(listed.paidSats).toBe(1000 * COIN);
  });

  it("refuse any other amount", async () => {
    const t = await treasury();
    const { token } = await t.createApiKey({ label: "mn-op", tier: "mn", perDay: null });
    const r = await t.payout({ ...recipient(11), apiKeyHash: hashApiKey(token), requestedSats: 5 * COIN });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("bad_request");
  });
});

describe("daily limits", () => {
  // vitest.config.ts: a 0.45 day and 0.2 per identity, two default payouts.
  const tight = () => treasury(DEFAULT_LIMITS);
  const alice = { id: "google:alice-sub", provider: "google" as const, email: "alice@dash.org", name: "Alice" };

  it("cap one key at AUTH_DAILY_SATS a UTC day", async () => {
    const t = await tight();
    const { token } = await t.createApiKey({ label: "ci", tier: "trusted" });
    const apiKeyHash = hashApiKey(token);
    const big = await t.payout({ ...recipient(20), apiKeyHash, requestedSats: 30_000_000 });
    expect(big).toMatchObject({ ok: false, code: "bad_request", detail: "This key may take at most 0.2 DASH a day; ask for that much or less" });
    expect((await t.payout({ ...recipient(21), apiKeyHash, requestedSats: 15_000_000 })).ok).toBe(true);
    expect(await t.payout({ ...recipient(22), apiKeyHash })).toMatchObject({
      ok: false,
      code: "budget_exhausted",
      detail: "This key has 0.05 DASH left today; ask for that much or less",
    });
    expect((await t.payout({ ...recipient(22), apiKeyHash, requestedSats: 5_000_000 })).ok).toBe(true);
    const third = await t.payout({ ...recipient(23), apiKeyHash });
    expect(third).toMatchObject({ ok: false, code: "budget_exhausted", detail: "This key's 0.2 DASH for today is used up" });
    if (third.ok || third.code !== "budget_exhausted") return;
    expect(third.retryAfter).toBeGreaterThan(0);
    expect(third.retryAfter).toBeLessThanOrEqual(86_400);
    // Another admin key has an allowance of its own.
    const other = await t.createApiKey({ label: "ci-2", tier: "trusted" });
    expect((await t.payout({ ...recipient(24), apiKeyHash: hashApiKey(other.token) })).ok).toBe(true);
  });

  it("share one allowance between a signed-in person and all their keys", async () => {
    const t = await tight();
    const one = await t.issueOwnKey({ who: alice, label: "laptop", maxActive: 5, ttlMs: 0 });
    const two = await t.issueOwnKey({ who: alice, label: "ci", maxActive: 5, ttlMs: 0 });
    if (!one.ok || !two.ok) throw new Error("issue failed");
    expect((await t.payout({ ...recipient(25), apiKeyHash: hashApiKey(one.token) })).ok).toBe(true);
    expect((await t.payout({ ...recipient(26), user: { id: alice.id, email: alice.email } })).ok).toBe(true);
    // A second key buys nothing more, and neither does signing in again.
    expect(await t.payout({ ...recipient(27), apiKeyHash: hashApiKey(two.token) })).toMatchObject({
      ok: false,
      code: "budget_exhausted",
    });
    expect(await t.payout({ ...recipient(28), user: { id: alice.id, email: alice.email } })).toMatchObject({
      ok: false,
      code: "budget_exhausted",
    });
    // Someone else is unaffected.
    expect((await t.payout({ ...recipient(29), user: { id: "google:bob", email: "bob@dash.org" } })).ok).toBe(true);
  });

  it("let an admin give a named key its own limit, inside the keys' share of the day", async () => {
    const t = await tight();
    const own = await t.issueOwnKey({ who: alice, label: "ci", maxActive: 5, ttlMs: 0 });
    if (!own.ok) throw new Error("issue failed");
    const raised = await t.setKeyDailyLimit(own.key.id, 30_000_000);
    expect(raised?.dailyLimitSats).toBe(30_000_000);
    expect(await t.setKeyDailyLimit("000000000000", 1)).toBeNull();
    const apiKeyHash = hashApiKey(own.token);
    expect((await t.payout({ ...recipient(30), apiKeyHash, requestedSats: 20_000_000 })).ok).toBe(true);
    // Its own allowance, apart from its owner's: Alice still has her 0.2...
    expect((await t.payout({ ...recipient(31), user: { id: alice.id, email: alice.email } })).ok).toBe(true);
    // ...but keys and accounts together have had their 0.3 of the day...
    expect(await t.payout({ ...recipient(32), apiKeyHash })).toMatchObject({
      ok: false,
      code: "budget_exhausted",
      detail: "Keys and accounts have used up their share of today's budget",
    });
    // ...and the rest is the public's.
    expect((await t.payout({ ...recipient(33), ip: "203.0.113.60" })).ok).toBe(true);
    // Back to the default, the key draws on Alice's allowance again, where
    // only her own 0.1 counts: what it took on its own limit stays there.
    expect((await t.setKeyDailyLimit(own.key.id, null))?.dailyLimitSats).toBeNull();
    expect(await t.payout({ ...recipient(34), apiKeyHash, requestedSats: 15_000_000 })).toMatchObject({
      ok: false,
      code: "budget_exhausted",
      detail: "This account has 0.1 DASH left today; ask for that much or less",
    });
  });

  it("never hand an owner back what a key took when an admin later limits it", async () => {
    const t = await tight();
    const own = await t.issueOwnKey({ who: alice, label: "ci", maxActive: 5, ttlMs: 0 });
    if (!own.ok) throw new Error("issue failed");
    const user = { id: alice.id, email: alice.email };
    expect((await t.payout({ ...recipient(47), apiKeyHash: hashApiKey(own.token), requestedSats: 20_000_000 })).ok).toBe(true);
    // Restricting the key starts its own allowance from now...
    await t.setKeyDailyLimit(own.key.id, 1_000_000);
    expect((await t.payout({ ...recipient(48), apiKeyHash: hashApiKey(own.token), requestedSats: 1_000_000 })).ok).toBe(true);
    // ...while what it took before still counts against Alice's.
    expect(await t.payout({ ...recipient(49), user })).toMatchObject({
      ok: false,
      code: "budget_exhausted",
      detail: "This account's 0.2 DASH for today is used up",
    });
  });

  it("keep a key's own limit, and what it took today, when its owner rotates it", async () => {
    const t = await tight();
    const own = await t.issueOwnKey({ who: alice, label: "ci", maxActive: 5, ttlMs: 0 });
    if (!own.ok) throw new Error("issue failed");
    await t.setKeyDailyLimit(own.key.id, 10_000_000);
    expect((await t.payout({ ...recipient(37), apiKeyHash: hashApiKey(own.token) })).ok).toBe(true);
    let current = own;
    for (let i = 0; i < 2; i += 1) {
      const rotated = await t.issueOwnKey({ who: alice, maxActive: 5, ttlMs: 0, replacing: current.key.id });
      if (!rotated.ok) throw new Error("rotate failed");
      expect(rotated.key.dailyLimitSats).toBe(10_000_000);
      const listed = (await t.listApiKeys(alice.id)).find((k) => k.id === rotated.key.id);
      expect(listed?.dailyLimitSats).toBe(10_000_000);
      // A fresh key value, not a fresh allowance.
      expect(await t.payout({ ...recipient(38 + i), apiKeyHash: hashApiKey(rotated.token) })).toMatchObject({
        ok: false,
        code: "budget_exhausted",
        detail: "This key's 0.1 DASH for today is used up",
      });
      current = rotated;
    }
  });

  it("stop key payouts at the day's budget the public already spent", async () => {
    const t = await tight();
    for (let i = 0; i < 3; i += 1) {
      expect((await t.payout({ ...recipient(40 + i), ip: `203.0.113.${70 + i}` })).ok).toBe(true);
    }
    const { token } = await t.createApiKey({ label: "ci", tier: "trusted" });
    expect(await t.payout({ ...recipient(43), apiKeyHash: hashApiKey(token), requestedSats: 20_000_000 })).toMatchObject({
      ok: false,
      code: "budget_exhausted",
      detail: "The faucet's daily budget is used up for today",
    });
  });

  it("pay an mn collateral whatever the day's budgets, and count none of it", async () => {
    const t = await tight();
    // The public has already spent its day...
    for (let i = 0; i < 3; i += 1) {
      expect((await t.payout({ ...recipient(40 + i), ip: `203.0.113.${80 + i}` })).ok).toBe(true);
    }
    const { token } = await t.createApiKey({ label: "mn-op", tier: "mn" });
    const r = await t.payout({ ...recipient(44), apiKeyHash: hashApiKey(token) });
    expect(r.ok && r.satoshis).toBe(1000 * COIN);
    expect((await t.snapshot()).spentToday).toBe(3 * PAYOUT);
    // ...and the key's own count is still its limit.
    expect(await t.payout({ ...recipient(45), apiKeyHash: hashApiKey(token) })).toMatchObject({ ok: false, code: "rate_limited" });
  });

  it("let an uncapped signed-in person past every daily cap without spending the day", async () => {
    const t = await tight();
    const user = { id: alice.id, email: alice.email, uncapped: true };
    expect((await t.payout({ ...recipient(46), user, requestedSats: 500 * COIN })).ok).toBe(true);
    expect((await t.snapshot()).spentToday).toBe(0);
    // Everyone else still has the whole day.
    expect((await t.payout({ ...recipient(47), user: { id: "google:bob", email: "bob@dash.org" }, requestedSats: 20_000_000 })).ok).toBe(true);
  });

  it("charge a signed-in payout that may have landed to the person and to the day", async () => {
    const t = await tight();
    const user = { id: alice.id, email: alice.email };
    chain.broadcast = { kind: "silence" };
    expect((await t.payout({ ...recipient(45), user, requestedSats: 20_000_000 })).ok).toBe(false);
    chain.broadcast = { kind: "accept" };
    expect((await t.snapshot()).spentToday).toBe(20_000_000);
    expect(await t.payout({ ...recipient(46), user })).toMatchObject({ ok: false, code: "budget_exhausted" });
  });

  it("charge a payout that may have landed to the key and to the day", async () => {
    const t = await tight();
    const { token } = await t.createApiKey({ label: "ci", tier: "trusted" });
    const apiKeyHash = hashApiKey(token);
    chain.broadcast = { kind: "silence" };
    expect((await t.payout({ ...recipient(35), apiKeyHash, requestedSats: 20_000_000 })).ok).toBe(false);
    chain.broadcast = { kind: "accept" };
    expect((await t.snapshot()).spentToday).toBe(20_000_000);
    expect(await t.payout({ ...recipient(36), apiKeyHash })).toMatchObject({ ok: false, code: "budget_exhausted" });
  });
});

describe("HTTP", () => {
  const url = (path: string) => `https://faucet.test${path}`;
  // These go through the Worker, so they share its one Treasury.
  const shared = () => env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID));
  beforeEach(() => setDailyLimits(shared(), ROOMY));
  afterEach(() => setDailyLimits(shared(), DEFAULT_LIMITS));

  async function mint(tier: string, extra: Record<string, unknown> = {}) {
    const response = await SELF.fetch(url("/api/admin/keys"), {
      method: "POST",
      headers: { ...ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ label: "http test", tier, ...extra }),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { token: string; key: { id: string } };
  }

  it("admin routes require the admin token", async () => {
    for (const headers of [{}, { Authorization: "Bearer wrong" }] as Record<string, string>[]) {
      const response = await SELF.fetch(url("/api/admin/keys"), { headers });
      expect(response.status).toBe(401);
    }
    expect((await SELF.fetch(url("/api/admin/keys"), { headers: ADMIN })).status).toBe(200);
  });

  it("validates admin input", async () => {
    for (const body of [{ label: "", tier: "trusted" }, { label: "x", tier: "god" }, { label: "x", tier: "mn", perDay: 0 }]) {
      const response = await SELF.fetch(url("/api/admin/keys"), {
        method: "POST",
        headers: { ...ADMIN, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
  });

  it("lets an admin set and clear a named key's daily limit", async () => {
    const { key } = await mint("trusted");
    const patch = (id: string, body: unknown, headers: Record<string, string> = ADMIN) =>
      SELF.fetch(url(`/api/admin/keys/${id}`), {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await patch(key.id, { dailyLimit: 0.3 }, {})).status).toBe(401);
    const set = await patch(key.id, { dailyLimit: 0.3 });
    expect(set.status).toBe(200);
    expect(((await set.json()) as { key: { dailyLimitSats: number } }).key.dailyLimitSats).toBe(30_000_000);
    // Up to the Worker's AUTH_TOTAL_DAILY_SATS (0.3), never beyond.
    for (const dailyLimit of [0, -1, "0.3", undefined, 0.31]) {
      const bad = await patch(key.id, { dailyLimit });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { error: string }).error).toMatch(/^dailyLimit must be a number of DASH/);
    }
    const cleared = await patch(key.id, { dailyLimit: null });
    expect(((await cleared.json()) as { key: { dailyLimitSats: null } }).key.dailyLimitSats).toBeNull();
    expect((await patch("000000000000", { dailyLimit: 0.1 })).status).toBe(404);
    await SELF.fetch(url(`/api/admin/keys/${key.id}`), { method: "DELETE", headers: ADMIN });
    expect((await patch(key.id, { dailyLimit: 0.1 })).status).toBe(404);
  });

  it("pays a key holder with no captcha, and lists and revokes the key", async () => {
    const { token, key } = await mint("trusted");
    expect(token).toMatch(/^dfk_[A-Za-z0-9_-]{43}$/);

    const pay = () =>
      SELF.fetch(url("/api/core-faucet"), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ address: RECIPIENT.testnet.address, amount: 12.5 }),
      });
    const ok = await pay();
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { amount: number; keyId: string };
    expect(body.amount).toBe(12.5);
    expect(body.keyId).toBe(key.id);
    expect(chain.siteverifyTokens).toHaveLength(0);

    const list = (await (await SELF.fetch(url("/api/admin/keys"), { headers: ADMIN })).json()) as {
      keys: Array<{ id: string }>;
    };
    expect(list.keys.map((k) => k.id)).toContain(key.id);
    // The listing never exposes secrets.
    expect(JSON.stringify(list)).not.toContain(token);
    expect(JSON.stringify(list)).not.toContain(hashApiKey(token));

    const revoke = await SELF.fetch(url(`/api/admin/keys/${key.id}`), { method: "DELETE", headers: ADMIN });
    expect(revoke.status).toBe(200);
    const denied = await pay();
    expect(denied.status).toBe(401);
  });

  it("answers a payout still being merged with 503, its detail and Retry-After", async () => {
    chain.height = 500;
    // 1999 tDASH takes 20 of these, past the input cap of 5 — and more than
    // any change an earlier test left pending in this shared Treasury.
    chain.coins = Array.from({ length: 25 }, (_, i) => ({
      txid: (i + 0x700).toString(16).padStart(64, "0"),
      vout: 0,
      satoshis: 100 * COIN,
      height: 10,
    }));
    const { token } = await mint("trusted");
    const response = await SELF.fetch(url("/api/core-faucet"), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ address: RECIPIENT.testnet.address, amount: 1999 }),
    });
    expect(response.status).toBe(503);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = (await response.json()) as { retryAfter: number; detailMessage: string };
    expect(body.retryAfter).toBeGreaterThan(0);
    expect(body.detailMessage).toMatch(/inputs/);
  });

  it("rejects malformed keys and amounts", async () => {
    const post = (headers: Record<string, string>, body: unknown) =>
      SELF.fetch(url("/api/core-faucet"), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const address = RECIPIENT.testnet.address;
    expect((await post({ Authorization: "Bearer garbage" }, { address })).status).toBe(401);
    expect((await post({ Authorization: "Basic abc" }, { address })).status).toBe(401);

    const { token } = await mint("trusted");
    const auth = { Authorization: `Bearer ${token}` };
    for (const amount of [0, -1, "5", 1e-9, 0.0001, 1.7e308, Number.NaN, null]) {
      expect((await post(auth, { address, amount })).status).toBe(400);
    }
    // Without a key or sign-in, a captcha buys at most PUBLIC_MAX_SATS (0.4
    // here), and a malformed amount is refused either way.
    const above = await post({}, { address, amount: 5 });
    expect(above.status).toBe(403);
    expect(await above.json()).toMatchObject({ requiresSignIn: true, error: expect.stringMatching(/sign-in or a code/) });
    expect((await post({}, { address, amount: "1" })).status).toBe(400);
  });

  it("allows Authorization in CORS preflight", async () => {
    const response = await SELF.fetch(url("/api/core-faucet"), { method: "OPTIONS" });
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  });
});
