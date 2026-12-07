import { SELF, env, runInDurableObject } from "cloudflare:test";
import DashKeys from "dashkeys";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrateAccounts } from "../../src/accounts";
import { b64url, seal } from "../../src/auth";
import { TREASURY_ID, type Treasury } from "../../src/treasury";
import { FakeChain } from "./fakechain";
import { DEFAULT_LIMITS, ROOMY, setDailyLimits } from "./limits";
import { RECIPIENT } from "../fixtures";

const ORIGIN = "https://faucet.test";
const GOOGLE_CLIENT = "test-google-client.apps.googleusercontent.com";
const chain = new FakeChain();

let rsa: CryptoKeyPair;
let jwk: JsonWebKey;

/** What the fake Google will put in the next ID token, minus the nonce. */
let googleClaims: Record<string, unknown> = {};
/** What the fake GitHub will report for the next login. */
let github = { id: 7, login: "dev", emails: [] as Array<{ email: string; verified: boolean; primary: boolean }>, member: false };
let githubRevoked = 0;

async function signIdToken(claims: Record<string, unknown>): Promise<string> {
  const enc = (v: object) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  const body = `${enc({ alg: "RS256", kid: "portal-test" })}.${enc(claims)}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", rsa.privateKey, new TextEncoder().encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}

/** Nonce from the last Google authorize redirect, which the token must echo. */
let lastNonce = "";

function installProviders(): void {
  chain.install();
  const chainFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://www.googleapis.com/oauth2/v3/certs") {
        return Response.json({ keys: [{ ...jwk, kid: "portal-test", alg: "RS256", use: "sig" }] });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        const form = new URLSearchParams(String(init.body));
        if (form.get("code") !== "good-code" || !form.get("code_verifier")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const now = Math.floor(Date.now() / 1000);
        return Response.json({
          id_token: await signIdToken({
            iss: "https://accounts.google.com",
            aud: GOOGLE_CLIENT,
            iat: now,
            exp: now + 3600,
            nonce: lastNonce,
            ...googleClaims,
          }),
        });
      }
      if (url === "https://github.com/login/oauth/access_token") {
        const form = new URLSearchParams(String(init.body));
        return form.get("code") === "good-code"
          ? Response.json({ access_token: "gho_test", scope: "read:user,user:email,read:org" })
          : Response.json({ error: "bad_verification_code" });
      }
      if (url === "https://api.github.com/user") return Response.json({ id: github.id, login: github.login, name: null });
      if (url === "https://api.github.com/user/emails") return Response.json(github.emails);
      if (url === "https://api.github.com/user/memberships/orgs/dashpay") {
        return github.member
          ? Response.json({ state: "active", organization: { login: "dashpay" } })
          : Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (url.startsWith("https://api.github.com/applications/") && init.method === "DELETE") {
        githubRevoked += 1;
        return new Response(null, { status: 204 });
      }
      return chainFetch(input, init);
    }),
  );
}

async function resetStore(): Promise<void> {
  const stub = env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID));
  await runInDurableObject(stub, (_instance, state) => {
    for (const table of [
      "claims", "ip_hits", "spent", "pending", "budget", "used_cap", "outflow_log", "outflow_start",
      "api_keys", "key_payouts", "users", "codes", "code_redemptions", "user_payouts",
    ]) {
      state.storage.sql.exec(`DELETE FROM ${table}`);
    }
  });
}

beforeAll(async () => {
  rsa = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  jwk = (await crypto.subtle.exportKey("jwk", rsa.publicKey)) as JsonWebKey;
});

beforeEach(async () => {
  await resetStore();
  chain.height = 100;
  chain.coins = [{ txid: "d".repeat(64), vout: 0, satoshis: 2000 * 100_000_000 }];
  chain.broadcast = { kind: "accept" };
  chain.known.clear();
  chain.broadcastAttempts.length = 0;
  chain.siteverifySucceeds = true;
  env.TURNSTILE_SECRET = "test-turnstile-secret";
  googleClaims = {};
  github = { id: 7, login: "dev", emails: [], member: false };
  githubRevoked = 0;
  installProviders();
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .filter((c) => !c.endsWith("="))
    .join("; ");
}

/** Run a full login and return the session cookie, or the error the callback redirected with. */
async function login(provider: "google" | "github"): Promise<{ cookie?: string; location: string }> {
  const start = await SELF.fetch(`${ORIGIN}/auth/${provider}/login?return=/admin`, { redirect: "manual" });
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("Location")!);
  lastNonce = authorize.searchParams.get("nonce") ?? "";
  const stateCookie = cookiesFrom(start);
  const callback = await SELF.fetch(
    `${ORIGIN}/auth/${provider}/callback?code=good-code&state=${authorize.searchParams.get("state")}`,
    { redirect: "manual", headers: { Cookie: stateCookie } },
  );
  expect(callback.status).toBe(302);
  const cookie = cookiesFrom(callback);
  return { cookie: cookie || undefined, location: callback.headers.get("Location")! };
}

async function me(cookie?: string) {
  const res = await SELF.fetch(`${ORIGIN}/api/me`, { headers: cookie ? { Cookie: cookie } : {} });
  return (await res.json()) as Record<string, any>;
}

/** A same-origin, CSRF-carrying request as the pages make it. */
async function call(cookie: string, method: string, path: string, body?: unknown) {
  const { csrf } = await me(cookie);
  const res = await SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { Cookie: cookie, Origin: ORIGIN, "X-CSRF-Token": csrf, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const SESSION_SECRET = "test-session-secret-0123456789abcdef";

/** A session cookie sealed directly, to set its sign-in time. */
function sessionCookie(fields: Record<string, unknown>): string {
  const session = {
    id: "google:g-admin", provider: "google", email: "admin@dash.org", name: "Admin", sid: "forged-sid",
    exp: Date.now() + 12 * HOUR,
    ...fields,
  };
  return `__Host-faucet_session=${seal(SESSION_SECRET, "session", session)}`;
}

const dashOrg = (email = "dev@dash.org", sub = "g-1") => ({ sub, email, email_verified: true, hd: "dash.org", name: "Dev" });

describe("Google sign-in", () => {
  it("signs in a verified dash.org account and returns where it started", async () => {
    googleClaims = dashOrg();
    const { cookie, location } = await login("google");
    expect(location).toBe("/admin");
    const who = await me(cookie);
    expect(who.authenticated).toBe(true);
    expect(who.user).toMatchObject({ id: "google:g-1", email: "dev@dash.org", provider: "google" });
    expect(who.admin).toBe(false);
    expect(who.csrf).toEqual(expect.any(String));
  });

  it.each([
    ["another domain", { ...dashOrg("dev@gmail.com"), hd: undefined }],
    ["an unverified address", { ...dashOrg(), email_verified: false }],
    // A consumer Google account registered with a dash.org address: verified,
    // but not a Workspace account, so Google sends no hd.
    ["a dash.org address outside the Workspace", { ...dashOrg(), hd: undefined }],
    ["a Workspace other than dash.org", { ...dashOrg("dev@evil.org"), hd: "evil.org" }],
    ["a dash.org hd with an outside address", { ...dashOrg("dev@evil.org"), hd: "dash.org" }],
  ])("refuses %s", async (_name, claims) => {
    googleClaims = claims;
    const { cookie, location } = await login("google");
    expect(location).toBe("/admin?error=domain");
    expect(cookie).toBeUndefined();
  });

  it("refuses a callback without the matching state cookie", async () => {
    googleClaims = dashOrg();
    const start = await SELF.fetch(`${ORIGIN}/auth/google/login`, { redirect: "manual" });
    const state = new URL(start.headers.get("Location")!).searchParams.get("state");
    const noCookie = await SELF.fetch(`${ORIGIN}/auth/google/callback?code=good-code&state=${state}`, { redirect: "manual" });
    expect(noCookie.headers.get("Location")).toBe("/keys?error=state");
    const wrongState = await SELF.fetch(`${ORIGIN}/auth/google/callback?code=good-code&state=forged`, {
      redirect: "manual",
      headers: { Cookie: cookiesFrom(start) },
    });
    expect(wrongState.headers.get("Location")).toBe("/keys?error=state");
  });

  it("never redirects off-site after login", async () => {
    googleClaims = dashOrg();
    const start = await SELF.fetch(`${ORIGIN}/auth/google/login?return=https://evil.example/`, { redirect: "manual" });
    const authorize = new URL(start.headers.get("Location")!);
    lastNonce = authorize.searchParams.get("nonce")!;
    const done = await SELF.fetch(
      `${ORIGIN}/auth/google/callback?code=good-code&state=${authorize.searchParams.get("state")}`,
      { redirect: "manual", headers: { Cookie: cookiesFrom(start) } },
    );
    expect(done.headers.get("Location")).toBe("/keys");
  });

  it("sends portal pages and logins on other hosts to the login origin", async () => {
    const res = await SELF.fetch("https://other.example/keys?x=1", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/keys?x=1`);
  });
});

describe("GitHub sign-in", () => {
  it("accepts a dashpay org member and revokes the GitHub token", async () => {
    github = { ...github, member: true };
    const { cookie } = await login("github");
    expect((await me(cookie)).user).toMatchObject({ id: "github:7", login: "dev" });
    expect(githubRevoked).toBe(1);
  });

  it("accepts a verified dash.org address without org membership", async () => {
    github = { ...github, emails: [{ email: "Dev@Dash.org", verified: true, primary: false }] };
    const { cookie } = await login("github");
    expect((await me(cookie)).user.email).toBe("dev@dash.org");
  });

  it("refuses everyone else, including an unverified dash.org address", async () => {
    github = { ...github, emails: [{ email: "dev@dash.org", verified: false, primary: true }] };
    const { cookie, location } = await login("github");
    expect(cookie).toBeUndefined();
    expect(location).toBe("/admin?error=domain");
    expect(githubRevoked).toBe(1);
  });
});

describe("self-serve keys", () => {
  // Large signed-in and key payouts, with no daily ceiling in the way.
  beforeEach(() => setDailyLimits(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), ROOMY));
  afterEach(() => setDailyLimits(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), DEFAULT_LIMITS));

  it("issue, list, rotate and revoke, with the value shown once", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");

    const created = await call(cookie!, "POST", "/api/me/keys", { label: "laptop" });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(/^dfk_/);
    expect(created.body.key).toMatchObject({ tier: "trusted", owner: "google:g-1", label: "laptop" });
    // SELF_SERVE_KEY_TTL_DAYS defaults to 0: self-serve keys never expire.
    expect(created.body.key.expiresAt).toBeNull();

    const listed = await call(cookie!, "GET", "/api/me/keys");
    expect(listed.body.keys).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(created.body.token);

    // The key pays without a captcha.
    const pay = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: { Authorization: `Bearer ${created.body.token}`, "content-type": "application/json" },
      body: JSON.stringify({ address: RECIPIENT.testnet.address, amount: 3 }),
    });
    expect(pay.status).toBe(200);

    const rotated = await call(cookie!, "POST", `/api/me/keys/${created.body.key.id}/rotate`);
    expect(rotated.status).toBe(201);
    expect(rotated.body.key.label).toBe("laptop");
    const after = (await call(cookie!, "GET", "/api/me/keys")).body.keys;
    expect(after.find((k: any) => k.id === created.body.key.id).revokedAt).not.toBeNull();

    const revoked = await call(cookie!, "DELETE", `/api/me/keys/${rotated.body.key.id}`);
    expect(revoked.status).toBe(200);
  });

  it("stop paying once expired, and an expired key cannot be rotated", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");
    const created = (await call(cookie!, "POST", "/api/me/keys", {})).body;
    const stub = env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`UPDATE api_keys SET expires_at = ? WHERE id = ?`, Date.now() - 1, created.key.id);
    });
    const pay = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: { Authorization: `Bearer ${created.token}`, "content-type": "application/json" },
      body: JSON.stringify({ address: RECIPIENT.testnet.address }),
    });
    expect(pay.status).toBe(401);
    // Rotating would otherwise mint a live key without counting against the cap.
    expect((await call(cookie!, "POST", `/api/me/keys/${created.key.id}/rotate`)).status).toBe(404);
  });

  it("lift an old expiry once the policy says keys never expire", async () => {
    const stub = env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID));
    const left = await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const insert = (hash: string, owner: string | null, revoked: number | null) =>
        sql.exec(
          `INSERT INTO api_keys (hash, id, label, tier, per_day, created_at, owner, expires_at, revoked_at)
           VALUES (?, ?, 'old', 'trusted', NULL, 0, ?, ?, ?)`,
          hash, hash.slice(0, 12), owner, Date.now() + 1000, revoked,
        );
      insert("a".repeat(64), "google:1", null);
      insert("b".repeat(64), "google:1", 5);
      insert("c".repeat(64), null, null);
      // Already expired: must not come back to life.
      sql.exec(
        `INSERT INTO api_keys (hash, id, label, tier, per_day, created_at, owner, expires_at)
         VALUES (?, ?, 'old', 'trusted', NULL, 0, 'google:1', ?)`,
        "d".repeat(64), "d".repeat(12), Date.now() - 1000,
      );
      migrateAccounts(sql, { selfServeKeysExpire: false, adminKeyTtlMs: DAY * 90 });
      return sql
        .exec<{ id: string; expires_at: number | null }>(`SELECT id, expires_at FROM api_keys ORDER BY id`)
        .toArray();
    });
    // The live self-serve key no longer expires; a revoked one, an
    // admin-minted one and an already-expired one are left as they were.
    expect(left.map((k) => k.expires_at === null)).toEqual([true, false, false, false]);
  });

  it("caps active keys per person", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");
    // MAX_KEYS_PER_USER is 2 in the test config.
    expect((await call(cookie!, "POST", "/api/me/keys", {})).status).toBe(201);
    expect((await call(cookie!, "POST", "/api/me/keys", {})).status).toBe(201);
    expect((await call(cookie!, "POST", "/api/me/keys", {})).status).toBe(409);
  });

  it("cannot touch someone else's key", async () => {
    googleClaims = dashOrg("a@dash.org", "g-a");
    const alice = (await login("google")).cookie!;
    googleClaims = dashOrg("b@dash.org", "g-b");
    const bob = (await login("google")).cookie!;
    const key = (await call(alice, "POST", "/api/me/keys", {})).body.key;
    expect((await call(bob, "DELETE", `/api/me/keys/${key.id}`)).status).toBe(404);
    expect((await call(bob, "POST", `/api/me/keys/${key.id}/rotate`)).status).toBe(404);
    expect((await call(bob, "GET", "/api/me/keys")).body.keys).toHaveLength(0);
  });

  it("refuses writes without the CSRF token or from another origin", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");
    const { csrf } = await me(cookie);
    const post = (headers: Record<string, string>) =>
      SELF.fetch(`${ORIGIN}/api/me/keys`, {
        method: "POST",
        headers: { Cookie: cookie!, "content-type": "application/json", ...headers },
        body: "{}",
      });
    expect((await post({ Origin: ORIGIN })).status).toBe(403);
    expect((await post({ Origin: "https://evil.example", "X-CSRF-Token": csrf })).status).toBe(403);
    expect((await post({ "X-CSRF-Token": csrf })).status).toBe(403);
    expect((await post({ Origin: ORIGIN, "X-CSRF-Token": csrf })).status).toBe(201);
  });

  it("requires a session", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/me/keys`);
    expect(res.status).toBe(401);
    const forged = await SELF.fetch(`${ORIGIN}/api/me/keys`, {
      headers: { Cookie: "__Host-faucet_session=e30.AAAA" },
    });
    expect(forged.status).toBe(401);
  });

  it("logs out", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");
    const out = await SELF.fetch(`${ORIGIN}/auth/logout`, { method: "POST", headers: { Cookie: cookie!, Origin: ORIGIN } });
    expect(out.status).toBe(204);
    expect(out.headers.getSetCookie()[0]).toMatch(/^__Host-faucet_session=;.*Max-Age=0/);
  });
});

describe("signed-in payouts", () => {
  // Large signed-in and key payouts, with no daily ceiling in the way.
  beforeEach(() => setDailyLimits(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), ROOMY));
  afterEach(() => setDailyLimits(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), DEFAULT_LIMITS));

  async function pay(cookie: string | undefined, body: Record<string, unknown>, headers: Record<string, string> = {}) {
    const res = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  it("pay any amount up to the key cap with no captcha, and log who asked", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");
    const { csrf } = await me(cookie);
    const verified = chain.siteverifyTokens.length;

    const big = await pay(cookie, { address: RECIPIENT.testnet.address, amount: 1500 }, { "X-CSRF-Token": csrf });
    expect(big.status).toBe(200);
    expect(big.body.amount).toBe(1500);
    // No public limits: the same address again the same day is a new payout.
    const again = await pay(cookie, { address: RECIPIENT.testnet.address, amount: 2 }, { "X-CSRF-Token": csrf });
    expect(again.status).toBe(200);
    expect(again.body.replay).toBe(false);
    expect(chain.siteverifyTokens).toHaveLength(verified);

    const over = await pay(cookie, { address: RECIPIENT.testnet.address, amount: 2001 }, { "X-CSRF-Token": csrf });
    expect(over.status).toBe(400);

    const stub = env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID));
    const logged = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec(`SELECT user_id, email, satoshis FROM user_payouts ORDER BY created_at`).toArray(),
    );
    expect(logged).toEqual([
      { user_id: "google:g-1", email: "dev@dash.org", satoshis: 1500 * 100_000_000 },
      { user_id: "google:g-1", email: "dev@dash.org", satoshis: 2 * 100_000_000 },
    ]);
  });

  it("ignore the cookie without the CSRF token, and refuse a bad one or another origin", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");
    const { csrf } = await me(cookie);
    const address = RECIPIENT.testnet.address;

    const noToken = await pay(cookie, { address, amount: 500 });
    expect(noToken.status).toBe(403);
    expect(noToken.body.requiresSignIn).toBe(true);

    const forged = await pay(cookie, { address, amount: 500 }, { "X-CSRF-Token": "forged" });
    expect(forged.status).toBe(403);
    const crossSite = await pay(cookie, { address, amount: 500 }, { "X-CSRF-Token": csrf, Origin: "https://evil.test" });
    expect(crossSite.status).toBe(403);
    const signedOut = await pay(undefined, { address, amount: 500 }, { "X-CSRF-Token": csrf });
    expect(signedOut.status).toBe(403);
    expect(signedOut.body.requiresSignIn).toBe(true);

    expect(chain.broadcastAttempts).toHaveLength(0);
  });

  it("can return to the faucet page after login", async () => {
    const start = await SELF.fetch(`${ORIGIN}/auth/google/login?return=/`, { redirect: "manual" });
    expect(start.status).toBe(302);
    googleClaims = dashOrg();
    const authorize = new URL(start.headers.get("Location")!);
    lastNonce = authorize.searchParams.get("nonce") ?? "";
    const callback = await SELF.fetch(
      `${ORIGIN}/auth/google/callback?code=good-code&state=${authorize.searchParams.get("state")}`,
      { redirect: "manual", headers: { Cookie: cookiesFrom(start) } },
    );
    expect(callback.headers.get("Location")).toBe("/");
  });
});

describe("uncapped dash.org sign-ins", () => {
  // vitest.config.ts: a 0.45 day, 0.2 per identity and 0.3 for all keys and
  // accounts. UNCAPPED_EMAIL_DOMAIN is dash.org, as in wrangler.jsonc.
  const address = RECIPIENT.testnet.address;
  async function pay(auth: { cookie?: string; csrf?: string; key?: string }, body: Record<string, unknown>) {
    const res = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Origin: ORIGIN,
        ...(auth.cookie ? { Cookie: auth.cookie } : {}),
        ...(auth.csrf ? { "X-CSRF-Token": auth.csrf } : {}),
        ...(auth.key ? { Authorization: `Bearer ${auth.key}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }
  const ledger = () =>
    runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (_i, state) => ({
      budget: state.storage.sql.exec(`SELECT COALESCE(SUM(satoshis), 0) AS n FROM budget`).one().n,
      uncapped: state.storage.sql.exec(`SELECT COUNT(*) AS n FROM user_payouts WHERE uncapped = 1`).one().n,
    }));

  it("lets a verified Google Workspace sign-in take more than any daily cap, uncounted", async () => {
    googleClaims = dashOrg();
    const { cookie } = await login("google");
    const who = await me(cookie);
    expect(who).toMatchObject({ uncapped: true, maxAmount: 2000 });
    // 1 tDASH is five times the person's 0.2 and twice the whole 0.45 day.
    for (let i = 0; i < 2; i += 1) {
      const r = await pay({ cookie, csrf: who.csrf }, { address, amount: 1 });
      expect(r.status).toBe(200);
    }
    expect(await ledger()).toEqual({ budget: 0, uncapped: 2 });
  });

  it("verifies a GitHub account only through a verified dash.org address, not org membership", async () => {
    github = { ...github, member: true };
    const member = (await login("github")).cookie!;
    const memberMe = await me(member);
    expect(memberMe).toMatchObject({ uncapped: false, maxAmount: 0.2 });
    expect(await pay({ cookie: member, csrf: memberMe.csrf }, { address, amount: 1 })).toMatchObject({ status: 400 });

    github = { id: 8, login: "staff", emails: [{ email: "staff@dash.org", verified: true, primary: false }], member: false };
    const staff = (await login("github")).cookie!;
    const staffMe = await me(staff);
    expect(staffMe.uncapped).toBe(true);
    expect((await pay({ cookie: staff, csrf: staffMe.csrf }, { address, amount: 1 })).status).toBe(200);
  });

  it("cannot be claimed with a typed address or a request field", async () => {
    // A GitHub session from before the field existed, showing a dash.org
    // address: not proof, until its next sign-in verifies it.
    const legacy = sessionCookie({ id: "github:9", provider: "github", email: "someone@dash.org", login: "x" });
    const { csrf } = await me(legacy);
    expect((await me(legacy)).uncapped).toBe(false);
    const forged = await pay({ cookie: legacy, csrf }, { address, amount: 0.25, uncapped: true, email: "pasta@dash.org" });
    expect(forged.status).toBe(400);
    expect(forged.body.error).toMatch(/This account may take at most 0.2 DASH a day/);
    // Another verified domain never counts.
    const otherDomain = sessionCookie({ id: "github:10", provider: "github", email: "x@evil.org", verifiedDomain: "evil.org" });
    expect((await me(otherDomain)).uncapped).toBe(false);
    expect(await ledger()).toEqual({ budget: 0, uncapped: 0 });
  });

  it("uncaps keys a verified person created at /keys, and no others", async () => {
    googleClaims = dashOrg();
    const staff = (await login("google")).cookie!;
    const staffKey = await call(staff, "POST", "/api/me/keys", { label: "ci" });
    expect((await pay({ key: staffKey.body.token }, { address, amount: 1 })).status).toBe(200);

    github = { ...github, member: true };
    const member = (await login("github")).cookie!;
    const memberKey = await call(member, "POST", "/api/me/keys", { label: "ci" });
    expect((await pay({ key: memberKey.body.token }, { address, amount: 1 })).status).toBe(400);

    // An admin-minted key belongs to nobody, whoever minted it.
    const minted = await SELF.fetch(`${ORIGIN}/api/admin/keys`, {
      method: "POST",
      headers: { Authorization: "Bearer test-admin-token", "content-type": "application/json" },
      body: JSON.stringify({ label: "plain", tier: "trusted" }),
    });
    const { token } = (await minted.json()) as { token: string };
    expect((await pay({ key: token }, { address, amount: 1 })).status).toBe(400);
    expect((await pay({ key: memberKey.body.token }, { address, amount: 1005 })).status).toBe(400);
  });

  it("caps a verified person's key again once their sign-in is 30 days old, or an admin limits it", async () => {
    googleClaims = dashOrg();
    const staff = (await login("google")).cookie!;
    const made = await call(staff, "POST", "/api/me/keys", { label: "ci" });
    const key = made.body.token as string;
    expect((await pay({ key }, { address, amount: 1 })).status).toBe(200);

    const admin = await (async () => {
      googleClaims = dashOrg("admin@dash.org", "g-admin");
      return (await login("google")).cookie!;
    })();
    expect((await call(admin, "PATCH", `/api/admin/keys/${made.body.key.id}`, { dailyLimit: 0.1 })).status).toBe(200);
    expect((await pay({ key }, { address, amount: 1 })).status).toBe(400);
    expect((await call(admin, "PATCH", `/api/admin/keys/${made.body.key.id}`, { dailyLimit: null })).status).toBe(200);
    expect((await pay({ key }, { address, amount: 1 })).status).toBe(200);

    await runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (_i, state) => {
      state.storage.sql.exec(`UPDATE users SET last_login_at = ? WHERE id = 'google:g-1'`, Date.now() - 31 * 86_400_000);
    });
    expect((await pay({ key }, { address, amount: 1 })).status).toBe(400);
  });

  it("refuses an mn key without a per-day count", async () => {
    googleClaims = dashOrg("admin@dash.org", "g-admin");
    const admin = (await login("google")).cookie!;
    expect((await call(admin, "POST", "/api/admin/keys", { label: "op", tier: "mn", perDay: null })).status).toBe(400);
    expect((await call(admin, "POST", "/api/admin/keys", { label: "op", tier: "mn", perDay: 2 })).status).toBe(201);
  });

  it("pays a masternode-level code whatever the day's budgets, and counts none of it", async () => {
    googleClaims = dashOrg("admin@dash.org", "g-admin");
    const admin = (await login("google")).cookie!;
    const made = await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "MASTERNODE", label: "Masternode", amount: 1005, maxRedemptions: 10000,
    });
    expect(made.status).toBe(201);
    expect((await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "TOO-BIG", label: "x", amount: 1011, maxRedemptions: 1,
    })).status).toBe(400);
    const redeem = await pay({}, { address, code: "masternode", turnstileToken: "ok" });
    expect(redeem.status).toBe(200);
    expect(redeem.body.amount).toBe(1005);
    const counted = await runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (_i, state) =>
      state.storage.sql.exec(`SELECT COALESCE(SUM(satoshis), 0) AS n FROM budget`).one().n,
    );
    expect(counted).toBe(0);
    // Once per address, as before.
    expect((await pay({}, { address, code: "masternode", turnstileToken: "ok" })).status).not.toBe(200);
  });

  it("keeps the budgets on a larger legacy code, even for a masternode-sized ask", async () => {
    googleClaims = dashOrg("admin@dash.org", "g-admin");
    const admin = (await login("google")).cookie!;
    expect((await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "LEGACY", label: "Legacy", amount: 1005, maxRedemptions: 10,
    })).status).toBe(201);
    await runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (_i, state) => {
      state.storage.sql.exec(`UPDATE codes SET amount_sats = ? WHERE code = 'LEGACY'`, 2000 * 100_000_000);
    });
    const r = await pay({}, { address, code: "legacy", amount: 1005, turnstileToken: "ok" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Codes pay at most/);
  });
});

describe("admin", () => {
  async function adminCookie() {
    googleClaims = dashOrg("admin@dash.org", "g-admin");
    return (await login("google")).cookie!;
  }

  it("is only for allowlisted identities", async () => {
    googleClaims = dashOrg();
    const dev = (await login("google")).cookie!;
    expect((await call(dev, "GET", "/api/admin/codes")).status).toBe(401);
    expect((await call(dev, "GET", "/api/admin/keys")).status).toBe(401);

    const admin = await adminCookie();
    expect((await me(admin)).admin).toBe(true);
    expect((await call(admin, "GET", "/api/admin/codes")).status).toBe(200);

    // The GitHub admin is pinned by numeric id, not login.
    github = { id: 4242, login: "renamed", emails: [], member: true };
    const gh = (await login("github")).cookie!;
    expect((await me(gh)).admin).toBe(true);
  });

  it("lists and revokes anyone's keys, and mints mn keys", async () => {
    googleClaims = dashOrg();
    const dev = (await login("google")).cookie!;
    const own = (await call(dev, "POST", "/api/me/keys", { label: "ci" })).body.key;

    const admin = await adminCookie();
    const all = (await call(admin, "GET", "/api/admin/keys")).body.keys;
    expect(all.find((k: any) => k.id === own.id)).toMatchObject({ ownerEmail: "dev@dash.org" });
    expect((await call(admin, "DELETE", `/api/admin/keys/${own.id}`)).status).toBe(200);

    const mn = await call(admin, "POST", "/api/admin/keys", { label: "operator", tier: "mn" });
    expect(mn.status).toBe(201);
    expect(mn.body.key.tier).toBe("mn");

    // Every mint and revocation names who did it.
    const after = (await call(admin, "GET", "/api/admin/keys")).body.keys;
    expect(after.find((k: any) => k.id === own.id)).toMatchObject({ createdBy: "google:g-1", revokedBy: "google:admin@dash.org" });
    expect(after.find((k: any) => k.id === mn.body.key.id)).toMatchObject({ createdBy: "google:admin@dash.org", revokedBy: null });
  });

  it("creates, edits and disables codes; codes pay through the captcha path", async () => {
    const admin = await adminCookie();
    const event = await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "dashcon-24", label: "DashCon", amount: 0.15, maxRedemptions: 2,
    });
    expect(event.status).toBe(201);
    const code = event.body.codes[0];
    expect(code).toMatchObject({ code: "DASHCON-24", amountSats: 15_000_000, maxRedemptions: 2 });

    expect((await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "DASHCON24", label: "dup", amount: 0.1, maxRedemptions: 1,
    })).status).toBe(409);

    const redeem = (code: string, address: string, ip: string) =>
      SELF.fetch(`${ORIGIN}/api/core-faucet`, {
        method: "POST",
        headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
        body: JSON.stringify({ address, code, turnstileToken: "ok" }),
      });

    const second = await DashKeys.pkhToAddr(new Uint8Array(20).fill(9), { version: "testnet" });
    const third = await DashKeys.pkhToAddr(new Uint8Array(20).fill(10), { version: "testnet" });

    const first = await redeem("dashcon 24", RECIPIENT.testnet.address, "203.0.113.80");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ amount: 0.15, code: "DashCon" });

    // The same address again is refused, even from another network.
    const again = await redeem("DASHCON-24", RECIPIENT.testnet.address, "203.0.113.81");
    expect(again.status).toBe(400);
    expect(((await again.json()) as any).error).toBe("This code was already redeemed by this address");

    const detail = await call(admin, "GET", `/api/admin/codes/${code.id}`);
    expect(detail.body.redemptions).toHaveLength(1);

    // Disabled: refused, with the same answer as an unknown code.
    const disabled = await call(admin, "PATCH", `/api/admin/codes/${code.id}`, { disabled: true, amount: 0.1 });
    expect(disabled.body.code).toMatchObject({
      disabled: true,
      amountSats: 10_000_000,
      createdBy: "google:admin@dash.org",
      updatedBy: "google:admin@dash.org",
    });
    const off = await redeem("DASHCON-24", second, "203.0.113.80");
    expect(off.status).toBe(400);
    expect(((await off.json()) as any).error).toBe("Invalid, expired or fully redeemed code");

    // Re-enabled, a second attendee behind the *same* venue NAT can redeem.
    await call(admin, "PATCH", `/api/admin/codes/${code.id}`, { disabled: false });
    const nat = await redeem("DASHCON-24", second, "203.0.113.80");
    expect(nat.status).toBe(200);
    expect(((await nat.json()) as any).amount).toBe(0.1);

    // The cap of 2 is reached; raising it lets the next person in.
    expect((await redeem("DASHCON-24", third, "203.0.113.84")).status).toBe(400);
    await call(admin, "PATCH", `/api/admin/codes/${code.id}`, { maxRedemptions: 3 });
    expect((await redeem("DASHCON-24", third, "203.0.113.84")).status).toBe(200);
  });

  it("treats a code's amount as a ceiling, above the public maximum, within the daily budget", async () => {
    const admin = await adminCookie();
    await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "OPERATORS", label: "MN operators", amount: 0.44, maxRedemptions: 10,
    });
    const redeem = async (n: number, extra: Record<string, unknown>) => {
      const res = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
        method: "POST",
        headers: { "content-type": "application/json", "CF-Connecting-IP": `203.0.113.${90 + n}` },
        body: JSON.stringify({
          address: await DashKeys.pkhToAddr(new Uint8Array(20).fill(40 + n), { version: "testnet" }),
          code: "operators",
          ...extra,
        }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };

    const over = await redeem(3, { turnstileToken: "ok", amount: 0.45 });
    expect(over.status).toBe(400);
    expect(over.body.error).toMatch(/at most 0.44/);

    // Above PUBLIC_MAX_SATS (0.4), and less than the code allows.
    const some = await redeem(1, { turnstileToken: "ok", amount: 0.42 });
    expect(some.status).toBe(200);
    expect(some.body.amount).toBe(0.42);

    // Here the codes' slice is the whole 0.45 day: the code still has
    // redemptions left, but the day does not.
    const full = await redeem(2, { turnstileToken: "ok" });
    expect(full.status).toBe(429);
    expect(full.body.detailMessage).toBe("Code redemptions are used up for today");
    const status = (await (await SELF.fetch(`${ORIGIN}/api/status`)).json()) as Record<string, any>;
    expect(status.spentTodaySats).toBe(42_000_000);
  });

  it("caps all codes together at CODE_DAILY_BUDGET_SATS, and public payouts share the day", async () => {
    const admin = await adminCookie();
    await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "MEETUP-A", label: "A", amount: 0.2, maxRedemptions: 10,
    });
    await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "MEETUP-B", label: "B", amount: 0.2, maxRedemptions: 10,
    });
    await runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (instance) => {
      (instance as unknown as { config: { codeDailyBudgetSats: number } }).config.codeDailyBudgetSats = 30_000_000;
    });
    const redeem = async (code: string, n: number) => {
      const res = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
        method: "POST",
        headers: { "content-type": "application/json", "CF-Connecting-IP": `203.0.113.${120 + n}` },
        body: JSON.stringify({
          address: await DashKeys.pkhToAddr(new Uint8Array(20).fill(70 + n), { version: "testnet" }),
          code,
          turnstileToken: "ok",
        }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };

    // A code larger than the slice could never pay, so it cannot be made.
    const tooBig = await call(admin, "POST", "/api/admin/codes", {
      kind: "event", code: "MEETUP-C", label: "C", amount: 0.46, maxRedemptions: 1,
    });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error).toMatch(/to 0\.45, the most codes may pay in a day/);

    // A code made before the slice shrank is refused as too large, not as
    // used up for today, which would repeat every day.
    await runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (instance) => {
      (instance as unknown as { config: { codeDailyBudgetSats: number } }).config.codeDailyBudgetSats = 15_000_000;
    });
    const oversized = await redeem("MEETUP-A", 4);
    expect(oversized.status).toBe(400);
    expect(oversized.body.error).toMatch(/Codes pay at most 0\.15 DASH a day/);
    await runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (instance) => {
      (instance as unknown as { config: { codeDailyBudgetSats: number } }).config.codeDailyBudgetSats = 30_000_000;
    });

    expect((await redeem("MEETUP-A", 1)).status).toBe(200);
    // A different code, but the codes' shared 0.3 slice has only 0.1 left.
    const second = await redeem("MEETUP-B", 2);
    expect(second.status).toBe(429);
    expect(second.body.detailMessage).toBe("Code redemptions are used up for today");
    expect((await redeem("MEETUP-B", 3)).body.error).toBe("Faucet daily budget exhausted");
    try {
      // A smaller ask fits what is left of the slice.
      const small = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
        method: "POST",
        headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.140" },
        body: JSON.stringify({
          address: await DashKeys.pkhToAddr(new Uint8Array(20).fill(90), { version: "testnet" }),
          code: "MEETUP-B",
          amount: 0.1,
          turnstileToken: "ok",
        }),
      });
      expect(small.status).toBe(200);
    } finally {
      await runInDurableObject(env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID)), (instance) => {
        (instance as unknown as { config: { codeDailyBudgetSats: number } }).config.codeDailyBudgetSats = 45_000_000;
      });
    }
    // The 0.3 the codes took came out of the same 0.45 day: a public 0.2 ask
    // no longer fits.
    const pub = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.141" },
      body: JSON.stringify({
        address: await DashKeys.pkhToAddr(new Uint8Array(20).fill(91), { version: "testnet" }),
        amount: 0.2,
        turnstileToken: "ok",
      }),
    });
    expect(pub.status).toBe(429);

    // 0.1 public still fits (0.4 of 0.45). A 0.1 code then fits the codes'
    // slice (0.4 of 0.45) but not the day, which public payouts share.
    const fits = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.142" },
      body: JSON.stringify({
        address: await DashKeys.pkhToAddr(new Uint8Array(20).fill(92), { version: "testnet" }),
        amount: 0.1,
        turnstileToken: "ok",
      }),
    });
    expect(fits.status).toBe(200);
    const day = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.143" },
      body: JSON.stringify({
        address: await DashKeys.pkhToAddr(new Uint8Array(20).fill(93), { version: "testnet" }),
        code: "MEETUP-A",
        amount: 0.1,
        turnstileToken: "ok",
      }),
    });
    expect(day.status).toBe(429);
    expect(((await day.json()) as any).detailMessage).toBe("The faucet's daily budget is used up for today");
  });

  it("issues single-use vouchers in a batch", async () => {
    const admin = await adminCookie();
    const batch = await call(admin, "POST", "/api/admin/codes", { kind: "voucher", count: 3, label: "meetup", amount: 0.1 });
    expect(batch.status).toBe(201);
    expect(batch.body.codes).toHaveLength(3);
    for (const v of batch.body.codes) {
      expect(v.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
      expect(v.maxRedemptions).toBe(1);
    }
  });

  it("validates code input", async () => {
    const admin = await adminCookie();
    for (const body of [
      { kind: "event", code: "x", label: "l", amount: 1, maxRedemptions: 1 },
      { kind: "event", code: "GOOD", label: "l", amount: 0, maxRedemptions: 1 },
      { kind: "event", code: "GOOD", label: "l", amount: 99999, maxRedemptions: 1 },
      { kind: "event", code: "GOOD", label: "l", amount: 1, maxRedemptions: 0 },
      { kind: "event", code: "GOOD", label: "l", amount: 1, maxRedemptions: 1, expiresAt: 5 },
      { kind: "voucher", count: 201, label: "l", amount: 1 },
      { kind: "other", label: "l", amount: 1 },
    ]) {
      expect((await call(admin, "POST", "/api/admin/codes", body)).status).toBe(400);
    }
  });

  it("mints keys that expire after ADMIN_KEY_TTL_DAYS, by session or token", async () => {
    const admin = await adminCookie();
    const before = Date.now();
    const bySession = await call(admin, "POST", "/api/admin/keys", { label: "svc", tier: "trusted" });
    const byToken = await SELF.fetch(`${ORIGIN}/api/admin/keys`, {
      method: "POST",
      headers: { Authorization: "Bearer test-admin-token", "content-type": "application/json" },
      body: JSON.stringify({ label: "svc2", tier: "mn" }),
    });
    const after = Date.now();
    for (const key of [bySession.body.key, ((await byToken.json()) as any).key]) {
      expect(key.expiresAt).toBeGreaterThanOrEqual(before + 90 * DAY);
      expect(key.expiresAt).toBeLessThanOrEqual(after + 90 * DAY);
    }

    // The Treasury itself never stores an owner-less key past the cap.
    const stub = env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID));
    const treasury = stub as unknown as Pick<Treasury, "createApiKey">;
    const direct = [
      (await treasury.createApiKey({ label: "bare", tier: "trusted" })).key.expiresAt,
      (await treasury.createApiKey({ label: "far", tier: "trusted", expiresAt: Date.now() + 999 * DAY })).key.expiresAt,
    ];
    for (const expiresAt of direct) expect(expiresAt).toBeLessThanOrEqual(Date.now() + 90 * DAY);

    // Past its expiry the key stops paying.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`UPDATE api_keys SET expires_at = ? WHERE id = ?`, Date.now() - 1, bySession.body.key.id);
    });
    const pay = await SELF.fetch(`${ORIGIN}/api/core-faucet`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bySession.body.token}`, "content-type": "application/json" },
      body: JSON.stringify({ address: RECIPIENT.testnet.address }),
    });
    expect(pay.status).toBe(401);
  });

  it("lapses ADMIN_SESSION_TTL_HOURS after sign-in, and never for an old cookie", async () => {
    const now = Date.now();
    const freshCookie = sessionCookie({ iat: now - HOUR });
    expect((await me(freshCookie)).admin).toBe(true);
    expect((await call(freshCookie, "GET", "/api/admin/codes")).status).toBe(200);

    const stale = sessionCookie({ iat: now - 9 * HOUR, exp: now + 3 * HOUR });
    const staleMe = await me(stale);
    expect(staleMe).toMatchObject({ authenticated: true, admin: false, adminExpiresAt: now - HOUR });
    expect((await call(stale, "GET", "/api/admin/codes")).status).toBe(401);
    expect((await call(stale, "POST", "/api/admin/keys", { label: "x", tier: "mn" })).status).toBe(401);
    // Still signed in: their own keys keep working.
    expect((await call(stale, "GET", "/api/me/keys")).status).toBe(200);

    // Sealed before sign-in times existed: no admin rights at all.
    const legacy = sessionCookie({});
    expect(await me(legacy)).toMatchObject({ admin: false, adminExpiresAt: 0 });
    expect((await call(legacy, "GET", "/api/admin/keys")).status).toBe(401);

    // Not an admin identity: nothing to expire.
    const dev = sessionCookie({ id: "google:g-1", email: "dev@dash.org", iat: now });
    expect(await me(dev)).toMatchObject({ admin: false, adminExpiresAt: null });
  });

  it("caps live admin keys at the admin lifetime on migration", async () => {
    const stub = env.TREASURY.get(env.TREASURY.idFromName(TREASURY_ID));
    const now = Date.now();
    const rows = await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const insert = (tag: string, owner: string | null, expires: number | null, revoked: number | null) =>
        sql.exec(
          `INSERT INTO api_keys (hash, id, label, tier, per_day, created_at, owner, expires_at, revoked_at)
           VALUES (?, ?, ?, 'trusted', NULL, 0, ?, ?, ?)`,
          tag.repeat(64), tag.repeat(12), tag, owner, expires, revoked,
        );
      insert("a", null, null, null);
      insert("b", null, now + 365 * DAY, null);
      insert("c", null, now + DAY, null);
      insert("d", null, null, 5);
      insert("e", "google:1", null, null);
      migrateAccounts(sql, { selfServeKeysExpire: false, adminKeyTtlMs: 30 * DAY, now });
      const first = sql
        .exec<{ label: string; expires_at: number | null }>(`SELECT label, expires_at FROM api_keys ORDER BY label`)
        .toArray();
      // A start a day later must not push anything out.
      migrateAccounts(sql, { selfServeKeysExpire: false, adminKeyTtlMs: 30 * DAY, now: now + DAY });
      const second = sql
        .exec<{ label: string; expires_at: number | null }>(`SELECT label, expires_at FROM api_keys ORDER BY label`)
        .toArray();
      return { first, second };
    });
    const by = Object.fromEntries(rows.first.map((r) => [r.label, r.expires_at]));
    // No expiry and too-late expiry both land at now + 30 days.
    expect(by.a).toBe(now + 30 * DAY);
    expect(by.b).toBe(now + 30 * DAY);
    expect(by.c).toBe(now + DAY);
    // Revoked admin keys and self-serve keys are not admin-key business.
    expect(by.d).toBeNull();
    expect(by.e).toBeNull();
    expect(rows.second).toEqual(rows.first);
  });

  it("still accepts the operator's bearer token", async () => {
    const res = await SELF.fetch(`${ORIGIN}/api/admin/codes`, { headers: { Authorization: "Bearer test-admin-token" } });
    expect(res.status).toBe(200);
    const wrong = await SELF.fetch(`${ORIGIN}/api/admin/codes`, { headers: { Authorization: "Bearer nope" } });
    expect(wrong.status).toBe(401);
  });
});

describe("portal pages", () => {
  it.each(["/keys", "/admin"])("%s is served with a strict CSP and no caching", async (path) => {
    const res = await SELF.fetch(`${ORIGIN}${path}`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
    expect(res.headers.get("Content-Security-Policy")).toContain("font-src 'self'");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.text()).toContain("<title>");
  });
});
