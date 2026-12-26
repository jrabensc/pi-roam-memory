import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MemoryIndex, duplicate, resolveTime, timeContext } from "../src/search.ts";
import type { Note, Operation, Turn } from "../src/types.ts";

const at = "2024-03-11T03:30:00Z"; // Sunday 23:30 in New York, just after spring forward
const zone = "America/New_York";
const turn: Turn = { id: "turn", session: "session", scope: "global", at, zone, user: "Example" };
function note(id: string, patch: Partial<Note> = {}): Note {
  return {
    id,
    title: id,
    body: "Example",
    section: "People",
    sources: ["old"],
    scope: "global",
    aliases: [],
    links: [],
    created: at,
    updated: at,
    mentioned: at,
    kind: "person",
    status: "active",
    certainty: "stated",
    revision: "r1",
    ...patch,
  };
}
function setup(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const index = new MemoryIndex(db);
  const ids = (q: string, scope = "global") => index.find(scope, q).map((n) => n.id);
  return { db, index, ids };
}

test("literal BM25 search ranks exact aliases, respects limits and handles hostile syntax", (t) => {
  const { index, ids } = setup(t);
  index.refresh([
    note("story", { body: "I saw Comet at the station." }),
    note("dog", { aliases: ["Comet", "Étoile"], body: "A terrier" }),
    note("cat", { body: "Quiet" }),
  ]);
  assert.deepEqual(ids("Comet"), ["dog", "story"]);
  assert.deepEqual(ids("etoile"), ["dog"]);
  assert.deepEqual(ids("What about terriers?"), ["dog"]);
  assert.deepEqual(ids('"Comet*" OR ((+:[])'), ["dog", "story"]);
  assert.deepEqual(ids('* " ;\0'), []);
  assert.deepEqual(ids(""), []);
  assert.equal(index.find("global", "Comet", 1).length, 1);
  assert.deepEqual(index.find("global", "Comet", 0), []);
  assert.deepEqual(index.find("global", "Comet", -1), []);
});

test("two-hop aliases, backlinks, embedded wikilinks, durable entity IDs and cycles stay in exact scope", (t) => {
  const { index, ids } = setup(t);
  index.refresh([
    note("Alex", { aliases: ["Lex"], body: "Plays croquet", links: ["Bee"], entityId: "person-a" }),
    note("Beatrice", { aliases: ["Bee"], body: "Sibling of [[Cleo#Family|C]]." }),
    note("Cleo", { links: ["Bee"] }),
    note("Dana", { links: ["LEX"] }),
    note("Another", { entityId: "person-a" }),
    note("Unrelated"),
    note("private", {
      scope: "project:1",
      title: "Bee",
      entityId: "person-a",
      links: ["Alex"],
      body: "croquet",
    }),
    note("neighbor", { scope: "project:10", title: "Cleo", links: ["Bee"], body: "croquet" }),
  ]);
  assert.equal(ids("croquet")[0], "Alex");
  assert.deepEqual(ids("croquet").sort(), ["Alex", "Another", "Beatrice", "Cleo", "Dana"]);
  assert.deepEqual(ids("croquet", "project:1"), ["private"]);
  assert.deepEqual(ids("croquet", "project:10"), ["neighbor"]);
  assert.deepEqual(ids("croquet", "project:"), []);
  assert.ok(ids("Lex").includes("Cleo"));
  assert.ok(ids("Sibling").includes("Alex"));
});

test("no stale results after update, removal, bad refresh or external writer; nested writes preserve caller transaction", (t) => {
  const { index, db, ids } = setup(t);
  const first = note("item", { aliases: ["Original"], links: ["Friend"] });
  const second = note("item", { title: "Replacement" });
  index.refresh([first, note("Friend")]);
  const other = new MemoryIndex(db);
  index.find("global", "original")[0].title = "Mutation";
  assert.deepEqual(ids("original"), ["item", "Friend"]);
  assert.equal(index.find("global", "original")[0].title, "item");
  db.exec("BEGIN");
  other.put(second);
  assert.deepEqual(ids("original"), []);
  assert.deepEqual(ids("replacement"), ["item"]);
  db.exec("ROLLBACK");
  assert.deepEqual(ids("original"), ["item", "Friend"]);
  assert.throws(() => other.refresh([second, second]), /UNIQUE/);
  assert.deepEqual(ids("original"), ["item", "Friend"]);
  other.remove("item");
  other.remove("item");
  assert.deepEqual(ids("original"), []);
  assert.deepEqual(ids("Friend"), ["Friend"]);
  index.refresh([]);
  assert.deepEqual(ids("Friend"), []);
});

test("historical queries may find superseded but not archived or corrected notes, including by link", (t) => {
  const { index, ids } = setup(t);
  const live = note("live", { title: "Residence", links: ["Former", "Deleted", "Error"] });
  index.refresh([
    live,
    note("Former", { status: "superseded", body: "Residence Boston", validUntil: "2020-06-01" }),
    note("Deleted", { status: "archived", body: "Residence Boston" }),
    note("Error", { status: "corrected", body: "Residence Boston" }),
  ]);
  assert.deepEqual(ids("Residence"), ["live"]);
  assert.deepEqual(ids("Boston"), []);
  assert.deepEqual(ids("Boston history"), ["Former", "live"]);
  index.put({ ...live, status: "archived" });
  assert.deepEqual(ids("Boston history"), ["Former"]);
});

test("time breaks otherwise equal matches, and an explicit occurrence wins over recency", (t) => {
  const { index, ids } = setup(t);
  index.refresh([
    note("a", { title: "Marathon", occurred: "2001-04-22" }),
    note("b", { title: "Marathon", occurred: "2024-03-11T18:00:00+01:00" }),
    note("c", { title: "Marathon", validUntil: "2001-04-22" }),
  ]);
  assert.deepEqual(ids("Marathon"), ["b", "a", "c"]);
  assert.equal(ids("Marathon 2001-04-22")[0], "a");
  assert.deepEqual(ids("2024-03-11"), ["b"]);
});

test("calendar arithmetic is anchored to the original turn, including DST, leap dates and month ends", () => {
  const resolve = (s: string) => resolveTime(s, at, zone);
  assert.equal(resolve("today"), "2024-03-10");
  assert.equal(resolve("yesterday"), "2024-03-09");
  assert.equal(resolve("the day after tomorrow"), "2024-03-12");
  assert.equal(resolve("last Sunday"), "2024-03-03");
  assert.equal(resolve("next Monday"), "2024-03-11");
  assert.equal(resolve("2 weeks ago"), "2024-02-25");
  assert.equal(resolve("in a month"), "2024-04-10");
  assert.equal(resolve("24 hours ago"), "2024-03-09T22:30:00.000-05:00");
  assert.equal(resolve("2024-02-29"), "2024-02-29");
  assert.equal(resolve("1 January 2023"), "2023-01-01");
  assert.equal(resolve("Jan 1, 2023"), "2023-01-01");
  assert.equal(resolveTime("1 month ago", "2024-03-31T12:00:00Z", "UTC"), "2024-02-29");
  assert.equal(resolveTime("today", at, "Asia/Kolkata"), "2024-03-11");
  assert.equal(resolve("2024-11-03T01:30:00-04:00"), "2024-11-03T01:30:00.000-04:00");
  for (const text of [
    "last week",
    "March",
    "next year",
    "2023-02-29",
    "around yesterday",
    "03/04/05",
    "2024-11-03T01:30",
    "2024-03-10T02:30",
    "2024-03-10T00:00+99:99",
    "some time ago",
    "",
  ])
    assert.equal(resolve(text), undefined, text);
  assert.equal(resolveTime("today", "08:00", zone), undefined);
  assert.equal(resolveTime("today", at, "Not/AZone"), undefined);
});

test("time context states local clocks and actual elapsed time, not calendar-day difference", () => {
  const context = timeContext(at, "2024-03-09T23:30:00-05:00", zone);
  assert.match(context, /2024-03-10T23:30:00\.000-04:00/);
  assert.match(context, /America\/New_York/);
  assert.match(context, /23h 0m/);
  assert.match(timeContext(at, undefined, zone), /unknown/);
  assert.match(timeContext(at, "2025-01-01", zone), /out of order/);
});

test("deduplication requires matching content and identity in the current active scope", () => {
  const existing = note("Alex", { aliases: ["Lex"], body: "Likes hiking" });
  const op: Operation = { action: "CREATE", title: "Lex", body: "likes   hiking" };
  assert.equal(duplicate([existing], op, turn), existing);
  assert.equal(duplicate([existing, { ...existing, id: "namesake" }], op, turn), undefined);
  assert.equal(duplicate([existing], { ...op, title: "Alice" }, turn), undefined);
  assert.equal(duplicate([existing], { ...op, body: "Dislikes hiking" }, turn), undefined);
  assert.equal(duplicate([existing], { ...op, kind: "project" }, turn), undefined);
  assert.equal(duplicate([{ ...existing, status: "corrected" }], op, turn), undefined);
  assert.equal(duplicate([{ ...existing, scope: "project:a" }], op, turn), undefined);
});

test("identical activities may be distinct occurrences; a repeated source or exact date can identify the same event", () => {
  const existing = note("Walk", { kind: "event", eventId: "event1" });
  const op: Operation = { action: "CREATE", title: "Walk", kind: "event", body: "Example" };
  assert.equal(duplicate([existing], op, turn), undefined);
  assert.equal(duplicate([existing], op, { ...turn, id: "old" }), existing);
  const dated = { ...existing, occurred: "2024-03-09" };
  assert.equal(duplicate([dated], { ...op, date: "yesterday" }, turn), dated);
  assert.equal(duplicate([dated], { ...op, date: "today" }, turn), undefined);
  assert.equal(duplicate([dated], { ...op, date: "recently" }, turn), undefined);
});

test("exact aliases bypass token filtering and deterministic ties survive a rebuild", (t) => {
  const { index, ids } = setup(t);
  const rows = [
    note("plus", { aliases: ["++", "Who", "Ocean view"], body: "Long note ".repeat(200) }),
    note("z", { body: "Ocean view" }),
    note("a", { body: "Ocean view" }),
  ];
  for (const order of [rows, rows.toReversed()]) {
    index.refresh(order);
    assert.deepEqual(ids(" ++ "), ["plus"]);
    assert.deepEqual(ids("who"), ["plus"]);
    assert.deepEqual(ids("OCEAN   VIEW"), ["plus", "a", "z"]);
  }
});

test("combined scopes preserve native FTS5 BM25 order before expanding the graph", (t) => {
  const { index, db } = setup(t);
  index.refresh([
    note("old", { scope: "project:a", body: "fossil ".repeat(12), occurred: "1970-01-01" }),
    note("new", { title: "Recent fossil", body: "Last week's excavation", links: ["Neighbor"] }),
    note("Neighbor"),
    note("hidden", { scope: "project:ab", body: "fossil" }),
  ]);
  const expected = db
    .prepare(
      `
    SELECT n.id FROM pm_fts JOIN pm_search n ON n.key=pm_fts.rowid
    WHERE pm_fts MATCH 'fossil' AND n.scope IN ('global','project:a') ORDER BY bm25(pm_fts)`,
    )
    .all()
    .map((row) => row.id);
  const result = index.find(["global", "project:a"], "fossil");
  assert.deepEqual(
    result.map((n) => n.id),
    [...expected, "Neighbor"],
  );
  assert.equal(result[0].id, "old");
});

test("unreadable graph vertices cannot seed or bridge automatic recall", (t) => {
  const { index } = setup(t);
  index.refresh([
    note("seed", { body: "Dandelion", links: ["bridge"] }),
    note("bridge", { links: ["end"] }),
    note("end"),
  ]);
  const search = (deny: string) =>
    index
      .find("global", "dandelion", 10, {
        readable: (n) => n.id !== deny,
      })
      .map((n) => n.id);
  assert.deepEqual(search("seed"), []);
  assert.deepEqual(search("bridge"), ["seed"]);
  assert.deepEqual(search(""), ["seed", "bridge", "end"]);
});

test("long queries retain late words, long identifiers and literal FTS semantics", (t) => {
  const { index, ids } = setup(t);
  const identifier = "x".repeat(130);
  const pad = Array.from({ length: 80 }, (_, i) => `filler${i}`).join(" ");
  index.refresh([note("target", { body: `Tangerine ${identifier}` }), note("other")]);
  assert.deepEqual(ids(`${pad} Tangerine`), ["target"]);
  assert.deepEqual(ids(`${pad.repeat(20)} \"column:(${identifier})*\"`), ["target"]);
});

test("every readable direct hit and neighbor can seed a hop; cycles do not repeat checks", (t) => {
  const { index } = setup(t);
  const direct = Array.from({ length: 15 }, (_, i) => note(`d${i}`, { body: "Coriander" }));
  const neighbors = Array.from({ length: 30 }, (_, i) => note(`n${i.toString().padStart(2, "0")}`));
  // Equal-length direct hits tie on id; link back from the neighbors to the last hit.
  for (const row of neighbors) row.links = ["d9"];
  const end = note("end", { links: ["n29"] });
  const hidden = note("hidden", { links: ["d9", "unreachable"] });
  index.refresh([...direct, ...neighbors, end, hidden, note("unreachable")]);
  const checked = new Set<string>();
  const results = index.find("global", "Coriander", undefined, {
    readable(n) {
      assert.ok(!checked.has(n.id));
      checked.add(n.id);
      return n.id !== hidden.id;
    },
  });
  assert.deepEqual(
    results.map((n) => n.id),
    [...direct.map((n) => n.id).sort(), ...neighbors.map((n) => n.id), "end"],
  );
  assert.ok(!checked.has("unreachable"));
});
