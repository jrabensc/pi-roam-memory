import { z } from "zod";
export type Scope = string; // exact partition: 'global' or 'project:<workspace id>'
export interface Turn {
  id: string;
  session: string;
  scope: Scope;
  at: string;
  zone: string;
  user: string;
  assistant?: string;
  context?: string;
}
export interface Note {
  id: string;
  scope: Scope;
  title: string;
  section: string;
  body: string;
  sources: string[];
  links: string[];
  aliases: string[];
  created: string;
  updated: string;
  mentioned: string;
  occurred?: string;
  validFrom?: string;
  validUntil?: string;
  kind: string;
  status: "active" | "archived" | "superseded" | "corrected";
  certainty: "stated" | "inferred" | "uncertain";
  zone?: string;
  lastConfirmedAt?: string;
  dateExpression?: string;
  evidence?: { source: string; at: string; zone: string; quote: string }[];
  relationships?: { id: string; target: string; since: string }[];
  entityId?: string;
  eventId?: string;
  revision: string;
  previous?: string;
  path?: string;
  digest?: string;
}
export const operation = z.object({
  action: z.enum([
    "CREATE",
    "UPDATE",
    "SUPERSEDE",
    "CORRECT",
    "REINFORCE",
    "LINK",
    "MERGE",
    "ARCHIVE",
    "FORGET",
    "IGNORE",
  ]),
  target: z.string().optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  section: z.string().optional(),
  kind: z.string().optional(),
  date: z.string().optional(),
  evidence: z.string().optional(),
  links: z.array(z.string()).optional(),
  aliases: z.array(z.string()).optional(),
  certainty: z.enum(["stated", "inferred", "uncertain"]).optional(),
  related: z.array(z.string()).optional(),
});
export type Operation = z.infer<typeof operation>;
export interface Search {
  refresh(notes: Note[]): void;
  put(note: Note): void;
  remove(id: string): void;
  find(scope: Scope, query: string, limit?: number): Note[];
}
export type Review = "compaction" | "daily" | "weekly" | "conflict";
export interface Intelligence {
  form(turn: Turn, existing: Note[]): Promise<Operation[]>;
  review(reason: Review, notes: Note[], turns: Turn[], proposed?: Operation[]): Promise<Operation[]>;
}
export interface Job {
  key: string;
  scope: Scope;
  kind: "turn" | "compaction" | "daily" | "weekly";
  payload: string;
}
export interface QueueOptions {
  handle: (job: Job) => Promise<void>;
  scopes: () => string[];
  zone: string;
  daily: boolean;
  weekly: boolean;
  intervalMs?: number;
}
