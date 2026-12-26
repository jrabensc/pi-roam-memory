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
  autoRecall: z.boolean().default(false),
  memoryTools: z.boolean().default(true),
  recallBudget: z.number().int().min(100).max(2000).default(500),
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
