export type AbVariant = 'A' | 'B';

export interface CacheEntry<T = unknown> {
  key: string;
  toolName: string;
  value: T;
  createdAt: number;
  expiresAt: number;
  fingerprint?: string;
  sizeBytes: number;
}

export interface ToolMetricBucket {
  toolName: string;
  cacheable: boolean;
  callsA: number;
  totalMsA: number;
  callsB: number;
  totalMsB: number;
  hits: number;
  misses: number;
  invalidations: number;
}

export interface CacheSnapshotStats {
  activeVariant: AbVariant;
  entryCount: number;
  maxEntries: number;
  totalHits: number;
  totalMisses: number;
  hitRatePercent: number;
  estimatedSavedMs: number;
  tools: ToolMetricBucket[];
}

export const CACHEABLE_TOOLS = new Set<string>([
  'read_file',
  'list_dir',
  'glob_files',
  'grep_files',
  'git_info',
]);

export const MUTATING_TOOLS = new Set<string>([
  'write_file',
  'edit_file',
  'apply_patch',
  'delete_path',
  'move_path',
  'install_packages',
  'exec_command',
]);

export const TOOL_TTL_MS: Record<string, number> = {
  read_file: 30_000,
  list_dir: 15_000,
  glob_files: 20_000,
  grep_files: 20_000,
  git_info: 8_000,
};

export class McpToolCache {
  private entries = new Map<string, CacheEntry>();
  private metrics = new Map<string, ToolMetricBucket>();
  private activeVariant: AbVariant = 'B';
  private readonly maxEntries: number;

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  getVariant(): AbVariant {
    return this.activeVariant;
  }

  setVariant(variant: AbVariant): void {
    this.activeVariant = variant;
  }

  private ensureBucket(toolName: string): ToolMetricBucket {
    let bucket = this.metrics.get(toolName);
    if (!bucket) {
      bucket = {
        toolName,
        cacheable: CACHEABLE_TOOLS.has(toolName),
        callsA: 0,
        totalMsA: 0,
        callsB: 0,
        totalMsB: 0,
        hits: 0,
        misses: 0,
        invalidations: 0,
      };
      this.metrics.set(toolName, bucket);
    }
    return bucket;
  }

  get<T>(
    toolName: string,
    key: string,
    fingerprint?: string,
  ): {hit: true; value: T} | {hit: false} {
    if (this.activeVariant === 'A' || !CACHEABLE_TOOLS.has(toolName)) {
      return {hit: false};
    }

    const entry = this.entries.get(key);
    if (!entry) {
      return {hit: false};
    }

    const now = Date.now();
    if (now > entry.expiresAt) {
      this.entries.delete(key);
      return {hit: false};
    }

    if (fingerprint !== undefined && entry.fingerprint !== fingerprint) {
      this.entries.delete(key);
      return {hit: false};
    }

    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);

    return {hit: true, value: entry.value as T};
  }

  set<T>(
    toolName: string,
    key: string,
    value: T,
    fingerprint?: string,
  ): void {
    if (this.activeVariant === 'A' || !CACHEABLE_TOOLS.has(toolName)) {
      return;
    }

    const ttlMs = TOOL_TTL_MS[toolName] ?? 15_000;
    const now = Date.now();
    const sizeBytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      key,
      toolName,
      value,
      createdAt: now,
      expiresAt: now + ttlMs,
      fingerprint,
      sizeBytes,
    });
  }

  recordExecution(
    toolName: string,
    variant: AbVariant,
    durationMs: number,
    cacheOutcome: 'hit' | 'miss' | 'bypass',
  ): void {
    const bucket = this.ensureBucket(toolName);
    if (variant === 'A') {
      bucket.callsA += 1;
      bucket.totalMsA += durationMs;
    } else {
      bucket.callsB += 1;
      bucket.totalMsB += durationMs;
    }

    if (cacheOutcome === 'hit') {
      bucket.hits += 1;
    } else if (cacheOutcome === 'miss') {
      bucket.misses += 1;
    }
  }

  invalidateOnMutation(reasonToolName: string): number {
    if (!MUTATING_TOOLS.has(reasonToolName)) {
      return 0;
    }
    const cleared = this.entries.size;
    if (cleared > 0) {
      for (const entry of this.entries.values()) {
        const bucket = this.ensureBucket(entry.toolName);
        bucket.invalidations += 1;
      }
      this.entries.clear();
    }
    return cleared;
  }

  clearAll(): void {
    this.entries.clear();
  }

  resetMetrics(): void {
    this.entries.clear();
    this.metrics.clear();
  }

  getStats(): CacheSnapshotStats {
    const now = Date.now();
    for (const [k, v] of this.entries.entries()) {
      if (now > v.expiresAt) {
        this.entries.delete(k);
      }
    }

    const tools = Array.from(this.metrics.values()).sort((a, b) =>
      a.toolName.localeCompare(b.toolName),
    );

    let totalHits = 0;
    let totalMisses = 0;
    let estimatedSavedMs = 0;

    for (const t of tools) {
      totalHits += t.hits;
      totalMisses += t.misses;
      const avgUncached =
        t.callsA > 0
          ? t.totalMsA / t.callsA
          : t.misses > 0 && t.callsB > t.hits
            ? t.totalMsB / Math.max(1, t.callsB - t.hits)
            : 0;
      const avgCached = t.hits > 0 && t.callsB > 0 ? t.totalMsB / t.callsB : 0;
      if (t.hits > 0 && avgUncached > avgCached) {
        estimatedSavedMs += Math.round((avgUncached - avgCached) * t.hits);
      }
    }

    const totalCacheLookups = totalHits + totalMisses;
    const hitRatePercent =
      totalCacheLookups > 0
        ? Math.round((totalHits / totalCacheLookups) * 1000) / 10
        : 0;

    return {
      activeVariant: this.activeVariant,
      entryCount: this.entries.size,
      maxEntries: this.maxEntries,
      totalHits,
      totalMisses,
      hitRatePercent,
      estimatedSavedMs,
      tools,
    };
  }
}
