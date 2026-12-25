import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DateTime } from "luxon";
import type { Job, QueueOptions } from "./types.ts";

const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const POLL_MS = 30_000;

/** Durable, at-least-once delivery. Handlers must tolerate replay after a crash. */
export class Queue {
  readonly #db: DatabaseSync;
  readonly #options: QueueOptions;
  #timer?: NodeJS.Timeout;
  #running?: Promise<void>;
  #generation = 0;

  constructor(db: DatabaseSync, options: QueueOptions) {
    this.#db = db;
    this.#options = options;
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_jobs (
        scope TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        ready INTEGER NOT NULL DEFAULT 0, owner TEXT,
        UNIQUE(scope, key)
      );
      CREATE INDEX IF NOT EXISTS memory_jobs_ready ON memory_jobs(state, ready);
      CREATE TABLE IF NOT EXISTS memory_queue_lease (
        id INTEGER PRIMARY KEY CHECK(id = 1), owner TEXT NOT NULL, expires INTEGER NOT NULL
      );
    `);
  }

  enqueue(job: Job): boolean {
    const inserted = Boolean(
      this.#db
        .prepare(
          `
      INSERT INTO memory_jobs(scope, key, kind, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, key) DO NOTHING
    `,
        )
        .run(job.scope, job.key, job.kind, job.payload).changes,
    );
    if (inserted && this.#timer && !this.#running) this.#wake();
    return inserted;
  }

  stats(): { pending: number; failed: number; done: number } {
    const row = this.#db
      .prepare(
        `
      SELECT count(*) FILTER (WHERE state = 'pending') AS pending,
             count(*) FILTER (WHERE state = 'failed') AS failed,
             count(*) FILTER (WHERE state = 'done') AS done FROM memory_jobs
    `,
      )
      .get()!;
    return { pending: Number(row.pending), failed: Number(row.failed), done: Number(row.done) };
  }

  // Deletion cannot interrupt a handler already executing. Its eventual acknowledgement
  // matches only the original claim, not a replacement job with the same scope and key.
  cancel(scope: string): void {
    this.#db.prepare("DELETE FROM memory_jobs WHERE state = 'pending' AND scope = ?").run(scope);
  }

  purgeSession(session: string): void {
    this.#db
      .prepare(
        `
      DELETE FROM memory_jobs WHERE state = 'pending' AND kind IN ('turn','compaction')
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.session') END = ?
    `,
      )
      .run(session);
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#wake(), this.#options.intervalMs ?? POLL_MS).unref();
    this.#wake();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#generation++;
  }

  /** Join without starting new work (closing a service must not drain waiting rows). */
  async idle(): Promise<void> {
    await this.#running;
  }

  #wake(): void {
    if (this.#running) return;
    // A temporary database failure must not terminate polling or leak job contents.
    void this.runOnce().catch(() =>
      console.warn("[personal-memory] Queue unavailable; retrying on next poll."),
    );
  }

  /** Join an existing drain, or schedule calendar reviews and drain all ready work. */
  runOnce(): Promise<void> {
    if (!this.#running) {
      const generation = this.#generation;
      // Publish the promise before scheduling or invoking any user callback.
      this.#running = Promise.resolve()
        .then(() => this.#drain(generation))
        .finally(() => {
          this.#running = undefined;
        });
    }
    return this.#running;
  }

  #schedule(): void {
    const { zone, daily, weekly, scopes } = this.#options;
    if (!daily && !weekly) return;
    const now = DateTime.fromMillis(Date.now(), { zone: zone.trim() || "local" });
    if (!now.isValid) throw new RangeError("Invalid queue time zone");
    // First wake in each local period, not a fixed 24h interval. After sleep, run
    // the current reviews rather than replaying every historical day or week.
    for (const scope of scopes()) {
      if (daily) this.enqueue({ scope, key: `daily:${now.toISODate()}`, kind: "daily", payload: "{}" });
      if (weekly)
        this.enqueue({
          scope,
          key: `weekly:${now.weekYear}-W${now.weekNumber}`,
          kind: "weekly",
          payload: "{}",
        });
    }
  }

  async #drain(generation: number): Promise<void> {
    if (generation !== this.#generation) return;
    const owner = randomUUID();
    const now = Date.now();
    // One database-wide lease, independent of the job row so even cancellation
    // cannot admit another worker mid-handler. Never hold a transaction over await.
    const acquired = this.#db
      .prepare(
        `
      INSERT INTO memory_queue_lease VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires = excluded.expires
        WHERE expires <= ?
    `,
      )
      .run(owner, now + LEASE_MS, now);
    if (!acquired.changes) return;

    let heartbeat: NodeJS.Timeout | undefined;
    try {
      this.#schedule();
      const renew = this.#db.prepare("UPDATE memory_queue_lease SET expires = ? WHERE owner = ?");
      if (this.#timer) {
        heartbeat = setInterval(() => {
          try {
            renew.run(Date.now() + LEASE_MS, owner);
          } catch {
            /* After a lost lease, the claim and acknowledgement guards still apply. */
          }
        }, LEASE_MS / 3).unref();
      }
      const claim = this.#db.prepare(`
        UPDATE memory_jobs SET attempts = attempts + 1, owner = $owner
        WHERE rowid = (SELECT rowid FROM memory_jobs WHERE state = 'pending' AND ready <= $now
                       ORDER BY rowid LIMIT 1)
          AND EXISTS (SELECT 1 FROM memory_queue_lease WHERE owner = $owner)
        RETURNING scope, key, kind, payload, attempts
      `);
      const finish = this.#db.prepare(`
        UPDATE memory_jobs SET state = $state, ready = $ready, owner = NULL,
          payload = CASE WHEN $state = 'pending' THEN payload ELSE '' END
        WHERE scope = $scope AND key = $key AND owner = $owner
          AND EXISTS (SELECT 1 FROM memory_queue_lease WHERE owner = $owner)
      `);
      while (generation === this.#generation) {
        const time = Date.now();
        if (!renew.run(time + LEASE_MS, owner).changes) break;
        const row = claim.get({ $owner: owner, $now: time });
        if (!row) break;
        const outcome = await this.#attempt(
          {
            scope: String(row.scope),
            key: String(row.key),
            kind: row.kind as Job["kind"],
            payload: String(row.payload),
          },
          Number(row.attempts),
        );
        // A stopped engine may have discarded an in-flight answer. Leave it ready
        // to reclaim after restart rather than silently marking it complete.
        if (generation !== this.#generation) break;
        finish.run({
          $scope: row.scope,
          $key: row.key,
          $owner: owner,
          $state: outcome.state,
          $ready: outcome.ready,
        });
      }
    } finally {
      clearInterval(heartbeat);
      this.#db.prepare("DELETE FROM memory_queue_lease WHERE owner = ?").run(owner);
    }
  }

  async #attempt(job: Job, attempts: number) {
    // Attempts are charged on claim so repeated crashes also exhaust the budget.
    if (attempts > MAX_ATTEMPTS) return { state: "failed", ready: 0 };
    try {
      await this.#options.handle(job);
      return { state: "done", ready: 0 };
    } catch {
      if (attempts === MAX_ATTEMPTS) return { state: "failed", ready: 0 };
      return { state: "pending", ready: Date.now() + 30_000 * 2 ** (attempts - 1) };
    }
  }
}
