import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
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
  const calls: { user: string; recent: string }[] = [];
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
test("only a high-confidence decision injects new notes, once per input, with no request history sent", async (t) => {
  let probability = 0.2;
  const { service, calls, invoke, read } = await setup(t, {}, async () => decision(probability));
  const search = t.mock.method(MemoryIndex.prototype, "find");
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
  assert.deepEqual(calls[1], { user: request.user, recent: "" });
  assert.doesNotMatch(await invoke({ ...event, visible: note }), /cabinet/);
  assert.equal(calls.length, 2);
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
test("disabled auto-recall and tools do not disable local commands, and old config never opts in", async (t) => {
  assert.equal(options.parse({ enabled: true }).autoRecall, false);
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
