import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { RelevanceGate } from "../src/relevance.ts";
import type { NativeProviders } from "../src/transport.ts";
import type { Turn } from "../src/types.ts";

const turn: Turn = {
  id: "t1",
  scope: "project:one",
  session: "s1",
  at: "2026-01-10T10:00:00Z",
  zone: "Europe/Paris",
  user: "Which one would suit me?",
  context: "unrelated journal context",
  assistant: "not part of the question",
};
const recent = "We discussed two travel plans.";
const response = (noul: unknown) => Response.json({ answers: { relevant: { type: "noul", noul } } });

function setup(t: TestContext, send: typeof fetch = async () => response(0.99)) {
  const fetch = t.mock.method(globalThis, "fetch", send);
  const auth = t.mock.fn<NativeProviders["authorize"]>(async () => "test-token");
  const providers = { ready: t.mock.fn(async () => false), authorize: auth };
  const controller = new AbortController();
  const gate = new RelevanceGate(providers, controller.signal);
  return { gate, controller, auth, fetch };
}

test("only scoped Jev gets the current input and recent conversation in a single Noul", async (t) => {
  const { gate, auth, fetch } = setup(t);
  assert.equal(await gate.check(turn, recent), "yes");
  assert.equal(auth.mock.callCount(), 1);
  const [name, target, signal] = auth.mock.calls[0].arguments;
  assert.equal(name, "typesafe");
  assert.deepEqual(target, { scope: turn.scope, session: turn.session });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(init?.signal, signal);
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-token");
  const { model, state, questions } = JSON.parse(String(init?.body));
  assert.equal(model, "jev-latest");
  assert.deepEqual(state, { user: turn.user, recent });
  assert.deepEqual(Object.keys(questions), ["relevant"]);
  assert.equal(questions.relevant.type, "noul");
  assert.match(questions.relevant.instructions, /outside the current conversation/);
});

test("only high probability passes; missing, malformed and failed responses are unavailable", async (t) => {
  const { gate, fetch } = setup(t);
  const cases = [
    [response(0.9), "yes"],
    [response(0.899), "no"],
    [response(0), "no"],
    [response("1"), "unavailable"],
    [response(1.1), "unavailable"],
    [response(-1), "unavailable"],
    [Response.json({ answers: {} }), "unavailable"],
    [Response.json({ answers: { relevant: { type: "choice", probability: 1 } } }), "unavailable"],
    [new Response("not JSON"), "unavailable"],
    [new Response(null, { status: 403 }), "unavailable"],
  ] as const;
  for (const [i, [result, expected]] of cases.entries()) {
    fetch.mock.mockImplementationOnce(async () => result);
    assert.equal(await gate.check({ ...turn, id: String(i) }, recent), expected);
  }
  assert.equal(fetch.mock.callCount(), cases.length);
});

test("a denied native login never sends data or triggers a fallback", async (t) => {
  const { gate, auth, fetch } = setup(t);
  auth.mock.mockImplementation(async () => {
    throw new Error("no access");
  });
  assert.equal(await gate.check(turn, recent), "unavailable");
  assert.equal(await gate.check(turn, recent), "unavailable");
  assert.equal(auth.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});

test("concurrent and repeated requests share a decision only within the same scoped turn", async (t) => {
  const { gate, fetch } = setup(t, async () => response(0.1));
  assert.deepEqual(await Promise.all([gate.check(turn, recent), gate.check({ ...turn }, recent)]), [
    "no",
    "no",
  ]);
  assert.equal(await gate.check(turn, "later context"), "no");
  assert.equal(fetch.mock.callCount(), 1);
  await gate.check({ ...turn, session: "s2" }, recent);
  await gate.check({ ...turn, scope: "global" }, recent);
  await gate.check({ ...turn, id: "t2" }, recent);
  assert.equal(fetch.mock.callCount(), 4);
  gate.clear();
  await gate.check(turn, recent);
  assert.equal(fetch.mock.callCount(), 5);
});

test("old decisions are evicted", async (t) => {
  const { gate, fetch } = setup(t);
  await gate.check(turn, recent);
  for (let i = 0; i < 128; i++) await gate.check({ ...turn, id: String(i) }, recent);
  await gate.check(turn, recent);
  assert.equal(fetch.mock.callCount(), 130);
});

test("the 250ms budget includes stalled authorization and prevents a late send", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gate, fetch, auth } = setup(t);
  const token = Promise.withResolvers<string>();
  auth.mock.mockImplementation(() => token.promise);
  const decision = gate.check(turn, recent);
  const signal = auth.mock.calls[0].arguments[2];
  t.mock.timers.tick(249);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await decision, "timeout");
  token.resolve("late-token");
  assert.equal(await gate.check(turn, recent), "timeout");
  assert.equal(auth.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});

test("late authorization cannot start a request before a delayed timer fires", async (t) => {
  const { gate, auth, fetch } = setup(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  auth.mock.mockImplementation(async () => {
    now += 251;
    return "late-token";
  });
  assert.equal(await gate.check(turn, recent), "timeout");
  assert.equal(fetch.mock.callCount(), 0);
});

test("fetch gets only the remaining budget even when it ignores cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = Promise.withResolvers<AbortSignal>();
  const { gate, auth } = setup(t, async (_, init) => {
    sent.resolve(init!.signal!);
    return new Promise<Response>(() => {});
  });
  auth.mock.mockImplementation(async () => {
    t.mock.timers.tick(200);
    return "test-token";
  });
  const decision = gate.check(turn, recent);
  const signal = await sent.promise;
  t.mock.timers.tick(49);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await decision, "timeout");
});

test("clear cancels shared work, permits a fresh check and ignores the late answer", async (t) => {
  const sent = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<Response>();
  const { gate, fetch } = setup(t, async () => response(0.1));
  fetch.mock.mockImplementationOnce(async (_, init) => {
    sent.resolve(init!.signal!);
    return late.promise;
  });
  const pending = Promise.all([gate.check(turn, recent), gate.check(turn, recent)]);
  const signal = await sent.promise;
  gate.clear();
  assert.equal(signal.aborted, true);
  assert.deepEqual(await pending, ["unavailable", "unavailable"]);
  assert.equal(await gate.check(turn, recent), "no");
  late.resolve(response(1));
  assert.equal(await gate.check(turn, recent), "no");
  assert.equal(fetch.mock.callCount(), 2);
});

test("shutdown cancels authorization and disables future checks", async (t) => {
  const { gate, controller, auth, fetch } = setup(t);
  auth.mock.mockImplementation(() => new Promise<string>(() => {}));
  const pending = gate.check(turn, recent);
  controller.abort();
  assert.equal(auth.mock.calls[0].arguments[2].aborted, true);
  assert.equal(await pending, "unavailable");
  gate.clear();
  assert.equal(await gate.check(turn, recent), "unavailable");
  assert.equal(auth.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});
