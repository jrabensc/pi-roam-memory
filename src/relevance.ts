import { z } from "zod";
import { transport, type NativeProviders } from "./transport.ts";
import type { Turn } from "./types.ts";

type Decision = "yes" | "no" | "timeout" | "unavailable";
const budgetMs = 250;
const cacheSize = 128;
const threshold = 0.9;
const questions = {
  relevant: {
    type: "bool",
    instructions:
      "Would personal knowledge about the user from outside the current conversation materially improve the answer to `user`, given `recent`?",
    criteria: {
      true: "Specific missing context about the user's preferences, relationships, experiences, plans or past decisions would change the substance of the answer.",
      false:
        "The conversation and general knowledge suffice, or personalization would only change the wording.",
    },
  },
} as const;
const answer = z.object({ type: z.literal("bool"), probability: z.number().min(0).max(1) });

export class RelevanceGate {
  readonly #providers: NativeProviders;
  readonly #signal: AbortSignal;
  readonly #cache = new Map<string, Promise<Decision>>();
  #generation = new AbortController();

  constructor(providers: NativeProviders, signal: AbortSignal) {
    this.#providers = providers;
    this.#signal = signal;
  }

  clear(): void {
    this.#cache.clear();
    this.#generation.abort();
    this.#generation = new AbortController();
  }

  async check(turn: Turn, recent: string): Promise<Decision> {
    if (this.#signal.aborted) return "unavailable";
    // Request hooks can repeat for one input. Cache even skips, without retaining conversation text.
    const key = JSON.stringify([turn.scope, turn.session, turn.id]);
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const decision = this.#decide(turn, recent);
    if (this.#cache.size >= cacheSize) this.#cache.delete(this.#cache.keys().next().value!);
    this.#cache.set(key, decision);
    return decision;
  }

  async #decide({ scope, session, user }: Turn, recent: string): Promise<Decision> {
    const deadline = performance.now() + budgetMs;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), budgetMs);
    const signal = AbortSignal.any([this.#signal, this.#generation.signal, timeout.signal]);
    // Authorization and fetch share the same deadline, even if either ignores cancellation.
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();
    signal.addEventListener("abort", stop, { once: true });
    let answers;
    try {
      const io = transport(
        async (name, budget) => {
          const token = await this.#providers.authorize(name, { scope, session }, budget);
          // A busy event loop may resume authorization before running the expired timer.
          if (performance.now() >= deadline) timeout.abort();
          return token;
        },
        fetch,
        signal,
      );
      answers = await Promise.race([io.decide("jev", { user, recent }, questions), stopped.promise]);
    } catch {
      return timeout.signal.aborted ? "timeout" : "unavailable";
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
    if (timeout.signal.aborted || performance.now() >= deadline) return "timeout";
    if (signal.aborted || !answers) return "unavailable";
    const result = answer.safeParse(answers.relevant);
    if (!result.success) return "unavailable";
    return result.data.probability >= threshold ? "yes" : "no";
  }
}
