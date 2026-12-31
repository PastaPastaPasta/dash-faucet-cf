import { DurableObject } from "cloudflare:workers";
import DashTx from "dashtx";
import { AllProvidersFailedError, ChainClient, ProviderStatus, Utxo, UtxoSnapshot } from "./chain";
import type { EvonodeStore } from "./chain/evonodes";
import {
  COIN,
  Env,
  FaucetConfig,
  ProofTier,
  resolveConfig,
  resolveInvitationTreasuryConfig,
  toDash,
} from "./config";
import {
  type CodeInfo,
  type CodePatch,
  type CodeRow,
  type Identity,
  type NewCodes,
  type Redemption,
  checkCode,
  createCodes,
  getCode,
  listCodes,
  listRedemptions,
  migrateAccounts,
  codeSatsSince,
  recordRedemption,
  updateCode,
  upsertUser,
} from "./accounts";
import {
  DEFAULT_PER_DAY,
  KeyTier,
  MN_COLLATERAL_SATS,
  isMasternodeLevel,
  generateApiKey,
  hashApiKey,
  keyId,
} from "./apikeys";
import { describeError } from "./errors";
import {
  decryptWif,
  encryptWif,
  generateVoucherKey,
  invitationUri,
  prospectiveIdentityId,
} from "./invitation";
import { FaucetKey, loadFaucetKey } from "./keys";
import { platformIdentityExists } from "./platform";
import {
  BuiltTx,
  InsufficientFundsError,
  SelfPayError,
  TooFragmentedError,
  UnconfirmedFundsError,
  buildConsolidation,
  buildPayout,
  buildSplit,
  buildInvitationAssetLock,
  invitationMintCostSats,
  selectMergeInputs,
} from "./tx";

/**
 * Name of the one global Treasury instance that owns all spending for a
 * deployment. Lives here rather than in the Worker entry module because workerd
 * rejects any named export from the entry that is not a handler or a class.
 */
export const TREASURY_ID = "faucet-v1";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** The trailing window `/api/status` measures the spend rate over. */
const OUTFLOW_WINDOW_MS = 7 * DAY_MS;

/**
 * Grace period before a `spent` row whose outpoint has disappeared from the
 * explorers is dropped. Absence means the spend is now reflected on-chain, so
 * the row has done its job.
 */
const SPENT_SETTLED_MS = 30 * 60_000;
/**
 * How long a `spent` row survives while its outpoint is *still* listed as
 * unspent by the explorers. That combination means our transaction never made
 * it, so the coin is eventually released back into circulation.
 */
const SPENT_STALE_MS = 24 * HOUR_MS;
/**
 * How long an unconfirmed output of ours stays authoritative over explorers.
 *
 * A `pending` row only has to bridge broadcast to confirmation — one block, or
 * a handful under congestion — so an hour is already generous. The two failure
 * directions are not symmetric: dropping a live row costs a temporary
 * under-count, because a coin that really exists comes back the moment the
 * explorers list it, while keeping a dead one inflates the balance and offers a
 * phantom outpoint to coin selection, which then builds a transaction spending
 * an input that no longer exists. Prefer to drop early.
 */
const PENDING_TTL_MS = HOUR_MS;
/** How old a UTXO set may be and still stand in for the providers' answer. */
const UTXO_CACHE_MAX_AGE_MS = 15 * 60_000;
/**
 * Core spends a coinbase output only once the spending block is 100 past it.
 * One block more than that, so a relay a block behind our tip agrees too.
 */
const COINBASE_MATURITY = 101;
/**
 * Uncached coinbase lookups per view. Workers hold six connections at once;
 * past that, queued lookups would spend their deadline waiting for a slot.
 */
const MAX_COINBASE_LOOKUPS = 6;
/**
 * A coin that can pay one masternode collateral by itself: 1000 DASH plus a
 * whole DASH of headroom for the fee, so the payout is a single input.
 */
const COLLATERAL_COIN_SATS = MN_COLLATERAL_SATS + COIN;
/**
 * How soon maintenance follows a spend that may have left the wallet short of
 * a collateral coin. Long enough for the payout's response to go out first.
 */
const FOLLOW_UP_MS = 2_000;
/**
 * How often maintenance looks again while the coins a merge needs are still
 * confirming. Dash blocks come about every 2.5 minutes.
 */
const CONFIRMATION_POLL_MS = 60_000;
/**
 * How long maintenance keeps merging toward an amount a payout could not
 * cover within `maxPayoutInputs` coins. Long enough for the caller to retry.
 */
const MERGE_DEMAND_TTL_MS = HOUR_MS;
/**
 * Confirmed loose coins — neither a kept pool coin nor a kept collateral coin —
 * tolerated before maintenance merges them. Keeps the wallet to the pool, the
 * collateral coin and a handful more, so no payout needs many inputs.
 */
const LOOSE_COINS_MAX = 5;

export interface PayoutRequest {
  address: string;
  pubKeyHash: string;
  ip: string;
  /**
   * Strength of the proof the caller already verified. Only the ceiling the
   * hourly hit count is measured against depends on it; the count itself is
   * per-IP and tier-blind, so escalating raises the same allowance rather than
   * opening a second one. Defaults to the weakest tier, which is also what an
   * unauthenticated deployment (no captcha configured at all) gets.
   */
  tier?: ProofTier;
  /**
   * SHA-256 of a presented API key. When set, the key replaces the captcha
   * tier entirely: it is authenticated here, in the same transaction as the
   * payout, and its own limits apply instead of the public ones.
   */
  apiKeyHash?: string;
  /**
   * Amount the caller asked for; the standard payout when absent. A code's
   * amount is the most it pays, and a captcha alone buys at most
   * `amounts.publicMaxSats`.
   */
  requestedSats?: number;
  /**
   * Normalized redemption code (see `codeKey`). Like a key, it replaces the
   * public per-IP, per-address and daily-budget limits with its own; unlike a
   * key, the caller has still passed a captcha.
   */
  codeKey?: string;
  /**
   * A signed-in person (session cookie plus CSRF token, checked by the
   * Worker). Like a key: no captcha and none of the public limits.
   */
  user?: {
    id: string;
    email: string;
    /**
     * A verified sign-in in `UNCAPPED_EMAIL_DOMAIN`, decided by the Worker
     * from the sealed session, never from the request.
     */
    uncapped?: boolean;
  };
}

export interface ApiKeyInfo {
  id: string;
  label: string;
  tier: KeyTier;
  /** `google:<sub>` / `github:<id>` for self-serve keys; null for admin-minted ones, which always expire. */
  owner: string | null;
  ownerEmail: string | null;
  expiresAt: number | null;
  /** Who minted it: the owner, an admin identity, or "admin-token". */
  createdBy: string | null;
  revokedBy: string | null;
  /** Payouts allowed per rolling 24 h; null means unlimited. */
  perDay: number | null;
  /** An admin's daily limit for this key alone, in sats; null means the default. */
  dailyLimitSats: number | null;
  createdAt: number;
  revokedAt: number | null;
  lastUsedAt: number | null;
  payouts: number;
  paidSats: number;
}

interface MintKeyInput {
  label: string;
  tier: KeyTier;
  perDay?: number | null;
  owner?: Identity;
  expiresAt?: number | null;
  /** Admin identity minting it; self-serve keys are created by their owner. */
  createdBy?: string;
}

interface ApiKeyRow {
  [key: string]: string | number | null;
  hash: string;
  id: string;
  label: string;
  tier: string;
  per_day: number | null;
  created_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
  payouts: number;
  paid_sats: number;
  owner: string | null;
  expires_at: number | null;
  created_by: string | null;
  revoked_by: string | null;
  day_sats: number | null;
  /** The first key of its rotation chain; null on that first key. */
  pool_id: string | null;
  /** Only present when the query joins `users`. */
  owner_email: string | null;
}

/**
 * Whose daily allowance a payout draws on: a key alone (`keyId`, the first
 * key of its rotations) when it is admin-minted or has its own limit, else
 * its owner's shared one.
 */
interface IdentityPool {
  owner: string | null;
  keyId: string | null;
  limitSats: number | null;
}

/** How `key_payouts.pool` names an allowance. */
function poolName(pool: IdentityPool): string {
  return pool.keyId !== null ? `key:${pool.keyId}` : `user:${pool.owner ?? ""}`;
}

function keyPool(row: ApiKeyRow): IdentityPool {
  const alone = row.owner === null || row.day_sats !== null;
  return { owner: row.owner, keyId: alone ? (row.pool_id ?? row.id) : null, limitSats: row.day_sats ?? null };
}

function apiKeyInfo(row: ApiKeyRow): ApiKeyInfo {
  return {
    id: row.id,
    label: row.label,
    tier: row.tier as KeyTier,
    owner: row.owner,
    ownerEmail: row.owner_email ?? null,
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    revokedBy: row.revoked_by,
    perDay: row.per_day,
    dailyLimitSats: row.day_sats ?? null,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    payouts: row.payouts,
    paidSats: row.paid_sats,
  };
}

export type IssueOwnKeyResult =
  | { ok: true; token: string; key: ApiKeyInfo }
  | { ok: false; reason: "limit" | "not_found" };

export type PayoutResult =
  | {
      ok: true;
      txid: string;
      satoshis: number;
      replay: boolean;
      dryRun: boolean;
      accepted: string[];
      keyId?: string;
      /** Label of the code that paid, when one did. */
      codeLabel?: string;
    }
  | { ok: false; code: "rate_limited"; retryAfter: number }
  | { ok: false; code: "budget_exhausted"; retryAfter: number; detail?: string }
  /** This IP's captcha-path tDASH for the last 24 h is spent. */
  | { ok: false; code: "ip_allowance"; detail: string; retryAfter: number }
  /** The amount needs Turnstile and the caller presented proof of work. */
  | { ok: false; code: "turnstile_required" }
  | { ok: false; code: "unauthorized" }
  | { ok: false; code: "code_invalid" }
  | { ok: false; code: "code_used" }
  | { ok: false; code: "bad_request"; detail: string }
  /** `retryAfter` only when a merge or the next block will fix it. */
  | { ok: false; code: "fragmented"; detail: string; retryAfter?: number }
  | { ok: false; code: "insufficient_funds"; detail: string }
  | { ok: false; code: "self_pay"; detail: string }
  | { ok: false; code: "chain_unavailable"; detail: string }
  | { ok: false; code: "error"; detail: string };

export interface Snapshot {
  address: string;
  balanceSats: number;
  availableUtxos: number;
  poolUtxos: number;
  /** Coins that can fund an `mn` key payout on their own. */
  collateralUtxos: number;
  blockHeight: number;
  source: string;
  providers: ProviderStatus[];
  /** When the UTXO set was fetched, if no provider could give one now. */
  utxosCachedAt: number | null;
  spentToday: number;
  /** Everything that left the faucet (payouts and fees) in the trailing window. */
  outflow: { sats: number; windowMs: number };
  invitations: {
    available: number;
    preparing: number;
    issued: number;
  };
}

export interface MaintenanceResult {
  /** `waiting`: a merge needs coins that are still confirming. */
  action: "none" | "split" | "consolidate" | "waiting" | "blocked";
  detail: string;
  txid?: string;
}

export interface InvitationIssueRequest {
  ipHash: string;
  deviceHash: string;
  /** Vouchers wanted; clamped to `invitations.maxPerRequest`. Default 1. */
  count?: number;
}

export interface IssuedInvitation {
  uri: string;
  txid: string;
  expiresAt: number;
}

export type InvitationIssueResult =
  | {
      ok: true;
      /** At least one entry; fewer than requested when inventory ran short. */
      invitations: IssuedInvitation[];
      replay: boolean;
    }
  | { ok: false; code: "rate_limited"; retryAfter: number }
  | { ok: false; code: "unavailable" }
  | { ok: false; code: "unfunded" }
  | { ok: false; code: "platform_unavailable" }
  | { ok: false; code: "error"; detail: string };

/**
 * Nothing to hand out, nothing on its way, and nothing to mint with: no voucher
 * is ready or awaiting its ChainLock, and the spendable balance cannot lock
 * one more.
 */
export function invitationsUnfunded(
  counts: { available: number; preparing: number },
  balanceSats: number,
  amountSats: number,
): boolean {
  return (
    counts.available + counts.preparing === 0 &&
    balanceSats < invitationMintCostSats(amountSats)
  );
}

export interface InvitationMaintenanceResult {
  action: "disabled" | "none" | "updated" | "minted" | "blocked";
  detail: string;
}

type MergePlan =
  | { action: "none" | "waiting"; detail: string }
  | { action: "merge"; inputs: Utxo[]; reaches: boolean };

type BroadcastSettlement =
  | { ok: true; accepted: string[] }
  | { ok: false; result: PayoutResult; uncertain: boolean };

interface InvitationRow {
  [key: string]: string | number | null;
  id: string;
  txid: string;
  built_json: string;
  cipher_hex: string;
  iv_hex: string;
  prospective_identity_id: string;
  amount_sats: number | null;
  state: string;
  chain_locked_height: number | null;
  device_hash: string | null;
  issued_at: number | null;
  created_at: number;
}

const UNCAPPED_LOGIN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function utcMidnight(now: number): number {
  const today = new Date(now);
  return Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function outpointKey(txid: string, vout: number): string {
  return `${txid}:${vout}`;
}

/** The credit output of an invitation asset lock: everything not fee or change. */
function voucherAmount(built: BuiltTx): number {
  const change = built.ownOutputs.reduce((sum, out) => sum + out.satoshis, 0);
  return built.totalIn - built.fee - change;
}

/**
 * Single global actor that owns the faucet's spending.
 *
 * Durable Objects are single-threaded, but `await` still yields, so every
 * mutating path runs through `serialize()`. That is what actually prevents two
 * concurrent requests from selecting the same coin and building conflicting
 * transactions — the thing a stateless worker cannot do.
 */
export class Treasury extends DurableObject<Env> {
  private config: FaucetConfig;
  private chain: ChainClient;
  private keyPromise: Promise<FaucetKey> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** What `utxo_cache` holds per address, so an unchanged set is not rewritten. */
  private readonly cachedUtxos = new Map<string, string>();

  constructor(
    ctx: DurableObjectState,
    env: Env,
    config: FaucetConfig = resolveConfig(env),
  ) {
    super(ctx, env);
    this.config = config;
    this.migrate();
    this.chain = new ChainClient(this.config.providers, this.evonodeStore());
  }

  private evonodeStore(): EvonodeStore {
    const sql = this.ctx.storage.sql;
    const network = this.config.network;
    return {
      load: () => {
        const row = sql
          .exec<{ origins: string; source: string; fetched_at: number }>(
            `SELECT origins, source, fetched_at FROM evonode_list WHERE network = ?`,
            network,
          )
          .toArray()[0];
        if (!row) return null;
        return {
          origins: JSON.parse(row.origins) as string[],
          source: row.source,
          fetchedAt: row.fetched_at,
        };
      },
      save: ({ origins, source, fetchedAt }) => {
        sql.exec(
          `INSERT OR REPLACE INTO evonode_list (network, origins, source, fetched_at) VALUES (?, ?, ?, ?)`,
          network,
          JSON.stringify(origins),
          source,
          fetchedAt,
        );
      },
    };
  }

  private migrate(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS claims (
        recipient  TEXT    NOT NULL,
        day        TEXT    NOT NULL,
        txid       TEXT    NOT NULL,
        satoshis   INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (recipient, day)
      );
      CREATE TABLE IF NOT EXISTS ip_hits (
        ip         TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ip_hits_lookup ON ip_hits (ip, created_at);
      CREATE TABLE IF NOT EXISTS spent (
        txid       TEXT    NOT NULL,
        vout       INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (txid, vout)
      );
      CREATE TABLE IF NOT EXISTS pending (
        txid       TEXT    NOT NULL,
        vout       INTEGER NOT NULL,
        satoshis   INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (txid, vout)
      );
      CREATE TABLE IF NOT EXISTS outflow_log (
        created_at INTEGER NOT NULL,
        satoshis   INTEGER NOT NULL
      );
      -- When outflow_log began; never pruned, so the window stays honest.
      CREATE TABLE IF NOT EXISTS outflow_start (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        started_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS budget (
        day      TEXT    PRIMARY KEY,
        satoshis INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS coinbase_checks (
        txid        TEXT    PRIMARY KEY,
        is_coinbase INTEGER NOT NULL,
        checked_at  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS used_cap (
        token      TEXT    PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invitation_inventory (
        id                      TEXT    PRIMARY KEY,
        txid                    TEXT    NOT NULL UNIQUE,
        built_json              TEXT    NOT NULL,
        cipher_hex              TEXT    NOT NULL,
        iv_hex                  TEXT    NOT NULL,
        prospective_identity_id TEXT    NOT NULL,
        state                   TEXT    NOT NULL,
        chain_locked_height     INTEGER,
        device_hash             TEXT,
        issued_at               INTEGER,
        created_at              INTEGER NOT NULL,
        updated_at              INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS invitation_inventory_state
        ON invitation_inventory (state, created_at);
      CREATE TABLE IF NOT EXISTS invitation_hits (
        kind       TEXT    NOT NULL,
        value_hash TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS invitation_hits_lookup
        ON invitation_hits (kind, value_hash, created_at);
      CREATE TABLE IF NOT EXISTS api_keys (
        hash         TEXT    PRIMARY KEY,
        id           TEXT    NOT NULL UNIQUE,
        label        TEXT    NOT NULL,
        tier         TEXT    NOT NULL,
        per_day      INTEGER,
        created_at   INTEGER NOT NULL,
        revoked_at   INTEGER,
        last_used_at INTEGER,
        payouts      INTEGER NOT NULL DEFAULT 0,
        paid_sats    INTEGER NOT NULL DEFAULT 0
      );
      -- Audit log as well as the per-day counter, so it is never pruned.
      CREATE TABLE IF NOT EXISTS key_payouts (
        key_id     TEXT    NOT NULL,
        txid       TEXT    NOT NULL,
        address    TEXT    NOT NULL,
        satoshis   INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS key_payouts_lookup ON key_payouts (key_id, created_at);
      -- Audit log of payouts to signed-in people; never pruned.
      CREATE TABLE IF NOT EXISTS user_payouts (
        user_id    TEXT    NOT NULL,
        email      TEXT    NOT NULL,
        txid       TEXT    NOT NULL,
        address    TEXT    NOT NULL,
        satoshis   INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS user_payouts_lookup ON user_payouts (user_id, created_at);
      CREATE INDEX IF NOT EXISTS user_payouts_created ON user_payouts (created_at);
      CREATE INDEX IF NOT EXISTS key_payouts_created ON key_payouts (created_at);
      -- Coin sizes payouts asked for and that only a merge can provide.
      CREATE TABLE IF NOT EXISTS merge_demand (
        satoshis   INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      -- The last UTXO set a provider gave, per address: what payouts and
      -- status read for a few minutes when every UTXO source is down.
      CREATE TABLE IF NOT EXISTS utxo_cache (
        address    TEXT    PRIMARY KEY,
        utxos      TEXT    NOT NULL,
        source     TEXT    NOT NULL,
        tip_height INTEGER NOT NULL,
        fetched_at INTEGER NOT NULL
      );
      -- The last evonode list discovery found, so a cold start does not fall
      -- back on the list compiled into the Worker.
      CREATE TABLE IF NOT EXISTS evonode_list (
        network    TEXT    PRIMARY KEY,
        origins    TEXT    NOT NULL,
        source     TEXT    NOT NULL,
        fetched_at INTEGER NOT NULL
      );
    `);

    const columns = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>(`PRAGMA table_info(invitation_inventory)`)
        .toArray()
        .map((row) => row.name),
    );
    if (!columns.has("amount_sats")) {
      this.ctx.storage.sql.exec(
        `ALTER TABLE invitation_inventory ADD COLUMN amount_sats INTEGER`,
      );
    }
    const hitColumns = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>(`PRAGMA table_info(ip_hits)`)
        .toArray()
        .map((row) => row.name),
    );
    if (!hitColumns.has("satoshis")) {
      this.ctx.storage.sql.exec(`ALTER TABLE ip_hits ADD COLUMN satoshis INTEGER NOT NULL DEFAULT 0`);
    }
    this.backfillInvitationAmounts();
    migrateAccounts(this.ctx.storage.sql, {
      selfServeKeysExpire: this.config.auth.keyTtlMs > 0,
      adminKeyTtlMs: this.config.auth.adminKeyTtlMs,
    });
    // Which daily allowance a key payout drew on, fixed when it is made, so
    // changing a key's limit later never moves what it already took.
    const payoutColumns = new Set(
      this.ctx.storage.sql
        .exec<{ name: string }>(`PRAGMA table_info(key_payouts)`)
        .toArray()
        .map((row) => row.name),
    );
    if (!payoutColumns.has("pool")) {
      this.ctx.storage.sql.exec(`ALTER TABLE key_payouts ADD COLUMN pool TEXT`);
      this.ctx.storage.sql.exec(
        `UPDATE key_payouts SET pool = (
           SELECT CASE WHEN k.owner IS NULL OR k.day_sats IS NOT NULL
                       THEN 'key:' || COALESCE(k.pool_id, k.id)
                       ELSE 'user:' || k.owner END
             FROM api_keys k WHERE k.id = key_payouts.key_id)`,
      );
    }
    this.ctx.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS key_payouts_pool ON key_payouts (pool, created_at)`,
    );
    // Payouts kept out of every daily budget (see `payoutLocked`).
    for (const table of ["key_payouts", "user_payouts", "code_redemptions"]) {
      const columns = this.ctx.storage.sql
        .exec<{ name: string }>(`PRAGMA table_info(${table})`)
        .toArray()
        .map((row) => row.name);
      if (!columns.includes("uncapped")) {
        this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN uncapped INTEGER NOT NULL DEFAULT 0`);
      }
    }
  }

  /**
   * Vouchers minted before the amount was configurable carry no `amount_sats`.
   * Recover it from the signed transaction, so issuance can tell a 0.003 DASH
   * voucher — which no released wallet will redeem — from a 0.03 one.
   */
  private backfillInvitationAmounts(): void {
    const sql = this.ctx.storage.sql;
    for (const row of sql
      .exec<{ id: string; built_json: string }>(
        `SELECT id, built_json FROM invitation_inventory WHERE amount_sats IS NULL`,
      )
      .toArray()) {
      sql.exec(
        `UPDATE invitation_inventory SET amount_sats = ? WHERE id = ?`,
        voucherAmount(JSON.parse(row.built_json) as BuiltTx),
        row.id,
      );
    }
  }

  private key(): Promise<FaucetKey> {
    if (!this.keyPromise) {
      this.keyPromise = loadFaucetKey(this.config.wif, this.config.network);
    }
    return this.keyPromise;
  }

  /** Run `fn` with exclusive access to the spending path. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Time-based cleanup. Synchronous, and only called inside `serialize()`. */
  private prune(now: number): void {
    const sql = this.ctx.storage.sql;
    // A day, not an hour: the per-IP amount allowance looks back 24 h.
    sql.exec(`DELETE FROM ip_hits WHERE created_at < ?`, now - DAY_MS);
    sql.exec(`DELETE FROM claims WHERE created_at < ?`, now - 7 * DAY_MS);
    sql.exec(`DELETE FROM budget WHERE day < ?`, utcDay(now - 7 * DAY_MS));
    sql.exec(`DELETE FROM outflow_log WHERE created_at < ?`, now - OUTFLOW_WINDOW_MS);
    // A capToken past its own expiry can never be accepted again, so the row
    // proving it was spent has nothing left to protect.
    sql.exec(`DELETE FROM used_cap WHERE expires_at < ?`, now);
    // 100 blocks is ~4 h, so a day-old verdict is about a long-mature coin.
    sql.exec(`DELETE FROM coinbase_checks WHERE checked_at < ?`, now - DAY_MS);
    sql.exec(`DELETE FROM merge_demand WHERE created_at < ?`, now - MERGE_DEMAND_TTL_MS);
    sql.exec(
      `DELETE FROM invitation_hits WHERE created_at < ?`,
      now - this.config.invitations.rateWindowMs,
    );

    // A pending output this old either confirmed long ago (in which case the
    // explorers now carry it and the row is redundant) or never landed. Log the
    // latter: it is the only way a coin quietly leaves our view.
    const stale = sql
      .exec<{ txid: string; vout: number; satoshis: number }>(
        `SELECT txid, vout, satoshis FROM pending WHERE created_at < ?`,
        now - PENDING_TTL_MS,
      )
      .toArray();
    if (stale.length > 0) {
      console.warn(
        `treasury: dropping ${stale.length} pending output(s) past TTL: ` +
          stale.map((r) => `${outpointKey(r.txid, r.vout)}=${r.satoshis}`).join(", "),
      );
      sql.exec(`DELETE FROM pending WHERE created_at < ?`, now - PENDING_TTL_MS);
    }
  }

  /**
   * Reconcile the local in-flight ledger against what the explorers can see.
   *
   * A `spent` row is only needed while the explorers still believe its outpoint
   * is unspent. Once it disappears from their view the spend has landed and the
   * row can go; if it is *still* there long afterwards, our transaction never
   * made it and the coin should be released rather than locked forever.
   */
  private reconcile(confirmed: Set<string>, now: number): void {
    const sql = this.ctx.storage.sql;
    for (const row of sql
      .exec<{ txid: string; vout: number; created_at: number }>(
        `SELECT txid, vout, created_at FROM spent`,
      )
      .toArray()) {
      const key = outpointKey(row.txid, row.vout);
      const age = now - row.created_at;
      const stillUnspent = confirmed.has(key);
      if (!stillUnspent && age > SPENT_SETTLED_MS) {
        sql.exec(`DELETE FROM spent WHERE txid = ? AND vout = ?`, row.txid, row.vout);
        // The same outpoint may also sit in `pending` — our own change, spent
        // again before the explorers ever listed it as unspent. Such a row is
        // never cleared by the `confirmed` check below, because the outpoint
        // goes straight from unknown to consumed without appearing in their
        // UTXO set. Dropping it here, with the `spent` row that was masking it,
        // is what stops it outliving its guard and reappearing as a phantom
        // coin for the rest of PENDING_TTL_MS.
        sql.exec(`DELETE FROM pending WHERE txid = ? AND vout = ?`, row.txid, row.vout);
      } else if (stillUnspent && age > SPENT_STALE_MS) {
        console.warn(`treasury: releasing never-spent outpoint ${key}`);
        sql.exec(`DELETE FROM spent WHERE txid = ? AND vout = ?`, row.txid, row.vout);
      }
    }
    // A pending output the explorers now report is redundant.
    for (const row of sql
      .exec<{ txid: string; vout: number }>(`SELECT txid, vout FROM pending`)
      .toArray()) {
      if (confirmed.has(outpointKey(row.txid, row.vout))) {
        sql.exec(`DELETE FROM pending WHERE txid = ? AND vout = ?`, row.txid, row.vout);
      }
    }
  }

  /**
   * Confirmed coins from the explorers, plus our own in-flight outputs, minus
   * outpoints we have already spent. The local ledger wins over the explorers:
   * it knows about transactions they have not indexed yet.
   */
  private async spendableUtxos(key: FaucetKey, now: number): Promise<UtxoSnapshot> {
    const { snapshot, cached } = await this.chainUtxos(key.address, now);
    const sql = this.ctx.storage.sql;
    const immature = await this.immatureTxids(snapshot, now);

    const confirmed = new Set(
      snapshot.utxos.map((u) => outpointKey(u.txid, u.outputIndex)),
    );
    // An old set cannot say which of our spends have landed since. Nor may a
    // live set prune the ledger while an older cached set it could not replace
    // or drop remains: the rows it would drop keep that set safe to fall back on.
    if (snapshot.cachedAt === undefined && cached) this.reconcile(confirmed, now);

    const spent = new Set<string>();
    for (const row of sql.exec<{ txid: string; vout: number }>(
      `SELECT txid, vout FROM spent`,
    )) {
      spent.add(outpointKey(row.txid, row.vout));
    }

    const script = DashTx.createPkhScript(key.pubKeyHash);
    const merged = new Map(
      snapshot.utxos.map((u) => [outpointKey(u.txid, u.outputIndex), u] as const),
    );
    for (const row of sql.exec<{ txid: string; vout: number; satoshis: number }>(
      `SELECT txid, vout, satoshis FROM pending`,
    )) {
      const k = outpointKey(row.txid, row.vout);
      if (merged.has(k)) continue; // already confirmed and reported
      merged.set(k, {
        txid: row.txid,
        outputIndex: row.vout,
        satoshis: row.satoshis,
        script,
        height: null,
      });
    }
    for (const k of spent) merged.delete(k);

    return {
      ...snapshot,
      utxos: [...merged.values()].filter((u) => !immature.has(u.txid)),
    };
  }

  /**
   * The providers' UTXO set, or, when none of them can give one, the last set
   * they gave within UTXO_CACHE_MAX_AGE_MS. Only this faucet spends these
   * coins, and the `spent` and `pending` ledgers already cover what it did
   * since, so an old set can only miss coins that arrived after it.
   */
  private async chainUtxos(
    address: string,
    now: number,
  ): Promise<{ snapshot: UtxoSnapshot; cached: boolean }> {
    const sql = this.ctx.storage.sql;
    let snapshot: UtxoSnapshot;
    try {
      snapshot = await this.chain.getUtxos(address);
    } catch (err) {
      if (!(err instanceof AllProvidersFailedError)) throw err;
      const row = sql
        .exec<{ utxos: string; source: string; tip_height: number; fetched_at: number }>(
          `SELECT utxos, source, tip_height, fetched_at FROM utxo_cache WHERE address = ? AND fetched_at >= ?`,
          address,
          now - UTXO_CACHE_MAX_AGE_MS,
        )
        .toArray()[0];
      if (!row) throw err;
      console.warn(`treasury: UTXO sources down, using the set from ${row.source} at ${new Date(row.fetched_at).toISOString()}: ${err.message}`);
      return {
        snapshot: {
          utxos: JSON.parse(row.utxos) as Utxo[],
          source: `cache:${row.source}`,
          tipHeight: row.tip_height,
          statuses: err.statuses ?? [],
          cachedAt: row.fetched_at,
          liveTipHeight: err.tipHeight ?? null,
        },
        cached: false,
      };
    }
    // Caching is best effort: it must never fail a read that succeeded.
    try {
      const utxos = JSON.stringify(snapshot.utxos);
      if (this.cachedUtxos.get(address) === utxos) {
        sql.exec(
          `UPDATE utxo_cache SET source = ?, tip_height = ?, fetched_at = ? WHERE address = ?`,
          snapshot.source,
          snapshot.tipHeight,
          now,
          address,
        );
      } else {
        sql.exec(
          `INSERT OR REPLACE INTO utxo_cache (address, utxos, source, tip_height, fetched_at) VALUES (?, ?, ?, ?, ?)`,
          address,
          utxos,
          snapshot.source,
          snapshot.tipHeight,
          now,
        );
        this.cachedUtxos.set(address, utxos);
      }
    } catch (err) {
      this.cachedUtxos.delete(address);
      console.warn(`treasury: cannot cache the UTXO set: ${describeError(err)}`);
      // With no older set to fall back on, the ledger can be reconciled as usual.
      try {
        sql.exec(`DELETE FROM utxo_cache WHERE address = ?`, address);
      } catch (deleteErr) {
        console.warn(`treasury: cannot drop the old UTXO set: ${describeError(deleteErr)}`);
        return { snapshot, cached: false };
      }
    }
    return { snapshot, cached: true };
  }

  /**
   * Young coinbases, and young transactions nobody could classify. Only coins
   * under COINBASE_MATURITY deep are looked up, each transaction once.
   */
  private async immatureTxids(snapshot: UtxoSnapshot, now: number): Promise<Set<string>> {
    const young = new Set(
      snapshot.utxos
        .filter((u) => u.height === null || snapshot.tipHeight + 1 - u.height < COINBASE_MATURITY)
        .map((u) => u.txid),
    );
    const verdicts = new Map(
      this.ctx.storage.sql
        .exec<{ txid: string; is_coinbase: number }>(`SELECT txid, is_coinbase FROM coinbase_checks`)
        .toArray()
        .map((row) => [row.txid, row.is_coinbase === 1] as const),
    );

    const unknown = [...young].filter((txid) => !verdicts.has(txid)).slice(0, MAX_COINBASE_LOOKUPS);
    const settled = await Promise.allSettled(unknown.map((txid) => this.chain.isCoinbase(txid)));
    for (const [i, result] of settled.entries()) {
      if (result.status === "fulfilled") {
        this.recordVerdict(unknown[i], result.value, now);
        verdicts.set(unknown[i], result.value);
      } else {
        console.warn(`treasury: cannot classify ${unknown[i]}: ${describeError(result.reason)}`);
      }
    }
    // Unclassified sits out: better than a payout every relay would refuse.
    return new Set([...young].filter((txid) => verdicts.get(txid) ?? true));
  }

  private recordVerdict(txid: string, isCoinbase: boolean, now: number): void {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO coinbase_checks (txid, is_coinbase, checked_at) VALUES (?, ?, ?)`,
      txid,
      isCoinbase ? 1 : 0,
      now,
    );
  }

  /** Mark a transaction's inputs as consumed, without claiming its outputs. */
  private lockInputs(built: BuiltTx, now: number): void {
    for (const input of built.inputs) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO spent (txid, vout, created_at) VALUES (?, ?, ?)`,
        input.txid,
        input.outputIndex,
        now,
      );
    }
  }

  private recordSpend(built: BuiltTx, now: number): void {
    this.lockInputs(built, now);
    this.logOutflow(built, now);
    // Ours are never coinbases: spare the lookup when the change confirms.
    this.recordVerdict(built.txid, false, now);
    for (const out of built.ownOutputs) {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO pending (txid, vout, satoshis, created_at) VALUES (?, ?, ?, ?)`,
        out.txid,
        out.outputIndex,
        out.satoshis,
        now,
      );
    }
  }

  /** What `built` sends away: everything spent that does not come back to us. */
  private logOutflow(built: BuiltTx, now: number): void {
    const kept = built.ownOutputs.reduce((sum, out) => sum + out.satoshis, 0);
    this.ctx.storage.sql.exec(
      `INSERT INTO outflow_log (created_at, satoshis) VALUES (?, ?)`,
      now,
      built.totalIn - kept,
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO outflow_start (id, started_at) VALUES (1, ?)`,
      now,
    );
  }

  /**
   * Spend over the trailing window, and how much of the window it covers. A
   * log younger than the window must not read as a slow week, and one older
   * than it must not read as a busy few days just because quiet days hold no
   * rows: the window runs from when logging began, not from the oldest row.
   */
  private outflow(now: number): Snapshot["outflow"] {
    const sql = this.ctx.storage.sql;
    const total = sql
      .exec<{ total: number | null }>(
        `SELECT SUM(satoshis) AS total FROM outflow_log WHERE created_at > ?`,
        now - OUTFLOW_WINDOW_MS,
      )
      .toArray()[0]?.total;
    const started = sql
      .exec<{ started_at: number }>(`SELECT started_at FROM outflow_start WHERE id = 1`)
      .toArray()[0]?.started_at ?? now;
    return {
      sats: total ?? 0,
      windowMs: Math.min(OUTFLOW_WINDOW_MS, Math.max(DAY_MS, now - started)),
    };
  }

  private addToBudget(day: string, satoshis: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO budget (day, satoshis) VALUES (?, ?)
       ON CONFLICT(day) DO UPDATE SET satoshis = satoshis + excluded.satoshis`,
      day,
      satoshis,
    );
  }

  private spentToday(day: string): number {
    const row = this.ctx.storage.sql
      .exec<{ satoshis: number }>(`SELECT satoshis FROM budget WHERE day = ?`, day)
      .toArray()[0];
    return row?.satoshis ?? 0;
  }

  /**
   * Burn a capToken, returning false if it was already spent.
   *
   * capTokens are self-verifying, so this table is the *only* captcha state the
   * faucet keeps: a spent-set, not a session store. It lives in the Treasury
   * because the Treasury is already the one place with durable storage and a
   * single thread.
   *
   * Deliberately not wrapped in `serialize()`. There is no `await` between the
   * read and the write, so the Durable Object's single thread makes the pair
   * atomic on its own; taking the spending lock would only make every request
   * queue behind an in-flight broadcast for no added safety. For the same
   * reason this prunes only its own table and leaves the coin ledger to
   * `prune()`, which runs under the lock.
   */
  async consumeCapToken(token: string, expiresAt: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    sql.exec(`DELETE FROM used_cap WHERE expires_at < ?`, Date.now());

    const seen = sql
      .exec(`SELECT 1 FROM used_cap WHERE token = ?`, token)
      .toArray();
    if (seen.length > 0) return false;

    sql.exec(
      `INSERT INTO used_cap (token, expires_at) VALUES (?, ?)`,
      token,
      expiresAt,
    );
    return true;
  }

  async payout(input: PayoutRequest): Promise<PayoutResult> {
    return this.serialize(() => this.payoutLocked(input));
  }

  private async payoutLocked(input: PayoutRequest): Promise<PayoutResult> {
    const now = Date.now();
    const day = utcDay(now);
    const sql = this.ctx.storage.sql;
    const cfg = this.config;

    this.prune(now);

    let satoshis = input.requestedSats ?? cfg.payoutSats;
    let apiKey: ApiKeyRow | undefined;
    let code: CodeRow | undefined;
    // Kept out of every daily budget, and out of their sums: payouts to a
    // verified UNCAPPED_EMAIL_DOMAIN identity, masternode-level code payouts
    // and mn-key collateral.
    let uncapped = false;
    const user = input.user;
    if (input.apiKeyHash !== undefined) {
      const auth = this.authorizeKeyPayout(input, now);
      if (!auth.ok) return auth;
      apiKey = auth.key;
      satoshis = auth.satoshis;
      // An admin's per-key limit still binds an otherwise uncapped key.
      uncapped = apiKey.day_sats === null && (apiKey.tier === "mn" || this.ownerUncapped(apiKey, now));
      if (!uncapped) {
        const limit = this.checkIdentityLimits(keyPool(apiKey), satoshis, now, day);
        if (limit) return limit;
      }
    } else if (user) {
      if (!cfg.apiKeys.enabled) return { ok: false, code: "unauthorized" };
      if (satoshis > cfg.apiKeys.maxPerRequestSats) {
        return {
          ok: false,
          code: "bad_request",
          detail: `amount may be at most ${toDash(cfg.apiKeys.maxPerRequestSats)} DASH per request`,
        };
      }
      uncapped = user.uncapped === true;
      if (!uncapped) {
        const limit = this.checkIdentityLimits({ owner: user.id, keyId: null, limitSats: null }, satoshis, now, day);
        if (limit) return limit;
      }
    } else if (input.codeKey !== undefined) {
      // Decided inside the payout lock, so two people racing for a code's
      // last redemption cannot both get it.
      if (!cfg.apiKeys.enabled) return { ok: false, code: "code_invalid" };
      const check = checkCode(sql, input.codeKey, input.address, now);
      if (!check.ok) return { ok: false, code: check.reason === "used" ? "code_used" : "code_invalid" };
      code = check.code;
      // A code's amount is its ceiling; asking for less is fine.
      satoshis = input.requestedSats ?? code.amount_sats;
      if (satoshis > code.amount_sats) {
        return {
          ok: false,
          code: "bad_request",
          detail: `This code pays at most ${toDash(code.amount_sats)} DASH`,
        };
      }
      // A masternode's collateral is what such a code is for: no daily budget
      // stands in its way. Each address still redeems a code once.
      uncapped = isMasternodeLevel(code.amount_sats) && isMasternodeLevel(satoshis);
      if (!uncapped && satoshis > cfg.codeDailyBudgetSats) {
        return {
          ok: false,
          code: "bad_request",
          detail: `Codes pay at most ${toDash(cfg.codeDailyBudgetSats)} DASH a day; ask for that much or less`,
        };
      }
      // Codes skip the per-IP limits (one venue NAT serves a whole event), so
      // they draw on the global daily budget, and on a slice of it of their
      // own, which together bound what any code can take in a day.
      const startOfDay = utcMidnight(now);
      const retryAfter = Math.max(1, Math.ceil((startOfDay + DAY_MS - now) / 1000));
      if (!uncapped && codeSatsSince(sql, startOfDay) + satoshis > cfg.codeDailyBudgetSats) {
        return {
          ok: false,
          code: "budget_exhausted",
          detail: "Code redemptions are used up for today",
          retryAfter,
        };
      }
      if (!uncapped && this.spentToday(day) + satoshis > cfg.dailyBudgetSats) {
        return {
          ok: false,
          code: "budget_exhausted",
          detail: "The faucet's daily budget is used up for today",
          retryAfter,
        };
      }
    } else {
      if (satoshis > cfg.amounts.publicMaxSats) {
        return {
          ok: false,
          code: "bad_request",
          detail: `amounts above ${toDash(cfg.amounts.publicMaxSats)} need a code or a signed-in account`,
        };
      }
      // 1. Idempotency. A repeated request for the same address on the same day
      //    returns the original transaction instead of paying twice.
      const prior = sql
        .exec<{ txid: string; satoshis: number }>(
          `SELECT txid, satoshis FROM claims WHERE recipient = ? AND day = ?`,
          input.address,
          day,
        )
        .toArray()[0];
      if (prior) {
        return {
          ok: true,
          txid: prior.txid,
          satoshis: prior.satoshis,
          replay: true,
          dryRun: false,
          accepted: [],
        };
      }

      const midnight = utcMidnight(now) + DAY_MS;
      const untilMidnight = Math.max(1, Math.ceil((midnight - now) / 1000));

      // 2. Per-IP tDASH over the last day, so a few large asks from one place
      //    cannot take the whole public budget. Before the hourly count: no
      //    harder proof raises it, so it must not be masked by a 429 that
      //    offers one.
      if (cfg.amounts.ipDailySats > 0) {
        const taken = sql
          .exec<{ oldest: number | null; total: number | null }>(
            `SELECT MIN(created_at) AS oldest, SUM(satoshis) AS total
               FROM ip_hits WHERE ip = ? AND created_at > ?`,
            input.ip,
            now - DAY_MS,
          )
          .toArray()[0];
        const total = taken?.total ?? 0;
        if (total + satoshis > cfg.amounts.ipDailySats) {
          const left = Math.max(0, cfg.amounts.ipDailySats - total);
          const oldest = taken?.oldest ?? now;
          return {
            ok: false,
            code: "ip_allowance",
            detail: `${toDash(left)} of the ${toDash(cfg.amounts.ipDailySats)} DASH one IP may receive per day is left`,
            retryAfter: Math.max(1, Math.ceil((oldest + DAY_MS - now) / 1000)),
          };
        }
      }

      // 3. Durable per-IP limit, scaled by how strong a proof was presented.
      const limit = cfg.rateLimits[input.tier ?? "soft"];
      const hits = sql
        .exec<{ oldest: number | null; n: number }>(
          `SELECT MIN(created_at) AS oldest, COUNT(*) AS n
             FROM ip_hits WHERE ip = ? AND created_at > ?`,
          input.ip,
          now - HOUR_MS,
        )
        .toArray()[0];
      if (hits && hits.n >= limit) {
        const oldest = hits.oldest ?? now;
        const retryAfter = Math.max(1, Math.ceil((oldest + HOUR_MS - now) / 1000));
        return { ok: false, code: "rate_limited", retryAfter };
      }

      // 4. Large asks share a smaller slice of the day, so a handful of them
      //    cannot leave nothing for ordinary 1-tDASH requests.
      if (satoshis > cfg.amounts.turnstileAboveSats) {
        const large = sql
          .exec<{ total: number | null }>(
            `SELECT SUM(satoshis) AS total FROM ip_hits WHERE satoshis > ? AND created_at >= ?`,
            cfg.amounts.turnstileAboveSats,
            midnight - DAY_MS,
          )
          .toArray()[0];
        if ((large?.total ?? 0) + satoshis > cfg.amounts.largeDailySats) {
          return {
            ok: false,
            code: "budget_exhausted",
            detail: `Large requests are used up for today; up to ${toDash(cfg.amounts.turnstileAboveSats)} DASH still works`,
            retryAfter: untilMidnight,
          };
        }
      }

      // 5. Global daily budget — the hard ceiling on a day's total loss.
      const spent = this.spentToday(day);
      if (spent + satoshis > cfg.dailyBudgetSats) {
        return {
          ok: false,
          code: "budget_exhausted",
          ...(satoshis > cfg.payoutSats && spent + cfg.payoutSats <= cfg.dailyBudgetSats
            ? { detail: `Not enough left today for that amount; try ${toDash(cfg.payoutSats)} DASH` }
            : {}),
          retryAfter: untilMidnight,
        };
      }
    }

    // Proof of work only costs CPU, so it never pays out a large amount, even
    // through a code. Checked here, where a code's amount is finally known.
    if (!apiKey && !user && satoshis > cfg.amounts.turnstileAboveSats && input.tier !== "turnstile") {
      return { ok: false, code: "turnstile_required" };
    }

    const key = await this.key();

    let view: UtxoSnapshot;
    try {
      view = await this.spendableUtxos(key, now);
    } catch (err) {
      return { ok: false, code: "chain_unavailable", detail: describeError(err) };
    }

    if (apiKey || code || user) {
      const balance = view.utxos.reduce((acc, u) => acc + u.satoshis, 0);
      if (balance - satoshis < cfg.apiKeys.reserveSats) {
        return {
          ok: false,
          code: "insufficient_funds",
          detail: `${satoshis} duffs would take the ${balance}-duff balance below the ${cfg.apiKeys.reserveSats}-duff public reserve`,
        };
      }
    }

    let built: BuiltTx;
    try {
      built = await this.buildPayoutSparingCollateral(
        key,
        view.utxos,
        input.pubKeyHash,
        satoshis,
        apiKey?.tier === "mn",
      );
    } catch (err) {
      if (err instanceof InsufficientFundsError) {
        return { ok: false, code: "insufficient_funds", detail: err.message };
      }
      if (err instanceof TooFragmentedError || err instanceof UnconfirmedFundsError) {
        const fragmented = { ok: false, code: "fragmented", detail: err.message } as const;
        const retry = { ...fragmented, retryAfter: CONFIRMATION_POLL_MS / 1000 };
        // The next block fixes unconfirmed coins with no merge at all.
        if (err instanceof UnconfirmedFundsError) {
          await this.scheduleMaintenance(FOLLOW_UP_MS);
          return retry;
        }
        // More coins than one transaction carries: only a coin that pays the
        // amount by itself helps. Ask maintenance for one, unless no merge
        // could build it — then a retry would never succeed either.
        const demand = satoshis + COIN;
        if (!this.merging || this.planMerge(view, demand).action === "none") return fragmented;
        sql.exec(`INSERT INTO merge_demand (satoshis, created_at) VALUES (?, ?)`, demand, now);
        await this.scheduleMaintenance(FOLLOW_UP_MS);
        return retry;
      }
      if (err instanceof SelfPayError) {
        return { ok: false, code: "self_pay", detail: err.message };
      }
      // Never forward raw library text to a client; log it for operators.
      console.error(`treasury: payout build failed: ${describeError(err)}`);
      return { ok: false, code: "error", detail: "could not build transaction" };
    }

    const keyResult = {
      ...(apiKey ? { keyId: apiKey.id } : {}),
      ...(code ? { codeLabel: code.label } : {}),
    };
    if (cfg.dryRun) {
      // Build and sign, but change no state and touch no network.
      return {
        ok: true,
        txid: built.txid,
        satoshis,
        replay: false,
        dryRun: true,
        accepted: [],
        ...keyResult,
      };
    }

    const outcome = await this.settleBroadcast(built, now);
    if (!outcome.ok) {
      // The transaction may be live. Charge the key as if it were, so an mn
      // key's retry cannot collect a second collateral, and so the audit log
      // shows a payout that may have landed.
      if ((apiKey || user || code) && outcome.uncertain && !uncapped) this.addToBudget(day, satoshis);
      if (apiKey && outcome.uncertain) this.recordKeyPayout(apiKey, built, input.address, satoshis, now, uncapped);
      // Same for a code: a retry must not redeem it twice.
      if (code && outcome.uncertain) recordRedemption(sql, code, input.address, built.txid, satoshis, now, uncapped);
      if (user && outcome.uncertain) this.recordUserPayout(user, built, input.address, satoshis, now, uncapped);
      // A payout that may have landed counts towards the spend rate, so a
      // flaky relay cannot make the runway look longer than it is.
      if (outcome.uncertain) this.logOutflow(built, now);
      return outcome.result;
    }

    // 4. Commit. Everything below is local bookkeeping for an accepted tx.
    this.recordSpend(built, now);
    if (apiKey || user || code) {
      // Keys, signed-in people and codes stay out of the per-address and
      // per-IP ledgers, but not out of the day's budget unless uncapped.
      if (apiKey) this.recordKeyPayout(apiKey, built, input.address, satoshis, now, uncapped);
      else if (user) this.recordUserPayout(user, built, input.address, satoshis, now, uncapped);
      else if (code) recordRedemption(sql, code, input.address, built.txid, satoshis, now, uncapped);
      if (!uncapped) this.addToBudget(day, satoshis);
    } else {
      sql.exec(
        `INSERT OR REPLACE INTO claims (recipient, day, txid, satoshis, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        input.address,
        day,
        built.txid,
        satoshis,
        now,
      );
      sql.exec(
        `INSERT INTO ip_hits (ip, created_at, satoshis) VALUES (?, ?, ?)`,
        input.ip,
        now,
        satoshis,
      );
      this.addToBudget(day, satoshis);
    }

    // A spent collateral coin is rebuilt now, not at the next cron. Key
    // payouts are the large ones, so after any of them, check too. Last, so
    // nothing can come between the broadcast and its bookkeeping.
    const spent = new Set(built.inputs.map((i) => outpointKey(i.txid, i.outputIndex)));
    const spentCollateral = view.utxos.some(
      (u) => u.satoshis >= COLLATERAL_COIN_SATS && spent.has(outpointKey(u.txid, u.outputIndex)),
    );
    if (apiKey || user || spentCollateral || satoshis > cfg.poolUtxoSats) {
      await this.scheduleMaintenance(FOLLOW_UP_MS);
    }

    return {
      ok: true,
      txid: built.txid,
      satoshis,
      replay: false,
      dryRun: false,
      accepted: outcome.accepted,
      ...keyResult,
    };
  }

  /**
   * Build a payout without touching kept collateral coins when anything else
   * covers it, so ordinary traffic does not undo the consolidation an mn key
   * is waiting for. An mn payout, or one nothing else can cover, may use them.
   */
  private async buildPayoutSparingCollateral(
    key: FaucetKey,
    utxos: Utxo[],
    recipientPubKeyHash: string,
    satoshis: number,
    forCollateral: boolean,
  ): Promise<BuiltTx> {
    const cfg = this.config;
    const build = (coins: Utxo[]) =>
      buildPayout({ key, utxos: coins, recipientPubKeyHash, satoshis, maxInputs: cfg.maxPayoutInputs });
    // `return await` throughout: workerd reports a returned-but-unawaited
    // rejection as unhandled before the caller gets to catch it.
    if (forCollateral || cfg.collateralCoins === 0) return await build(utxos);
    const spare = utxos.filter((u) => u.satoshis < COLLATERAL_COIN_SATS);
    if (spare.length === utxos.length) return await build(utxos);
    try {
      return await build(spare);
    } catch (err) {
      if (
        err instanceof InsufficientFundsError ||
        err instanceof TooFragmentedError ||
        err instanceof UnconfirmedFundsError
      ) {
        return await build(utxos);
      }
      throw err;
    }
  }

  /**
   * The per-identity limit and the global daily budget for a key or a
   * signed-in payout. Checked inside the payout lock, like everything it reads.
   */
  private checkIdentityLimits(
    pool: IdentityPool,
    satoshis: number,
    now: number,
    day: string,
  ): Extract<PayoutResult, { ok: false }> | null {
    const cfg = this.config;
    const limitSats = pool.limitSats ?? cfg.apiKeys.dailySats;
    const who = pool.keyId !== null ? "This key" : "This account";
    const whose = pool.keyId !== null ? "This key's" : "This account's";
    const wholeDay = cfg.apiKeys.totalDailySats;
    if (satoshis > wholeDay) {
      return {
        ok: false,
        code: "bad_request",
        detail: `${toDash(satoshis)} DASH is more than the faucet pays keys and accounts in a whole day (${toDash(wholeDay)} DASH)`,
      };
    }
    if (satoshis > limitSats) {
      return {
        ok: false,
        code: "bad_request",
        detail: `${who} may take at most ${toDash(limitSats)} DASH a day; ask for that much or less`,
      };
    }
    const startOfDay = utcMidnight(now);
    const retryAfter = Math.max(1, Math.ceil((startOfDay + DAY_MS - now) / 1000));
    const left = limitSats - this.identitySatsSince(pool, startOfDay);
    if (satoshis > left) {
      return {
        ok: false,
        code: "budget_exhausted",
        detail:
          left > 0
            ? `${who} has ${toDash(left)} DASH left today; ask for that much or less`
            : `${whose} ${toDash(limitSats)} DASH for today is used up`,
        retryAfter,
      };
    }
    // Keys and accounts together take only their share of the day, so they
    // cannot crowd the public out.
    if (this.authSatsSince(startOfDay) + satoshis > cfg.apiKeys.totalDailySats) {
      return {
        ok: false,
        code: "budget_exhausted",
        detail: "Keys and accounts have used up their share of today's budget",
        retryAfter,
      };
    }
    if (this.spentToday(day) + satoshis > cfg.dailyBudgetSats) {
      return {
        ok: false,
        code: "budget_exhausted",
        detail: "The faucet's daily budget is used up for today",
        retryAfter,
      };
    }
    return null;
  }

  /** What all keys and signed-in payouts together have taken since `since`. */
  private authSatsSince(since: number): number {
    const sum = (table: string) =>
      this.ctx.storage.sql
        .exec<{ total: number | null }>(
          `SELECT SUM(satoshis) AS total FROM ${table} WHERE created_at >= ? AND uncapped = 0`,
          since,
        )
        .toArray()[0]?.total ?? 0;
    return sum("key_payouts") + sum("user_payouts");
  }

  /**
   * What one identity has taken since `since`. A key with its own limit
   * counts alone; otherwise an owner's signed-in payouts and keys share one
   * allowance, so more keys never buy more.
   */
  private identitySatsSince(pool: IdentityPool, since: number): number {
    const sql = this.ctx.storage.sql;
    const sum = (query: string, ...args: (string | number)[]) =>
      sql.exec<{ total: number | null }>(query, ...args).toArray()[0]?.total ?? 0;
    // A key's own pool is named after the first key of its rotations, so
    // rotating never buys a fresh allowance.
    const keyed = sum(
      `SELECT SUM(satoshis) AS total FROM key_payouts WHERE pool = ? AND created_at >= ? AND uncapped = 0`,
      poolName(pool),
      since,
    );
    if (pool.keyId !== null) return keyed;
    return (
      keyed +
      sum(
        `SELECT SUM(satoshis) AS total FROM user_payouts WHERE user_id = ? AND created_at >= ? AND uncapped = 0`,
        pool.owner ?? "",
        since,
      )
    );
  }

  /**
   * Whether a key's owner last signed in verified in `UNCAPPED_EMAIL_DOMAIN`,
   * within UNCAPPED_LOGIN_MAX_AGE_MS: someone who has left and can no longer
   * sign in falls back to the caps. Admin-minted keys have no owner.
   */
  private ownerUncapped(key: ApiKeyRow, now: number): boolean {
    const domain = this.config.auth.uncappedDomain;
    if (!domain || key.owner === null) return false;
    return (
      this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM users WHERE id = ? AND verified_domain = ? AND last_login_at >= ?`,
          key.owner,
          domain,
          now - UNCAPPED_LOGIN_MAX_AGE_MS,
        )
        .toArray().length > 0
    );
  }

  private recordKeyPayout(
    key: ApiKeyRow,
    built: BuiltTx,
    address: string,
    satoshis: number,
    now: number,
    uncapped: boolean,
  ): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      `INSERT INTO key_payouts (key_id, txid, address, satoshis, created_at, pool, uncapped)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      key.id,
      built.txid,
      address,
      satoshis,
      now,
      poolName(keyPool(key)),
      uncapped ? 1 : 0,
    );
    sql.exec(
      `UPDATE api_keys SET last_used_at = ?, payouts = payouts + 1,
              paid_sats = paid_sats + ? WHERE hash = ?`,
      now,
      satoshis,
      key.hash,
    );
  }

  private recordUserPayout(
    user: { id: string; email: string },
    built: BuiltTx,
    address: string,
    satoshis: number,
    now: number,
    uncapped: boolean,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO user_payouts (user_id, email, txid, address, satoshis, created_at, uncapped)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      user.id,
      user.email,
      built.txid,
      address,
      satoshis,
      now,
      uncapped ? 1 : 0,
    );
  }

  /**
   * Whether `hash` names an active key. Not serialized: the Worker uses it to
   * turn away unknown keys (and charge them the edge limit) before they queue
   * behind the spending lock. `authorizeKeyPayout` re-checks inside the lock.
   */
  async isActiveApiKey(hash: string): Promise<boolean> {
    return (
      this.config.apiKeys.enabled &&
      this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM api_keys WHERE hash = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)`,
          hash,
          Date.now(),
        )
        .toArray().length > 0
    );
  }

  /**
   * Authenticate an API key and settle what this payout may be.
   *
   * Runs inside the payout lock, so a revocation or a per-day limit takes
   * effect against the very next payout rather than racing it.
   */
  private authorizeKeyPayout(
    input: PayoutRequest,
    now: number,
  ): { ok: true; key: ApiKeyRow; satoshis: number } | Extract<PayoutResult, { ok: false }> {
    const cfg = this.config;
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<ApiKeyRow>(`SELECT * FROM api_keys WHERE hash = ?`, input.apiKeyHash ?? "")
      .toArray()[0];
    if (
      !cfg.apiKeys.enabled ||
      !row ||
      row.revoked_at !== null ||
      (row.expires_at !== null && row.expires_at <= now)
    ) {
      return { ok: false, code: "unauthorized" };
    }

    let satoshis: number;
    if (row.tier === "mn") {
      if (input.requestedSats !== undefined && input.requestedSats !== MN_COLLATERAL_SATS) {
        return {
          ok: false,
          code: "bad_request",
          detail: "An mn key always pays exactly one 1000 DASH collateral; omit amount",
        };
      }
      satoshis = MN_COLLATERAL_SATS;
    } else {
      satoshis = input.requestedSats ?? cfg.payoutSats;
      if (satoshis > cfg.apiKeys.maxPerRequestSats) {
        return {
          ok: false,
          code: "bad_request",
          detail: `amount may be at most ${cfg.apiKeys.maxPerRequestSats / COIN} DASH per request`,
        };
      }
    }

    if (row.per_day !== null) {
      const hits = sql
        .exec<{ oldest: number | null; n: number }>(
          `SELECT MIN(created_at) AS oldest, COUNT(*) AS n
             FROM key_payouts WHERE key_id = ? AND created_at > ?`,
          row.id,
          now - DAY_MS,
        )
        .toArray()[0];
      if (hits && hits.n >= row.per_day) {
        const oldest = hits.oldest ?? now;
        const retryAfter = Math.max(1, Math.ceil((oldest + DAY_MS - now) / 1000));
        return { ok: false, code: "rate_limited", retryAfter };
      }
    }

    return { ok: true, key: row, satoshis };
  }

  /**
   * Mint an API key. The plaintext is returned once and never stored.
   *
   * Pure SQL with no await, so the single thread already makes it atomic; it
   * does not need the spending lock.
   */
  async createApiKey(input: MintKeyInput): Promise<{ token: string; key: ApiKeyInfo }> {
    return this.mintKey(input);
  }

  /** Synchronous, so `issueOwnKey` can check its cap and insert with no await between. */
  private mintKey(input: MintKeyInput): { token: string; key: ApiKeyInfo } {
    const token = generateApiKey();
    const hash = hashApiKey(token);
    const perDay = input.perDay === undefined ? DEFAULT_PER_DAY[input.tier] : input.perDay;
    const now = Date.now();
    const owner = input.owner?.id ?? null;
    const adminCap = now + this.config.auth.adminKeyTtlMs;
    const expiresAt = owner === null ? Math.min(input.expiresAt ?? adminCap, adminCap) : (input.expiresAt ?? null);
    const createdBy = input.createdBy ?? owner;
    this.ctx.storage.sql.exec(
      `INSERT INTO api_keys (hash, id, label, tier, per_day, created_at, owner, expires_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      hash,
      keyId(hash),
      input.label,
      input.tier,
      perDay,
      now,
      owner,
      expiresAt,
      createdBy,
    );
    return {
      token,
      key: {
        id: keyId(hash),
        label: input.label,
        tier: input.tier,
        owner,
        ownerEmail: input.owner?.email ?? null,
        expiresAt,
        createdBy,
        revokedBy: null,
        perDay,
        dailyLimitSats: null,
        createdAt: now,
        revokedAt: null,
        lastUsedAt: null,
        payouts: 0,
        paidSats: 0,
      },
    };
  }

  /** Every key, or only `owner`'s. Never includes hashes. */
  async listApiKeys(owner?: string): Promise<ApiKeyInfo[]> {
    const who = owner ?? null;
    return this.ctx.storage.sql
      .exec<ApiKeyRow>(
        `SELECT k.*, u.email AS owner_email FROM api_keys k
           LEFT JOIN users u ON u.id = k.owner
          WHERE (? IS NULL OR k.owner = ?) ORDER BY k.created_at`,
        who,
        who,
      )
      .toArray()
      .map(apiKeyInfo);
  }

  /**
   * Give an active key its own daily limit in sats, or `null` to return it to
   * its identity's default. Returns the key, or null when no active key has
   * that id.
   */
  async setKeyDailyLimit(id: string, limitSats: number | null): Promise<ApiKeyInfo | null> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const changed = sql.exec(
      `UPDATE api_keys SET day_sats = ? WHERE id = ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`,
      limitSats,
      id,
      now,
    ).rowsWritten;
    if (changed === 0) return null;
    const row = sql
      .exec<ApiKeyRow>(
        `SELECT k.*, u.email AS owner_email FROM api_keys k
           LEFT JOIN users u ON u.id = k.owner WHERE k.id = ?`,
        id,
      )
      .toArray()[0];
    return row ? apiKeyInfo(row) : null;
  }

  /**
   * Returns false when no active key has that id — or, with `owner`, none of
   * theirs does, so one person can never revoke another's key. `by` (an admin
   * identity) is recorded; an owner revoking their own key records themself.
   */
  async revokeApiKey(id: string, owner?: string, by?: string): Promise<boolean> {
    const who = owner ?? null;
    return (
      this.ctx.storage.sql.exec(
        `UPDATE api_keys SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL
           AND (? IS NULL OR owner = ?)`,
        Date.now(),
        by ?? who,
        id,
        who,
        who,
      ).rowsWritten > 0
    );
  }

  // --- self-serve accounts -----------------------------------------------------

  async recordLogin(who: Identity): Promise<void> {
    upsertUser(this.ctx.storage.sql, who, Date.now());
  }

  /**
   * A self-serve `trusted` key for `who`, capped at `maxActive` live keys.
   * With `replacing`, that key (which must be theirs and live) is revoked in
   * the same step: a rotation never leaves them with both, or with neither.
   */
  async issueOwnKey(input: {
    who: Identity;
    /** Ignored when rotating: the replacement keeps the old key's label. */
    label?: string;
    maxActive: number;
    ttlMs: number;
    replacing?: string;
  }): Promise<IssueOwnKeyResult> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    let label = input.label ?? "API key";
    let carried: { day_sats: number | null; pool_id: string } | null = null;
    if (input.replacing !== undefined) {
      const old = sql
        .exec<{ id: string; label: string; day_sats: number | null; pool_id: string | null }>(
          `SELECT id, label, day_sats, pool_id FROM api_keys WHERE id = ? AND owner = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)`,
          input.replacing,
          input.who.id,
          now,
        )
        .toArray()[0];
      if (!old) return { ok: false, reason: "not_found" };
      label = old.label;
      carried = { day_sats: old.day_sats ?? null, pool_id: old.pool_id ?? old.id };
      sql.exec(
        `UPDATE api_keys SET revoked_at = ?, revoked_by = ? WHERE id = ?`,
        now,
        input.who.id,
        input.replacing,
      );
    } else {
      const live = sql
        .exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM api_keys WHERE owner = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)`,
          input.who.id,
          now,
        )
        .toArray()[0].n;
      if (live >= input.maxActive) return { ok: false, reason: "limit" };
    }
    // Never an `await` between the checks above and this insert, so the
    // Durable Object's single thread keeps the cap exact.
    const created = this.mintKey({
      label,
      tier: "trusted",
      perDay: null,
      owner: input.who,
      expiresAt: input.ttlMs > 0 ? now + input.ttlMs : null,
    });
    // A rotation keeps the limit an admin gave the key it replaces, and what
    // that key already took today.
    if (carried) {
      sql.exec(
        `UPDATE api_keys SET day_sats = ?, pool_id = ? WHERE id = ?`,
        carried.day_sats,
        carried.pool_id,
        created.key.id,
      );
      created.key.dailyLimitSats = carried.day_sats;
    }
    return { ok: true, ...created };
  }

  // --- codes -------------------------------------------------------------------

  async createCodes(input: NewCodes) {
    return createCodes(this.ctx.storage.sql, input, Date.now());
  }

  async listCodes(): Promise<CodeInfo[]> {
    return listCodes(this.ctx.storage.sql);
  }

  async getCode(id: string): Promise<{ code: CodeInfo; redemptions: Redemption[] } | null> {
    const code = getCode(this.ctx.storage.sql, id);
    return code ? { code, redemptions: listRedemptions(this.ctx.storage.sql, id) } : null;
  }

  async updateCode(id: string, patch: CodePatch, by: string): Promise<CodeInfo | null> {
    return updateCode(this.ctx.storage.sql, id, patch, by, Date.now());
  }

  /**
   * Broadcast and decide, unambiguously, whether the transaction is on the
   * network.
   *
   * The dangerous case is neither success nor rejection but *silence*: a relay
   * that accepted the transaction into its mempool and then failed to answer in
   * time. Releasing the inputs there would let a retry build a second, different
   * transaction — a double payment if it selects a different coin. So an
   * unresolved broadcast always locks its inputs, even though that costs us a
   * coin's liquidity until the ledger reconciles.
   */
  private async settleBroadcast(
    built: BuiltTx,
    now: number,
  ): Promise<BroadcastSettlement> {
    let result = await this.chain.broadcast(built.hex, built.txid);
    if (result.accepted.length > 0) return { ok: true, accepted: result.accepted };

    if (result.ambiguous.length > 0) {
      // Rebroadcasting identical bytes is idempotent — same txid, so it can
      // never double-pay — and often resolves a one-off timeout outright.
      result = await this.chain.broadcast(built.hex, built.txid);
      if (result.accepted.length > 0) {
        return { ok: true, accepted: result.accepted };
      }

      const known = await this.chain.anyKnowsTx(built.txid);
      if (known === true) return { ok: true, accepted: ["observed on-chain"] };

      this.lockInputs(built, now);
      console.error(
        `treasury: unresolved broadcast for ${built.txid}; inputs locked. ` +
          result.ambiguous.join(" | "),
      );
      return {
        ok: false,
        uncertain: true,
        result: {
          ok: false,
          code: "chain_unavailable",
          detail: "broadcast could not be confirmed, please retry",
        },
      };
    }

    // Every relay rejected it outright, so the transaction is on no mempool.
    const detail = result.rejected.join(" | ");
    if (/missing inputs|inputs-missingorspent|bad-txns-inputs/i.test(detail)) {
      // Our view of the coin was stale; burn it so the retry picks another.
      this.lockInputs(built, now);
      return {
        ok: false,
        uncertain: false,
        result: {
          ok: false,
          code: "chain_unavailable",
          detail: "stale coin view, please retry",
        },
      };
    }
    console.error(`treasury: broadcast rejected for ${built.txid}: ${detail}`);
    return {
      ok: false,
      uncertain: false,
      result: { ok: false, code: "chain_unavailable", detail: "broadcast rejected" },
    };
  }

  /** Inventory at the configured voucher amount; other denominations are inert. */
  private invitationCounts(): Snapshot["invitations"] {
    const rows = this.ctx.storage.sql
      .exec<{ state: string; n: number }>(
        `SELECT state, COUNT(*) AS n
           FROM invitation_inventory
          WHERE state IN ('broadcast_unknown', 'awaiting_chainlock', 'available', 'issued')
            AND amount_sats = ?
          GROUP BY state`,
        this.config.invitations.amountSats,
      )
      .toArray();
    const counts = new Map(rows.map((row) => [row.state, row.n]));
    return {
      available: counts.get("available") ?? 0,
      preparing:
        (counts.get("broadcast_unknown") ?? 0) +
        (counts.get("awaiting_chainlock") ?? 0),
      issued: counts.get("issued") ?? 0,
    };
  }

  async snapshot(): Promise<Snapshot> {
    return this.serialize(async () => {
      const key = await this.key();
      const now = Date.now();
      this.prune(now);
      const view = await this.spendableUtxos(key, now);

      return {
        address: key.address,
        balanceSats: view.utxos.reduce((acc, u) => acc + u.satoshis, 0),
        availableUtxos: view.utxos.length,
        // Same rule as maintenance: a kept collateral coin is not throughput.
        poolUtxos: view.utxos.filter(
          (u) =>
            u.satoshis >= this.config.poolUtxoSats &&
            (this.config.collateralCoins === 0 || u.satoshis < COLLATERAL_COIN_SATS),
        ).length,
        collateralUtxos: view.utxos.filter((u) => u.satoshis >= COLLATERAL_COIN_SATS).length,
        // A cached set carries its old tip; the failed survey may know better.
        blockHeight: Math.max(view.tipHeight, view.liveTipHeight ?? 0),
        source: view.source,
        providers: view.statuses,
        utxosCachedAt: view.cachedAt ?? null,
        spentToday: this.spentToday(utcDay(now)),
        outflow: this.outflow(now),
        invitations: this.invitationCounts(),
      };
    });
  }

  async issueInvitation(
    input: InvitationIssueRequest,
  ): Promise<InvitationIssueResult> {
    return this.serialize(() => this.issueInvitationLocked(input));
  }

  private async openVoucher(
    row: InvitationRow,
    expiresAt: number,
  ): Promise<IssuedInvitation> {
    const wif = await decryptWif(
      { cipherHex: row.cipher_hex, ivHex: row.iv_hex },
      this.config.invitations.secret,
    );
    return { uri: invitationUri(row.txid, wif), txid: row.txid, expiresAt };
  }

  private async issueInvitationLocked(
    input: InvitationIssueRequest,
  ): Promise<InvitationIssueResult> {
    const cfg = this.config.invitations;
    if (!cfg.enabled) return { ok: false, code: "unavailable" };
    const count = Math.max(1, Math.min(input.count ?? 1, cfg.maxPerRequest));

    const now = Date.now();
    const sql = this.ctx.storage.sql;
    this.prune(now);

    // Replay exists to protect the issuance window: without it, a lost HTTP
    // response would lock a device out until the window elapsed. With the
    // window disabled there is nothing to protect, and a repeat request must
    // hand out fresh vouchers so one operator can issue batch after batch.
    if (cfg.rateWindowMs > 0) {
      const prior = sql
        .exec<InvitationRow>(
          `SELECT * FROM invitation_inventory
            WHERE state = 'issued' AND device_hash = ? AND issued_at > ?
            ORDER BY issued_at DESC`,
          input.deviceHash,
          now - cfg.ttlMs,
        )
        .toArray();
      if (prior.length > 0) {
        try {
          const invitations: IssuedInvitation[] = [];
          for (const row of prior) {
            invitations.push(await this.openVoucher(row, row.issued_at! + cfg.ttlMs));
          }
          return { ok: true, invitations, replay: true };
        } catch (err) {
          console.error(`treasury: invitation replay decrypt failed: ${describeError(err)}`);
          return { ok: false, code: "error", detail: "invitation could not be opened" };
        }
      }

      let retryAfter = 0;
      for (const [kind, valueHash] of [
        ["ip", input.ipHash],
        ["device", input.deviceHash],
      ] as const) {
        const hit = sql
          .exec<{ oldest: number | null; n: number }>(
            `SELECT MIN(created_at) AS oldest, COUNT(*) AS n
               FROM invitation_hits
              WHERE kind = ? AND value_hash = ? AND created_at > ?`,
            kind,
            valueHash,
            now - cfg.rateWindowMs,
          )
          .toArray()[0];
        if (hit && hit.n > 0) {
          retryAfter = Math.max(
            retryAfter,
            Math.max(
              1,
              Math.ceil(((hit.oldest ?? now) + cfg.rateWindowMs - now) / 1000),
            ),
          );
        }
      }
      if (retryAfter > 0) return { ok: false, code: "rate_limited", retryAfter };
    }

    const stock = this.invitationCounts();
    if (stock.available + stock.preparing === 0) {
      try {
        const view = await this.spendableUtxos(await this.key(), now);
        const balance = view.utxos.reduce((acc, u) => acc + u.satoshis, 0);
        if (invitationsUnfunded(stock, balance, cfg.amountSats)) {
          return { ok: false, code: "unfunded" };
        }
      } catch (err) {
        console.error(`treasury: invitation balance check failed: ${describeError(err)}`);
      }
    }

    // Retire any voucher an old holder claimed after it was recycled. The
    // subsequent UPDATE is still serialized with this check; only an external
    // holder can race us, which is the intentionally accepted bearer race.
    //
    // Candidates are checked against Platform in parallel: this whole method
    // holds the actor's lock, so twenty sequential explorer round-trips would
    // stall every other request behind one batch.
    const invitations: IssuedInvitation[] = [];
    let explorerDown = false;
    let decryptFailed = false;
    while (invitations.length < count && !explorerDown) {
      const rows = sql
        .exec<InvitationRow>(
          `SELECT * FROM invitation_inventory
            WHERE state = 'available' AND amount_sats = ?
            ORDER BY created_at LIMIT ?`,
          cfg.amountSats,
          count - invitations.length,
        )
        .toArray();
      if (rows.length === 0) break;

      const claims = await Promise.all(
        rows.map((row) =>
          platformIdentityExists(cfg.platformExplorerUrl, row.prospective_identity_id),
        ),
      );
      for (const [i, row] of rows.entries()) {
        const claimed = claims[i];
        if (claimed === null) {
          // Left 'available'; stop rather than re-select it on the next pass.
          explorerDown = true;
          continue;
        }
        if (claimed) {
          sql.exec(
            `UPDATE invitation_inventory
                SET state = 'claimed', cipher_hex = '', iv_hex = '', updated_at = ?
              WHERE id = ?`,
            now,
            row.id,
          );
          continue;
        }

        let opened: IssuedInvitation;
        try {
          opened = await this.openVoucher(row, now + cfg.ttlMs);
        } catch (err) {
          console.error(`treasury: invitation decrypt failed: ${describeError(err)}`);
          sql.exec(
            `UPDATE invitation_inventory SET state = 'failed', updated_at = ? WHERE id = ?`,
            now,
            row.id,
          );
          decryptFailed = true;
          continue;
        }

        sql.exec(
          `UPDATE invitation_inventory
              SET state = 'issued', device_hash = ?, issued_at = ?, updated_at = ?
            WHERE id = ?`,
          input.deviceHash,
          now,
          now,
          row.id,
        );
        invitations.push(opened);
      }
    }

    if (invitations.length === 0) {
      if (explorerDown) return { ok: false, code: "platform_unavailable" };
      if (decryptFailed) {
        return { ok: false, code: "error", detail: "invitation could not be opened" };
      }
      return { ok: false, code: "unavailable" };
    }

    // A batch is one issuance as far as the window is concerned.
    sql.exec(
      `INSERT INTO invitation_hits (kind, value_hash, created_at) VALUES
        ('ip', ?, ?), ('device', ?, ?)`,
      input.ipHash,
      now,
      input.deviceHash,
      now,
    );
    return { ok: true, invitations, replay: false };
  }

  async maintainInvitations(): Promise<InvitationMaintenanceResult> {
    return this.serialize(() => this.maintainInvitationsLocked());
  }

  private async maintainInvitationsLocked(): Promise<InvitationMaintenanceResult> {
    const cfg = this.config.invitations;
    if (!cfg.enabled) return { action: "disabled", detail: "invitations disabled" };
    if (this.config.dryRun) {
      return { action: "none", detail: "dry run: invitation inventory unchanged" };
    }

    const now = Date.now();
    const sql = this.ctx.storage.sql;
    this.prune(now);
    this.backfillInvitationAmounts();
    let recycled = 0;
    let claimed = 0;
    let advanced = 0;

    for (const row of sql
      .exec<InvitationRow>(
        `SELECT * FROM invitation_inventory
          WHERE state = 'issued' AND issued_at <= ?`,
        now - cfg.ttlMs,
      )
      .toArray()) {
      const exists = await platformIdentityExists(
        cfg.platformExplorerUrl,
        row.prospective_identity_id,
      );
      if (exists === null) continue;
      if (exists) {
        sql.exec(
          `UPDATE invitation_inventory
              SET state = 'claimed', cipher_hex = '', iv_hex = '', updated_at = ?
            WHERE id = ?`,
          now,
          row.id,
        );
        claimed += 1;
      } else {
        sql.exec(
          `UPDATE invitation_inventory
              SET state = 'available', device_hash = NULL,
                  issued_at = NULL, updated_at = ?
            WHERE id = ?`,
          now,
          row.id,
        );
        recycled += 1;
      }
    }

    for (const row of sql
      .exec<InvitationRow>(
        `SELECT * FROM invitation_inventory
          WHERE state IN ('broadcast_unknown', 'awaiting_chainlock')`,
      )
      .toArray()) {
      let status;
      try {
        status = await this.chain.getChainLockStatus(row.txid);
      } catch {
        continue;
      }

      if (status.chainLocked && status.height !== null) {
        if (row.state === "broadcast_unknown") {
          this.recordSpend(JSON.parse(row.built_json) as BuiltTx, now);
        }
        sql.exec(
          `UPDATE invitation_inventory
              SET state = 'available', chain_locked_height = ?, updated_at = ?
            WHERE id = ?`,
          status.height,
          now,
          row.id,
        );
        advanced += 1;
        continue;
      }

      if (row.state === "broadcast_unknown" && !status.known) {
        const built = JSON.parse(row.built_json) as BuiltTx;
        const outcome = await this.settleBroadcast(built, now);
        if (outcome.ok) {
          this.recordSpend(built, now);
          sql.exec(
            `UPDATE invitation_inventory
                SET state = 'awaiting_chainlock', updated_at = ? WHERE id = ?`,
            now,
            row.id,
          );
          advanced += 1;
        } else if (!outcome.uncertain) {
          sql.exec(
            `UPDATE invitation_inventory
                SET state = 'failed', cipher_hex = '', iv_hex = '', updated_at = ?
              WHERE id = ?`,
            now,
            row.id,
          );
        }
      }
    }

    const counts = this.invitationCounts();
    const inPipeline = counts.available + counts.preparing;
    let minted = 0;
    for (let i = inPipeline; i < cfg.inventoryTarget; i += 1) {
      const result = await this.mintInvitation(now);
      if (!result.ok) {
        return {
          action: minted > 0 ? "minted" : "blocked",
          detail:
            `${minted} voucher(s) minted; refill stopped: ` + result.detail,
        };
      }
      minted += 1;
    }

    if (minted > 0) {
      return { action: "minted", detail: `${minted} voucher(s) awaiting ChainLock` };
    }
    if (recycled + claimed + advanced > 0) {
      return {
        action: "updated",
        detail: `${advanced} ready, ${recycled} recycled, ${claimed} claimed`,
      };
    }
    return { action: "none", detail: "invitation inventory unchanged" };
  }

  private async mintInvitation(
    now: number,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    const cfg = this.config.invitations;
    const key = await this.key();
    let view: UtxoSnapshot;
    try {
      view = await this.spendableUtxos(key, now);
    } catch (err) {
      return { ok: false, detail: describeError(err) };
    }

    const voucher = await generateVoucherKey(this.config.network);
    let built: BuiltTx;
    try {
      built = await buildInvitationAssetLock({
        key,
        utxos: view.utxos,
        voucherPublicKeyHash: voucher.publicKeyHash,
        satoshis: cfg.amountSats,
      });
    } catch (err) {
      voucher.privateKey.fill(0);
      return { ok: false, detail: describeError(err) };
    }

    const encrypted = await encryptWif(voucher.wif, cfg.secret);
    voucher.privateKey.fill(0);
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO invitation_inventory
        (id, txid, built_json, cipher_hex, iv_hex,
         prospective_identity_id, amount_sats, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'broadcast_unknown', ?, ?)`,
      id,
      built.txid,
      JSON.stringify(built),
      encrypted.cipherHex,
      encrypted.ivHex,
      prospectiveIdentityId(built.txid, 0),
      cfg.amountSats,
      now,
      now,
    );

    const outcome = await this.settleBroadcast(built, now);
    if (outcome.ok) {
      this.recordSpend(built, now);
      this.ctx.storage.sql.exec(
        `UPDATE invitation_inventory
            SET state = 'awaiting_chainlock', updated_at = ? WHERE id = ?`,
        now,
        id,
      );
      return { ok: true };
    }

    this.ctx.storage.sql.exec(
      `UPDATE invitation_inventory
          SET state = ?, cipher_hex = CASE WHEN ? THEN cipher_hex ELSE '' END,
              iv_hex = CASE WHEN ? THEN iv_hex ELSE '' END, updated_at = ?
        WHERE id = ?`,
      outcome.uncertain ? "broadcast_unknown" : "failed",
      outcome.uncertain ? 1 : 0,
      outcome.uncertain ? 1 : 0,
      now,
      id,
    );
    return outcome.uncertain
      ? { ok: true }
      : { ok: false, detail: "asset-lock broadcast rejected" };
  }

  /**
   * Keep enough independent pool coins to absorb bursts, and the collateral
   * coins `mn` keys pay from. Runs from the cron and from the alarm; while
   * there is more to do, it books its own next pass rather than waiting for
   * the cron.
   */
  async maintain(): Promise<MaintenanceResult> {
    return this.serialize(async () => {
      const result = await this.maintainLocked();
      if (result.action === "split" || result.action === "consolidate") {
        await this.scheduleMaintenance(FOLLOW_UP_MS);
      } else if (result.action === "waiting") {
        await this.scheduleMaintenance(CONFIRMATION_POLL_MS);
      }
      return result;
    });
  }

  /** Maintenance between crons, booked by `scheduleMaintenance`. */
  async alarm(): Promise<void> {
    try {
      const result = await this.maintain();
      console.log(`treasury follow-up: ${result.action} — ${result.detail}`);
    } catch (err) {
      // Not rethrown: the runtime would retry at once, and the cron is the
      // retry that already exists.
      console.error(`treasury follow-up failed: ${describeError(err)}`);
    }
  }

  /**
   * Whether this deployment merges coins on its own: for collateral coins,
   * large key payouts, and to keep the wallet tidy. Off wherever
   * `COLLATERAL_COINS` is 0, which is everywhere but testnet.
   */
  private get merging(): boolean {
    return this.config.collateralCoins > 0 && !this.config.dryRun;
  }

  /**
   * Bring the next maintenance pass forward to `delayMs` from now. Best
   * effort: the cron is the fallback, and callers include a payout that has
   * already been broadcast and must still be recorded.
   */
  private async scheduleMaintenance(delayMs: number): Promise<void> {
    if (!this.merging) return;
    try {
      const at = Date.now() + delayMs;
      const booked = await this.ctx.storage.getAlarm();
      if (booked === null || booked > at) await this.ctx.storage.setAlarm(at);
    } catch (err) {
      console.error(`treasury: could not book maintenance: ${describeError(err)}`);
    }
  }

  /**
   * Coins a merge toward `goal` may spend, largest first: every coin below it
   * but the smallest `poolTarget` pool coins, which are kept for payouts.
   * Kept collateral coins go in only when nothing else reaches the goal.
   */
  private mergeMaterial(view: UtxoSnapshot, goal: number): Utxo[] {
    const { spare, material } = this.spareCoins(view, goal);
    const spareSum = spare.reduce((acc, u) => acc + u.satoshis, 0);
    return spareSum >= goal ? spare : material;
  }

  /**
   * Coins below `goal`, largest first, without the kept pool coins
   * (`material`), and without the kept collateral coins too (`spare`).
   */
  private spareCoins(view: UtxoSnapshot, goal: number): { spare: Utxo[]; material: Utxo[] } {
    const cfg = this.config;
    const below = view.utxos
      .filter((u) => u.satoshis < goal)
      .sort((a, b) => b.satoshis - a.satoshis);
    const isPoolCoin = (u: Utxo) =>
      u.satoshis >= cfg.poolUtxoSats && u.satoshis < 2 * cfg.poolUtxoSats;
    const keep = new Set(
      below
        .filter(isPoolCoin)
        .slice(-cfg.poolTarget)
        .map((u) => outpointKey(u.txid, u.outputIndex)),
    );
    const material = below.filter((u) => !keep.has(outpointKey(u.txid, u.outputIndex)));
    // The kept collateral coins are the smallest that qualify; a larger one
    // is an earlier pass's progress toward this goal, and keeps growing.
    const collateral = material.filter((u) => u.satoshis >= COLLATERAL_COIN_SATS);
    const kept = new Set(
      collateral
        .slice(Math.max(0, collateral.length - cfg.collateralCoins))
        .map((u) => outpointKey(u.txid, u.outputIndex)),
    );
    const spare = material.filter((u) => !kept.has(outpointKey(u.txid, u.outputIndex)));
    return { spare, material };
  }

  /**
   * Merge the loose coins — below collateral size, and neither a kept pool
   * coin nor a kept collateral coin — once more than `LOOSE_COINS_MAX` have
   * confirmed, smallest first: what nothing else will spend goes first. Null
   * when the wallet is tidy enough.
   */
  private planTidy(view: UtxoSnapshot): MergePlan | null {
    // A coin of collateral size is no fragment: leave it whole and spendable.
    const loose = this.spareCoins(view, COLLATERAL_COIN_SATS)
      .spare.filter((u) => u.height !== null)
      .sort((a, b) => a.satoshis - b.satoshis);
    if (loose.length <= LOOSE_COINS_MAX || this.config.maxPayoutInputs < 2) return null;
    return { action: "merge", inputs: loose.slice(0, this.config.maxPayoutInputs), reaches: true };
  }

  /**
   * What a merge toward `goal` can do now: merge (perhaps only partway), wait
   * for coins still confirming, or nothing at all.
   */
  private planMerge(view: UtxoSnapshot, goal: number): MergePlan {
    const material = this.mergeMaterial(view, goal);
    // Every material coin is below the goal, so one alone never reaches it.
    const available = material.reduce((acc, u) => acc + u.satoshis, 0);
    if (available < goal) {
      return {
        action: "none",
        detail: `${available} duffs outside the pool cannot reach a ${goal}-duff coin`,
      };
    }
    const confirmed = material.filter((u) => u.height !== null);
    const pending = material.length - confirmed.length;
    const { inputs, reaches } = selectMergeInputs(confirmed, goal, this.config.maxPayoutInputs);
    // Short with every confirmed coin already in: merging part of it now
    // would only add a block. (Fewer than two inputs is never a merge.)
    const stuck = !reaches && (inputs.length < 2 || inputs.length === confirmed.length);
    if (stuck && pending === 0) {
      return {
        action: "none",
        detail: `${available} duffs outside the pool cannot cover a ${goal}-duff coin and its fee`,
      };
    }
    if (stuck) {
      return {
        action: "waiting",
        detail: `waiting for ${pending} coin(s) to confirm before merging a ${goal}-duff coin`,
      };
    }
    return { action: "merge", inputs, reaches };
  }

  /**
   * The largest coin a recent payout needed and no coin yet covers; 0 when
   * there is none. A demand some coin now meets is settled and dropped.
   */
  private mergeDemand(view: UtxoSnapshot): number {
    const sql = this.ctx.storage.sql;
    const largest = Math.max(0, ...view.utxos.map((u) => u.satoshis));
    sql.exec(`DELETE FROM merge_demand WHERE satoshis <= ?`, largest);
    const row = sql
      .exec<{ satoshis: number | null }>(`SELECT MAX(satoshis) AS satoshis FROM merge_demand`)
      .toArray()[0];
    return row?.satoshis ?? 0;
  }

  private async maintainLocked(): Promise<MaintenanceResult> {
    const cfg = this.config;
    const now = Date.now();
    this.prune(now);

    const key = await this.key();
    let view: UtxoSnapshot;
    try {
      view = await this.spendableUtxos(key, now);
    } catch (err) {
      return { action: "blocked", detail: describeError(err) };
    }

    // A kept collateral coin is not throughput: counting it would hide a pool
    // that has actually run low.
    const kept = cfg.collateralCoins > 0 ? COLLATERAL_COIN_SATS : Infinity;
    const pool = view.utxos.filter(
      (u) => u.satoshis >= cfg.poolUtxoSats && u.satoshis < kept,
    );
    if (pool.length >= cfg.poolMin) {
      return this.consolidate(key, view, pool.length, now);
    }

    // Split from the largest coin that is not a kept collateral coin. When none
    // can fund a refill, merging small coins makes one (the follow-up pass
    // splits it); only when that cannot help either fall back to a collateral
    // coin, since the public faucet running dry is worse than an mn payout
    // waiting.
    const descending = [...view.utxos].sort((a, b) => b.satoshis - a.satoshis);
    const splittable = descending.find(
      (u) => u.satoshis < kept && u.satoshis * 0.99 >= 2 * cfg.poolUtxoSats,
    );
    if (!splittable && this.merging) {
      // Enough for two pool coins after the split's fee headroom. Only whether
      // a merge can happen depends on it: one sweeps up to `maxPayoutInputs`
      // coins (all below this size, so never a collateral coin) regardless.
      const plan = this.planMerge(view, Math.ceil((2 * cfg.poolUtxoSats) / 0.99));
      if (plan.action === "merge") return this.merge(key, plan.inputs, plan.reaches, now);
    }
    const biggest = splittable ?? descending[0];
    if (!biggest) {
      return { action: "blocked", detail: "no spendable coins" };
    }

    const wanted = cfg.poolTarget - pool.length;
    // Leave headroom for the fee; buildSplit re-checks exactly.
    const affordable = Math.floor((biggest.satoshis * 0.99) / cfg.poolUtxoSats);
    const count = Math.min(wanted, affordable);
    if (count < 2) {
      return {
        action: "blocked",
        detail: `largest coin (${biggest.satoshis} duffs) cannot fund 2 pool coins of ${cfg.poolUtxoSats}`,
      };
    }

    if (cfg.dryRun) {
      return { action: "none", detail: `dry run: would split into ${count}` };
    }

    let built: BuiltTx;
    try {
      built = await buildSplit({
        key,
        utxos: [biggest],
        count,
        perOutputSats: cfg.poolUtxoSats,
      });
    } catch (err) {
      return { action: "blocked", detail: describeError(err) };
    }

    const outcome = await this.settleBroadcast(built, now);
    if (!outcome.ok) {
      return { action: "blocked", detail: "split broadcast could not be confirmed" };
    }

    // recordSpend runs only after a confirmed-accepted broadcast.
    this.recordSpend(built, now);
    return {
      action: "split",
      detail: `split into ${count} coins of ${cfg.poolUtxoSats} duffs`,
      txid: built.txid,
    };
  }

  /**
   * Merge small coins into a collateral coin — or into a larger one a recent
   * payout asked for (see `mergeDemand`) — in one transaction whenever
   * `maxPayoutInputs` confirmed coins can reach it.
   *
   * The smallest `poolTarget` pool coins are left for payouts, and nothing
   * happens unless the rest could actually reach the goal. A merge spends
   * confirmed coins only (see `selectInputs`), so when the coins it needs are
   * still confirming the result is `waiting`, and maintenance looks again
   * shortly. When even `maxPayoutInputs` of the largest confirmed coins fall
   * short, they are merged anyway; a later pass finishes the job once that
   * merge confirms.
   */
  private async consolidate(
    key: FaucetKey,
    view: UtxoSnapshot,
    poolCount: number,
    now: number,
  ): Promise<MaintenanceResult> {
    const cfg = this.config;
    const poolNote = `${poolCount} pool coins available (min ${cfg.poolMin})`;
    const ready = view.utxos.filter((u) => u.satoshis >= COLLATERAL_COIN_SATS).length;
    const demand = this.mergeDemand(view);
    // Largest first: a coin that meets the demand is a collateral coin too.
    const goals = [demand, ready < cfg.collateralCoins ? COLLATERAL_COIN_SATS : 0]
      .filter((g) => g > 0)
      .sort((a, b) => b - a);
    let plan: MergePlan = { action: "none", detail: "nothing to merge toward" };
    for (const goal of goals) {
      plan = this.planMerge(view, goal);
      if (plan.action !== "none") break;
      if (goal === demand) {
        // Out of reach now: drop it rather than let it hold up a collateral
        // coin. A retry that still cannot be paid asks again.
        this.ctx.storage.sql.exec(`DELETE FROM merge_demand WHERE satoshis >= ?`, demand);
      }
    }
    // Nothing to build: keep the wallet to a handful of coins instead.
    if (plan.action === "none" && this.merging) plan = this.planTidy(view) ?? plan;
    if (plan.action !== "merge") {
      return { action: plan.action, detail: `${poolNote}; ${plan.detail}` };
    }
    return this.merge(key, plan.inputs, plan.reaches, now);
  }

  /** Build, broadcast and record one merge of `inputs` into a single coin. */
  private async merge(
    key: FaucetKey,
    inputs: Utxo[],
    reaches: boolean,
    now: number,
  ): Promise<MaintenanceResult> {
    if (this.config.dryRun) {
      return { action: "none", detail: `dry run: would consolidate ${inputs.length} coins` };
    }

    let built: BuiltTx;
    try {
      built = await buildConsolidation({ key, inputs });
    } catch (err) {
      return { action: "blocked", detail: describeError(err) };
    }
    const outcome = await this.settleBroadcast(built, now);
    if (!outcome.ok) {
      return { action: "blocked", detail: "consolidation broadcast could not be confirmed" };
    }
    this.recordSpend(built, now);
    return {
      action: "consolidate",
      detail:
        `merged ${inputs.length} coins into ${built.ownOutputs[0].satoshis} duffs` +
        (reaches ? "" : "; more merging once it confirms"),
      txid: built.txid,
    };
  }
}

/**
 * A physically separate actor for invitation money and state.
 *
 * It intentionally reuses Treasury's transaction and recovery machinery, but
 * resolves its signing key, network and providers from the invitation-specific
 * bindings. The public testnet faucet can therefore expose real-DASH vouchers
 * without either treasury ever selecting the other one's coins.
 */
export class InvitationTreasury extends Treasury {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, resolveInvitationTreasuryConfig(env));
  }
}
