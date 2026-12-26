import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { queryMemory, recallContext } from "../src/retrieval.ts";
import { MemoryIndex } from "../src/search.ts";
import type { Note } from "../src/types.ts";

const at = "2025-01-02T02:00:00Z";
function note(id: string, patch: Partial<Note> = {}): Note {
  return {
    id,
    title: id,
    body: `Text for ${id}`,
    scope: "global",
    section: "Inbox",
    sources: [id + ":1"],
    aliases: [],
    links: [],
    status: "active",
    certainty: "stated",
    created: at,
    updated: at,
    mentioned: at,
    kind: "note",
    revision: "v1",
    path: "vault-path.md",
    digest: "file-digest",
    ...patch,
  };
}

function setup(t: TestContext, rows: Note[]) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const index = new MemoryIndex(db);
  index.refresh(rows);
  const notes = new Map(rows.map((n) => [n.id, n]));
  const hidden = new Set<string>();
  const scopes = ["project:a", "global"];
  const call = (request: unknown) =>
    queryMemory(request, scopes, index, notes, (n) => {
      assert.ok(scopes.includes(n.scope));
      return !hidden.has(n.id);
    });
  const page = (request: unknown) => {
    const result = call(request);
    assert.ok("items" in result, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /vault-path|file-digest/);
    return result as { items: Note[]; nextOffset: number | null };
  };
  return { index, hidden, call, page, scopes };
}

test("recall deduplicates notes, normalized recent text and source journals; never injects corrected or archived", () => {
  const fact = note("mint", { body: "Mint likes partial shade" });
  const journal = note("raw", { kind: "journal", sources: fact.sources, body: "### You\n\nMint?" });
  const rows = [
    journal,
    note("another", { kind: "journal", body: "### You\n\nA third plant" }),
    fact,
    note("different fact", { sources: fact.sources }),
    fact,
    note("copy", { body: "mint LIKES   Partial shade " }),
    note("retired", { status: "archived" }),
    note("mistake", { status: "corrected" }),
  ];
  const context = recallContext(rows, "", 1500);
  assert.deepEqual(
    context.split("\n").map((s) => JSON.parse(s).id),
    ["mint", "different fact", "another"],
  );
  assert.doesNotMatch(context, /file-digest|vault-path/);
  assert.equal(recallContext([journal, fact], "Recent: MINT likes \n partial shade.", 500), "");
  assert.equal(recallContext([journal], "Mint?", 500), "");
});

test("budgeted recall emits complete valid JSON even for long, escaped and multibyte text", () => {
  const rows = [note("a", { body: '🙂雪\n"\\'.repeat(1000) }), note("b")];
  for (const budget of [0, -1, 1, NaN, Infinity]) assert.equal(recallContext(rows, "", budget), "");
  const context = recallContext(rows, "", 500);
  assert.ok(context.includes("🙂雪"));
  assert.ok(context.isWellFormed());
  assert.ok(Buffer.byteLength(context) < 600);
  for (const line of context.split("\n")) {
    const record = JSON.parse(line);
    assert.equal(record.status, "active");
    assert.ok(record.body.isWellFormed());
  }
  const body = "I grow mint on my balcony.";
  const explicit = note("0196d747-1289-78ef-b012-0123456789ab", {
    kind: "explicit",
    title: body,
    body,
    zone: "Asia/Kolkata",
    lastConfirmedAt: at,
  });
  const small = JSON.parse(recallContext([explicit], "", 100));
  assert.equal(small.id, explicit.id);
  assert.equal(small.body, body);
});

test("search pages match automatic retrieval order, scopes only narrow and hidden hits never count", (t) => {
  const { page, hidden, index, scopes } = setup(t, [
    note("g", { body: "Venus" }),
    note("p", { aliases: ["Venus"], scope: "project:a" }),
    note("extra", { scope: "project:aa", body: "Venus" }),
    note("hidden", { aliases: ["Venus"] }),
  ]);
  hidden.add("hidden");
  const search = { op: "search", query: "Venus" };
  const first = page({ ...search, limit: 1 });
  assert.equal(first.nextOffset, 1);
  const last = page({ ...search, offset: first.nextOffset, limit: 1 });
  assert.equal(last.nextOffset, null);
  const ids = [...first.items, ...last.items].map((n) => n.id);
  assert.deepEqual(ids, ["p", "g"]);
  const auto = index.find(scopes, "Venus", 10, { readable: (n) => !hidden.has(n.id) });
  assert.deepEqual(
    ids,
    auto.map((n) => n.id),
  );
  assert.deepEqual(
    page({ ...search, scope: "global" }).items.map((n) => n.id),
    ["g"],
  );
  assert.deepEqual(
    page({ ...search, scope: "project" }).items.map((n) => n.id),
    ["p"],
  );
  assert.deepEqual(page({ ...search, offset: 2 }), { items: [], nextOffset: null });
});

test("read pages reassemble Unicode body exactly and expose safe metadata once", (t) => {
  const seed = note("seed", {
    body: 'a🙂b\n"é雪',
    evidence: [{ source: "s", at, zone: "UTC", quote: "Exact quote" }],
    aliases: ["Sprout"],
    links: ["Visible", "Secret", "Different scope"],
    previous: "h",
    relationships: ["v", "h", "x"].map((target) => ({ id: target + "-edge", target, since: at })),
  });
  const { page, call, hidden } = setup(t, [
    seed,
    note("v", { title: "Visible" }),
    note("h", { title: "Secret" }),
    note("x", { scope: "project:a", title: "Different scope" }),
  ]);
  hidden.add("h");
  const read = { op: "read", id: "seed", limit: 2 };
  const first = page(read);
  assert.equal(first.items[0].body, "a🙂");
  assert.equal(first.nextOffset, 2);
  assert.deepEqual(first.items[0].evidence, seed.evidence);
  assert.deepEqual(first.items[0].aliases, seed.aliases);
  assert.deepEqual(first.items[0].links, ["Visible"]);
  assert.deepEqual(first.items[0].relationships, seed.relationships!.slice(0, 1));
  assert.equal(first.items[0].previous, undefined);
  let body = first.items[0].body;
  let offset: number | null = first.nextOffset;
  while (offset !== null) {
    const next = page({ ...read, offset });
    assert.equal(next.items[0].evidence, undefined);
    body += next.items[0].body;
    offset = next.nextOffset;
  }
  assert.equal(body, seed.body);
  hidden.add(seed.id);
  assert.deepEqual(call(read), call({ ...read, id: "missing" }));
  assert.deepEqual(call({ ...read, id: "x", scope: "global" }), call({ ...read, id: "missing" }));
});

test("explicit timeline and related include readable history with actual statuses and inclusive dates", (t) => {
  const { page, call, hidden } = setup(t, [
    note("now", { body: "Spinach", occurred: "2024-05-01" }),
    note("mistake", { previous: "now", status: "corrected", occurred: "2024-01-01" }),
    note("old", { previous: "now", status: "superseded", validFrom: "2024-03-01" }),
    note("merged", { previous: "now", status: "archived", mentioned: "2024-04-01T21:00:00Z" }),
    note("excluded", { previous: "now", scope: "project:a" }),
  ]);
  const timeline = { op: "timeline", id: "now" };
  const results = page(timeline);
  assert.deepEqual(
    results.items.map((n) => n.status),
    ["corrected", "superseded", "archived", "active"],
  );
  assert.deepEqual(page({ op: "timeline", query: "Spinach" }), results);
  assert.deepEqual(page({ op: "timeline", query: "mistake" }), results);
  const days = { from: "2024-03-01", to: "2024-04-01" };
  assert.deepEqual(
    page({ ...timeline, ...days }).items.map((n) => n.id),
    ["old", "merged"],
  );
  const related = { op: "related", id: "now" };
  assert.deepEqual(
    page(related).items.map((n) => n.id),
    ["merged", "mistake", "old"],
  );
  assert.deepEqual(
    page({ op: "search", query: "Spinach" }).items.map((n) => n.id),
    ["now"],
  );
  hidden.add("old");
  assert.equal(page({ ...timeline, ...days }).items.length, 1);
  hidden.add("now");
  assert.deepEqual(call(related), call({ ...related, id: "missing" }));
  assert.deepEqual(call(timeline), call({ ...timeline, id: "missing" }));
  assert.deepEqual(page({ op: "timeline", query: "Spinach" }), { items: [], nextOffset: null });
});

test("malformed or ambiguous tool requests fail without echoing input", (t) => {
  const { call } = setup(t, [note("n")]);
  const search = { op: "search", query: "n" };
  for (const request of [
    null,
    true,
    [],
    {},
    { op: "delete", id: "n" },
    { op: "timeline" },
    { ...search, op: "read" },
    { ...search, op: "related" },
    { ...search, op: "timeline", id: "n" },
    { op: "read", id: "n", from: "2024-01-01" },
    { op: "read", id: "n", limit: 8193 },
    { ...search, query: "  " },
    { ...search, query: "x".repeat(8193) },
    { ...search, scope: "project:a" },
    { ...search, from: "2024-02-30" },
    { ...search, to: "today" },
    { ...search, from: "2024-01-02", to: "2024-01-01" },
    { ...search, path: "vault-path.md" },
    ...[-1, 0, 51, 2.5, "3", null].map((limit) => ({ ...search, limit })),
    ...[-1, 1.5, 2 ** 54, "1", NaN].map((offset) => ({ ...search, offset })),
  ])
    assert.deepEqual(call(request), { error: "Invalid memory request" });
});
