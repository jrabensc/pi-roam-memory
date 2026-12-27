import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine.ts";
import { options } from "../src/config.ts";
import type { Intelligence, Turn } from "../src/types.ts";
import { Models } from "../src/models.ts";
import { transport, models } from "../src/transport.ts";
import { Service } from "../src/service.ts";

function testDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "memory-sandbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const cfg = options.parse({ enabled: true, daily: false, weekly: false, zone: "Asia/Kolkata" });
const turn: Turn = {
  scope: "global",
  id: "s1:1:1",
  session: "s1",
  at: "2026-01-12T21:00:00Z",
  zone: "Asia/Kolkata",
  user: "Yesterday I met Mia in Jaipur.",
  assistant: "How was the trip?",
};
const op = {
  action: "CREATE",
  title: "Jaipur lunch",
  kind: "event",
  body: "Lunch with Mia in Jaipur.",
  evidence: "met Mia",
  section: "Experiences",
  date: "yesterday",
} as const;
const fake: Intelligence = { form: async () => [{ ...op }], review: async () => [] };
function setup(t: TestContext, intel: Intelligence = fake) {
  const dir = testDir(t);
  const root = join(dir, "AI Memory");
  const db = join(dir, "data.sqlite");
  const make = () => new Engine(root, db, { ...cfg }, intel);
  const engine = make();
  t.after(() => engine.close());
  return { engine, dir, root, make };
}

test("real vault: restart, recall, review and edit without duplicating source turns", async (t) => {
  const checks: string[] = [];
  const { engine, root, make } = setup(t, {
    ...fake,
    review: async (mode, notes, turns) => {
      checks.push(mode);
      assert.equal(turns[0].user, turn.user);
      assert.equal(notes[0].title, "Jaipur lunch");
      return [{ ...op }];
    },
  });
  assert.ok(engine.capture(turn));
  assert.equal(engine.capture(turn), false);
  await engine.queue.runOnce();
  assert.deepEqual(engine.queue.stats(), { pending: 0, done: 1, failed: 0 });
  const note = engine.vault.scan().find((n) => n.kind === "event")!;
  assert.equal(note.occurred, "2026-01-12");
  assert.ok(note.eventId);
  engine.compact("global", "s1", "marker", [turn.id]);
  engine.compact("global", "s1", "marker", [turn.id]);
  await engine.queue.runOnce();
  assert.deepEqual(checks, ["compaction"]);
  assert.equal(engine.size, 2);
  await engine.close();
  const reopened = make();
  t.after(() => reopened.close());
  const second = { ...turn, id: "s2:1:3", session: "s2", user: "Tell me about Jaipur" };
  assert.match(reopened.recall(second, ""), /Lunch with Mia/);
  assert.equal(reopened.capture(turn), false);
  const path = join(root, note.path!);
  const contents = readFileSync(path, "utf8");
  writeFileSync(path, contents.replace("Lunch with Mia", "Picnic with Mia"));
  reopened.rebuild();
  assert.match(reopened.recall(second, "", "Picnic"), /Picnic/);
  writeFileSync(path, contents.replace("---\n", "---\nprivate: true\n"));
  reopened.rebuild();
  assert.doesNotMatch(reopened.recall(second, "", "Picnic"), /Picnic/);
});

test("scope, correction, history and explicit forgetting survive a rebuild", async (t) => {
  const { engine } = setup(t);
  const cmd = (i: number, user: string) => engine.command({ ...turn, id: `cmd:${i}`, user }, "");
  const result = cmd(1, "/remember Favourite colour is teal.");
  assert.equal(result, cmd(1, "/remember Favourite colour is teal."));
  const id = result.split(" ")[1];
  assert.match(cmd(2, `/correct ${id} Favourite colour is indigo.`), /Corrected/);
  assert.equal(engine.vault.scan().filter((n) => n.status === "corrected").length, 1);
  const project = { ...turn, scope: "project:abc", user: "indigo" };
  engine.cfg.projects = { abc: "project" };
  assert.doesNotMatch(engine.recall(project, "abc"), /indigo/);
  engine.cfg.projects.abc = "combined";
  assert.match(engine.recall(project, "abc"), /indigo/);
  engine.cfg.projects.abc = "off";
  assert.equal(engine.recall(project, "abc"), "");
  assert.match(cmd(3, `/forget ${id}`), /Forgot/);
  engine.rebuild();
  assert.equal(engine.size, 0);
});

test("no retention and forget remove source journals and prevent replay", async (t) => {
  const { engine } = setup(t, {
    ...fake,
    form: async (x) => (x.id === "secret" ? [{ action: "IGNORE", kind: "no-retention" }] : [{ ...op }]),
  });
  engine.capture({ ...turn, id: "secret" });
  engine.capture(turn);
  await engine.queue.runOnce();
  assert.equal(engine.size, 2);
  const note = engine.vault.scan().find((n) => n.kind === "event")!;
  assert.match(engine.command({ ...turn, id: "forget", user: `/forget ${note.id}` }, ""), /Forgot/);
  assert.equal(engine.size, 0);
  assert.equal(engine.capture(turn), false);
  assert.equal(engine.capture({ ...turn, id: "secret" }), false);
});

test("background queue does not block recall or write output after temporary mode", async (t) => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { engine } = setup(t, {
    ...fake,
    form: async () => {
      started.resolve();
      await gate.promise;
      return [{ ...op }];
    },
  });
  engine.capture(turn);
  const drain = engine.queue.runOnce();
  await started.promise;
  assert.match(engine.recall(turn, ""), /Current time/);
  engine.cfg.temporary = ["s1"];
  gate.resolve();
  await drain;
  assert.equal(engine.size, 0);
});

test("separate calendar occurrences from one source stay separate", async (t) => {
  const { engine } = setup(t, { ...fake, form: async () => [{ ...op }, { ...op, date: "today" }] });
  engine.capture(turn);
  await engine.queue.runOnce();
  assert.equal(engine.vault.scan().filter((n) => n.eventId).length, 2);
});

test("server binds to one owner, settings and scope survive restart", async (t) => {
  const dir = testDir(t);
  const store = join(dir, "service");
  const svc = new Service(store, fake);
  assert.equal(JSON.parse(await svc.control("A", "load", "")).online, false);
  await svc.control("A", "save", JSON.stringify({ ...cfg, vault: dir }));
  try {
    await assert.rejects(svc.control("B", "load", ""));
    const req = {
      kind: "recall" as const,
      person: "A",
      at: turn.at,
      user: "/memory project",
      project: "p",
      source: "1:1",
      answer: "",
      ids: [],
    };
    assert.match(await svc.event("s1", req), /applied/);
    assert.match(await svc.event("s1", { ...req, source: "1:2", user: "/remember telescope" }), /Remembered/);
    assert.equal(await svc.event("s1", { ...req, person: "B", user: "telescope" }), "");
    await svc.close();
    const next = new Service(store, fake);
    t.after(() => next.close());
    assert.match(await next.event("s2", { ...req, user: "/recall telescope" }), /telescope/);
    assert.doesNotMatch(
      await next.event("s2", { ...req, user: "/recall telescope", project: "" }),
      /telescope/,
    );
  } finally {
    await svc.close();
  }
});

test("provider wire formats, routing, literal evidence and reasoning switches with fake fetch", async () => {
  const calls: string[] = [];
  const choice = (choice: string, p = 1) => ({ choice, probabilities: { [choice]: p } });
  const send: typeof fetch = async (url, opts) => {
    const request = JSON.parse(String(opts?.body));
    const id = request.model;
    calls.push(id);
    assert.equal(opts?.redirect, "error");
    if (id === models.jev || id === models.luna) {
      assert.match(String(url), /\/v1\/systemone$/);
      return Response.json({
        answers: {
          intent: choice("add", id === models.jev ? 0.8 : 1),
          content: choice("factual"),
          subject: choice("resolved"),
        },
      });
    }
    if (id === models.literal) {
      assert.match(String(url), /alpha\/extractions/);
      return Response.json({ answers: { name: { value: "Mia" } } });
    }
    assert.match(String(url), /chat\/completions/);
    assert.equal(request.response_format.type, "json_schema");
    assert.equal(request.reasoning.enabled, calls.length === 5);
    if (!request.reasoning.enabled)
      assert.deepEqual(JSON.parse(request.messages[1].content).literalSpans, ["Mia"]);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ operations: [op] }) } }] });
  };
  const m = new Models(transport(async () => "test", send));
  assert.deepEqual(await m.form(turn, []), [op]);
  await m.review("weekly", [], [turn]);
  assert.deepEqual(calls, [models.jev, models.luna, models.literal, models.deep, models.deep]);
});

test("shutdown during extraction leaves uncommitted work recoverable", async (t) => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { engine, make } = setup(t, {
    ...fake,
    form: async () => {
      entered.resolve();
      await finish.promise;
      return [{ ...op }];
    },
  });
  engine.capture(turn);
  const drain = engine.queue.runOnce();
  await entered.promise;
  const stop = engine.close();
  finish.resolve();
  await drain;
  await stop;
  const recovered = make();
  t.after(() => recovered.close());
  assert.equal(recovered.size, 0);
  assert.equal(recovered.queue.stats().pending, 1);
  await recovered.queue.runOnce();
  assert.equal(recovered.size, 2);
  assert.equal(recovered.queue.stats().done, 1);
  const notes = recovered.vault.scan();
  const event = notes.find((n) => n.kind === "event")!;
  const journal = notes.find((n) => n.kind === "journal")!;
  assert.equal(event.zone, turn.zone);
  assert.equal(event.lastConfirmedAt, turn.at);
  assert.equal(event.evidence?.[0].quote, "met Mia");
  assert.equal(journal.relationships?.[0].target, event.id);
  assert.equal(journal.relationships?.[0].id[14], "7");
});

test("private edit immediately revokes recall even before watcher runs", async (t) => {
  const { engine, root } = setup(t);
  engine.command({ ...turn, user: "/remember violet bicycle" }, "");
  const file = join(root, engine.vault.scan()[0].path!);
  writeFileSync(file, readFileSync(file, "utf8").replace("---\n", "---\nprivate: true\n"));
  assert.doesNotMatch(engine.recall(turn, "", "violet"), /violet/);
});

test("a forgotten source is not replayed after restart, even if delivery metadata is rebuilt", async (t) => {
  const { engine, make } = setup(t);
  engine.capture(turn);
  await engine.queue.runOnce();
  const target = engine.vault.scan().find((n) => n.kind === "event")!;
  engine.command({ ...turn, id: "s1:1:4", user: `/forget ${target.id}` }, "");
  engine.db.exec("DELETE FROM memory_jobs");
  await engine.close();
  const next = make();
  t.after(() => next.close());
  next.rebuild();
  assert.equal(next.capture(turn), false);
  assert.equal(next.size, 0);
});

test("supersession requires review and retains the previous validity interval", async (t) => {
  const proposal = {
    action: "SUPERSEDE" as const,
    target: "",
    body: "My city is London.",
    evidence: "London",
    date: "today",
  };
  const { engine } = setup(t, {
    form: async () => [proposal],
    review: async (reason, notes, turns, proposed) => {
      assert.equal(reason, "conflict");
      assert.equal(notes[0].id, proposal.target);
      assert.equal(proposed?.[0].body, proposal.body);
      return [proposal];
    },
  });
  proposal.target = engine
    .command({ ...turn, id: "old", user: "/remember My city is Jaipur." }, "")
    .split(" ")[1];
  engine.capture({ ...turn, user: "My city changed from Jaipur to London." });
  await engine.queue.runOnce();
  const notes = engine.vault.scan();
  assert.equal(notes.find((n) => n.status === "superseded")?.validUntil, "2026-01-13");
  assert.equal(notes.find((n) => n.id === proposal.target)?.validFrom, "2026-01-13");
});

test("fresh install without Pi providers supports local memory and keeps saved settings", async (t) => {
  const dir = testDir(t);
  const store = join(dir, "service");
  let ready = false;
  const providers = {
    ready: async () => ready,
    authorize: async () => {
      throw Error("unexpected authorization");
    },
  };
  const svc = new Service(store, providers);
  t.after(() => svc.close());
  const { settings } = JSON.parse(await svc.control("owner", "load", ""));
  assert.equal(settings.enabled, false);
  assert.equal(settings.capture, false);
  const local = { ...settings, vault: dir, enabled: true };
  assert.ok(JSON.parse(await svc.control("owner", "save", JSON.stringify(local))).online);
  await svc.close();
  ready = true;
  const restarted = new Service(store, providers);
  t.after(() => restarted.close());
  assert.equal(JSON.parse(await restarted.control("owner", "load", "")).settings.capture, false);
});

test("denied Pi authorization fails closed without disclosure or fallback", async () => {
  const attempts: string[] = [];
  let sent = false;
  const m = new Models(
    transport(
      async (name) => {
        attempts.push(name);
        throw new Error("synthetic-private-provider-detail");
      },
      async () => {
        sent = true;
        return Response.json({});
      },
    ),
  );
  await assert.rejects(m.form(turn, []), { message: "Pi Roam provider authorization unavailable" });
  assert.equal(sent, false);
  assert.deepEqual(attempts, ["openrouter"]);
});

test("restored forgotten files and revisions stay absent from all read paths", async (t) => {
  const { engine, root, make } = setup(t);
  const id = engine.command({ ...turn, user: "/remember Jaipur telescope" }, "").split(" ")[1];
  engine.command({ ...turn, id: "s1:1:2", user: "/correct " + id + " Jaipur camera" }, "");
  const originals = engine.vault
    .scan()
    .map((n) => ({ path: join(root, n.path!), text: readFileSync(join(root, n.path!)), id: n.id }));
  assert.equal(originals.length, 2);
  assert.match(engine.command({ ...turn, id: "s1:1:3", user: "/forget " + id }, ""), /Forgot/);
  await engine.close();
  for (const file of originals) writeFileSync(file.path, file.text);
  const next = make();
  t.after(() => next.close());
  for (const { id } of originals) {
    for (const op of ["read", "related", "timeline"])
      assert.deepEqual(next.tool(turn, "", { op, id }), { error: "Memory not found" });
  }
  assert.deepEqual(next.tool(turn, "", { op: "search", query: "Jaipur" }), { items: [], nextOffset: null });
  assert.doesNotMatch(next.recall(turn, "", "Jaipur"), /camera|telescope/);
});
test("Jev history is authorized Pi input, never journal text, shared, temporary or forgotten turns", (t) => {
  const { engine } = setup(t);
  engine.cfg.journal = false;
  const old = Array.from({ length: 6 }, (_, i) => ({
    source: "1:" + i,
    user: "Original " + i + " " + "x".repeat(800),
  }));
  for (const m of old) engine.clock({ ...turn, id: "s1:" + m.source, user: m.user }, "");
  const current = { ...turn, id: "s1:1:latest" };
  const excluded = [
    { source: "none", user: "No clock row" },
    { source: "deleted", user: "Forgotten" },
    { source: "temp", user: "Temporary" },
    { source: "project", user: "Other project" },
  ];
  engine.clock({ ...turn, id: "s1:deleted" }, "");
  engine.db.prepare("INSERT INTO pm_blocked VALUES (?)").run("s1:deleted");
  engine.cfg.temporary = ["s1"];
  engine.clock({ ...turn, id: "s1:temp" }, "");
  engine.cfg.temporary = [];
  engine.clock({ ...turn, scope: "project:p", id: "s1:project" }, "p");
  const candidates = [...old, ...excluded];
  assert.deepEqual(
    engine.recent(current, "", candidates),
    old.slice(1).map((m) => m.user),
  );
  assert.deepEqual(engine.recent({ ...current, session: "other" }, "", candidates), []);
});
test("repeated mentions reinforce a single dated fact; new evidence enriches it without changing identity", async (t) => {
  const fact = {
    action: "CREATE",
    title: "Garden",
    body: "I grow mint in the garden.",
    kind: "fact",
    evidence: "grow mint",
  } as const;
  const { engine } = setup(t, {
    ...fake,
    form: async (input, known) =>
      input.user.includes("basil")
        ? [
            {
              action: "UPDATE",
              target: known[0].id,
              body: "I grow mint and basil in the garden.",
              evidence: "basil",
            },
          ]
        : [fact],
  });
  const record = async (n: number, user: string) => {
    const at = "2026-01-1" + n + "T09:00:00Z";
    assert.ok(engine.capture({ ...turn, id: "s1:1:" + n, user, at }));
    await engine.queue.runOnce();
    const active = engine.vault.scan().filter((n) => n.status === "active" && n.kind === "fact");
    assert.equal(active.length, 1);
    assert.equal(active[0].lastConfirmedAt, at);
    assert.equal(active[0].evidence?.length, n);
    return active[0];
  };
  const first = await record(1, "I grow mint in the garden.");
  const second = await record(2, "Yes, I still grow mint.");
  assert.equal(first.id, second.id);
  assert.equal(second.body, first.body);
  assert.equal(engine.vault.scan().filter((n) => n.section === "Archive").length, 0);
  const third = await record(3, "In my garden I grow mint and basil.");
  assert.equal(first.id, third.id);
  assert.match(third.body, /basil/);
  assert.ok(engine.vault.scan().some((n) => n.previous === third.id && n.body === first.body));
  assert.deepEqual(third.sources, ["s1:1:1", "s1:1:2", "s1:1:3"]);
});
