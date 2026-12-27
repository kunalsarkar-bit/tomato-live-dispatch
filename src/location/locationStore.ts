import { Redis } from 'ioredis';
import type { AppDatabase } from '../db/database.js';
import type { LatLng } from '../types.js';
import { getNeighborCellKeys, gridCellKey, haversineMeters } from '../utils/geo.js';

export interface RiderLocationSnapshot {
  riderId: string;
  lat: number;
  lng: number;
  speedMps: number | null;
  heading: number | null;
  lastSeenAt: number;
}

export interface RiderCandidate {
  riderId: string;
  lat: number;
  lng: number;
  distanceMeters: number;
  lastSeenAt: number;
}

export interface ILocationStore {
  update(riderId: string, pos: LatLng & { speedMps?: number | null; heading?: number | null }): Promise<RiderLocationSnapshot>;
  getCurrent(riderId: string): Promise<RiderLocationSnapshot | null>;
  findNearest(lat: number, lng: number, radiusMeters: number, limit?: number): Promise<RiderCandidate[]>;
  sweepStale(): Promise<string[]>;
  countOnline(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

/**
 * High-throughput spatial grid + TTL location store with coalesced SQLite persistence.
 * Writes are O(1) in memory; database persistence is dirty-batched to scale to thousands of pings/sec.
 */
export class MemoryGeoLocationStore implements ILocationStore {
  private readonly positions = new Map<string, RiderLocationSnapshot>();
  private readonly cells = new Map<string, Set<string>>();
  private readonly riderCell = new Map<string, string>();
  private readonly dirtyIds = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: AppDatabase,
    private readonly silentTimeoutMs: number,
    private readonly flushIntervalMs: number,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  public start(): void {
    // Hydrate existing online riders from DB on startup
    const cutoff = this.nowFn() - this.silentTimeoutMs;
    const rows = this.db.db
      .prepare(
        'SELECT id, lat, lng, speed_mps, heading, last_seen_at FROM riders WHERE online = 1 AND lat IS NOT NULL AND lng IS NOT NULL AND last_seen_at >= ?'
      )
      .all(cutoff) as Array<{
      id: string;
      lat: number;
      lng: number;
      speed_mps: number | null;
      heading: number | null;
      last_seen_at: number;
    }>;

    for (const row of rows) {
      this.setInMemory({
        riderId: row.id,
        lat: row.lat,
        lng: row.lng,
        speedMps: row.speed_mps,
        heading: row.heading,
        lastSeenAt: row.last_seen_at,
      });
    }

    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => {
        this.flushDirtyToDb();
      }, this.flushIntervalMs);
      this.flushTimer.unref();
    }

    if (!this.sweepTimer) {
      const sweepEvery = Math.max(100, Math.min(5000, Math.floor(this.silentTimeoutMs / 4)));
      this.sweepTimer = setInterval(() => {
        void this.sweepStale();
      }, sweepEvery);
      this.sweepTimer.unref();
    }
  }

  public async stop(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.flushDirtyToDb();
  }

  public async update(
    riderId: string,
    pos: LatLng & { speedMps?: number | null; heading?: number | null }
  ): Promise<RiderLocationSnapshot> {
    const now = this.nowFn();
    const snapshot: RiderLocationSnapshot = {
      riderId,
      lat: pos.lat,
      lng: pos.lng,
      speedMps: pos.speedMps ?? null,
      heading: pos.heading ?? null,
      lastSeenAt: now,
    };

    this.setInMemory(snapshot);
    this.dirtyIds.add(riderId);

    // Ensure rider is immediately marked online in DB if they just came online
    this.db.db
      .prepare('UPDATE riders SET online = 1, lat = ?, lng = ?, last_seen_at = ? WHERE id = ? AND online = 0')
      .run(pos.lat, pos.lng, now, riderId);

    return snapshot;
  }

  public async getCurrent(riderId: string): Promise<RiderLocationSnapshot | null> {
    const snap = this.positions.get(riderId);
    if (!snap) return null;
    if (this.nowFn() - snap.lastSeenAt > this.silentTimeoutMs) {
      this.removeRider(riderId, true);
      return null;
    }
    return snap;
  }

  public async findNearest(
    lat: number,
    lng: number,
    radiusMeters: number,
    limit = 50
  ): Promise<RiderCandidate[]> {
    const now = this.nowFn();
    const cellKeys = getNeighborCellKeys(lat, lng, radiusMeters);
    const origin: LatLng = { lat, lng };
    const candidates: RiderCandidate[] = [];
    const seen = new Set<string>();

    for (const key of cellKeys) {
      const bucket = this.cells.get(key);
      if (!bucket) continue;
      for (const riderId of bucket) {
        if (seen.has(riderId)) continue;
        seen.add(riderId);
        const snap = this.positions.get(riderId);
        if (!snap) continue;
        if (now - snap.lastSeenAt > this.silentTimeoutMs) {
          this.removeRider(riderId, true);
          continue;
        }
        const dist = haversineMeters(origin, { lat: snap.lat, lng: snap.lng });
        if (dist <= radiusMeters) {
          candidates.push({
            riderId,
            lat: snap.lat,
            lng: snap.lng,
            distanceMeters: dist,
            lastSeenAt: snap.lastSeenAt,
          });
        }
      }
    }

    candidates.sort((a, b) => a.distanceMeters - b.distanceMeters);
    return candidates.slice(0, limit);
  }

  public async sweepStale(): Promise<string[]> {
    const cutoff = this.nowFn() - this.silentTimeoutMs;
    const evicted: string[] = [];

    for (const [riderId, snap] of this.positions.entries()) {
      if (snap.lastSeenAt < cutoff) {
        this.removeRider(riderId, false);
        evicted.push(riderId);
      }
    }

    // Also sweep DB for any riders whose last_seen_at expired
    const staleDb = this.db.db
      .prepare('SELECT id FROM riders WHERE online = 1 AND (last_seen_at IS NULL OR last_seen_at < ?)')
      .all(cutoff) as Array<{ id: string }>;

    if (evicted.length > 0 || staleDb.length > 0) {
      const allStale = Array.from(new Set([...evicted, ...staleDb.map((r) => r.id)]));
      this.db.withTransaction(() => {
        const stmt = this.db.db.prepare('UPDATE riders SET online = 0 WHERE id = ?');
        for (const id of allStale) {
          stmt.run(id);
          this.dirtyIds.delete(id);
        }
      });
      return allStale;
    }

    return [];
  }

  public async countOnline(): Promise<number> {
    const now = this.nowFn();
    let count = 0;
    for (const [riderId, snap] of this.positions.entries()) {
      if (now - snap.lastSeenAt <= this.silentTimeoutMs) {
        count++;
      } else {
        this.removeRider(riderId, true);
      }
    }
    return count;
  }

  public flushDirtyToDb(): void {
    if (this.dirtyIds.size === 0) return;
    const ids = Array.from(this.dirtyIds);
    this.dirtyIds.clear();

    this.db.withTransaction(() => {
      const stmt = this.db.db.prepare(
        'UPDATE riders SET online = 1, lat = ?, lng = ?, speed_mps = ?, heading = ?, last_seen_at = ? WHERE id = ?'
      );
      for (const id of ids) {
        const snap = this.positions.get(id);
        if (!snap) continue;
        stmt.run(snap.lat, snap.lng, snap.speedMps, snap.heading, snap.lastSeenAt, id);
      }
    });
  }

  private setInMemory(snapshot: RiderLocationSnapshot): void {
    const newCell = gridCellKey(snapshot.lat, snapshot.lng);
    const oldCell = this.riderCell.get(snapshot.riderId);
    if (oldCell && oldCell !== newCell) {
      this.cells.get(oldCell)?.delete(snapshot.riderId);
      if (this.cells.get(oldCell)?.size === 0) {
        this.cells.delete(oldCell);
      }
    }
    if (!this.cells.has(newCell)) {
      this.cells.set(newCell, new Set());
    }
    this.cells.get(newCell)!.add(snapshot.riderId);
    this.riderCell.set(snapshot.riderId, newCell);
    this.positions.set(snapshot.riderId, snapshot);
  }

  private removeRider(riderId: string, markOfflineInDb: boolean): void {
    const oldCell = this.riderCell.get(riderId);
    if (oldCell) {
      this.cells.get(oldCell)?.delete(riderId);
      if (this.cells.get(oldCell)?.size === 0) {
        this.cells.delete(oldCell);
      }
      this.riderCell.delete(riderId);
    }
    this.positions.delete(riderId);
    this.dirtyIds.delete(riderId);
    if (markOfflineInDb) {
      this.db.db.prepare('UPDATE riders SET online = 0 WHERE id = ?').run(riderId);
    }
  }
}

/**
 * Redis GEO + server-TIME ZSET heartbeat store using atomic Lua scripts,
 * backed by coalesced SQLite snapshots for durability.
 */
export class RedisGeoLocationStore implements ILocationStore {
  private readonly redis: Redis;
  private readonly fallbackMemory: MemoryGeoLocationStore;
  private sweepTimer: NodeJS.Timeout | null = null;

  private static readonly UPDATE_LUA = `
    local t = redis.call('TIME')
    local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
    redis.call('GEOADD', KEYS[1], ARGV[2], ARGV[1], ARGV[3])
    redis.call('ZADD', KEYS[2], nowMs, ARGV[1])
    redis.call('HSET', KEYS[3], 'lat', ARGV[3], 'lng', ARGV[2], 'speed_mps', ARGV[4], 'heading', ARGV[5], 'last_seen_at', nowMs)
    return nowMs
  `;

  private static readonly SWEEP_LUA = `
    local t = redis.call('TIME')
    local cutoff = (tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)) - tonumber(ARGV[1])
    local stale = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', cutoff, 'LIMIT', 0, 500)
    if #stale > 0 then
      redis.call('ZREM', KEYS[1], unpack(stale))
      redis.call('ZREM', KEYS[2], unpack(stale))
    end
    return stale
  `;

  constructor(
    redisUrl: string,
    private readonly db: AppDatabase,
    private readonly silentTimeoutMs: number,
    flushIntervalMs: number
  ) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: true });
    this.fallbackMemory = new MemoryGeoLocationStore(db, silentTimeoutMs, flushIntervalMs);
  }

  public start(): void {
    this.fallbackMemory.start();
    void this.redis.connect().catch(() => {
      // Keep running with fallback if Redis temporarily unavailable
    });
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.sweepStale();
      }, 5000);
      this.sweepTimer.unref();
    }
  }

  public async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    await this.fallbackMemory.stop();
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }

  public async update(
    riderId: string,
    pos: LatLng & { speedMps?: number | null; heading?: number | null }
  ): Promise<RiderLocationSnapshot> {
    const snap = await this.fallbackMemory.update(riderId, pos);
    try {
      const nowMs = (await this.redis.eval(
        RedisGeoLocationStore.UPDATE_LUA,
        3,
        'riders:geo',
        'riders:last_seen',
        `rider:meta:${riderId}`,
        riderId,
        String(pos.lng),
        String(pos.lat),
        pos.speedMps != null ? String(pos.speedMps) : '',
        pos.heading != null ? String(pos.heading) : ''
      )) as number;
      snap.lastSeenAt = Number(nowMs) || snap.lastSeenAt;
    } catch {
      // fallback already updated
    }
    return snap;
  }

  public async getCurrent(riderId: string): Promise<RiderLocationSnapshot | null> {
    try {
      const score = await this.redis.zscore('riders:last_seen', riderId);
      if (score) {
        const meta = await this.redis.hgetall(`rider:meta:${riderId}`);
        const lastSeenAt = Number(score);
        if (Date.now() - lastSeenAt <= this.silentTimeoutMs && meta.lat && meta.lng) {
          return {
            riderId,
            lat: Number(meta.lat),
            lng: Number(meta.lng),
            speedMps: meta.speed_mps ? Number(meta.speed_mps) : null,
            heading: meta.heading ? Number(meta.heading) : null,
            lastSeenAt,
          };
        }
      }
    } catch {
      // fallback
    }
    return this.fallbackMemory.getCurrent(riderId);
  }

  public async findNearest(
    lat: number,
    lng: number,
    radiusMeters: number,
    limit = 50
  ): Promise<RiderCandidate[]> {
    try {
      const raw = (await this.redis.call(
        'GEOSEARCH',
        'riders:geo',
        'FROMLONLAT',
        String(lng),
        String(lat),
        'BYRADIUS',
        String(radiusMeters),
        'm',
        'WITHCOORD',
        'WITHDIST',
        'ASC',
        'COUNT',
        String(limit * 2)
      )) as Array<[string, string, [string, string]]>;

      const cutoff = Date.now() - this.silentTimeoutMs;
      const results: RiderCandidate[] = [];
      for (const [riderId, distStr, [lngStr, latStr]] of raw) {
        const score = await this.redis.zscore('riders:last_seen', riderId);
        const lastSeenAt = score ? Number(score) : 0;
        if (lastSeenAt < cutoff) continue;
        results.push({
          riderId,
          lat: Number(latStr),
          lng: Number(lngStr),
          distanceMeters: Number(distStr),
          lastSeenAt,
        });
        if (results.length >= limit) break;
      }
      return results;
    } catch {
      return this.fallbackMemory.findNearest(lat, lng, radiusMeters, limit);
    }
  }

  public async sweepStale(): Promise<string[]> {
    const memEvicted = await this.fallbackMemory.sweepStale();
    try {
      const redisEvicted = (await this.redis.eval(
        RedisGeoLocationStore.SWEEP_LUA,
        2,
        'riders:geo',
        'riders:last_seen',
        String(this.silentTimeoutMs)
      )) as string[];
      if (redisEvicted.length > 0) {
        this.db.withTransaction(() => {
          const stmt = this.db.db.prepare('UPDATE riders SET online = 0 WHERE id = ?');
          for (const id of redisEvicted) stmt.run(id);
        });
      }
      return Array.from(new Set([...memEvicted, ...redisEvicted]));
    } catch {
      return memEvicted;
    }
  }

  public async countOnline(): Promise<number> {
    try {
      const cutoff = Date.now() - this.silentTimeoutMs;
      return await this.redis.zcount('riders:last_seen', cutoff, '+inf');
    } catch {
      return this.fallbackMemory.countOnline();
    }
  }
}
