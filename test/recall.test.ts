import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Service, type SessionEvent } from "../src/service.ts";
import { MemoryIndex } from "../src/search.ts";
import { options } from "../src/config.ts";

const at = "2026-01-03T12:00:00Z";
const request: SessionEvent = {
  kind: "recall",
  person: "owner",
  project: "",
  source: "1:2",
  at,
  user: "Where is my telescope?",
  answer: "",
  ids: [],
};
const note = "Telescope is in the blue cabinet.";
const decision = (noul: number) => Response.json({ answers: { relevant: { type: "noul", noul } } });
async function setup(
  t: TestContext,
  settings: Record<string, unknown> = {},
  reply: () => Promise<Response> = async () => decision(1),
) {
  const dir = mkdtempSync(join(tmpdir(), "pi-selective-"));
  const calls: { user: string; recent: string[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const { state } = JSON.parse(String(init?.body));
    calls.push(state);
    return reply();
  });
  const service = new Service(join(dir, "data"), {
    ready: async (provider) => provider === "typesafe",
    authorize: async (name) => {
      assert.equal(name, "typesafe");
      return "test-only";
    },
  });
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = {
    vault: dir,
    enabled: true,
    autoRecall: true,
    capture: false,
    journal: false,
    daily: false,
    weekly: false,
    ...settings,
  };
  const snapshot = JSON.parse(await service.control("owner", "save", JSON.stringify(cfg)));
  assert.equal(snapshot.jevReady, true);
  assert.equal(snapshot.ready, false);
  const invoke = (partial: Partial<SessionEvent> = {}) => service.event("s", { ...request, ...partial });
  const id = (await invoke({ user: "/remember " + note, source: "1:1" })).split(" ")[1];
  assert.ok(id);
  const read = () => invoke({ kind: "tool", user: JSON.stringify({ op: "read", id }) });
  return { service, calls, cfg, invoke, read, id };
}
test("jevProvider selects OpenRouter-only or TypeSafe readiness", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-provider-"));
  const signedIn = new Set(["openrouter"]);
  const readyCalls: string[] = [];
  const service = new Service(join(dir, "data"), {
    ready: async (provider) => {
      if (provider) readyCalls.push(provider);
      return provider ? signedIn.has(provider) : signedIn.has("openrouter") && signedIn.has("typesafe");
    },
    authorize: async () => "test-only",
  });
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg = {
    vault: dir,
    enabled: true,
    autoRecall: true,
    capture: true,
    journal: false,
    daily: false,
    weekly: false,
  };
  const openrouter = JSON.parse(
    await service.control("owner", "save", JSON.stringify({ ...cfg, jevProvider: "openrouter" })),
  );
  assert.equal(openrouter.ready, true);
  assert.equal(openrouter.jevReady, true);
  assert.deepEqual(readyCalls.slice(-2), ["openrouter", "openrouter"]);
  await assert.rejects(
    service.control("owner", "save", JSON.stringify({ ...cfg, jevProvider: "typesafe" })),
    /TypeSafe and OpenRouter/,
  );
  signedIn.add("typesafe");
  const typesafe = JSON.parse(
    await service.control("owner", "save", JSON.stringify({ ...cfg, jevProvider: "typesafe" })),
  );
  assert.equal(typesafe.ready, true);
  assert.equal(typesafe.jevReady, true);
  signedIn.delete("typesafe");
  const status = JSON.parse(await service.control("owner", "load", ""));
  assert.equal(status.settings.jevProvider, "typesafe");
  assert.equal(status.ready, false);
  assert.equal(status.jevReady, false);
});

test("only a high-confidence decision injects new notes, once per input, with no request history sent", async (t) => {
  let probability = 0.2;
  const { service, calls, invoke, read } = await setup(t, {}, async () => decision(probability));
  const search = t.mock.method(MemoryIndex.prototype, "matches");
  const no = await invoke();
  assert.equal(search.mock.callCount(), 0);
  assert.match(no, /Current time:/);
  assert.doesNotMatch(no, /cabinet/);
  assert.match(await read(), /cabinet/);
  assert.match(await invoke({ user: "/recall telescope", source: "1:3" }), /cabinet/);
  assert.equal(calls.length, 1);
  probability = 0.95;
  const event = { source: "1:4", visible: "Sensitive unjournaled context" };
  const responses = await Promise.all([invoke(event), invoke(event)]);
  for (const answer of responses) assert.match(answer, /blue cabinet/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { user: request.user, recent: [] });
  assert.doesNotMatch(await invoke({ ...event, skipGate: true }), /cabinet/);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(await invoke({ source: "1:5", visible: note }), /cabinet/);
  assert.equal(calls.length, 3);
  const status = JSON.parse(await service.control("owner", "load", ""));
  assert.equal(status.lastRecall, "No new matches");
  assert.doesNotMatch(JSON.stringify(status), /cabinet|telescope|Sensitive|test-only/);
  assert.doesNotMatch(readFileSync(service.file, "utf8"), /test-only|telescope|cabinet/);
});
test("no classifier or tool in excluded sessions, or after project isolation", async (t) => {
  const { invoke, calls, id, read } = await setup(t);
  assert.equal(await invoke({ person: "another" }), "");
  await invoke({ project: "a", user: "/memory project" });
  assert.doesNotMatch(await invoke({ project: "a" }), /cabinet/);
  assert.doesNotMatch(
    await invoke({ project: "a", kind: "tool", user: JSON.stringify({ op: "read", id }) }),
    /cabinet/,
  );
  await invoke({ project: "a", user: "/memory off" });
  assert.equal(await invoke({ project: "a" }), "");
  await invoke({ user: "/memory temporary" });
  assert.equal(await invoke(), "");
  assert.equal(await read(), "");
  assert.equal(calls.length, 0);
});
test("disabled auto-recall and tools do not disable local commands", async (t) => {
  assert.equal(options.parse({ enabled: true }).autoRecall, true);
  const { invoke, calls, read } = await setup(t, { autoRecall: false, memoryTools: false, temporal: false });
  assert.equal(await invoke(), "");
  assert.equal(await read(), "");
  assert.match(await invoke({ user: "/recall telescope" }), /cabinet/);
  assert.equal(calls.length, 0);
});
test("changing privacy during a pending gate discards the result", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Response>();
  const { invoke } = await setup(t, {}, () => {
    started.resolve();
    return finish.promise;
  });
  const pending = invoke();
  await started.promise;
  await invoke({ user: "/memory temporary", source: "1:3" });
  finish.resolve(decision(1));
  assert.equal(await pending, "");
});
test("classifier errors are silent and do not block the tools", async (t) => {
  const { invoke, read, service } = await setup(t, { temporal: false }, async () => {
    throw new Error("offline");
  });
  assert.equal(await invoke(), "");
  assert.match(await read(), /blue cabinet/);
  assert.equal(JSON.parse(await service.control("owner", "load", "")).lastRecall, "Jev unavailable");
});

test("loss of session access while Jev runs prevents injection", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Response>();
  const { service } = await setup(t, {}, () => {
    started.resolve();
    return finish.promise;
  });
  let allowed = true;
  const pending = service.event("s", request, () => allowed);
  await started.promise;
  allowed = false;
  finish.resolve(decision(1));
  assert.equal(await pending, "");
});

test("defaults and migration preserve saved choices and do not reinterpret token counts", async (t) => {
  const cfg = options.parse({});
  assert.equal(cfg.autoRecall, true);
  assert.equal(cfg.recallTotalChars, 2000);
  assert.equal(cfg.recallNoteChars, 1000);
  assert.equal(cfg.recallTimeoutSeconds, 5);
  assert.equal(cfg.recallConfidencePercent, 80);
  for (const bad of [
    { recallTotalChars: 0 },
    { recallNoteChars: 1.1 },
    { recallTimeoutSeconds: -2 },
    { recallConfidencePercent: 101 },
  ])
    assert.equal(options.safeParse(bad).success, false);
  const { service, cfg: old } = await setup(t, {
    autoRecall: false,
    memoryTools: false,
    recallBudget: 375,
    zone: "Asia/Kolkata",
  });
  await service.close();
  writeFileSync(service.file, JSON.stringify({ owner: "owner", settings: old }));
  const restarted = new Service(service.dir, {
    ready: async () => false,
    authorize: async () => {
      throw Error();
    },
  });
  t.after(() => restarted.close());
  const settings = JSON.parse(await restarted.control("owner", "load", "")).settings;
  assert.equal(settings.autoRecall, false);
  assert.equal(settings.memoryTools, false);
  assert.equal(settings.zone, "Asia/Kolkata");
  assert.equal(settings.recallTotalChars, 2000);
  assert.equal(settings.recallNoteChars, 1000);
  assert.ok(!("recallBudget" in settings));
  assert.match(await restarted.event("s", { ...request, user: "/recall telescope" }), /cabinet/);
});

test("saved threshold and character controls apply immediately without restricting deliberate reads", async (t) => {
  const { service, cfg, invoke, read } = await setup(t, {}, async () => decision(0.8));
  const event = { structured: true };
  const first = JSON.parse(await invoke(event));
  assert.match(first.timing, /Current time/);
  assert.doesNotMatch(first.memory, /Current time/);
  assert.match(first.memory, /cabinet/);
  const save = async (patch: object) =>
    JSON.parse(await service.control("owner", "save", JSON.stringify({ ...cfg, ...patch }))).settings;
  await save({ recallConfidencePercent: 81 });
  assert.equal(JSON.parse(await invoke({ ...event, source: "1:3" })).memory, "");
  const custom = await save({
    recallConfidencePercent: 75,
    recallTotalChars: 1,
    recallNoteChars: 1,
    recallTimeoutSeconds: 7.5,
  });
  assert.equal(custom.recallTimeoutSeconds, 7.5);
  assert.equal(JSON.parse(await invoke({ ...event, source: "1:4" })).memory, "");
  assert.match(await read(), /blue cabinet/);
  assert.match(await invoke({ user: "/recall telescope", source: "1:5" }), /blue cabinet/);
});

test("only Pi user messages with matching clock entries reach Jev, even without journals", async (t) => {
  const { invoke, calls } = await setup(t);
  const prior = Array.from({ length: 6 }, (_, n) => ({
    source: "msg:" + n,
    user: "P" + n + " x".repeat(450),
  }));
  for (const message of prior) await invoke(message);
  await invoke({ user: "/memory temporary" });
  await invoke({ user: "Off record", source: "excluded" });
  await invoke({ user: "/memory resume" });
  await invoke({
    recent: [...prior, { source: "excluded", user: "Off record" }],
    visible: "Assistant-only material",
  });
  assert.deepEqual(calls.at(-1), { user: request.user, recent: prior.slice(1).map((m) => m.user) });
});

test("a pending settings save does not overwrite /memory temporary or /memory off", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-save-race-"));
  let delayed: PromiseWithResolvers<boolean> | undefined;
  let defer = false;
  const service = new Service(join(dir, "data"), {
    ready: async () => (defer && delayed ? await delayed.promise : true),
    authorize: async () => "test-only",
  });
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = {
    vault: dir,
    enabled: true,
    capture: true,
    journal: false,
    daily: false,
    weekly: false,
    jevProvider: "openrouter",
  };
  assert.equal(JSON.parse(await service.control("owner", "save", JSON.stringify(base))).settings.capture, true);
  delayed = Promise.withResolvers<boolean>();
  defer = true;
  const pending = service.control("owner", "save", JSON.stringify({ ...base, zone: "Europe/Berlin" }));
  const event = { ...request, person: "owner", answer: "", ids: [] };
  assert.match(await service.event("s", { ...event, project: "", user: "/memory temporary" }), /applied/);
  assert.match(
    await service.event("s", { ...event, project: "p1", user: "/memory off", source: "1:3" }),
    /applied/,
  );
  defer = false;
  delayed.resolve(true);
  const saved = JSON.parse(await pending).settings;
  assert.deepEqual(saved.temporary, ["s"]);
  assert.equal(saved.projects.p1, "off");
  assert.equal(saved.zone, "Europe/Berlin");
});

test("a pending initial load cannot re-enable extraction after a concurrent first save", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-load-race-"));
  const gate = Promise.withResolvers<boolean>();
  let calls = 0;
  const service = new Service(join(dir, "data"), {
    ready: async () => {
      calls++;
      return calls === 1 ? gate.promise : true;
    },
    authorize: async () => "test-only",
  });
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const loading = service.control("owner", "load", "");
  assert.equal(calls, 1);
  const saved = JSON.parse(
    await service.control(
      "owner",
      "save",
      JSON.stringify({
        vault: dir,
        enabled: true,
        capture: false,
        journal: false,
        daily: false,
        weekly: false,
      }),
    ),
  );
  assert.equal(saved.settings.capture, false);
  gate.resolve(true);
  assert.equal(JSON.parse(await loading).settings.capture, false);
});
