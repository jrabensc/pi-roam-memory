import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { options, type Settings } from "../src/config.ts";
import { RelevanceGate } from "../src/relevance.ts";
import { transport, type NativeProviders } from "../src/transport.ts";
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
const recent = ["We discussed two travel plans."];
const response = (noul: unknown) => Response.json({ answers: { relevant: { type: "noul", noul } } });
const overflow = (detail: unknown = { code: "max_tokens_exceeded" }) =>
  Response.json({ detail }, { status: 400 });

function setup(
  t: TestContext,
  send: typeof fetch = async () => response(0.99),
  settings: Partial<Settings> = {},
) {
  const fetch = t.mock.method(globalThis, "fetch", send);
  const auth = t.mock.fn<NativeProviders["authorize"]>(async () => "test-token");
  const providers = { ready: t.mock.fn(async () => false), authorize: auth };
  const controller = new AbortController();
  const gate = new RelevanceGate(providers, controller.signal, options.parse(settings));
  const states = () =>
    fetch.mock.calls.map(({ arguments: [, init] }) => JSON.parse(String(init?.body)).state);
  return { gate, controller, auth, fetch, states };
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
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("authorization"), "Bearer test-token");
  assert.equal(headers.has("TypeSafe-Danger-Zone-Long-Context"), false);
  const { model, state, questions } = JSON.parse(String(init?.body));
  assert.equal(model, "jev-latest");
  assert.deepEqual(state, { user: turn.user, recent });
  assert.deepEqual(Object.keys(questions), ["relevant"]);
  assert.equal(questions.relevant.type, "noul");
  assert.match(questions.relevant.instructions, /outside the current conversation/);
});

test("Jev can use OpenRouter's System One route when configured", async (t) => {
  const { gate, auth, fetch } = setup(t, undefined, { jevProvider: "openrouter" });
  assert.equal(await gate.check(turn, recent), "yes");
  const [name] = auth.mock.calls[0].arguments;
  assert.equal(name, "openrouter");
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://openrouter.ai/api/v1/systemone");
  const { model, state, questions } = JSON.parse(String(init?.body));
  assert.equal(model, "~typesafe/jev-latest");
  assert.deepEqual(state, { user: turn.user, recent });
  assert.equal(questions.relevant.type, "noul");
});

test("only high probability passes; missing, malformed and failed responses are unavailable", async (t) => {
  const { gate, fetch } = setup(t);
  const cases = [
    [response(0.8), "yes"],
    [response(0.799), "no"],
    [response(0), "no"],
    [response("1"), "unavailable"],
    [response(1.1), "unavailable"],
    [response(-1), "unavailable"],
    [Response.json({ answers: {} }), "unavailable"],
    [Response.json({ answers: { relevant: { type: "choice", probability: 1 } } }), "unavailable"],
    [new Response("not JSON"), "unavailable"],
    [new Response(null, { status: 403 }), "unavailable"],
    [new Response("not JSON", { status: 400 }), "unavailable"],
    [overflow({ code: "bad_request", input: "max_tokens_exceeded" }), "unavailable"],
    [Response.json({ detail: "max_tokens_exceeded" }, { status: 429 }), "unavailable"],
    [new Response(null, { status: 413 }), "unavailable"],
  ] as const;
  for (const [i, [result, expected]] of cases.entries()) {
    fetch.mock.mockImplementationOnce(async () => result);
    assert.equal(await gate.check({ ...turn, id: String(i) }, recent), expected);
  }
  assert.equal(fetch.mock.callCount(), cases.length);
});

test("a configured percentage replaces the default and the cutoff is inclusive", async (t) => {
  const { gate, fetch } = setup(t, async () => response(0.925), { recallConfidencePercent: 92.5 });
  fetch.mock.mockImplementationOnce(async () => response(0.924));
  assert.equal(await gate.check(turn, []), "no");
  assert.equal(await gate.check(turn, []), "yes");
});

test("only explicit context overflow drops one whole oldest user message at a time", async (t) => {
  const { gate, fetch, states } = setup(t);
  const user = "current input 🏔".repeat(10000);
  const history = ["older", "first".repeat(20000), "second", "third", "fourth", "fifth"];
  // TypeSafe HTTP 400 has a string or object detail; 413 is a separate body-size error.
  const details = [
    { code: "max_tokens_exceeded", message: "Question exceeds context" },
    { error: "max_tokens_exceeded" },
    { type: "max_tokens_exceeded" },
    "max_tokens_exceeded",
  ];
  details.forEach((detail, i) => fetch.mock.mockImplementationOnce(async () => overflow(detail), i));
  assert.equal(await gate.check({ ...turn, user }, history), "yes");
  assert.equal(history.length, 6);
  assert.equal(fetch.mock.callCount(), details.length + 1);
  assert.deepEqual(
    states(),
    [1, 2, 3, 4, 5].map((start) => ({ user, recent: history.slice(start) })),
  );
});

test("an oversized current message is tried whole, then skipped without truncation", async (t) => {
  const { gate, states } = setup(t, async () => overflow());
  assert.equal(await gate.check(turn, recent), "unavailable");
  assert.deepEqual(states(), [
    { user: turn.user, recent },
    { user: turn.user, recent: [] },
  ]);
});

test("a fetch error is not an explicit provider response and never retries", async (t) => {
  const { gate, fetch } = setup(t, async () => {
    throw new Error("max_tokens_exceeded");
  });
  assert.equal(await gate.check(turn, recent), "unavailable");
  assert.equal(fetch.mock.callCount(), 1);
});

test("a denied native login never sends data or triggers a fallback", async (t) => {
  const { gate, auth, fetch } = setup(t);
  auth.mock.mockImplementation(async () => {
    throw new Error("no access");
  });
  assert.equal(await gate.check(turn, recent), "unavailable");
  assert.equal(auth.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});

test("only concurrent checks for the same scoped turn share a decision", async (t) => {
  const { gate, fetch } = setup(t, async () => response(0.1));
  const results = await Promise.all([
    gate.check(turn, recent),
    gate.check({ ...turn }, recent),
    gate.check({ ...turn, session: "s2" }, recent),
    gate.check({ ...turn, scope: "global" }, recent),
    gate.check({ ...turn, id: "t2" }, recent),
  ]);
  assert.deepEqual(results, ["no", "no", "no", "no", "no"]);
  assert.equal(fetch.mock.callCount(), 4);
  fetch.mock.mockImplementationOnce(async () => response(1));
  assert.equal(await gate.check(turn, recent), "yes");
  assert.equal(fetch.mock.callCount(), 5);
});

test("the default five-second budget includes stalled authorization and prevents a late send", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gate, fetch, auth } = setup(t);
  const token = Promise.withResolvers<string>();
  auth.mock.mockImplementation(() => token.promise);
  const decision = gate.check(turn, recent);
  const signal = auth.mock.calls[0].arguments[2];
  t.mock.timers.tick(4999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await decision, "timeout");
  token.resolve("late-token");
  await token.promise;
  assert.equal(auth.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 0);
});

test("late authorization cannot start a request before a delayed timer fires", async (t) => {
  const { gate, auth, fetch } = setup(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  auth.mock.mockImplementation(async () => {
    now += 5001;
    return "late-token";
  });
  assert.equal(await gate.check(turn, recent), "timeout");
  assert.equal(fetch.mock.callCount(), 0);
});

test("authorization and overflow retries use only the remaining configured budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent = Promise.withResolvers<AbortSignal>();
  const { gate, auth, fetch } = setup(
    t,
    async (_, init) => {
      sent.resolve(init!.signal!);
      return new Promise<Response>(() => {});
    },
    { recallTimeoutSeconds: 1.5 },
  );
  auth.mock.mockImplementationOnce(async () => {
    t.mock.timers.tick(200);
    return "test-token";
  });
  fetch.mock.mockImplementationOnce(async () => {
    t.mock.timers.tick(1000);
    return overflow();
  });
  const decision = gate.check(turn, recent);
  const signal = await sent.promise;
  t.mock.timers.tick(299);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await decision, "timeout");
  assert.equal(fetch.mock.callCount(), 2);
});

test("a delayed overflow response cannot start another attempt after the deadline", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { gate, auth, fetch } = setup(t, async () => {
    now += 5001;
    return overflow();
  });
  assert.equal(await gate.check(turn, recent), "timeout");
  assert.equal(auth.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test("a long recall deadline has no hidden background transport timeout", async (t) => {
  const timeouts = t.mock.method(AbortSignal, "timeout");
  const { gate } = setup(t, undefined, { recallTimeoutSeconds: 30 });
  assert.equal(await gate.check(turn, recent), "yes");
  assert.equal(timeouts.mock.callCount(), 0);
  const background = transport(
    async () => "test-token",
    async () => overflow(),
  );
  await assert.rejects(background.decide("jev", {}, {}), /jev HTTP 400/);
  assert.deepEqual(
    timeouts.mock.calls.map((call) => call.arguments[0]),
    [25000],
  );
});

test("clear cancels shared work, permits a fresh check and ignores the late answer", async (t) => {
  const sent = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<Response>();
  const next = Promise.withResolvers<Response>();
  const { gate, fetch } = setup(t, () => next.promise);
  fetch.mock.mockImplementationOnce(async (_, init) => {
    sent.resolve(init!.signal!);
    return late.promise;
  });
  const pending = Promise.all([gate.check(turn, recent), gate.check(turn, recent)]);
  const signal = await sent.promise;
  gate.clear();
  assert.equal(signal.aborted, true);
  const fresh = gate.check(turn, recent);
  assert.deepEqual(await pending, ["unavailable", "unavailable"]);
  late.resolve(response(1));
  const shared = gate.check(turn, recent);
  next.resolve(response(0.1));
  assert.deepEqual(await Promise.all([fresh, shared]), ["no", "no"]);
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
