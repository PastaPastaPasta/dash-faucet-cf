import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

// dashtx's ESM entry (dashtx.mjs) reads a bare `window`, which is a
// ReferenceError anywhere that is not a browser — Node and workerd included.
// Its CommonJS build guards with `globalThis.window || {}`, so point at that
// instead. Mirrored by `alias` in wrangler.jsonc.
const alias = { dashtx: "./node_modules/dashtx/dashtx.js" };

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias: { ...alias, "cloudflare:sockets": "./test/stubs/sockets.ts" } },
        test: {
          name: "unit",
          // Pure logic — nothing here imports `cloudflare:workers`.
          include: ["test/*.test.ts"],
          environment: "node",
        },
      },
      {
        resolve: { alias },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc", environment: "testnet" },
            miniflare: {
              bindings: {
                // Deterministic test key; holds nothing.
                FAUCET_WIF: "cMahea7zqjxrtgAbB7LSGbcQUr1uX1ojuat9jZodMN87f2krBRv7",
                PAYOUT_SATS: "10000000",
                // A tight 2/3/4 ladder so a single test can walk soft ->
                // turnstile -> hard and still hit the hard ceiling before the
                // 4-payout daily budget below takes over.
                RATE_LIMIT_PER_HOUR: "2",
                RATE_LIMIT_TURNSTILE_PER_HOUR: "3",
                RATE_LIMIT_HARD_PER_HOUR: "4",
                DAILY_BUDGET_SATS: "45000000",
                // Two default payouts a day per signed-in person or key.
                AUTH_DAILY_SATS: "20000000",
                // ...and 0.3 of the 0.45 day for all of them together.
                AUTH_TOTAL_DAILY_SATS: "30000000",
                // Scaled to the 0.1 payout: any captcha up to 0.2, Turnstile
                // up to 0.4, a code or sign-in above; 0.6 per IP per day, 0.4 a day for
                // asks above 0.2.
                TURNSTILE_ABOVE_SATS: "20000000",
                PUBLIC_MAX_SATS: "40000000",
                IP_DAILY_SATS: "60000000",
                LARGE_DAILY_BUDGET_SATS: "40000000",
                MIN_BALANCE_SATS: "0",
                // Tests that want the reserve warning set it on their own.
                RESERVE_WARN_SATS: "0",
                POOL_MIN: "2",
                POOL_TARGET: "4",
                POOL_UTXO_SATS: "20000000",
                TURNSTILE_SITE_KEY: "test-site-key",
                TURNSTILE_SECRET: "",
                CAP_C: "4",
                CAP_S: "32",
                CAP_D: "2",
                // Cheap challenges (4 x ~256 and 4 x ~4096 tries) so the tests
                // can actually brute-force one; production serves 100 x 16^4
                // and 50 x 16^6. What matters here is only that hard costs
                // strictly more work than soft, since that ordering is what
                // tier derivation reads. Never solve the real hard shape in a
                // test — 839M hashes is a quarter-hour of CPU.
                CAP_HARD_C: "4",
                CAP_HARD_S: "32",
                CAP_HARD_D: "3",
                CAP_SECRET: "test-cap-secret",
                INVITATIONS_ENABLED: "1",
                INVITATION_NETWORK: "mainnet",
                INVITATION_FAUCET_WIF: "XBHddvWWiMu3nZhhpTXBQWJMmdz5JNKJD85b9fgKAckCoSri4D8g",
                INVITATION_SECRET: "test-invitation-secret",
                // Small, but enough that one batch request can drain it.
                INVITATION_INVENTORY_TARGET: "3",
                INVITATION_MAX_PER_REQUEST: "3",
                INVITATION_PLATFORM_EXPLORER_URL: "https://platform.test",
                DRY_RUN: "0",
                // sha256("test-admin-token")
                ADMIN_TOKEN_SHA256: "17d6bfe05d1b1fb7bc499f8e3f639c7b3eda4c40f321eef8887a0c04c89a99c5",
                KEY_RESERVE_SATS: "100000000",
                KEY_MAX_PER_REQUEST_SATS: "200000000000",
                // Low enough that a test can build a payout that needs more.
                MAX_PAYOUT_INPUTS: "5",
                COLLATERAL_COINS: "1",
                // FakeChain stubs fetch; real deployments use sockets.
                EVONODE_TRANSPORT: "fetch",
                AUTH_ORIGIN: "https://faucet.test",
                AUTH_EMAIL_DOMAIN: "dash.org",
                AUTH_GITHUB_ORG: "dashpay",
                AUTH_ADMINS: "google:admin@dash.org,github:4242",
                SESSION_SECRET: "test-session-secret-0123456789abcdef",
                GOOGLE_CLIENT_ID: "test-google-client.apps.googleusercontent.com",
                GOOGLE_CLIENT_SECRET: "test-google-secret",
                GITHUB_CLIENT_ID: "test-github-client",
                GITHUB_CLIENT_SECRET: "test-github-secret",
                MAX_KEYS_PER_USER: "2",
              },
            },
          }),
        ],
        test: {
          name: "worker",
          include: ["test/worker/*.test.ts"],
          setupFiles: ["./test/worker/setup.ts"],
        },
      },
    ],
  },
});
