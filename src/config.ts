import { z } from "zod";
export const options = z.object({
  enabled: z.boolean().default(false),
  vault: z.string().default(""),
  folder: z
    .string()
    .regex(/^[^./\\\x00-\x1f][^/\\\x00-\x1f]{0,79}$/)
    .default("AI Memory"),
  zone: z.string().default(""),
  capture: z.boolean().default(true),
  journal: z.boolean().default(true),
  autoRecall: z.boolean().default(true),
  memoryTools: z.boolean().default(true),
  jevProvider: z.enum(["typesafe", "openrouter"]).default("typesafe"),
  // Seconds; Node timers accept up to a signed 32-bit millisecond delay.
  recallTimeoutSeconds: z
    .number()
    .min(0.001)
    .max(2147483647 / 1000)
    .default(5),
  recallConfidencePercent: z.number().min(0).max(100).default(80),
  recallNoteChars: z.int().positive().default(1000),
  recallTotalChars: z.int().positive().default(2000),
  temporal: z.boolean().default(true),
  compaction: z.boolean().default(true),
  daily: z.boolean().default(true),
  weekly: z.boolean().default(true),
  projects: z.record(z.string(), z.enum(["combined", "project", "off"])).default({}),
  temporary: z.array(z.string()).default([]),
});
export type Settings = z.infer<typeof options>;
export function scopes(cfg: Settings, session: string, project: string) {
  if (!cfg.enabled || cfg.temporary.includes(session)) return [];
  if (!project) return ["global"];
  const mode = cfg.projects[project] ?? "combined";
  return mode === "off" ? [] : mode === "project" ? ["project:" + project] : ["project:" + project, "global"];
}
