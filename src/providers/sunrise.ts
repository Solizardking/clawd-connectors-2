/**
 * Clawd Connectors — Sunrise
 * Read-only client for the Sunrise (Backpack Securities tokenized equities)
 * snapshot served by the Sun board at https://sun.clawdcompute.us/api/sunrise
 * — the same snapshot the equities MCP's equities_sunrise_* tools read.
 * The snapshot carries its own generatedAt timestamp; callers should surface
 * staleness rather than treat prices as live.
 */
import { BaseConnector } from './base.js';
import type { ProviderConfig, ProviderStatus } from '../types.js';

const SUNRISE_REST_BASE = 'https://sun.clawdcompute.us';
// Match the upstream board's 45-second cache; do not pin market data forever.
const SNAPSHOT_CACHE_MS = 45_000;
const MAX_FUTURE_SKEW_MS = 30_000;
const STATUS_MAX_AGE_SECONDS = 120;

function snapshotAge(generatedAt: string): number {
  const timestamp = Date.parse(generatedAt);
  const now = Date.now();
  if (!Number.isFinite(timestamp) || timestamp > now + MAX_FUTURE_SKEW_MS) {
    throw new Error('sunrise: invalid snapshot timestamp');
  }
  return Math.max(0, Math.round((now - timestamp) / 1000));
}

export interface SunriseAsset {
  symbol: string;
  name?: string;
  issuer?: string;
  mint?: string;
  backpackSymbol?: string;
  price?: number;
  priceSource?: string;
  [key: string]: unknown;
}

export interface SunriseSnapshot {
  ok: boolean;
  generatedAt: string;
  universe?: string;
  assets: SunriseAsset[];
  /** Age of the snapshot in seconds at read time. */
  stalenessSeconds: number;
}

export class SunriseConnector extends BaseConnector {
  protected restBase = SUNRISE_REST_BASE;
  private cache: SunriseSnapshot | null = null;
  private cachedAt = 0;
  private pending: Promise<SunriseSnapshot> | null = null;

  constructor(config: Partial<ProviderConfig> = {}) {
    super({ name: 'sunrise', apiKey: '', ...config });
  }

  /** Full snapshot with bounded local caching. Set refresh=true to re-read. */
  async snapshot(refresh = false): Promise<SunriseSnapshot> {
    const now = Date.now();
    if (this.cache && !refresh && now >= this.cachedAt && now - this.cachedAt < SNAPSHOT_CACHE_MS) {
      return { ...this.cache, stalenessSeconds: snapshotAge(this.cache.generatedAt) };
    }
    if (this.pending) return this.pending;
    // Fail closed: never serve an expired local cache after a failed refresh.
    this.cache = null;
    const request = this.fetchSnapshot();
    this.pending = request;
    try {
      return await request;
    } finally {
      this.pending = null;
    }
  }

  private async fetchSnapshot(): Promise<SunriseSnapshot> {
    const raw = await this.restGet<unknown>('/api/sunrise', { 'Cache-Control': 'no-cache' });
    if (!raw || typeof raw !== 'object') throw new Error('sunrise: invalid snapshot');
    const value = raw as Partial<SunriseSnapshot>;
    if (value.ok !== true || typeof value.generatedAt !== 'string' || !Array.isArray(value.assets)) {
      throw new Error('sunrise: invalid or unsuccessful snapshot');
    }
    if (value.assets.some((asset) => !asset || typeof asset.symbol !== 'string' || !asset.symbol.trim())) {
      throw new Error('sunrise: invalid asset symbol');
    }
    const snapshot: SunriseSnapshot = {
      ok: true,
      generatedAt: value.generatedAt,
      universe: typeof value.universe === 'string' ? value.universe : undefined,
      assets: value.assets,
      stalenessSeconds: snapshotAge(value.generatedAt),
    };
    this.cache = snapshot;
    this.cachedAt = Date.now();
    return snapshot;
  }

  /** All Sunrise assets in the current snapshot. */
  async listAssets(): Promise<SunriseAsset[]> {
    return (await this.snapshot()).assets;
  }

  /** One asset by symbol, e.g. AAPL. Case-insensitive. */
  async asset(symbol: string): Promise<SunriseAsset | undefined> {
    const wanted = symbol.toUpperCase();
    return (await this.snapshot()).assets.find((a) => a.symbol.toUpperCase() === wanted);
  }

  async status(): Promise<ProviderStatus> {
    const base: ProviderStatus = {
      provider: this.id,
      configured: true, // keyless snapshot
      restBase: this.config.restBase ?? this.restBase,
    };
    try {
      const snap = await this.snapshot(true);
      if (snap.stalenessSeconds > STATUS_MAX_AGE_SECONDS) {
        base.error = `sunrise: stale snapshot (${snap.stalenessSeconds}s old)`;
      } else if (snap.assets.length === 0) {
        base.error = 'sunrise: empty asset universe';
      }
      base.note = `snapshot ${snap.generatedAt} — ${snap.assets.length} assets, ${snap.stalenessSeconds}s old`;
    } catch (err) {
      base.error = (err as Error).message;
    }
    return base;
  }
}
