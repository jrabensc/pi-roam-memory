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
    return result as { items: (Note & { matchedAt?: string })[]; nextOffset: number | null };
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
  const context = recallContext(rows, "", 1500, 1000);
  assert.deepEqual(
    context.split("\n").map((s) => JSON.parse(s).id),
    ["mint", "different fact", "another"],
  );
  assert.doesNotMatch(context, /file-digest|vault-path/);
  assert.equal(recallContext([journal, fact], "Recent: MINT likes \n partial shade.", 500, 1000), "");
  assert.equal(recallContext([journal], "Mint?", 500, 1000), "");
});

test("budgeted recall emits complete valid JSON even for long, escaped and multibyte text", () => {
  const rows = [note("a", { body: '🙂雪\n"\\'.repeat(1000) }), note("b")];
  for (const budget of [0, -1, 1, NaN, Infinity]) assert.equal(recallContext(rows, "", budget, 1000), "");
  const context = recallContext(rows, "", 500, 1000);
  assert.ok(context.includes("🙂雪"));
  assert.ok(context.isWellFormed());
  assert.ok([...context].length <= 500);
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
  const small = JSON.parse(recallContext([explicit], "", 200, 1000));
  assert.equal(small.id, explicit.id);
  assert.equal(small.body, body);
  assert.equal(JSON.parse(recallContext([explicit], "", 2000, 1000)).title, undefined);
  const long = { ...explicit, body: body.repeat(100) };
  const record = JSON.parse(recallContext([long], "", 2000, 1000));
  assert.equal(record.title, undefined);
  assert.ok(record.body.startsWith(body));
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

test("automatic excerpts prefer complete sentences, then words, never partial graphemes or words", () => {
  const clip = (body: string, limit: number) => {
    const line = recallContext([note("item", { body })], "", 2000, limit);
    return line && JSON.parse(line).body;
  };
  assert.equal(clip("Lemons grow. Limes prefer sunshine.", 22), "Lemons grow.…");
  assert.equal(clip("Lemons grow. More text.", 13), "Lemons grow.…");
  assert.equal(clip("Several green apples", 15), "Several green…");
  assert.equal(clip("Intercontinental", 8), "");
  assert.equal(clip("🌿 grows", 2), "🌿…");
  assert.equal(clip("e\u0301clair grows", 2), "");
  assert.equal(clip("👩‍🌾 grows", 3), "");
  assert.equal(clip("👩‍🌾 grows", 4), "👩‍🌾…");
  assert.equal(clip("x", 1), "x");
  assert.equal(clip("tea ".repeat(300), 1000), "tea ".repeat(250).trimEnd() + "…");
  assert.equal(clip("tea ".repeat(300), 1200), "tea ".repeat(300));
});

test("automatic total includes metadata, JSON escaping, ellipses and line separators", () => {
  const rows = [note('one"🙂', { body: '🙂\n\t"\\ '.repeat(30) }), note("two", { body: "Other words" })];
  const full = recallContext(rows, "", 2000, 1000);
  assert.equal(full.split("\n").length, 2);
  assert.equal(recallContext(rows, "", [...full].length, 1000), full);
  for (let limit = 1; limit <= [...full].length; limit++) {
    const result = recallContext(rows, "", limit, 1000);
    assert.ok([...result].length <= limit);
    if (!result) continue;
    for (const line of result.split("\n")) {
      const record = JSON.parse(line);
      assert.ok(record.body.isWellFormed());
      assert.equal(record.revision, "v1");
      assert.equal(record.status, "active");
      assert.equal(record.certainty, "stated");
    }
  }
  for (const bad of [0, -1, NaN, Infinity, 3.5]) assert.equal(recallContext(rows, "", 2000, bad), "");
});

test("dedupe uses the whole visible context and recognizes earlier truncated records by revision", () => {
  const fact = note("mint", { body: 'Herb: "mint"\nNeeds some shade.' });
  const prior = recallContext([fact], "", 2000, 15);
  assert.match(JSON.parse(prior).body, /…$/);
  const tail = "\n{malformed JSON}\n" + "other text ".repeat(2000);
  const inject = (n: Note, visible: string) => recallContext([n], visible + tail, 2000, 1000);
  assert.equal(inject(fact, fact.body.toUpperCase()), "");
  assert.equal(inject(fact, `Clock\n${prior}`), "");
  assert.equal(inject({ ...fact, id: "copy" }, inject(fact, "")), "");
  const changed = { ...fact, revision: "v2", certainty: "uncertain" as const };
  assert.equal(JSON.parse(inject(changed, prior)).certainty, "uncertain");
  assert.equal(JSON.parse(inject(changed, inject(fact, ""))).revision, "v2");
  assert.equal(JSON.parse(inject({ ...fact, body: "Edited by hand" }, prior)).body, "Edited by hand");
});

test("lazy automatic recall can pass many visible candidates and stop once a record fills the budget", (t) => {
  const rows = Array.from({ length: 40 }, (_, i) => note(`f${100 + i}`, { body: `Rosemary ${100 + i}` }));
  const { index, scopes } = setup(t, rows);
  const visible = rows
    .slice(0, 30)
    .map((n) => n.body)
    .join("\n");
  const target = recallContext([rows[30]], "", 2000, 1000);
  let checks = 0;
  const matches = index.matches(scopes, "Rosemary", { readable: () => (++checks, true) });
  assert.equal(recallContext(matches, visible, target.length, 1000), target);
  assert.equal(checks, 31);
  assert.equal(index.find(scopes, "Rosemary", 4).length, 4);
});

test("date-only timelines page through history and filter changes, confirmations, scope and visibility", (t) => {
  const day = "2024-05-01";
  const rows = [
    note("old", { occurred: "2020-01-01", status: "superseded", validUntil: day }),
    note("new", { validFrom: `${day}T11:00Z`, scope: "project:a" }),
    note("confirmed", { lastConfirmedAt: `${day}T12:00Z` }),
    note("quote", { evidence: [{ source: "turn", at: `${day}T13:00Z`, zone: "UTC", quote: "Exact" }] }),
    note("mistake", { mentioned: `${day}T14:00Z`, status: "corrected" }),
    note("hidden", { occurred: day }),
    note("private", { occurred: day, scope: "project:aa" }),
    note("outside"),
  ];
  const { page, hidden } = setup(t, rows);
  hidden.add("hidden");
  const range = { op: "timeline", from: day, to: day };
  const first = page({ ...range, limit: 2 });
  assert.deepEqual(
    first.items.map((n) => n.id),
    ["old", "new"],
  );
  assert.equal(first.items[0].matchedAt, day);
  assert.equal(first.nextOffset, 2);
  const last = page({ ...range, offset: first.nextOffset });
  assert.deepEqual(
    last.items.map((n) => n.id),
    ["confirmed", "quote", "mistake"],
  );
  assert.equal(last.items[1].matchedAt, `${day}T13:00Z`);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(
    page({ ...range, scope: "project" }).items.map((n) => n.id),
    ["new"],
  );
  assert.equal(page({ op: "timeline", from: day }).items.length, 6);
  assert.equal(page({ op: "timeline", to: day }).items.length, 5);
  assert.equal(page({ ...range, id: "old" }).items[0].status, "superseded");
  assert.equal(page({ ...range, query: "mistake" }).items[0].status, "corrected");
  assert.equal(page({ ...range, query: "quote", op: "search" }).items[0].id, "quote");
});

test("deliberate search pages cover late direct matches and all readable neighbors", (t) => {
  const rows = Array.from({ length: 65 }, (_, i) => note(`d${100 + i}`, { body: "Lavender" }));
  const peers = Array.from({ length: 70 }, (_, i) => note(`n${100 + i}`, { links: ["d164"] }));
  const { page, hidden, index } = setup(t, [...rows, ...peers]);
  hidden.add("n124");
  index.put({ ...peers[25], revision: "stale" });
  const request = { op: "search", query: "filler ".repeat(1500) + "Lavender", limit: 50 };
  const first = page(request);
  assert.equal(first.nextOffset, 50);
  const second = page({ ...request, offset: first.nextOffset });
  assert.equal(second.nextOffset, 100);
  const last = page({ ...request, offset: second.nextOffset });
  assert.equal(last.nextOffset, null);
  const expected = peers.filter((n) => n.id !== "n124" && n.id !== "n125");
  assert.deepEqual(
    [...first.items, ...second.items, ...last.items].map((n) => n.id),
    [...rows, ...expected].map((n) => n.id),
  );
  const related = page({ op: "related", id: "d164", offset: 50, limit: 50 });
  assert.deepEqual(
    related.items.map((n) => n.id),
    expected.slice(50).map((n) => n.id),
  );
});

test("long historical notes retain their full body and evidence through deliberate read pages", (t) => {
  const row = note("t".repeat(520), {
    status: "archived",
    body: "🪴春".repeat(5000),
    evidence: [{ source: "original", at, zone: "UTC", quote: "Evidence ".repeat(1000) }],
  });
  const { page } = setup(t, [row]);
  const read = { op: "read", id: row.id, limit: 8192 };
  const first = page(read);
  assert.deepEqual(first.items[0].evidence, row.evidence);
  assert.equal(first.nextOffset, 8192);
  const last = page({ ...read, offset: first.nextOffset });
  assert.equal(last.nextOffset, null);
  assert.equal(first.items[0].body + last.items[0].body, row.body);
});
