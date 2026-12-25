import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Queue } from "../src/jobs.ts";
import type { Job, QueueOptions } from "../src/types.ts";

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "memory-queue-"));
  const connections: DatabaseSync[] = [];
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const db = new DatabaseSync(join(dir, "jobs.sqlite"));
    connections.push(db);
    return db;
  };
}

function options(handle: QueueOptions["handle"]): QueueOptions {
  return { handle, scopes: () => ["global"], zone: "UTC", daily: false, weekly: false };
}

function turn(key: string, scope = "global", session = "s"): Job {
  return { key, scope, kind: "turn", payload: JSON.stringify({ session, user: "example" }) };
}

test("durable queue and scoped deduplication survive reopening; done payloads are erased", async (t) => {
  const open = database(t);
  const seen: Job[] = [];
  const opts = options(async (job) => {
    seen.push(job);
  });
  const firstDb = open();
  const first = new Queue(firstDb, opts);
  const a = turn("a");
  const b = turn("a", "project:1");
  assert.equal(first.enqueue(a), true);
  assert.equal(first.enqueue({ ...a, payload: "duplicate" }), false);
  assert.equal(first.enqueue(b), true);
  assert.deepEqual(first.stats(), { pending: 2, done: 0, failed: 0 });
  firstDb.close();

  const db = open();
  const second = new Queue(db, opts);
  await second.runOnce();
  assert.deepEqual(seen, [a, b]);
  assert.deepEqual(second.stats(), { pending: 0, done: 2, failed: 0 });
  assert.equal(db.prepare("SELECT sum(length(payload)) AS n FROM memory_jobs").get()!.n, 0);
  db.close();
  const third = new Queue(open(), opts);
  assert.equal(third.enqueue(a), false);
  await third.runOnce();
  assert.equal(seen.length, 2);
});

test("backoff survives restart, skips delayed work, and stops after five attempts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const open = database(t);
  const seen: string[] = [];
  const opts = options(async ({ key }) => {
    seen.push(key);
    if (key === "bad") throw Error("retry");
  });
  const db = open();
  const first = new Queue(db, opts);
  first.enqueue(turn("bad"));
  first.enqueue(turn("ok"));
  await first.runOnce();
  assert.deepEqual(seen, ["bad", "ok"]);
  db.close();

  const next = open();
  const queue = new Queue(next, opts);
  for (const [i, delay] of [30, 60, 120, 240].entries()) {
    t.mock.timers.tick(delay * 1000 - 1);
    await queue.runOnce();
    assert.equal(seen.length, i + 2);
    t.mock.timers.tick(1);
    await queue.runOnce();
    assert.equal(seen.length, i + 3);
  }
  t.mock.timers.tick(86400_000);
  await queue.runOnce();
  assert.equal(seen.length, 6);
  assert.deepEqual(queue.stats(), { pending: 0, failed: 1, done: 1 });
  assert.equal(next.prepare("SELECT sum(length(payload)) AS n FROM memory_jobs").get()!.n, 0);
});

test("one drain at a time across connections, even after an in-flight job is purged", async (t) => {
  const open = database(t);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const seen: string[] = [];
  const a = new Queue(
    open(),
    options(async ({ key }) => {
      seen.push(key);
      entered.resolve();
      await gate.promise;
    }),
  );
  const b = new Queue(
    open(),
    options(async ({ key }) => {
      seen.push(key);
    }),
  );
  a.enqueue(turn("active"));
  b.enqueue(turn("next", "project:1"));
  const drain = a.runOnce();
  await entered.promise;
  assert.equal(a.runOnce(), drain);
  b.cancel("global");
  assert.equal(b.enqueue(turn("active")), true);
  await b.runOnce();
  assert.deepEqual(seen, ["active"]);
  a.stop();
  gate.resolve();
  await drain;
  assert.deepEqual(a.stats(), { pending: 2, done: 0, failed: 0 });
  await b.runOnce();
  assert.deepEqual(seen, ["active", "next", "active"]);
});

test("a stale worker cannot acknowledge work or release a replacement lease after sleep", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const open = database(t);
  const gateA = Promise.withResolvers<void>();
  const gateB = Promise.withResolvers<void>();
  const startedA = Promise.withResolvers<void>();
  const startedB = Promise.withResolvers<void>();
  const a = new Queue(
    open(),
    options(async () => {
      startedA.resolve();
      await gateA.promise;
    }),
  );
  const b = new Queue(
    open(),
    options(async () => {
      startedB.resolve();
      await gateB.promise;
    }),
  );
  a.enqueue(turn("lost"));
  const first = a.runOnce();
  await startedA.promise;
  t.mock.timers.tick(10 * 60_000);
  const second = b.runOnce();
  await startedB.promise;
  gateA.resolve();
  await first;
  assert.deepEqual(a.stats(), { pending: 1, done: 0, failed: 0 });
  await a.runOnce();
  assert.equal(a.stats().pending, 1);
  gateB.resolve();
  await second;
  assert.equal(a.stats().done, 1);
});

test("session purge drops both turns and compactions only for the exact session; scope cancel is exact", async (t) => {
  const seen: string[] = [];
  const queue = new Queue(
    database(t)(),
    options(async ({ key }) => {
      seen.push(key);
    }),
  );
  queue.enqueue(turn("drop"));
  queue.enqueue(turn("drop2", "project:1"));
  queue.enqueue(turn("keep", "global", "ss"));
  queue.enqueue({ ...turn("private-review"), kind: "compaction" });
  queue.enqueue({ ...turn("review", "global", "ss"), kind: "compaction" });
  queue.enqueue({ ...turn("invalid"), payload: "{" });
  queue.enqueue(turn("cancel", "project:1", "other"));
  queue.enqueue(turn("keep2", "project:10", "other"));
  queue.purgeSession("s");
  assert.equal(queue.stats().pending, 5);
  queue.cancel("project:1");
  await queue.runOnce();
  assert.deepEqual(seen, ["keep", "review", "invalid", "keep2"]);
  queue.cancel("global");
  assert.equal(queue.stats().done, 4);
});

test("calendar reviews use local midnight and ISO week boundaries per scope, without catch-up storms", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2025-12-29T07:59:00Z") });
  const seen: Job[] = [];
  const open = database(t);
  const opts = {
    ...options(async (job) => {
      seen.push(job);
    }),
    scopes: () => ["global", "project:1"],
    zone: "America/Los_Angeles",
    daily: true,
    weekly: true,
  };
  const queue = new Queue(open(), opts);
  await queue.runOnce();
  await new Queue(open(), opts).runOnce();
  assert.deepEqual(
    seen.map((j) => [j.scope, j.key]),
    [
      ["global", "daily:2025-12-28"],
      ["global", "weekly:2025-W52"],
      ["project:1", "daily:2025-12-28"],
      ["project:1", "weekly:2025-W52"],
    ],
  );
  t.mock.timers.tick(60_000);
  await queue.runOnce();
  assert.equal(seen.length, 8);
  assert.equal(seen[5].key, "weekly:2026-W1");
  t.mock.timers.tick(86400_000);
  await queue.runOnce();
  assert.deepEqual(
    seen.slice(8).map((j) => j.kind),
    ["daily", "daily"],
  );
  t.mock.timers.tick(30 * 86400_000);
  await queue.runOnce();
  assert.equal(seen.length, 14);
});

test("no automatic work until start; repeated start, stop and resume use the shared connection", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
  const seen: string[] = [];
  const db = database(t)();
  const queue = new Queue(db, {
    ...options(async ({ key }) => {
      seen.push(key);
    }),
    intervalMs: 100,
  });
  queue.enqueue(turn("one"));
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(seen, []);
  queue.start();
  queue.start();
  await queue.runOnce();
  assert.deepEqual(seen, ["one"]);
  queue.stop();
  queue.enqueue(turn("two"));
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.deepEqual(seen, ["one"]);
  queue.start();
  await queue.runOnce();
  queue.stop();
  assert.deepEqual(seen, ["one", "two"]);
  assert.ok(db.isOpen);
});

test("automatic worker renews the lease while a slow handler runs", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
  const open = database(t);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const a = new Queue(
    open(),
    options(async () => {
      entered.resolve();
      await gate.promise;
    }),
  );
  let overlaps = 0;
  const b = new Queue(
    open(),
    options(async () => {
      overlaps++;
    }),
  );
  a.enqueue(turn("slow"));
  a.start();
  await entered.promise;
  t.mock.timers.tick(6 * 60_000);
  await b.runOnce();
  gate.resolve();
  await a.runOnce();
  a.stop();
  assert.equal(overlaps, 0);
  assert.equal(b.stats().done, 1);
});

test("blank time zone uses the machine calendar and weekly can be disabled", async (t) => {
  const seen: Job[] = [];
  const queue = new Queue(database(t)(), {
    ...options(async (job) => {
      seen.push(job);
    }),
    zone: "",
    daily: true,
  });
  await queue.runOnce();
  assert.deepEqual(
    seen.map((j) => j.kind),
    ["daily"],
  );
});
