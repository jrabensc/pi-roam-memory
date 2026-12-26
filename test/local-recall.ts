import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Engine } from "../src/engine.ts";
import { options } from "../src/config.ts";
const temp = mkdtempSync(join(tmpdir(), "pi-recall-"));
const fail = async (): Promise<never> => {
  throw Error("No model calls permitted");
};
try {
  const root = join(temp, "memory");
  const e = new Engine(root, ":memory:", options.parse({ enabled: true }), { form: fail, review: fail });
  try {
    for (let i = 0; i < 1000; i++)
      writeFileSync(
        join(root, "04 - Knowledge", `Observation ${i}.md`),
        `Telescope log, observing planet ${i % 20}. See [[Observation ${i + 1}]]. ` +
          "A synthetic test paragraph. ".repeat(20),
      );
    e.rebuild();
    assert.equal(e.size, 1000);
    const times: number[] = [];
    for (let i = 0; i < 110; i++) {
      const t = {
        id: "s:" + i,
        scope: "global",
        session: "s",
        at: new Date().toISOString(),
        zone: e.zone,
        user: `What about my telescope and planet ${i % 20}?`,
      };
      const start = performance.now();
      const text = [e.clock(t, ""), e.context(t, "", t.user, t.user, e.cfg.recallBudget)].join("\n");
      const ms = performance.now() - start;
      assert.match(text, /Telescope log/);
      if (i >= 10) times.push(ms);
    }
    times.sort((a, b) => a - b);
    console.log(
      `Engine only: 1,000 notes, 100 warm requests. p50 ${times[49].toFixed(2)} ms, p95 ${times[94].toFixed(2)} ms, max ${times.at(-1)!.toFixed(2)} ms.`,
    );
  } finally {
    await e.close();
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
