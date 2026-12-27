import { z } from "zod";
import { operation } from "./types.ts";
import { AuthorizationUnavailable, type Transport } from "./models.ts";

export type JevProvider = "typesafe" | "openrouter";
export type ProviderName = JevProvider;
export type RequestScope = { scope: string; session?: string };
export interface NativeProviders {
  ready(provider?: ProviderName): Promise<boolean>;
  authorize(name: ProviderName, target: RequestScope, signal: AbortSignal): Promise<string>;
}

export const models = {
  jev: "jev-latest",
  luna: "openai/gpt-6-luna-decisions",
  literal: "cloudflare/clairic",
  deep: "deepseek/deepseek-v4.1-flash-1214",
} as const;
export const openRouterJevModel = "~typesafe/jev-latest";
const endpoints = {
  luna: "https://openrouter.ai/api/v1/systemone",
  literal: "https://openrouter.ai/api/alpha/extractions",
  deep: "https://openrouter.ai/api/v1/chat/completions",
};
type NonJevRoute = keyof typeof endpoints;
type Route = NonJevRoute | "jev";
const jevEndpoints = {
  typesafe: "https://api.typesafe.ai/v1/systemone",
  openrouter: "https://openrouter.ai/api/v1/systemone",
} as const;

function routeOf(route: Route, jevProvider: JevProvider) {
  if (route === "jev") {
    if (jevProvider === "openrouter")
      return { model: openRouterJevModel, url: jevEndpoints.openrouter, provider: "openrouter" as const };
    return { model: models.jev, url: jevEndpoints.typesafe, provider: "typesafe" as const };
  }
  return { model: models[route], url: endpoints[route], provider: "openrouter" as const };
}
const fields = Object.fromEntries(
  Object.entries({
    name: "Exact person name, if present.",
    place: "Exact place name, if present.",
    date: "Verbatim event date or relative time phrase, not a resolved date.",
    fact: "Verbatim factual statement from the speaker, if present.",
  }).map(([k, instructions]) => [k, { type: "text", instructions }]),
);
const schema = z.toJSONSchema(z.object({ operations: z.array(operation) }), { target: "draft-7" });

// Jev uses HTTP 400 for many failures. Only this identifier denotes context overflow.
export class JevContextOverflow extends Error {}
const exceeded = z.literal("max_tokens_exceeded");
const overflow = z.object({
  detail: z.union([
    exceeded,
    z.object({ code: exceeded }),
    z.object({ type: exceeded }),
    z.object({ error: exceeded }),
  ]),
});

function backgroundBudget(route: Route, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(route === "deep" ? 90000 : 25000);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/** Server-only transport. No credentials or prompts in the error path. */
export function transport(
  authorize: (provider: ProviderName, signal: AbortSignal) => Promise<string>,
  send: typeof fetch = fetch,
  signal?: AbortSignal,
  mode: "background" | "recall" = "background",
  jevProvider: JevProvider = "typesafe",
): Transport {
  async function call(route: Route, data: object) {
    const recall = mode === "recall" && route === "jev";
    const budget = recall && signal ? signal : backgroundBudget(route, signal);
    const wire = routeOf(route, jevProvider);
    let token: string;
    try {
      budget.throwIfAborted();
      token = await authorize(wire.provider, budget);
      if (!token) throw new Error();
      budget.throwIfAborted();
    } catch {
      throw new AuthorizationUnavailable("Pi Roam provider authorization unavailable");
    }
    const res = await send(wire.url, {
      method: "POST",
      redirect: "error",
      signal: budget,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: wire.model, ...data }),
    });
    if (!res.ok) {
      if (recall && res.status === 400) {
        const body = await res.json().catch(() => undefined);
        if (overflow.safeParse(body).success) throw new JevContextOverflow();
      } else await res.body?.cancel();
      if (res.status === 401 || res.status === 403)
        throw new AuthorizationUnavailable("Provider denied authorization");
      throw new Error(`${route} HTTP ${res.status}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }
  return {
    async decide(model, state, questions) {
      const wire = Object.fromEntries(
        Object.entries(questions).map(([id, q]) => [
          id,
          (q as { type: string }).type === "bool" ? { ...(q as object), type: "noul" } : q,
        ]),
      );
      const body = await call(model, { state, questions: wire });
      const answers = z.record(z.string(), z.record(z.string(), z.unknown())).parse(body.answers);
      return Object.fromEntries(
        Object.entries(answers).map(([id, a]) => [
          id,
          a.type === "noul" ? { type: "bool", probability: a.noul } : a,
        ]),
      );
    },
    async extract(text) {
      const body = await call("literal", { fields, state: text });
      const answers = z.record(z.string(), z.object({ value: z.string().nullable() })).parse(body.answers);
      return Object.fromEntries(Object.entries(answers).map(([k, a]) => [k, a.value]));
    },
    async generate(reasoning, system, input) {
      const body = await call("deep", {
        reasoning: { enabled: reasoning },
        messages: [
          { role: "system", content: system },
          { role: "user", content: input },
        ],
        response_format: {
          type: "json_schema",
          json_schema: { name: "memory_operations", strict: false, schema },
        },
      });
      const answer = z
        .array(z.object({ message: z.object({ content: z.string() }) }))
        .nonempty()
        .parse(body.choices)[0];
      return JSON.parse(answer.message.content);
    },
  };
}
