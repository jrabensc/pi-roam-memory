import assert from "node:assert/strict";
import test from "node:test";
import { Models, type Transport } from "../src/models.ts";
import type { Note, Operation, Turn } from "../src/types.ts";

const turn: Turn = {
  id: "t1",
  session: "s1",
  scope: "global",
  at: "2026-01-10T10:00:00Z",
  zone: "Europe/Paris",
  user: "I met Mira in Paris last Friday.",
  assistant: "What about Tuesday?",
  context: "A trip abroad",
};
const note: Note = {
  id: "n1",
  scope: turn.scope,
  title: "Mira",
  section: "People",
  body: "A friend.",
  sources: ["t0"],
  links: [],
  aliases: [],
  created: turn.at,
  updated: turn.at,
  mentioned: turn.at,
  kind: "person",
  status: "active",
  certainty: "stated",
  revision: "r1",
  path: "/private-file",
};
const other: Note = { ...note, id: "n2", title: "Mira / alias" };
const create: Operation = {
  action: "CREATE",
  title: "Meeting Mira",
  section: "Experiences",
  kind: "event",
  body: "Met Mira in Paris.",
  evidence: "I met Mira in Paris last Friday",
  date: "last Friday",
};

function choice(label: string, p = 0.99) {
  return { choice: label, probabilities: { [label]: p }, confidence: 0 };
}
function answers(intent = "add", p = 0.99, subject = "resolved", content = "factual") {
  return { intent: choice(intent, p), subject: choice(subject), content: choice(content) };
}

function fake(response: unknown = { operations: [create] }) {
  const calls: string[] = [];
  const results: Record<string, unknown> = { jev: answers(), luna: answers() };
  let input: any;
  let prompt = "";
  const io: Transport = {
    async decide(model, state, questions) {
      calls.push(model);
      assert.equal(state.user, turn.user);
      for (const question of Object.values(questions) as any[]) {
        assert.equal(question.type, "choice");
        assert.ok(question.instructions && question.criteria);
      }
      if (results[model] instanceof Error) throw results[model];
      return results[model] as Record<string, unknown>;
    },
    async extract(text) {
      calls.push("extract");
      assert.equal(text, turn.user);
      return { name: "Mira", date: "last Friday", place: "Paris", fact: "Tuesday", other: null };
    },
    async generate(reasoning, system, json) {
      calls.push(reasoning ? "reason" : "generate");
      input = JSON.parse(json);
      prompt = system;
      return response;
    },
  };
  return { models: new Models(io), io, calls, results, input: () => input, prompt: () => prompt };
}

test("factual route uses selected probability inclusively and only literal Clairic evidence", async () => {
  const f = fake();
  f.results.jev = answers("add", 0.9);
  const foreign = { ...other, scope: "project:other" };
  assert.deepEqual(await f.models.form(turn, [note, foreign]), [create]);
  assert.deepEqual(f.calls, ["jev", "extract", "generate"]);
  assert.deepEqual(f.input().literalSpans, ["Mira", "last Friday", "Paris"]);
  assert.deepEqual(f.input().turns, [turn]);
  assert.equal(f.input().notes.length, 1);
  assert.deepEqual(f.input().notes[0].sources, note.sources);
  assert.equal(f.input().notes[0].path, undefined);
  assert.ok(!f.prompt().includes(turn.user));
});

test("contextual route needs no span extraction or extra reasoning", async () => {
  const f = fake();
  f.results.jev = answers("add", 0.99, "resolved", "contextual");
  assert.deepEqual(await f.models.form(turn, []), [create]);
  assert.deepEqual(f.calls, ["jev", "generate"]);
});

test("only confident routine skips, low selected probabilities cross-check with Luna", async () => {
  const f = fake();
  f.results.jev = answers("routine");
  assert.deepEqual(await f.models.form(turn, []), []);
  assert.deepEqual(f.calls, ["jev"]);
  f.calls.length = 0;
  f.results.jev = answers("routine", 0.899);
  f.results.luna = answers("routine", 0.7, "resolved", "contextual");
  assert.deepEqual(await f.models.form(turn, []), [create]);
  assert.deepEqual(f.calls, ["jev", "luna", "reason"]);
  f.calls.length = 0;
  f.results.luna = answers("routine");
  assert.deepEqual(await f.models.form(turn, []), []);
  assert.deepEqual(f.calls, ["jev", "luna"]);
});

test("a low-probability candidate survives a contrary routine judgment, with both judgments forwarded", async () => {
  const f = fake();
  f.results.jev = answers("add", 0.55);
  f.results.luna = answers("routine", 0.98, "resolved", "contextual");
  assert.deepEqual(await f.models.form(turn, []), [create]);
  assert.deepEqual(f.calls, ["jev", "luna", "extract", "reason"]);
  assert.deepEqual(f.input().judgments.jev.intent, { choice: "add", probability: 0.55, clear: false });
  assert.deepEqual(f.input().judgments.luna.intent, { choice: "routine", probability: 0.98, clear: true });
});

test("change, correction, uncertain content or unresolved add cross-check; only residual ambiguity reasons", async () => {
  for (const kind of ["change", "correct"]) {
    const f = fake();
    f.results.jev = f.results.luna = answers(kind);
    await f.models.form(turn, [note]);
    assert.deepEqual(f.calls, ["jev", "luna", "extract", "generate"]);
  }
  const f = fake();
  f.results.jev = { ...answers(), content: choice("factual", 0.7) };
  await f.models.form(turn, []);
  assert.deepEqual(f.calls, ["jev", "luna", "extract", "generate"]);
  f.calls.length = 0;
  f.results.jev = f.results.luna = answers("add", 0.99, "unresolved");
  await f.models.form(turn, []);
  assert.deepEqual(f.calls, ["jev", "luna", "extract", "reason"]);
});

test("privacy requests dominate all other answers; never auto-erase", async () => {
  const suppress = [{ action: "IGNORE", kind: "no-retention" }];
  for (const kind of ["forget", "no_retention"]) {
    const f = fake();
    f.results.jev = answers(kind);
    assert.deepEqual(await f.models.form(turn, [note]), suppress);
    assert.deepEqual(f.calls, kind === "forget" ? ["jev", "luna"] : ["jev"]);
  }
  const f = fake();
  f.results.jev = answers("change");
  f.results.luna = answers("forget");
  assert.deepEqual(await f.models.form(turn, [note]), suppress);
  assert.deepEqual(f.calls, ["jev", "luna"]);
  for (const op of [...suppress, { action: "FORGET", target: "n1" }]) {
    const fallback = fake({ operations: [create, op] });
    assert.deepEqual(await fallback.models.form(turn, [note]), suppress);
  }
});

test("unavailable or malformed optional stages never masquerade as routine", async () => {
  const f = fake();
  f.results.jev = new Error("offline");
  f.io.extract = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await f.models.form(turn, []), [create]);
  assert.deepEqual(f.calls, ["jev", "luna", "generate"]);
  assert.deepEqual(f.input().literalSpans, []);
  f.calls.length = 0;
  f.results.jev = { intent: { choice: "routine", probabilities: { add: 1 } } };
  f.results.luna = new Error("offline");
  assert.deepEqual(await f.models.form(turn, []), [create]);
  assert.deepEqual(f.calls, ["jev", "luna", "generate"]);
});

test("Zod rejects invalid operations and malformed envelopes, generation failures propagate", async () => {
  for (const raw of [
    null,
    [],
    { operations: [{ action: "DELETE" }] },
    { operations: [{ ...create, evidence: 42 }] },
  ]) {
    await assert.rejects(fake(raw).models.form(turn, []), /Invalid memory operations/);
  }
  const f = fake();
  f.io.generate = async () => {
    throw new Error("offline");
  };
  await assert.rejects(f.models.form(turn, []), /offline/);
});

test("only user quotes and in-scope targets can ground content; no structural edits during formation", async () => {
  const reinforce = { action: "REINFORCE", target: note.id, evidence: turn.user };
  const f = fake({
    operations: [
      { ...create, evidence: turn.assistant },
      { ...create, evidence: turn.context },
      { ...create, evidence: "" },
      { ...create, title: " " },
      { ...create, body: undefined },
      { ...create, target: note.id },
      { ...reinforce, target: note.title },
      { ...reinforce, target: other.id },
      { action: "UPDATE", target: note.id, body: "No evidence" },
      { action: "ARCHIVE", target: note.id },
      { ...reinforce, body: "Should not overwrite" },
      create,
    ],
  });
  assert.deepEqual(await f.models.form(turn, [note, { ...other, scope: "project:private" }]), [
    reinforce,
    create,
  ]);
});

test("all review modes use reasoning, with source anchors, proposals and distinct event guidance", async () => {
  for (const reason of ["daily", "weekly", "compaction", "conflict"] as const) {
    const f = fake();
    assert.deepEqual(await f.models.review(reason, [note], [turn], [create]), [create]);
    assert.deepEqual(f.calls, ["reason"]);
    assert.equal(f.input().reason, reason);
    assert.deepEqual(f.input().proposed, [create]);
    assert.deepEqual(f.input().turns, [turn]);
    assert.match(f.prompt(), /Repeated occurrences/);
  }
});

test("note-only review permits structural operations with id references and title links, not new claims", async () => {
  const merge = { action: "MERGE", target: note.id, related: [other.id] };
  const link = { action: "LINK", target: note.id, links: [other.title] };
  const archive = { action: "ARCHIVE", target: note.id };
  const f = fake({
    operations: [
      create,
      { action: "FORGET", target: note.id },
      { ...merge, related: [other.title] },
      { ...merge, related: [note.id] },
      { ...link, links: [other.id] },
      { ...archive, target: "unknown" },
      { ...merge, body: "Unverified" },
      link,
      archive,
    ],
  });
  assert.deepEqual(await f.models.review("weekly", [note, other], []), [merge, link, archive]);
});

test("repeated evidence is not a new source on replay, and independent event ids cannot be merged", async () => {
  const event = { ...note, eventId: "event-a", sources: [turn.id] };
  const repeat = { ...other, eventId: "event-b" };
  const reinforce = { action: "REINFORCE", target: event.id, evidence: turn.user };
  const f = fake({ operations: [reinforce, { action: "MERGE", target: event.id, related: [repeat.id] }] });
  assert.deepEqual(await f.models.review("daily", [event, repeat], [turn]), []);
  assert.deepEqual(await f.models.review("daily", [event, repeat], [{ ...turn, id: "t2" }]), [reinforce]);
});

test("daily and weekly synthesis requires an original user quote, inferred certainty and known inline titles", async () => {
  const map = { ...create, section: "Maps", kind: "map", body: "About [[Mira]]", certainty: "stated" };
  const pattern = { ...create, section: "Self", kind: "pattern", body: "Meeting [[Mira]]" };
  const f = fake({
    operations: [
      map,
      pattern,
      { ...map, evidence: turn.assistant },
      { ...pattern, evidence: undefined },
      { ...map, body: "About [[unknown]]" },
      { ...create, body: "About [[n1]]" },
    ],
  });
  for (const reason of ["daily", "weekly"] as const) {
    assert.deepEqual(await f.models.review(reason, [note], [turn]), [
      { ...map, certainty: "inferred" },
      { ...pattern, certainty: "inferred" },
    ]);
  }
  assert.deepEqual(await f.models.review("weekly", [note], []), []);
  assert.deepEqual(await f.models.form(turn, [note]), []);
});

test("mixed scopes and empty reviews do not reach the transport", async () => {
  const f = fake();
  await assert.rejects(
    f.models.review("daily", [note], [{ ...turn, scope: "project:x" }]),
    /Mixed memory scopes/,
  );
  assert.deepEqual(await f.models.review("daily", [], []), []);
  assert.deepEqual(f.calls, []);
});
