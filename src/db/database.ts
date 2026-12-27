import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class AppDatabase {
  public readonly db: DatabaseSync;
  public readonly isMemory: boolean;

  constructor(databasePath: string) {
    this.isMemory = databasePath === ':memory:';
    if (!this.isMemory) {
      const dir = path.dirname(path.resolve(databasePath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.initPragmas();
    this.initSchema();
  }

  private initPragmas(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (!this.isMemory) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
        name TEXT NOT NULL,
        email TEXT UNIQUE,
        password_hash TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        default_lat REAL NOT NULL,
        default_lng REAL NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS restaurants (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL CHECK (capacity >= 1),
        active_orders_count INTEGER NOT NULL DEFAULT 0 CHECK (active_orders_count >= 0 AND active_orders_count <= capacity),
        online INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        lat REAL,
        lng REAL,
        speed_mps REAL,
        heading REAL,
        last_seen_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
        rider_id TEXT REFERENCES riders(id),
        status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
        payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
        items_json TEXT NOT NULL,
        total INTEGER NOT NULL CHECK (total > 0),
        paid_amount INTEGER,
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        delivery_lat REAL NOT NULL,
        delivery_lng REAL NOT NULL,
        eta_seconds INTEGER,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        batch_id TEXT,
        placed_at INTEGER NOT NULL,
        accepted_at INTEGER,
        ready_at INTEGER,
        assigned_at INTEGER,
        picked_up_at INTEGER,
        delivered_at INTEGER,
        cancelled_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        from_status TEXT,
        to_status TEXT NOT NULL,
        actor_id TEXT,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_records (
        customer_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        order_id TEXT NOT NULL,
        response_status INTEGER,
        response_body TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (customer_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS payment_events (
        provider TEXT NOT NULL,
        event_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES orders(id),
        event_type TEXT NOT NULL,
        amount INTEGER NOT NULL,
        payload_hash TEXT NOT NULL,
        processed_at INTEGER NOT NULL,
        PRIMARY KEY (provider, event_id)
      );

      CREATE TABLE IF NOT EXISTS delivery_offers (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        rider_id TEXT NOT NULL REFERENCES riders(id),
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED', 'CANCELLED')),
        distance_meters REAL NOT NULL,
        batch_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        responded_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_pending_offer_per_order
        ON delivery_offers(order_id) WHERE status = 'PENDING';

      CREATE INDEX IF NOT EXISTS idx_offers_rider_status
        ON delivery_offers(rider_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS delivery_assignments (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        rider_id TEXT NOT NULL REFERENCES riders(id),
        offer_id TEXT REFERENCES delivery_offers(id),
        status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'DELIVERED', 'CANCELLED')),
        assigned_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_active_assignment_per_order
        ON delivery_assignments(order_id) WHERE ended_at IS NULL;

      CREATE INDEX IF NOT EXISTS idx_assignments_rider_active
        ON delivery_assignments(rider_id) WHERE ended_at IS NULL;

      CREATE TABLE IF NOT EXISTS dispatch_jobs (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        excluded_riders_json TEXT NOT NULL DEFAULT '[]',
        next_run_at INTEGER NOT NULL,
        claim_token TEXT,
        claim_expires_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS uq_live_dispatch_job_per_order
        ON dispatch_jobs(order_id) WHERE status IN ('PENDING', 'PROCESSING');

      CREATE INDEX IF NOT EXISTS idx_dispatch_jobs_due
        ON dispatch_jobs(status, next_run_at);

      CREATE TABLE IF NOT EXISTS dispatch_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        rider_id TEXT,
        outcome TEXT NOT NULL,
        detail TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id);
    `);
  }

  /**
   * Executes a synchronous function inside a serialized SQLite IMMEDIATE transaction
   * with automatic rollback on failure and bounded retry on SQLITE_BUSY.
   */
  public withTransaction<T>(fn: () => T): T {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this.db.exec('BEGIN IMMEDIATE;');
        try {
          const result = fn();
          this.db.exec('COMMIT;');
          return result;
        } catch (err) {
          try {
            this.db.exec('ROLLBACK;');
          } catch {
            // ignore rollback error
          }
          throw err;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('SQLITE_BUSY') && attempt < maxAttempts) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('Transaction failed after busy retries');
  }

  public close(): void {
    this.db.close();
  }
}
