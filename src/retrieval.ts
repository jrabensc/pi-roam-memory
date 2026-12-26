import { z } from "zod";
import type { MemoryIndex } from "./search.ts";
import type { Note } from "./types.ts";

const normalized = (s: string) => s.normalize("NFC").toLowerCase().trim().replace(/\s+/g, " ");
const chars = (s: string) => [...s].length;
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });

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

// Body limits count Unicode code points; the shared budget counts the JSON
// representation. Remember the last position with room for an ellipsis too.
function excerpt(text: string, remaining: number, room: number) {
  let end = 0;
  let fit = 0;
  for (const char of text) {
    remaining--;
    room -= chars(JSON.stringify(char)) - 2; // exclude the surrounding quotes
    if (remaining < 0 || room < 0) {
      if (!fit) return;
      for (const segmenter of [sentences, words]) {
        const { index, segment } = segmenter.segment(text).containing(fit)!;
        // Sentence segments can include trailing whitespace beyond the budget.
        const stop = index + segment.trimEnd().length;
        const part = text.slice(0, stop <= fit ? stop : index).trimEnd();
        if (part) return part + "…";
      }
      return;
    }
    end += char.length;
    if (remaining && room) fit = end;
  }
  return text;
}

// Trim the body, never the serialized record. Even a compact entry retains
// identity, validity, status and uncertainty.
function contextLine(n: Note, available: number, perNote: number) {
  const compact = {
    id: n.id,
    status: n.status,
    certainty: n.certainty,
    occurred: n.occurred,
    validFrom: n.validFrom,
    validUntil: n.validUntil,
  };
  const title = n.body.startsWith(n.title) ? undefined : n.title;
  for (const info of [summary(n, ""), compact]) {
    const record = { ...info, title, revision: n.revision, body: "" };
    const room = available - chars(JSON.stringify(record));
    if (room < 1) continue;
    const body = excerpt(n.body, perNote, room);
    if (body) return JSON.stringify({ ...record, body });
  }
}

function* factsFirst(notes: Iterable<Note>) {
  const journals: Note[] = [];
  for (const n of notes) {
    if (n.kind === "journal") journals.push(n);
    else yield n;
  }
  yield* journals;
}

// Don't let an old record's serialized text accidentally mask a new revision.
// Hand-edited files can keep the same revision, so compare visible text too.
function visibleContext(visible: string) {
  const records = new Map<string, { revision: string; body: string }[]>();
  const injectedBodies = new Set<string>();
  const plain = visible.split("\n").filter((line) => {
    if (!line.trimStart().startsWith("{")) return true;
    try {
      const { id, revision, body } = JSON.parse(line);
      if (typeof id !== "string" || typeof revision !== "string" || typeof body !== "string") return true;
      const list = records.get(id) ?? [];
      list.push({ revision, body });
      records.set(id, list);
      injectedBodies.add(normalized(body));
      return false;
    } catch {
      return true;
    }
  });
  const text = normalized(plain.join("\n"));
  return (note: Note, body: string) =>
    text.includes(body) ||
    (!records.has(note.id) && injectedBodies.has(body)) ||
    records
      .get(note.id)
      ?.some(
        (record) =>
          record.revision === note.revision &&
          (record.body === note.body ||
            (record.body.endsWith("…") && note.body.startsWith(record.body.slice(0, -1)))),
      );
}

// A lower bound derived from the mandatory fields, not a minimum excerpt size.
const emptyRecord = JSON.stringify({ id: "", status: "active", certainty: "stated", revision: "", body: "" });

export function recallContext(
  notes: Iterable<Note>,
  visible: string,
  totalChars: number,
  perNoteChars: number,
): string {
  if (
    !Number.isSafeInteger(totalChars) ||
    !Number.isSafeInteger(perNoteChars) ||
    totalChars <= emptyRecord.length ||
    perNoteChars <= 0
  )
    return "";
  const alreadyVisible = visibleContext(visible);
  const seen = new Set<string>();
  const bodies = new Set<string>();
  const sources = new Set<string>();
  const lines: string[] = [];
  for (const n of factsFirst(notes)) {
    if (seen.has(n.id) || (n.status !== "active" && n.status !== "superseded")) continue;
    seen.add(n.id);
    const journal = n.kind === "journal";
    if (journal && n.sources.some((source) => sources.has(source))) continue;
    if (!journal) for (const source of n.sources) sources.add(source);
    const raw = journal ? n.body.replace(/^### You\n\n/, "").split("\n\n### Assistant\n\n")[0] : n.body;
    const body = normalized(raw || n.title);
    if (!body || alreadyVisible(n, body) || bodies.has(body)) continue;
    const line = contextLine(n, totalChars, perNoteChars);
    if (!line) continue;
    bodies.add(body);
    lines.push(line);
    totalChars -= chars(line) + 1; // separator before the next record
    if (totalChars <= emptyRecord.length) break;
  }
  return lines.join("\n");
}

const requestSchema = z.strictObject({
  op: z.enum(["search", "read", "timeline", "related"]),
  scope: z.enum(["global", "project"]).optional(),
  id: z
    .string()
    .min(1)
    .regex(/^\S[^\0\r\n]*$/)
    .optional(),
  query: z.string().trim().min(1).optional(),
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

// Match the date of a change or confirmation as well as the original event.
// File creation/modification times are not evidence of a conversation or event.
function when(n: Note, from?: string, to?: string) {
  if (!from && !to) return n.occurred ?? n.validFrom ?? n.mentioned;
  const dates = [
    n.occurred,
    n.validFrom,
    n.validUntil,
    n.mentioned,
    n.lastConfirmedAt,
    ...(n.evidence ?? []).map((e) => e.at),
  ];
  return dates.find((stamp) => {
    const day = stamp?.slice(0, 10);
    return day && (!from || day >= from) && (!to || day <= to);
  });
}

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
  if ((id && query) || (op === "search" && !query)) return invalid;
  if (op === "timeline" && !id && !query && !from && !to) return invalid;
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

  let candidates: Iterable<Note>;
  if (seed) {
    const peers = index.related(seed);
    if (op === "timeline") peers.push(seed);
    candidates = peers;
  } else if (query) {
    candidates = index.matches(allowed, query, { readable: visible, history: op === "timeline" });
  } else {
    candidates = notes.values(); // date-only timeline
  }

  const found: { note: Note; date: string }[] = [];
  for (const note of candidates) {
    if (!allowed.includes(note.scope)) continue;
    const date = when(note, from, to);
    if (!date || !visible(note)) continue;
    found.push({ note, date });
    if (op !== "timeline" && found.length > offset + limit) break;
  }
  if (op === "timeline")
    found.sort((a, b) => Date.parse(a.date) - Date.parse(b.date) || a.note.id.localeCompare(b.note.id));
  const items = found.slice(offset, offset + limit).map(({ note, date }) => ({
    ...summary(note, bodyPage(note.body, 0, 480).part),
    ...(from || to ? { matchedAt: date } : {}),
  }));
  return { items, nextOffset: offset + limit < found.length ? offset + limit : null };
}
