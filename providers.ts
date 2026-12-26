import {
  BACKGROUND_CONTEXT,
  PI_WORKSPACE,
  callerKeyOf,
  idOf,
  withAbortSignal,
  withTicks,
  type Ctx,
  type Host,
  type PiRoamPrincipal,
  type SessionId,
  type ThingId,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Gives, NEW_AGENTS } from "@earendil-works/pi-roam/v1/server";
import { builtInKindOf, NO_CONFIG } from "@earendil-works/pi-roam/v1/providers";
import type { NativeProviders, ProviderName, RequestScope } from "./src/transport.ts";

// Background jobs outlive the worker that captured a turn. Open a new server
// scope for each request; never keep a credential, worker context or provider ref.
async function login(ctx: Ctx<PiRoamPrincipal>, name: ProviderName, target: RequestScope) {
  const kind = builtInKindOf(name)!;
  const global = await ctx.get(Gives, { workspace: PI_WORKSPACE, callerKey: NEW_AGENTS });
  const workspace = target.session
    ? (target.session as SessionId)
    : target.scope === "global"
      ? PI_WORKSPACE
      : (target.scope.slice("project:".length) as WorkspaceId);
  const allowed =
    workspace === PI_WORKSPACE
      ? global
      : await ctx.get(Gives, {
          workspace,
          callerKey: target.session
            ? callerKeyOf({ kind: "agent", session: target.session as SessionId })
            : NEW_AGENTS,
        });
  // A project cannot substitute its own account for the owner's global one.
  // Never guess between two logins or use a provider denied to the origin.
  const candidates = Object.entries(global.answers.value).filter(
    ([id, a]) =>
      a.kind === kind.name && a.ticks.includes("use") && allowed.answers.value[id]?.ticks.includes("use"),
  );
  if (candidates.length !== 1) return;
  const [id, row] = candidates[0];
  const thing = idOf(kind, { ...row, thing: id as ThingId });
  if (!thing) return;
  const ref = await ctx.get(kind.contract, { workspace: PI_WORKSPACE, thing });
  const use = withTicks(ref, "use", "configure");
  // With custom configuration Pi requires a model-bound revision that is
  // worker-only. Do not resolve those credentials against fixed URLs.
  function available() {
    return (
      use &&
      use.info.value.providerType === name &&
      use.info.value.status === "signedIn" &&
      use.source.value.kind !== "none" &&
      use.config.value.revision === NO_CONFIG &&
      global.answers.value[id]?.ticks.includes("use") &&
      allowed.answers.value[id]?.ticks.includes("use")
    );
  }
  if (!use || !available()) return;
  return async () => {
    const { auth } = await use.authorize({}, ctx);
    if (!available() || !auth.apiKey) throw new Error("Provider no longer available");
    const base = name === "typesafe" ? "https://api.typesafe.ai/v1" : "https://openrouter.ai/api/v1";
    if (auth.baseUrl && auth.baseUrl.replace(/\/+$/, "") !== base) throw new Error("Unexpected provider URL");
    return auth.apiKey;
  };
}

export function piProviders(host: Host<PiRoamPrincipal>): NativeProviders {
  return {
    async ready(provider) {
      try {
        return await host.root(
          async (ctx) => {
            const target = { scope: "global" };
            if (provider) return !!(await login(ctx, provider, target));
            return !!(await login(ctx, "typesafe", target)) && !!(await login(ctx, "openrouter", target));
          },
          withAbortSignal(AbortSignal.timeout(5000), BACKGROUND_CONTEXT),
        );
      } catch {
        return false;
      }
    },
    async authorize(name, target, signal) {
      return host.root(
        async (ctx) => {
          const request = await login(ctx, name, target);
          if (!request) throw new Error("Pi provider unavailable");
          return request();
        },
        withAbortSignal(signal, BACKGROUND_CONTEXT),
      );
    },
  };
}
