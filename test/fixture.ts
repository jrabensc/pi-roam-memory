import assert from "node:assert/strict";
import {
  BACKGROUND_CONTEXT as ctx,
  PI_WORKSPACE,
  ThingsList,
  idOf,
  withTicks,
  Workspace,
  until,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { owner, type testServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { CredentialSignIn, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { builtInKindOf } from "@earendil-works/pi-roam/v1/providers";

// Only for isolated test servers with a mocked provider transport.
export async function signIn(
  s: Awaited<ReturnType<typeof testServer>>,
  name: string,
  key: string,
  replace = false,
) {
  const principal = await owner(s, ctx);
  const budget = withAbortSignal(AbortSignal.timeout(15000), ctx);
  // Wait for the test server to finish seeding the built-in file vault before signing in.
  await s.host.root(async (c) => {
    const vault = await c.get(OneThing, { kind: FileVaultKind.name });
    await until(vault.thing, (id) => id !== "", c);
  }, budget);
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
      const done = await until(sign.attempt, (a) => a?.attempt === attempt && a.status !== "working", c);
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
