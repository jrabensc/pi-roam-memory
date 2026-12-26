import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readdirSync } from "node:fs";
import {
  BACKGROUND_CONTEXT as ctx,
  PI_WORKSPACE,
  ThingsList,
  idOf,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import {
  owner,
  person,
  TEST_MODEL_PROVIDER,
  testServer,
  testHarness,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { Memory, MemoryV1 } from "../contract.ts";

import { Workspace, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { CredentialSignIn, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { builtInKindOf } from "@earendil-works/pi-roam/v1/providers";
import { piProviders } from "../providers.ts";
import { transport } from "../src/transport.ts";

test(
  "Pi fixture runs worker hooks and writes only eligible turns in a temporary vault",
  { timeout: 60000 },
  async () => {
    const root = process.cwd();
    const s = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
    try {
      const principal = await owner(s, ctx);
      const settings = await s.host.root(
        async (c) => {
          const rows = await c.get(ThingsList, { workspace: PI_WORKSPACE, kind: Memory.name, from: "" });
          const row = (await until(rows.list, (r) => r.rows.length > 0, c)).rows[0];
          assert.ok(row);
          const ref = await c.get(MemoryV1.contract, {
            workspace: PI_WORKSPACE,
            thing: idOf(MemoryV1, row)!,
          });
          const admin = withTicks(ref, "manage")!;
          const data = await admin.control(
            {
              action: "save",
              value: JSON.stringify({
                vault: s.home,
                enabled: true,
                capture: false,
                weekly: false,
                daily: false,
              }),
            },
            c,
          );
          return JSON.parse(data);
        },
        ctx,
        { principal },
      );
      assert.ok(settings.online);
      const h = await testHarness(s, { plugins: [root], settings: "agent thing" }, ctx);
      try {
        async function say(text: string) {
          h.respond([fauxAssistantMessage([fauxText("OK")])]);
          assert.equal((await h.ask(text, ctx)).status, "done");
        }
        await say("/remember I keep a telescope.");
        const files = (section: string) => readdirSync(join(s.home, "AI Memory", section));
        assert.equal(files("10 - Inbox").length, 1);
        let received = "";
        const question = async (message = "What about my telescope?") => {
          h.respond([
            (c) => {
              received = JSON.stringify(c.messages.at(-1));
              return fauxAssistantMessage("OK");
            },
          ]);
          assert.equal((await h.ask(message, ctx)).status, "done");
        };
        await question("/recall telescope");
        assert.match(received, /I keep a telescope/);
        await question();
        assert.doesNotMatch(received, /I keep a telescope/);
        assert.match(received, /Current time:/);
        for (let i = 0; i < 50 && !files("02 - Journal").length; i++)
          await new Promise((r) => setTimeout(r, 30));
        assert.equal(files("02 - Journal").length, 1);
        await say("/memory temporary");
        await question();
        assert.doesNotMatch(received, /I keep a telescope|Current time:/);
        await say("Private chat.");
        await say("/remember Not allowed.");
        assert.equal(files("10 - Inbox").length, 1);
        assert.equal(files("02 - Journal").length, 1);
        await h.restart(ctx);
        await question();
        assert.doesNotMatch(received, /I keep a telescope|Current time:/);
        await say("/memory resume");
        await person(s, { name: "Guest", in: [h.session] }, ctx);
        await question();
        assert.doesNotMatch(received, /I keep a telescope|Current time:/);
        await say("/remember Shared sessions do not qualify.");
        assert.equal(files("10 - Inbox").length, 1);
        assert.deepEqual(h.errors, []);
        assert.deepEqual(s.errors, []);
      } finally {
        await h.close(ctx);
      }
    } finally {
      await s.close(ctx);
    }
  },
);

test(
  "native Global sign-ins authorize memory requests, rotate live and respect removal",
  { timeout: 45000 },
  async (t) => {
    const root = process.cwd();
    const s = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, ctx);
    try {
      const principal = await owner(s, ctx);
      const auth = piProviders(s.host);
      const budget = withAbortSignal(AbortSignal.timeout(15000), ctx);
      // Prevent the built-in OpenRouter catalog from reaching the network in this test.
      const dispatched: string[] = [];
      const relevance: string[] = [];
      const original = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (["localhost", "127.0.0.1"].includes(url.hostname)) return original(input, init);
        if (url.pathname.endsWith("/systemone")) {
          const body = JSON.parse(String(init?.body));
          if (body.questions.relevant) {
            relevance.push(new Headers(init?.headers).get("authorization")!);
            return Response.json({ answers: { relevant: { type: "noul", noul: 0.97 } } });
          }
          dispatched.push(new Headers(init?.headers).get("authorization")!);
          return Response.json({ answers: { intent: { choice: "routine", probabilities: { routine: 1 } } } });
        }
        return Response.json({ data: [] });
      });
      async function signIn(name: string, key: string, replace = false) {
        return s.host.root(
          async (c) => {
            const kind = builtInKindOf(name)!;
            const sign = await c.get(CredentialSignIn, {});
            const attempt = await sign.start({ flow: flowOf(kind), method: "api_key" }, c);
            const waiting = await until(
              sign.attempt,
              (a) => a?.attempt === attempt && a.status === "working" && !!a.prompt,
              c,
            );
            assert.ok(waiting?.status === "working" && waiting.prompt?.type === "secret");
            await sign.answer({ prompt: waiting.prompt.prompt, value: key }, c);
            const done = await until(
              sign.attempt,
              (a) => a?.attempt === attempt && a.status !== "working",
              c,
            );
            assert.equal(done?.status, "done");
            if (replace) {
              const rows = await c.get(ThingsList, { workspace: PI_WORKSPACE, kind: kind.name, from: "" });
              const watch = await rows.list.watch(c);
              const row = watch.value.rows[0];
              await watch.stop();
              const thing = idOf(kind, row!)!;
              const ref = await c.get(kind.contract, { workspace: PI_WORKSPACE, thing });
              await withTicks(ref, "manage")!.signInAgain({ attempt }, c);
              return thing;
            }
            const make = withTicks(await c.get(Workspace, { workspace: PI_WORKSPACE }), "make")!;
            return (await make.makeThing({ kind: kind.name, name, input: { attempt } }, c)).thing;
          },
          budget,
          { principal },
        );
      }
      assert.equal(await auth.ready(), false);
      // Wait for the test server to finish seeding the built-in file vault before signing in.
      await s.host.root(async (c) => {
        const vault = await c.get(OneThing, { kind: FileVaultKind.name });
        await until(vault.thing, (id) => id !== "", c);
      }, budget);
      const one = await signIn("typesafe", "fixture-one");
      assert.equal(await auth.ready("typesafe"), true);
      assert.equal(await auth.ready(), false);
      await signIn("openrouter", "fixture-two");
      assert.equal(await auth.ready(), true);
      await s.host.root(
        async (c) => {
          const rows = await c.get(ThingsList, { workspace: PI_WORKSPACE, kind: Memory.name, from: "" });
          const row = (await until(rows.list, (r) => r.rows.length > 0, c)).rows[0];
          assert.ok(row);
          const ref = await c.get(Memory.contract, { workspace: PI_WORKSPACE, thing: idOf(Memory, row)! });
          const admin = withTicks(ref, "manage")!;
          const value = await admin.control({ action: "load", value: "" }, c);
          assert.equal(JSON.parse(value).ready, true);
          assert.doesNotMatch(value, /fixture-one|fixture-two/);
          const saved = await admin.control(
            {
              action: "save",
              value: JSON.stringify({
                enabled: true,
                vault: s.home,
                capture: true,
                autoRecall: true,
                daily: false,
                weekly: false,
              }),
            },
            c,
          );
          assert.equal(JSON.parse(saved).online, true);
          assert.doesNotMatch(saved, /fixture-one|fixture-two/);
        },
        budget,
        { principal },
      );
      const h = await testHarness(s, { plugins: [root], settings: "agent thing" }, ctx);
      try {
        h.respond([fauxAssistantMessage("OK")]);
        assert.equal((await h.ask("Hello", ctx)).status, "done");
        for (let i = 0; i < 60 && !dispatched.length; i++) await new Promise((r) => setTimeout(r, 30));
        assert.deepEqual(dispatched, ["Bearer fixture-one"]);
        // A prior note from outside this chat qualifies for automatic injection.
        const seed = await testHarness(s, { plugins: [root], settings: "agent thing" }, ctx);
        try {
          seed.respond([fauxAssistantMessage("OK")]);
          assert.equal((await seed.ask("/remember The telescope is on the balcony.", ctx)).status, "done");
        } finally {
          await seed.close(ctx);
        }
        let injected = "";
        h.respond([
          (c) => {
            injected = JSON.stringify(c.messages.at(-1));
            return fauxAssistantMessage("OK");
          },
        ]);
        assert.equal((await h.ask("Where is my telescope?", ctx)).status, "done");
        assert.deepEqual(relevance, ["Bearer fixture-one"]);
        assert.match(injected, /telescope is on the balcony/);
        const target = { scope: "global", session: h.session };
        const received: string[] = [];
        const io = transport(
          (name, signal) => auth.authorize(name, target, signal),
          async (_url, init) => {
            received.push(new Headers(init?.headers).get("authorization")!);
            return Response.json({ answers: {}, choices: [{ message: { content: '{"operations":[]}' } }] });
          },
        );
        await io.decide("jev", {}, {});
        await io.decide("luna", {}, {});
        await io.extract("sample");
        await io.generate(false, "", "");
        await signIn("typesafe", "fixture-new", true);
        await io.decide("jev", {}, {});
        assert.deepEqual(received, [
          "Bearer fixture-one",
          "Bearer fixture-two",
          "Bearer fixture-two",
          "Bearer fixture-two",
          "Bearer fixture-new",
        ]);
        await s.host.root(
          async (c) => {
            const move = withTicks(await c.get(Workspace, { workspace: PI_WORKSPACE }), "move")!;
            await move.removeThing({ thing: one }, c);
          },
          budget,
          { principal },
        );
        assert.equal(await auth.ready(), false);
        await assert.rejects(io.decide("jev", {}, {}), /authorization unavailable/);
        assert.equal(received.length, 5);
      } finally {
        await h.close(ctx);
      }
    } finally {
      await s.close(ctx);
    }
  },
);
