import { z } from "zod";
import type { Settings } from "./config.ts";
import { JevContextOverflow, transport, type NativeProviders } from "./transport.ts";
import type { Turn } from "./types.ts";

type Decision = "yes" | "no" | "timeout" | "unavailable";
type RecallSettings = Pick<Settings, "recallTimeoutSeconds" | "recallConfidencePercent" | "jevProvider">;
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
  readonly #budgetMs: number;
  readonly #threshold: number;
  readonly #jevProvider: Settings["jevProvider"];
  readonly #inFlight = new Map<string, Promise<Decision>>();
  #generation = new AbortController();

  constructor(providers: NativeProviders, signal: AbortSignal, cfg: RecallSettings) {
    this.#providers = providers;
    this.#signal = signal;
    this.#budgetMs = cfg.recallTimeoutSeconds * 1000;
    this.#threshold = cfg.recallConfidencePercent / 100;
    this.#jevProvider = cfg.jevProvider;
  }

  clear(): void {
    this.#inFlight.clear();
    this.#generation.abort();
    this.#generation = new AbortController();
  }

  async check(turn: Turn, recent: string[]): Promise<Decision> {
    if (this.#signal.aborted) return "unavailable";
    // The worker owns completed decisions. Only coalesce simultaneous checks here.
    const key = JSON.stringify([turn.scope, turn.session, turn.id]);
    const pending = this.#inFlight.get(key);
    if (pending) return pending;
    const decision = this.#decide(turn, recent.slice(-5));
    this.#inFlight.set(key, decision);
    try {
      return await decision;
    } finally {
      if (this.#inFlight.get(key) === decision) this.#inFlight.delete(key);
    }
  }

  async #decide({ scope, session, user }: Turn, recent: string[]): Promise<Decision> {
    const deadline = performance.now() + this.#budgetMs;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.#budgetMs);
    const expired = () => timeout.signal.aborted || performance.now() >= deadline;
    const signal = AbortSignal.any([this.#signal, this.#generation.signal, timeout.signal]);
    // Authorization and every attempt share one deadline, even if an operation ignores cancellation.
    const stopped = Promise.withResolvers<void>();
    const stop = () => stopped.resolve();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const io = transport(
        (name, budget) => this.#providers.authorize(name, { scope, session }, budget),
        (...args) => {
          // Authorization or serialization may finish before the expired timer gets to run.
          if (expired()) timeout.abort();
          signal.throwIfAborted();
          return fetch(...args);
        },
        signal,
        "recall",
        this.#jevProvider,
      );
      while (!signal.aborted && !expired()) {
        let answers;
        try {
          answers = await Promise.race([io.decide("jev", { user, recent }, questions), stopped.promise]);
        } catch (error) {
          if (!(error instanceof JevContextOverflow) || !recent.length) break;
          recent.shift(); // Only Jev can tell whether the whole question fits.
          continue;
        }
        if (!answers || signal.aborted || expired()) break;
        const result = answer.safeParse(answers.relevant);
        if (!result.success) return "unavailable";
        return result.data.probability >= this.#threshold ? "yes" : "no";
      }
      return expired() ? "timeout" : "unavailable";
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}
