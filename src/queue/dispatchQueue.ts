import type { AppDatabase } from '../db/database.js';
import { generateId } from '../utils/crypto.js';

export interface ClaimedDispatchJob {
  id: string;
  order_id: string;
  attempt_count: number;
  excluded_riders: string[];
  claim_token: string;
}

/**
 * Durable SQLite-backed asynchronous dispatch queue with immediate event wake-up,
 * lease claim tokens, and atomic job transitions.
 * Never executes dispatch inside HTTP request handlers.
 */
export class DispatchQueue {
  private readonly leaseMs = 15_000;
  private wakeCallback: (() => void) | null = null;

  constructor(private readonly db: AppDatabase) {}

  public onWake(cb: () => void): void {
    this.wakeCallback = cb;
  }

  public wake(): void {
    if (this.wakeCallback) {
      setImmediate(this.wakeCallback);
    }
  }

  /**
   * Enqueues a dispatch job inside an existing transaction (or standalone) if no live job exists.
   */
  public enqueueInTx(orderId: string, delayMs = 0): void {
    const now = Date.now();
    const jobId = generateId('job');
    this.db.db
      .prepare(
        `INSERT INTO dispatch_jobs (id, order_id, status, attempt_count, excluded_riders_json, next_run_at, created_at, updated_at)
         VALUES (?, ?, 'PENDING', 0, '[]', ?, ?, ?)
         ON CONFLICT (order_id) WHERE status IN ('PENDING', 'PROCESSING') DO NOTHING`
      )
      .run(jobId, orderId, now + delayMs, now, now);
  }

  public claimDueJobs(limit = 16): ClaimedDispatchJob[] {
    const now = Date.now();
    const claimExpiresAt = now + this.leaseMs;

    return this.db.withTransaction(() => {
      const dueRows = this.db.db
        .prepare(
          `SELECT j.id, j.order_id, j.attempt_count, j.excluded_riders_json
           FROM dispatch_jobs j
           JOIN orders o ON o.id = j.order_id
           WHERE (
             (j.status = 'PENDING' AND j.next_run_at <= ?)
             OR (j.status = 'PROCESSING' AND j.claim_expires_at <= ?)
           )
           ORDER BY o.ready_at ASC, j.next_run_at ASC
           LIMIT ?`
        )
        .all(now, now, limit) as Array<{
        id: string;
        order_id: string;
        attempt_count: number;
        excluded_riders_json: string;
      }>;

      const claimed: ClaimedDispatchJob[] = [];
      const claimStmt = this.db.db.prepare(
        `UPDATE dispatch_jobs
         SET status = 'PROCESSING',
             attempt_count = attempt_count + 1,
             claim_token = ?,
             claim_expires_at = ?,
             updated_at = ?
         WHERE id = ?`
      );

      for (const row of dueRows) {
        const claimToken = generateId('clm');
        const info = claimStmt.run(claimToken, claimExpiresAt, now, row.id);
        if (info.changes === 1) {
          let excluded: string[] = [];
          try {
            excluded = JSON.parse(row.excluded_riders_json) as string[];
          } catch {
            excluded = [];
          }
          claimed.push({
            id: row.id,
            order_id: row.order_id,
            attempt_count: row.attempt_count + 1,
            excluded_riders: excluded,
            claim_token: claimToken,
          });
        }
      }
      return claimed;
    });
  }

  public completeFenced(jobId: string, claimToken: string): boolean {
    const now = Date.now();
    const res = this.db.db
      .prepare(
        `UPDATE dispatch_jobs
         SET status = 'COMPLETED', claim_token = NULL, claim_expires_at = NULL, last_error = NULL, updated_at = ?
         WHERE id = ? AND status = 'PROCESSING' AND claim_token = ?`
      )
      .run(now, jobId, claimToken);
    return res.changes === 1;
  }

  public rescheduleFenced(params: {
    jobId: string;
    claimToken: string;
    nextRunAt: number;
    excludedRiders?: string[];
    lastError?: string | null;
  }): boolean {
    const now = Date.now();
    const excludedJson = JSON.stringify(params.excludedRiders ?? []);
    const res = this.db.db
      .prepare(
        `UPDATE dispatch_jobs
         SET status = 'PENDING',
             next_run_at = ?,
             excluded_riders_json = ?,
             claim_token = NULL,
             claim_expires_at = NULL,
             last_error = ?,
             updated_at = ?
         WHERE id = ? AND status = 'PROCESSING' AND claim_token = ?`
      )
      .run(
        params.nextRunAt,
        excludedJson,
        params.lastError ?? null,
        now,
        params.jobId,
        params.claimToken
      );
    return res.changes === 1;
  }

  public rescheduleOrderImmediate(orderId: string, addExcludedRiderId?: string): void {
    const now = Date.now();
    this.db.withTransaction(() => {
      const row = this.db.db
        .prepare(
          `SELECT id, excluded_riders_json
           FROM dispatch_jobs
           WHERE order_id = ? AND status IN ('PENDING', 'PROCESSING')`
        )
        .get(orderId) as { id: string; excluded_riders_json: string } | undefined;

      if (row) {
        let excluded: string[] = [];
        try {
          excluded = JSON.parse(row.excluded_riders_json) as string[];
        } catch {
          excluded = [];
        }
        if (addExcludedRiderId && !excluded.includes(addExcludedRiderId)) {
          excluded.push(addExcludedRiderId);
        }
        this.db.db
          .prepare(
            `UPDATE dispatch_jobs
             SET status = 'PENDING',
                 next_run_at = ?,
                 excluded_riders_json = ?,
                 claim_token = NULL,
                 claim_expires_at = NULL,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(now, JSON.stringify(excluded), now, row.id);
      } else {
        this.db.db
          .prepare(
            `INSERT INTO dispatch_jobs (id, order_id, status, attempt_count, excluded_riders_json, next_run_at, created_at, updated_at)
             VALUES (?, ?, 'PENDING', 0, ?, ?, ?, ?)
             ON CONFLICT (order_id) WHERE status IN ('PENDING', 'PROCESSING') DO NOTHING`
          )
          .run(
            generateId('job'),
            orderId,
            JSON.stringify(addExcludedRiderId ? [addExcludedRiderId] : []),
            now,
            now,
            now
          );
      }
    });
    this.wake();
  }

  public cancelForOrderInTx(orderId: string): void {
    const now = Date.now();
    this.db.db
      .prepare(
        `UPDATE dispatch_jobs
         SET status = 'CANCELLED', claim_token = NULL, claim_expires_at = NULL, updated_at = ?
         WHERE order_id = ? AND status IN ('PENDING', 'PROCESSING')`
      )
      .run(now, orderId);
  }

  public completeForOrderInTx(orderId: string): void {
    const now = Date.now();
    this.db.db
      .prepare(
        `UPDATE dispatch_jobs
         SET status = 'COMPLETED', claim_token = NULL, claim_expires_at = NULL, last_error = NULL, updated_at = ?
         WHERE order_id = ? AND status IN ('PENDING', 'PROCESSING')`
      )
      .run(now, orderId);
  }

  public getPendingCount(): number {
    const row = this.db.db
      .prepare(`SELECT COUNT(*) AS cnt FROM dispatch_jobs WHERE status IN ('PENDING', 'PROCESSING')`)
      .get() as { cnt: number };
    return row.cnt;
  }
}
