import { ProviderSpec } from "../config";
import { describeError } from "../errors";
import { DapiProvider } from "./dapi";
import { EvonodeDirectory, EvonodeStore } from "./evonodes";
import { socketFetch } from "./socket";
import { DashRpcProvider } from "./dashrpc";
import { HyphenProvider } from "./hyphen";
import { InsightProvider } from "./insight";
import {
  BroadcastFailure,
  ChainLockStatus,
  ChainProvider,
  Utxo,
  classifyBroadcastError,
  isAlreadyKnown,
} from "./types";

export type { Utxo } from "./types";

/** Per-request budget for a single provider call. */
const TIMEOUT_MS = 2500;
/**
 * A UTXO listing grows with the coin count (~240 KB for the testnet faucet's
 * ~870 coins); under the 2.5 s read budget its slow tail meant 503s.
 */
const UTXO_TIMEOUT_MS = 8000;
/**
 * Broadcasts get a longer budget than reads. A timeout here is *ambiguous* —
 * the node may have accepted the transaction and simply failed to answer — and
 * resolving that ambiguity is expensive, so it is worth waiting to avoid it.
 */
const BROADCAST_TIMEOUT_MS = 8000;
/** Core's verbose transaction lookup is slower than the lightweight reads. */
const CHAINLOCK_TIMEOUT_MS = 10_000;
/** A provider further behind the best tip than this is not trusted for reads. */
const MAX_LAG_BLOCKS = 10;
/** Evonodes asked per operation, drawn at random from the directory. */
const EVONODE_SAMPLE = 3;
/**
 * Evonodes asked when the whole first sample is dead. A black-holed connect may
 * outlive its deadline, and a Worker has six connection slots: 3 + 1, and the
 * list refresh `sample` may start, leave one for the UTXO read that follows.
 */
const EVONODE_RESAMPLE = 1;

export interface ProviderStatus {
  name: string;
  ok: boolean;
  height: number | null;
  error: string | null;
}

export interface UtxoSnapshot {
  utxos: Utxo[];
  /** Provider the UTXO set came from. */
  source: string;
  /** Best height seen across all providers. */
  tipHeight: number;
  statuses: ProviderStatus[];
  /** Set when no provider answered and this is the last good set, fetched then. */
  cachedAt?: number;
  /** With `cachedAt`: the best tip the failed survey could still vouch for. */
  liveTipHeight?: number | null;
}

export interface BroadcastResult {
  txid: string;
  /** Providers that accepted, or reported the transaction as already known. */
  accepted: string[];
  /** Providers that definitively rejected it: the transaction is not theirs. */
  rejected: string[];
  /** Providers whose outcome is unknown — timeout, 5xx, dropped connection. */
  ambiguous: string[];
}

export class AllProvidersFailedError extends Error {
  constructor(
    readonly operation: string,
    readonly errors: string[],
    /** The providers as surveyed, when the failure came after a survey. */
    readonly statuses?: ProviderStatus[],
    /** The vetted tip of that survey, when one was found. */
    readonly tipHeight?: number | null,
  ) {
    super(`all providers failed for ${operation}: ${errors.join(" | ")}`);
    this.name = "AllProvidersFailedError";
  }
}

function build(spec: Exclude<ProviderSpec, { kind: "evonodes" }>): ChainProvider {
  switch (spec.kind) {
    case "hyphen":
      return new HyphenProvider(spec.url);
    case "insight":
      return new InsightProvider(spec.url);
    case "dashrpc":
      return new DashRpcProvider(spec.url);
    case "dapi":
      return new DapiProvider(spec.url);
  }
}

/**
 * Fans reads across every configured explorer and fails over on error or
 * staleness. Broadcast goes to all relay-capable providers at once, which both
 * removes the single point of failure and improves propagation.
 */
export class ChainClient {
  /** Fixed providers asked on every operation. */
  private readonly primary: ChainProvider[] = [];
  /** Asked only when no primary DAPI source answered (the DCG seed gateways). */
  private readonly fallback: ChainProvider[] = [];
  private readonly evonodes?: {
    directory: EvonodeDirectory;
    transport: (url: string, init: RequestInit) => Promise<Response>;
    providers: Map<string, DapiProvider>;
  };

  constructor(specs: ProviderSpec[], evonodeStore?: EvonodeStore) {
    for (const spec of specs) {
      if (spec.kind === "evonodes") {
        this.evonodes = {
          directory: new EvonodeDirectory(spec.network, Date.now, evonodeStore),
          transport: spec.transport === "fetch" ? (url, init) => fetch(url, init) : socketFetch,
          providers: new Map(),
        };
      } else {
        (spec.fallback ? this.fallback : this.primary).push(build(spec));
      }
    }
  }

  private signal(ms = TIMEOUT_MS): AbortSignal {
    return AbortSignal.timeout(ms);
  }

  /** The fixed primaries plus a fresh random sample of evonodes. */
  private async active(): Promise<ChainProvider[]> {
    return [...this.primary, ...this.sampleEvonodes(EVONODE_SAMPLE)];
  }

  private sampleEvonodes(count: number, asked: ChainProvider[] = []): ChainProvider[] {
    if (!this.evonodes) return [];
    const { directory, transport, providers } = this.evonodes;
    const exclude = asked.flatMap((p) => (p instanceof DapiProvider ? [p.origin] : []));
    return directory.sample(count, exclude).map((origin) => {
      let provider = providers.get(origin);
      if (!provider) {
        provider = new DapiProvider(origin, transport);
        providers.set(origin, provider);
      }
      return provider;
    });
  }

  /** Bench an evonode that failed, so the next sample skips it for a while. */
  private bench(provider: ChainProvider): void {
    if (provider instanceof DapiProvider && this.evonodes?.providers.get(provider.origin) === provider) {
      this.evonodes.directory.bench(provider.origin);
    }
  }

  private static isDapi(provider: ChainProvider): boolean {
    return provider instanceof DapiProvider;
  }

  /**
   * Sampled evonodes are arbitrary third parties, unlike the configured
   * explorers and gateways. They relay, and they vote on the tip, but no
   * single one of them is ever the authority for a decision about money.
   */
  private isEvonode(provider: ChainProvider): boolean {
    return (
      provider instanceof DapiProvider &&
      this.evonodes?.providers.get(provider.origin) === provider
    );
  }

  /**
   * The best-known tip. Configured providers count individually; the sampled
   * evonodes cast one vote, their median, so a single node reporting a wild
   * height cannot make every trusted UTXO source look stale. Evonodes far
   * above that median are benched.
   */
  private tipHeight(providers: ChainProvider[], statuses: ProviderStatus[]): number | null {
    const trusted: number[] = [];
    const sampled: Array<{ provider: ChainProvider; height: number }> = [];
    for (const [i, provider] of providers.entries()) {
      const height = statuses[i].height;
      if (height === null) continue;
      if (this.isEvonode(provider)) sampled.push({ provider, height });
      else trusted.push(height);
    }
    const candidates = [...trusted];
    if (sampled.length > 1) {
      const sorted = sampled.map((s) => s.height).sort((a, b) => a - b);
      const median = sorted[Math.floor((sorted.length - 1) / 2)];
      candidates.push(median);
      for (const s of sampled) if (s.height > median + MAX_LAG_BLOCKS) this.bench(s.provider);
    } else if (sampled.length === 1) {
      // A lone answer is not a median: it may lead the configured providers by
      // at most the lag allowance, so it cannot by itself make them look stale.
      const [only] = sampled;
      candidates.push(
        trusted.length > 0 ? Math.min(only.height, Math.max(...trusted) + MAX_LAG_BLOCKS) : only.height,
      );
    }
    return candidates.length > 0 ? Math.max(...candidates) : null;
  }

  /** `timedOut`, when given, collects the providers whose probe hit its deadline. */
  private async heights(providers: ChainProvider[], timedOut?: Set<ChainProvider>): Promise<ProviderStatus[]> {
    return Promise.all(
      providers.map(async (p): Promise<ProviderStatus> => {
        const signal = this.signal();
        try {
          const height = await p.getHeight(signal);
          return { name: p.name, ok: true, height, error: null };
        } catch (err) {
          this.bench(p);
          if (signal.aborted) timedOut?.add(p);
          return { name: p.name, ok: false, height: null, error: describeError(err) };
        }
      }),
    );
  }

  /**
   * Heights from the active providers, in parallel. When no DAPI source among
   * them answered, the fallbacks and one more evonode are asked together,
   * the fallbacks first so that they get the free connection slots. Never
   * throws. `providers` is index-aligned with `statuses`.
   */
  private async surveyWith(
    timedOut?: Set<ChainProvider>,
  ): Promise<{ providers: ChainProvider[]; statuses: ProviderStatus[] }> {
    const providers = await this.active();
    const statuses = await this.heights(providers, timedOut);
    const dapiAnswered = providers.some((p, i) => ChainClient.isDapi(p) && statuses[i].ok);
    if (dapiAnswered) return { providers, statuses };
    const second = [
      ...this.fallback,
      ...this.sampleEvonodes(EVONODE_RESAMPLE, providers),
    ];
    return {
      providers: [...providers, ...second],
      statuses: [...statuses, ...(await this.heights(second, timedOut))],
    };
  }

  /** Heights from every provider asked. Never throws. */
  async survey(): Promise<ProviderStatus[]> {
    return (await this.surveyWith()).statuses;
  }

  /**
   * Confirmed UTXOs for `address`, from the first healthy provider that is not
   * lagging the best-known tip. Refusing to read from a stale provider is what
   * stops us from spending coins that another provider already knows are gone.
   */
  async getUtxos(address: string): Promise<UtxoSnapshot> {
    const timedOut = new Set<ChainProvider>();
    const { providers, statuses } = await this.surveyWith(timedOut);
    // A UTXO source that failed the survey quickly gets one more height probe:
    // it is usually the only one, and one dropped request should not take it
    // out. One that timed out does not, for the same reason as below.
    await Promise.all(
      providers.map(async (provider, i) => {
        if (!provider.canReadUtxos || statuses[i].ok || timedOut.has(provider)) return;
        try {
          const height = await provider.getHeight(this.signal());
          statuses[i] = { name: provider.name, ok: true, height, error: null };
        } catch (err) {
          statuses[i] = { ...statuses[i], error: describeError(err) };
        }
      }),
    );
    const tipHeight = this.tipHeight(providers, statuses);
    if (tipHeight === null) {
      throw new AllProvidersFailedError(
        "getHeight",
        statuses.map((s) => s.error ?? "unknown"),
        statuses,
      );
    }

    const errors: string[] = [];
    const eligible: number[] = [];
    // statuses is index-aligned with providers. Matching by name instead would
    // collapse two providers of the same kind.
    for (const [i, provider] of providers.entries()) {
      if (!provider.canReadUtxos) continue;
      const status = statuses[i];
      if (!status.ok || status.height === null) {
        errors.push(`${provider.name}: unreachable`);
        continue;
      }
      const lag = tipHeight - status.height;
      if (lag > MAX_LAG_BLOCKS) {
        errors.push(`${provider.name}: ${lag} blocks behind tip`);
        continue;
      }
      eligible.push(i);
    }

    // A quick failure (a 5xx blip) earns that provider one more try, once,
    // which matters most where it is the only UTXO source. A timeout does not:
    // asking again would only double the wait while the Treasury is held.
    let retried = false;
    const listingFailures = new Map<number, string>();
    for (let i = 0; i < eligible.length; i++) {
      const provider = providers[eligible[i]];
      const signal = this.signal(UTXO_TIMEOUT_MS);
      try {
        const utxos = await provider.getUtxos(address, signal);
        return { utxos, source: provider.name, tipHeight, statuses };
      } catch (err) {
        errors.push(describeError(err));
        listingFailures.set(eligible[i], describeError(err));
        // Ask the signal, not the error: a deadline that fires mid-body can
        // surface under a different error name than one that fires in fetch.
        if (!retried && !signal.aborted) {
          retried = true;
          i--;
        }
      }
    }

    // A source that answered the height check but not the listing is still the
    // one failing, and status should say so.
    const reported = statuses.map((status, i) => {
      const failure = listingFailures.get(i);
      return failure === undefined ? status : { ...status, ok: false, error: `UTXO listing: ${failure}` };
    });
    throw new AllProvidersFailedError("getUtxos", errors, reported, tipHeight);
  }

  /**
   * Broadcast to every relay-capable provider at once. Never throws: the caller
   * needs the accepted/rejected/ambiguous split to decide whether the inputs
   * are safe to reuse.
   */
  async broadcast(rawHex: string, expectedTxid: string): Promise<BroadcastResult> {
    const relays = (await this.active()).filter((p) => p.canBroadcast);
    if (relays.length === 0 && this.fallback.length === 0) {
      throw new Error("no broadcast-capable providers configured");
    }

    const result: BroadcastResult = {
      txid: expectedTxid,
      accepted: [],
      rejected: [],
      ambiguous: [],
    };
    const unvouched: string[] = [];
    await this.relay(relays, rawHex, expectedTxid, result, unvouched);
    // Same bytes, same txid: asking the seeds as well can never double-pay,
    // so they get it whenever no configured relay took it.
    if (result.accepted.length === 0) {
      await this.relay(this.fallback.filter((p) => p.canBroadcast), rawHex, expectedTxid, result, unvouched);
    }
    // Evonode acceptance alone is not proof the transaction is live: an
    // honest-looking reply costs a hostile node nothing. Unvouched, it is
    // ambiguous — which locks the inputs, the safe direction — rather than a
    // success the faucet would report to the user.
    if (result.accepted.length > 0) result.accepted.push(...unvouched);
    else result.ambiguous.push(...unvouched.map((name) => `${name}: accepted, unvouched by a configured relay`));
    return result;
  }

  private async relay(
    relays: ChainProvider[],
    rawHex: string,
    expectedTxid: string,
    result: BroadcastResult,
    unvouched: string[],
  ): Promise<void> {
    const settled = await Promise.allSettled(
      relays.map((p) => p.broadcast(rawHex, this.signal(BROADCAST_TIMEOUT_MS))),
    );

    for (const [i, outcome] of settled.entries()) {
      const name = relays[i].name;
      const evonode = this.isEvonode(relays[i]);
      if (outcome.status === "fulfilled") {
        // DAPI answers with the txid it computed; any other one is a node
        // that did not take our transaction.
        if (evonode && outcome.value.toLowerCase() !== expectedTxid.toLowerCase()) {
          this.bench(relays[i]);
          result.ambiguous.push(`${name}: answered with txid ${outcome.value}`);
        } else {
          (evonode ? unvouched : result.accepted).push(name);
        }
        continue;
      }
      const message = describeError(outcome.reason);
      if (isAlreadyKnown(message)) {
        (evonode ? unvouched : result.accepted).push(name);
        continue;
      }
      const kind: BroadcastFailure = classifyBroadcastError(message);
      if (kind !== "rejected") this.bench(relays[i]);
      (kind === "rejected" ? result.rejected : result.ambiguous).push(
        `${name}: ${message}`,
      );
    }
  }

  /**
   * Ask every provider whether it knows a transaction.
   *
   * Returns true if any does, false if at least one answered "no" and none said
   * yes, and null when nobody could answer — the caller must treat null as
   * "still unknown", never as "absent".
   */
  async anyKnowsTx(txid: string): Promise<boolean | null> {
    const first = await this.knowsTx(await this.active(), txid);
    if (first !== null || this.fallback.length === 0) return first;
    return this.knowsTx(this.fallback, txid);
  }

  private async knowsTx(providers: ChainProvider[], txid: string): Promise<boolean | null> {
    const settled = await Promise.allSettled(
      providers.map((p) => p.hasTx(txid, this.signal())),
    );
    let answered = false;
    for (const [i, outcome] of settled.entries()) {
      if (outcome.status !== "fulfilled") continue;
      // "Yes" settles an ambiguous broadcast as live, so it must come from a
      // configured provider. An evonode's "no" only ever keeps inputs locked.
      if (outcome.value && !this.isEvonode(providers[i])) return true;
      if (!outcome.value) answered = true;
    }
    return answered ? false : null;
  }

  /** Coinbase or not, from the first provider that can answer. */
  async isCoinbase(txid: string): Promise<boolean> {
    // Configured providers first; a sampled evonode answers only when none of
    // them could.
    const sampled = (await this.active()).filter((p) => this.isEvonode(p));
    const capable = [...this.primary, ...this.fallback, ...sampled].filter(
      (provider) => provider.isCoinbase,
    );
    const errors: string[] = [];
    for (const provider of capable) {
      try {
        return await provider.isCoinbase!(txid, this.signal());
      } catch (err) {
        errors.push(describeError(err));
      }
    }
    throw new AllProvidersFailedError(
      "isCoinbase",
      errors.length > 0 ? errors : ["no provider can look up transactions"],
    );
  }

  /** ChainLock status from the first Core RPC provider that can answer. */
  async getChainLockStatus(txid: string): Promise<ChainLockStatus> {
    // Never a sampled evonode: this status marks invitation vouchers usable,
    // or failed (destroying their keys), so it comes from configured
    // providers only.
    const capable = [...this.primary, ...this.fallback].filter(
      (provider) => provider.getChainLockStatus,
    );
    const errors: string[] = [];
    for (const provider of capable) {
      try {
        return await provider.getChainLockStatus!(
          txid,
          this.signal(CHAINLOCK_TIMEOUT_MS),
        );
      } catch (err) {
        errors.push(describeError(err));
      }
    }
    throw new AllProvidersFailedError(
      "getChainLockStatus",
      errors.length > 0 ? errors : ["no Core RPC provider configured"],
    );
  }
}
