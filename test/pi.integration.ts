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
import { Memory } from "../contract.ts";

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
          const watch = await rows.list.watch(c);
          const row = watch.value.rows[0];
          await watch.stop();
          assert.ok(row);
          const ref = await c.get(Memory.contract, { workspace: PI_WORKSPACE, thing: idOf(Memory, row)! });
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
        const question = async () => {
          h.respond([
            (c) => {
              received = JSON.stringify(c.messages.at(-1));
              return fauxAssistantMessage("OK");
            },
          ]);
          assert.equal((await h.ask("What about my telescope?", ctx)).status, "done");
        };
        await question();
        assert.match(received, /I keep a telescope/);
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
