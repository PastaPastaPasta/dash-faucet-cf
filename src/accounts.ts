/**
 * People who signed in, and redemption codes, stored in the Treasury's SQLite.
 *
 * Everything here is synchronous SQL with no `await`, so the Durable Object's
 * single thread makes each call atomic without the spending lock — except code
 * redemption, which the Treasury runs inside its payout lock so a code's cap
 * and the payout it allows are decided together.
 */

import { bytesToHex } from "./keys";

export type CodeKind = "event" | "voucher";

/** A signed-in person: `google:<sub>` or `github:<numeric id>`. */
export interface Identity {
  id: string;
  provider: "google" | "github";
  email: string;
  name: string;
  /** GitHub login, for display. */
  login?: string;
  /**
   * The email domain the provider verified at this sign-in: the Workspace
   * domain for Google (its `hd` claim), or for GitHub only when the account
   * has a verified address there. Absent otherwise.
   */
  verifiedDomain?: string;
}

export interface CodeInfo {
  id: string;
  code: string;
  kind: CodeKind;
  label: string;
  amountSats: number;
  maxRedemptions: number;
  redemptions: number;
  expiresAt: number | null;
  disabled: boolean;
  batch: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  /** Admin who last edited, disabled or re-enabled it; null if never. */
  updatedBy: string | null;
}

export interface CodeRow {
  [key: string]: string | number | null;
  id: string;
  code: string;
  code_key: string;
  kind: string;
  label: string;
  amount_sats: number;
  max_redemptions: number;
  redemptions: number;
  expires_at: number | null;
  disabled: number;
  batch: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  updated_by: string | null;
}

export interface Redemption {
  address: string;
  txid: string;
  satoshis: number;
  createdAt: number;
}

export function migrateAccounts(
  sql: SqlStorage,
  opts: { selfServeKeysExpire: boolean; adminKeyTtlMs: number; now?: number },
): void {
  const now = opts.now ?? Date.now();
  sql.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT    PRIMARY KEY,
      provider      TEXT    NOT NULL,
      email         TEXT    NOT NULL,
      name          TEXT    NOT NULL,
      login         TEXT,
      created_at    INTEGER NOT NULL,
      last_login_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS codes (
      id              TEXT    PRIMARY KEY,
      code            TEXT    NOT NULL,
      code_key        TEXT    NOT NULL UNIQUE,
      kind            TEXT    NOT NULL,
      label           TEXT    NOT NULL,
      amount_sats     INTEGER NOT NULL,
      max_redemptions INTEGER NOT NULL,
      redemptions     INTEGER NOT NULL DEFAULT 0,
      expires_at      INTEGER,
      disabled        INTEGER NOT NULL DEFAULT 0,
      batch           TEXT,
      created_by      TEXT    NOT NULL,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    -- Audit log as well as the once-per-address check; never pruned. No IPs:
    -- an event behind one venue NAT must not be limited to one attendee.
    CREATE TABLE IF NOT EXISTS code_redemptions (
      code_id    TEXT    NOT NULL,
      address    TEXT    NOT NULL,
      txid       TEXT    NOT NULL,
      satoshis   INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS code_redemptions_address ON code_redemptions (code_id, address);
    CREATE INDEX IF NOT EXISTS code_redemptions_created ON code_redemptions (created_at);
  `);

  const keyColumns = new Set(
    sql
      .exec<{ name: string }>(`PRAGMA table_info(api_keys)`)
      .toArray()
      .map((row) => row.name),
  );
  // Keys minted before login existed have no owner; they are admin keys.
  if (!keyColumns.has("owner")) sql.exec(`ALTER TABLE api_keys ADD COLUMN owner TEXT`);
  if (!keyColumns.has("expires_at")) sql.exec(`ALTER TABLE api_keys ADD COLUMN expires_at INTEGER`);
  // Who minted or revoked a key: an owner (self-serve) or an admin identity.
  if (!keyColumns.has("created_by")) sql.exec(`ALTER TABLE api_keys ADD COLUMN created_by TEXT`);
  if (!keyColumns.has("revoked_by")) sql.exec(`ALTER TABLE api_keys ADD COLUMN revoked_by TEXT`);
  // An admin's per-key daily limit in sats; null means the identity's default.
  if (!keyColumns.has("day_sats")) sql.exec(`ALTER TABLE api_keys ADD COLUMN day_sats INTEGER`);
  // What each person's last sign-in verified. Every Google sign-in so far
  // passed the Workspace `hd` check, so its address's domain is verified;
  // GitHub accounts are verified at their next sign-in.
  const userColumns = new Set(
    sql
      .exec<{ name: string }>(`PRAGMA table_info(users)`)
      .toArray()
      .map((row) => row.name),
  );
  if (!userColumns.has("verified_domain")) {
    sql.exec(`ALTER TABLE users ADD COLUMN verified_domain TEXT`);
    sql.exec(
      `UPDATE users SET verified_domain = lower(substr(email, instr(email, '@') + 1))
        WHERE provider = 'google' AND instr(email, '@') > 0`,
    );
  }
  // The first key of a rotation chain, so a key's own allowance survives rotating it.
  if (!keyColumns.has("pool_id")) sql.exec(`ALTER TABLE api_keys ADD COLUMN pool_id TEXT`);
  const codeColumns = new Set(
    sql
      .exec<{ name: string }>(`PRAGMA table_info(codes)`)
      .toArray()
      .map((row) => row.name),
  );
  if (!codeColumns.has("updated_by")) sql.exec(`ALTER TABLE codes ADD COLUMN updated_by TEXT`);
  sql.exec(`CREATE INDEX IF NOT EXISTS api_keys_owner ON api_keys (owner)`);
  // Self-serve keys follow the current policy: when they no longer expire,
  // neither do the live ones issued while they did. A key that already
  // expired stays expired; its owner was told so.
  if (!opts.selfServeKeysExpire) {
    sql.exec(
      `UPDATE api_keys SET expires_at = NULL
        WHERE owner IS NOT NULL AND expires_at > ? AND revoked_at IS NULL`,
      now,
    );
  }
  // Admin-minted keys (no owner) never outlive the admin key lifetime: a key
  // with no expiry, or a later one than the current setting allows, gets
  // `now + ADMIN_KEY_TTL_DAYS`. Re-running it moves nothing already inside.
  const adminCap = now + opts.adminKeyTtlMs;
  sql.exec(
    `UPDATE api_keys SET expires_at = ?
      WHERE owner IS NULL AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
    adminCap,
    adminCap,
  );
}

export function upsertUser(sql: SqlStorage, who: Identity, now: number): void {
  sql.exec(
    `INSERT INTO users (id, provider, email, name, login, created_at, last_login_at, verified_domain)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name,
       login = excluded.login, last_login_at = excluded.last_login_at,
       verified_domain = excluded.verified_domain`,
    who.id,
    who.provider,
    who.email,
    who.name,
    who.login ?? null,
    now,
    now,
    who.verifiedDomain ?? null,
  );
}

// --- codes -------------------------------------------------------------------

/** What a code is matched on: case, spaces and dashes never matter. */
export function codeKey(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** A typeable event code: letters, digits and dashes, 4–32 characters. */
export function isEventCode(display: string): boolean {
  return /^[A-Z0-9][A-Z0-9-]{2,30}[A-Z0-9]$/.test(display) && codeKey(display).length >= 4;
}

/** Crockford base32: no I, L, O or U to misread. */
const VOUCHER_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `XXXX-XXXX-XXXX`: 60 random bits, far past guessing at captcha speed. */
export function generateVoucherCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((b) => VOUCHER_ALPHABET[b & 31]);
  return [0, 4, 8].map((i) => chars.slice(i, i + 4).join("")).join("-");
}

function randomId(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(6)));
}

export const INVALID_CODE = "Invalid, expired or fully redeemed code";

/** The normalized key for a `code`/`promoCode` field, or the error to send. */
export function parseCodeField(value: unknown): { key: string } | { error: string } | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 64) return { error: "code must be a string" };
  const key = codeKey(value);
  return key.length >= 4 ? { key } : { error: INVALID_CODE };
}

function codeInfo(row: CodeRow): CodeInfo {
  return {
    id: row.id,
    code: row.code,
    kind: row.kind as CodeKind,
    label: row.label,
    amountSats: row.amount_sats,
    maxRedemptions: row.max_redemptions,
    redemptions: row.redemptions,
    expiresAt: row.expires_at,
    disabled: row.disabled !== 0,
    batch: row.batch,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

export interface NewCodes {
  kind: CodeKind;
  /** Display forms, already validated. */
  codes: string[];
  label: string;
  amountSats: number;
  maxRedemptions: number;
  expiresAt: number | null;
  createdBy: string;
}

/** Inserts every code or none; reports the first one that already exists. */
export function createCodes(
  sql: SqlStorage,
  input: NewCodes,
  now: number,
): { ok: true; codes: CodeInfo[] } | { ok: false; conflict: string } {
  for (const code of input.codes) {
    const taken = sql
      .exec(`SELECT 1 FROM codes WHERE code_key = ?`, codeKey(code))
      .toArray();
    if (taken.length > 0) return { ok: false, conflict: code };
  }
  const batch = input.codes.length > 1 ? randomId() : null;
  const ids: string[] = [];
  for (const code of input.codes) {
    const id = randomId();
    ids.push(id);
    sql.exec(
      `INSERT INTO codes (id, code, code_key, kind, label, amount_sats, max_redemptions,
         expires_at, batch, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      code,
      codeKey(code),
      input.kind,
      input.label,
      input.amountSats,
      input.maxRedemptions,
      input.expiresAt,
      batch,
      input.createdBy,
      now,
      now,
    );
  }
  return { ok: true, codes: ids.map((id) => getCode(sql, id)!) };
}

export function getCode(sql: SqlStorage, id: string): CodeInfo | null {
  const row = sql.exec<CodeRow>(`SELECT * FROM codes WHERE id = ?`, id).toArray()[0];
  return row ? codeInfo(row) : null;
}

export function listCodes(sql: SqlStorage): CodeInfo[] {
  return sql
    .exec<CodeRow>(`SELECT * FROM codes ORDER BY created_at DESC, code`)
    .toArray()
    .map(codeInfo);
}

export function listRedemptions(sql: SqlStorage, codeId: string): Redemption[] {
  return sql
    .exec<{ address: string; txid: string; satoshis: number; created_at: number }>(
      `SELECT address, txid, satoshis, created_at FROM code_redemptions
        WHERE code_id = ? ORDER BY created_at DESC LIMIT 500`,
      codeId,
    )
    .toArray()
    .map((r) => ({ address: r.address, txid: r.txid, satoshis: r.satoshis, createdAt: r.created_at }));
}

export interface CodePatch {
  label?: string;
  amountSats?: number;
  maxRedemptions?: number;
  expiresAt?: number | null;
  disabled?: boolean;
}

export function updateCode(
  sql: SqlStorage,
  id: string,
  patch: CodePatch,
  by: string,
  now: number,
): CodeInfo | null {
  const current = getCode(sql, id);
  if (!current) return null;
  sql.exec(
    `UPDATE codes SET label = ?, amount_sats = ?, max_redemptions = ?, expires_at = ?,
       disabled = ?, updated_at = ?, updated_by = ? WHERE id = ?`,
    patch.label ?? current.label,
    patch.amountSats ?? current.amountSats,
    patch.maxRedemptions ?? current.maxRedemptions,
    patch.expiresAt === undefined ? current.expiresAt : patch.expiresAt,
    (patch.disabled ?? current.disabled) ? 1 : 0,
    now,
    by,
    id,
  );
  return getCode(sql, id);
}

type CodeCheck =
  | { ok: true; code: CodeRow }
  | { ok: false; reason: "invalid" | "used" };

/**
 * Whether `key` may pay `address` right now: once per address per code.
 * Unknown, disabled, expired and fully redeemed codes are deliberately
 * indistinguishable, so the endpoint is no oracle for which codes exist.
 */
export function checkCode(
  sql: SqlStorage,
  key: string,
  address: string,
  now: number,
): CodeCheck {
  const row = sql.exec<CodeRow>(`SELECT * FROM codes WHERE code_key = ?`, key).toArray()[0];
  if (
    !row ||
    row.disabled !== 0 ||
    (row.expires_at !== null && row.expires_at <= now) ||
    row.redemptions >= row.max_redemptions
  ) {
    return { ok: false, reason: "invalid" };
  }
  const prior = sql
    .exec(
      `SELECT 1 FROM code_redemptions WHERE code_id = ? AND address = ? LIMIT 1`,
      row.id,
      address,
    )
    .toArray();
  return prior.length > 0 ? { ok: false, reason: "used" } : { ok: true, code: row };
}

/** What every code together has paid since `since`. */
export function codeSatsSince(sql: SqlStorage, since: number): number {
  const row = sql
    .exec<{ total: number | null }>(
      `SELECT SUM(satoshis) AS total FROM code_redemptions WHERE created_at >= ? AND uncapped = 0`,
      since,
    )
    .toArray()[0];
  return row?.total ?? 0;
}

export function recordRedemption(
  sql: SqlStorage,
  code: CodeRow,
  address: string,
  txid: string,
  satoshis: number,
  now: number,
  uncapped = false,
): void {
  sql.exec(
    `INSERT INTO code_redemptions (code_id, address, txid, satoshis, created_at, uncapped)
     VALUES (?, ?, ?, ?, ?, ?)`,
    code.id,
    address,
    txid,
    satoshis,
    now,
    uncapped ? 1 : 0,
  );
  sql.exec(`UPDATE codes SET redemptions = redemptions + 1 WHERE id = ?`, code.id);
}
