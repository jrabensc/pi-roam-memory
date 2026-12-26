import { z } from "zod";
import type { MemoryIndex } from "./search.ts";
import type { Note } from "./types.ts";

const normalized = (s: string) => s.normalize("NFC").toLowerCase().trim().replace(/\s+/g, " ");
// Estimate after JSON escaping. Charge one token per three ASCII letters/digits,
// one per separator and one per UTF-8 byte everywhere else.
const tokens = (s: string) => Buffer.byteLength(s.replace(/[a-zA-Z]{1,3}|\d{1,3}/g, "."));

function summary(n: Note, body: string) {
  return {
    id: n.id,
    scope: n.scope,
    title: n.title,
    kind: n.kind,
    status: n.status,
    certainty: n.certainty,
    mentioned: n.mentioned,
    occurred: n.occurred,
    validFrom: n.validFrom,
    validUntil: n.validUntil,
    lastConfirmedAt: n.lastConfirmedAt,
    zone: n.zone,
    body,
  };
}

// Trim the body, never the serialized record. Keep status and uncertainty even
// when a small budget leaves no room for all the provenance fields.
function contextLine(n: Note, available: number) {
  const excerpt = Array.from(n.body.slice(0, 1562)).slice(0, 780);
  const compact = {
    id: n.id,
    title: n.title === n.body ? undefined : n.title,
    status: n.status,
    certainty: n.certainty,
    occurred: n.occurred,
    validFrom: n.validFrom,
    validUntil: n.validUntil,
  };
  for (const info of [summary(n, ""), compact]) {
    if (n.body.length <= 780) {
      const full = JSON.stringify({ ...info, body: n.body });
      if (tokens(full) <= available) return full;
    }
    let low = Math.min(24, excerpt.length);
    let high = excerpt.length;
    let fit = "";
    while (low <= high) {
      const length = Math.floor((low + high) / 2);
      const part = excerpt.slice(0, length).join("");
      const body = part.length < n.body.length ? part + "…" : part;
      const line = JSON.stringify({ ...info, body });
      if (tokens(line) <= available) {
        fit = line;
        low = length + 1;
      } else high = length - 1;
    }
    if (fit) return fit;
  }
  return "";
}

export function recallContext(notes: Note[], recent: string, budget: number): string {
  if (!Number.isSafeInteger(budget) || budget <= 0) return "";
  const visible = normalized(recent);
  const seen = new Set<string>();
  const bodies = new Set<string>();
  const sources = new Set<string>();
  const lines: string[] = [];
  for (const journal of [false, true]) {
    for (const n of notes) {
      if ((n.kind === "journal") !== journal || seen.has(n.id)) continue;
      if (n.status !== "active" && n.status !== "superseded") continue;
      seen.add(n.id);
      if (journal && n.sources.some((source) => sources.has(source))) continue;
      if (!journal) for (const source of n.sources) sources.add(source);
      const raw = journal ? n.body.replace(/^### You\n\n/, "").split("\n\n### Assistant\n\n")[0] : n.body;
      const body = normalized(raw || n.title);
      if (!body || visible.includes(body) || bodies.has(body)) continue;
      const line = contextLine(n, budget);
      if (!line) continue;
      bodies.add(body);
      lines.push(line);
      budget -= tokens(line) + 1; // separator for the next record
      if (budget <= 0) return lines.join("\n");
    }
  }
  return lines.join("\n");
}

const requestSchema = z.strictObject({
  op: z.enum(["search", "read", "timeline", "related"]),
  scope: z.enum(["global", "project"]).optional(),
  id: z
    .string()
    .min(1)
    .max(512)
    .regex(/^\S[^\0\r\n]*$/)
    .optional(),
  query: z.string().max(8192).trim().min(1).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(8192).optional(),
});

// Offsets are Unicode code points, not bytes or JS string indices.
function bodyPage(body: string, offset: number, limit: number) {
  let i = 0;
  let part = "";
  for (const char of body) {
    if (i === offset + limit) return { part, nextOffset: i };
    if (i >= offset) part += char;
    i++;
  }
  return { part, nextOffset: null };
}

const when = (n: Note) => n.occurred ?? n.validFrom ?? n.mentioned;

/** Trusted scopes and live readability checks come from the engine, never the request. */
export function queryMemory(
  request: unknown,
  scopes: string[],
  index: MemoryIndex,
  notes: ReadonlyMap<string, Note>,
  readable: (n: Note) => boolean,
): object {
  const parsed = requestSchema.safeParse(request);
  const invalid = { error: "Invalid memory request" };
  if (!parsed.success) return invalid;
  const { op, id, query, scope, from, to, offset } = parsed.data;
  const limit = parsed.data.limit ?? (op === "read" ? 4000 : 10);
  if (Boolean(id) === Boolean(query) || (op === "search" && !query)) return invalid;
  if ((op === "read" || op === "related") && !id) return invalid;
  if ((op === "read" && (from || to)) || (op !== "read" && limit > 50) || (from && to && from > to))
    return invalid;

  const allowed = scopes.filter(
    (s) => !scope || (scope === "global" ? s === "global" : s.startsWith("project:")),
  );
  const checked = new Map<string, boolean>();
  const visible = (n: Note) => {
    const current = notes.get(n.id);
    if (
      !current ||
      !allowed.includes(n.scope) ||
      current.scope !== n.scope ||
      current.status !== n.status ||
      current.revision !== n.revision ||
      current.digest !== n.digest
    )
      return false;
    if (!checked.has(n.id)) checked.set(n.id, readable(current));
    return checked.get(n.id)!;
  };
  const seed = id && notes.get(id);
  if (id && (!seed || !visible(seed))) return { error: "Memory not found" };

  if (op === "read" && seed) {
    const { part, nextOffset } = bodyPage(seed.body, offset, limit);
    if (offset > 0 && !part) return { items: [], nextOffset: null };
    const item = summary(seed, part);
    // Long evidence and references appear once, not on each body page. A link
    // stored on a public note does not authorize access to its former target.
    if (offset === 0) {
      const peers = index.related(seed).filter(visible);
      const ids = new Set(peers.map((p) => p.id));
      const names = new Set(peers.flatMap((p) => [p.id, p.title, ...p.aliases].map(normalized)));
      Object.assign(item, {
        section: seed.section,
        created: seed.created,
        updated: seed.updated,
        dateExpression: seed.dateExpression,
        revision: seed.revision,
        previous: seed.previous && ids.has(seed.previous) ? seed.previous : undefined,
        entityId: seed.entityId,
        eventId: seed.eventId,
        sources: seed.sources,
        aliases: seed.aliases,
        links: seed.links.filter((name) => names.has(normalized(name))),
        relationships: seed.relationships
          ?.filter((r) => ids.has(r.target))
          .map(({ id, target, since }) => ({ id, target, since })),
        evidence: seed.evidence?.map(({ source, at, zone, quote }) => ({ source, at, zone, quote })),
      });
    }
    return { items: [item], nextOffset };
  }

  let found: Note[];
  if (seed) {
    found = index.related(seed).filter(visible);
    if (op === "timeline") found.push(seed);
  } else {
    const count = op === "timeline" || from || to ? notes.size : Math.min(notes.size, offset + limit + 1);
    found = index.find(allowed, query!, count, { readable: visible, history: op === "timeline" });
  }
  if (from || to)
    found = found.filter((n) => {
      const date = when(n).slice(0, 10);
      return (!from || date >= from) && (!to || date <= to);
    });
  if (op === "timeline")
    found.sort((a, b) => Date.parse(when(a)) - Date.parse(when(b)) || a.id.localeCompare(b.id));
  const items = found
    .slice(offset, offset + limit)
    .map((n) => summary(n, n.body.slice(0, 480).toWellFormed()));
  return { items, nextOffset: offset + limit < found.length ? offset + limit : null };
}
