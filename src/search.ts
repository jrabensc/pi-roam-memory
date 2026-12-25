import { DateTime } from "luxon";
import type { DatabaseSync } from "node:sqlite";
import type { Note, Operation, Scope, Search, Turn } from "./types.ts";

const normalize = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
const day = 86_400_000;
const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

function instant(iso: string, zone: string) {
  // Luxon also accepts bare times, which silently borrow today's date.
  if (!zone || !/^\d{4}-\d\d-\d\d(?:T|$)/i.test(iso)) return;
  const dt = DateTime.fromISO(iso, { zone });
  return dt.isValid ? dt : undefined;
}

/** Calendar references stay dates; only explicit clocks and sub-day offsets give instants. */
export function resolveTime(expression: string, at: string, zone: string): string | undefined {
  const base = instant(at, zone);
  if (!base) return;
  const text = normalize(expression);
  if (/^\d{4}-\d\d-\d\d$/.test(text)) return instant(text, zone)?.toISODate();
  if (/^\d{4}-\d\d-\d\d[t ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.test(text)) {
    const iso = text.toUpperCase().replace(" ", "T");
    const dt = DateTime.fromISO(iso, { zone, setZone: true });
    // Do not silently shift a nonexistent local clock or choose a side of a DST fold.
    if (!dt.isValid || dt.toISO()?.slice(0, 16) !== iso.slice(0, 16) || dt.getPossibleOffsets().length > 1)
      return;
    return dt.toISO();
  }
  if (/^[a-z\d ,]+ \d{4}$/.test(text)) {
    for (const format of ["LLLL d yyyy", "LLL d yyyy", "d LLLL yyyy", "d LLL yyyy"]) {
      const date = DateTime.fromFormat(text.replace(",", ""), format, { locale: "en", zone });
      if (date.isValid) return date.toISODate();
    }
  }
  const offset = ["day before yesterday", "yesterday", "today", "tomorrow", "day after tomorrow"].indexOf(
    text.replace(/^the /, ""),
  );
  if (offset !== -1) return base.plus({ days: offset - 2 }).toISODate();

  const weekday = /^(last|this|next) ([a-z]+)$/.exec(text);
  if (weekday) {
    const target = weekdays.indexOf(weekday[2]) + 1;
    if (!target) return; // e.g. "last month" is an interval, not a date
    let days = target - base.weekday;
    if (weekday[1] === "last" && days >= 0) days -= 7;
    if (weekday[1] === "next" && days <= 0) days += 7;
    return base.plus({ days }).toISODate();
  }

  const distance = /^(in )?(\d{1,5}|an?|one) (minute|hour|day|week|month|year)s?( ago| from now)?$/.exec(
    text,
  );
  if (distance && Boolean(distance[1]) !== Boolean(distance[4])) {
    const count = /^\d/.test(distance[2]) ? Number(distance[2]) : 1;
    const dt = base.plus({ [distance[3]]: distance[4] === " ago" ? -count : count });
    if (!dt.isValid || dt.year < 1 || dt.year > 9999) return;
    return distance[3] === "hour" || distance[3] === "minute" ? dt.toISO() : dt.toISODate();
  }
}

export function timeContext(now: string, previous: string | undefined, zone: string): string {
  const current = instant(now, zone);
  const last = previous && instant(previous, zone);
  const header = `Current time: ${current?.toISO() ?? now} (${zone})`;
  if (!current || !last) return `${header}; elapsed since previous message: unknown`;
  const ms = current.toMillis() - last.toMillis();
  const elapsed =
    ms < 0
      ? "unknown (out of order)"
      : `${Math.floor(ms / day)}d ${Math.floor(ms / 3_600_000) % 24}h ${Math.floor(ms / 60_000) % 60}m ${Math.floor(ms / 1000) % 60}s`;
  return `${header}; previous message: ${last.toISO()}; elapsed: ${elapsed}`;
}

/** Same words alone do not establish identity; an undated event may be a new occurrence. */
export function duplicate(notes: Note[], op: Operation, turn: Turn): Note | undefined {
  const body = normalize(op.body ?? "");
  const title = normalize(op.title ?? "");
  if (!body || !title) return;
  const occurred = op.date ? resolveTime(op.date, turn.at, turn.zone) : undefined;
  const matches = notes.filter((note) => {
    if (note.scope !== turn.scope || note.status !== "active") return false;
    if (op.target && op.target !== note.id) return false;
    if (op.kind && normalize(note.kind) !== normalize(op.kind)) return false;
    if (![note.title, ...note.aliases].some((name) => normalize(name) === title)) return false;
    if (normalize(note.body) !== body) return false;
    if (occurred && note.occurred) return occurred === note.occurred;
    if (
      note.eventId ||
      note.occurred ||
      op.date ||
      note.section === "Experiences" ||
      op.section === "Experiences" ||
      /^(event|episode|experience|activity)$/i.test(note.kind)
    ) {
      return note.sources.includes(turn.id);
    }
    return true;
  });
  // Multiple matching namesakes are not a safe reinforcement target.
  return matches.length === 1 ? matches[0] : undefined;
}

function links(note: Note): string[] {
  const names = new Set<string>();
  const wiki = /\[\[([^\[\]\n]+)\]\]/g;
  for (const value of note.links) {
    const raw = value.trim();
    names.add(raw.startsWith("[[") && raw.endsWith("]]") ? raw.slice(2, -2).split(/[|#]/)[0].trim() : raw);
  }
  for (const [, target] of note.body.matchAll(wiki)) names.add(target.split(/[|#]/)[0].trim());
  for (const edge of note.relationships ?? []) names.add(edge.target);
  return [...names].filter(Boolean);
}

// Quote tokens independently: chat input must never act as FTS operators, column names or syntax.
const stop = new Set(
  "a an the and or to for from of in on with at is are was were be has have had do does did i me my you your we our it s who what where when why how about tell remember please".split(
    " ",
  ),
);
function matchQuery(query: string): string | undefined {
  const tokens = query.match(/\d{4}-\d\d-\d\d|[\p{L}\p{N}]+/gu) ?? [];
  const words = new Set(tokens.filter((word) => !stop.has(word) && word.length <= 128));
  return (
    [...words]
      .slice(0, 48)
      .map((word) => `"${word}"`)
      .join(" OR ") || undefined
  );
}

function temporalScore(note: Note, now: number, date: string | undefined, historical: boolean): number {
  if (date && note.occurred?.slice(0, 10) === date) return 2;
  if (historical && !date) return note.status === "superseded" ? 0.4 : 0;
  const asOf = date ?? new Date(now).toISOString().slice(0, 10);
  if (
    (note.validUntil && note.validUntil.slice(0, 10) < asOf) ||
    (note.validFrom && note.validFrom.slice(0, 10) > asOf)
  )
    return -1;
  if (date) return 0;
  const age = now - Date.parse(note.occurred ?? note.mentioned);
  return Number.isFinite(age) ? 0.35 / (1 + Math.abs(age) / (90 * day)) : 0;
}

type Hit = { note: Note; score: number };

/** Persistent derived index; no result or Note objects are cached between reads. */
export class MemoryIndex implements Search {
  private readonly db: DatabaseSync;
  private readonly sql;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS pm_search (
        key INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, scope TEXT NOT NULL,
        status TEXT NOT NULL, note TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS pm_fts USING fts5(
        title, aliases, body, links, metadata, dates, tokenize='porter unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS pm_refs (
        owner INTEGER NOT NULL, term TEXT NOT NULL, side TEXT NOT NULL,
        PRIMARY KEY(owner, term, side)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS pm_refs_term ON pm_refs(term, side);
    `);
    this.sql = {
      insert: db.prepare("INSERT INTO pm_search(id,scope,status,note) VALUES(?,?,?,?)"),
      index: db.prepare(
        "INSERT INTO pm_fts(rowid,title,aliases,body,links,metadata,dates) VALUES(?,?,?,?,?,?,?)",
      ),
      ref: db.prepare("INSERT OR IGNORE INTO pm_refs(owner,term,side) VALUES(?,?,?)"),
      remove: db.prepare("DELETE FROM pm_search WHERE id=? RETURNING key"),
      unindex: db.prepare("DELETE FROM pm_fts WHERE rowid=?"),
      unlink: db.prepare("DELETE FROM pm_refs WHERE owner=?"),
      search: db.prepare(`
        SELECT n.key, n.note, bm25(pm_fts, 6, 5, 1, 2, 0.4, 2) AS weight
        FROM pm_fts JOIN pm_search n ON n.key=pm_fts.rowid
        WHERE pm_fts MATCH ? AND n.scope=? AND (n.status='active' OR ?)
        ORDER BY weight, n.key LIMIT ?`),
      // Name <-> reference in either direction; never connect two notes merely for
      // mentioning the same name. Shared durable entity IDs are a separate edge.
      neighbors: db.prepare(`
        SELECT DISTINCT n.key, n.note FROM pm_refs a JOIN pm_refs b ON a.term=b.term
        JOIN pm_search n ON n.key=b.owner
        WHERE a.owner=? AND b.owner<>a.owner AND n.scope=? AND (n.status='active' OR ?)
          AND ((a.side='entity' AND b.side='entity') OR
               (a.side='name' AND b.side='link') OR (a.side='link' AND b.side='name'))
        LIMIT 24`),
    };
  }

  private write(fn: () => void) {
    this.db.exec("SAVEPOINT pm_search_write");
    try {
      fn();
      this.db.exec("RELEASE pm_search_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO pm_search_write; RELEASE pm_search_write");
      throw error;
    }
  }

  private add(note: Note) {
    if (note.status !== "active" && note.status !== "superseded") return;
    const key = this.sql.insert.run(note.id, note.scope, note.status, JSON.stringify(note)).lastInsertRowid;
    const refs = links(note);
    this.sql.index.run(
      key,
      note.title,
      note.aliases.join("\n"),
      note.body,
      refs.join("\n"),
      `${note.section} ${note.kind}`,
      [note.occurred, note.validFrom, note.validUntil].map((d) => d?.slice(0, 10)).join(" "),
    );
    for (const name of [note.id, note.title, ...note.aliases]) {
      if (normalize(name)) this.sql.ref.run(key, normalize(name), "name");
    }
    for (const ref of refs) this.sql.ref.run(key, normalize(ref), "link");
    if (note.entityId) this.sql.ref.run(key, note.entityId, "entity");
  }

  private drop(id: string) {
    const row = this.sql.remove.get(id);
    if (row) {
      this.sql.unindex.run(row.key);
      this.sql.unlink.run(row.key);
    }
  }

  refresh(notes: Note[]) {
    this.write(() => {
      this.db.exec("DELETE FROM pm_refs; DELETE FROM pm_fts; DELETE FROM pm_search");
      for (const note of notes) this.add(note);
    });
  }

  put(note: Note) {
    this.write(() => {
      this.drop(note.id);
      this.add(note);
    });
  }

  remove(id: string) {
    this.write(() => this.drop(id));
  }

  find(scope: Scope, query: string, limit = 10): Note[] {
    const text = normalize(query.slice(0, 8192));
    const match = matchQuery(text);
    if (!match || !Number.isSafeInteger(limit) || limit < 1) return [];
    const date = text.match(/\b\d{4}-\d\d-\d\d\b/)?.[0];
    const historical =
      !!date ||
      /\b(history|historical|former(?:ly)?|previous(?:ly)?|earlier|past|used to|before|as of|superseded|(?:19|20)\d\d)\b/.test(
        text,
      );
    const rows = this.sql.search.all(match, scope, +historical, Math.max(64, Math.min(1000, limit * 5)));
    if (!rows.length) return [];
    const best = Number(rows[0].weight);
    const hits = new Map<number, Hit>();
    const now = Date.now();
    for (const row of rows) {
      const note: Note = JSON.parse(String(row.note));
      const exact = [note.title, ...note.aliases].some((name) => normalize(name) === text);
      // BM25 is negative; divide by the strongest match to normalize across corpus sizes.
      const lexical = 1 + Number(row.weight) / best + (exact ? 1.5 : 0);
      hits.set(Number(row.key), { note, score: lexical + temporalScore(note, now, date, historical) });
    }
    // Bounded two-hop expansion from strong seeds, following links and backlinks.
    let frontier = [...hits].sort((a, b) => b[1].score - a[1].score).slice(0, 12);
    for (let hop = 0; hop < 2; hop++) {
      const next: [number, Hit][] = [];
      for (const [key, hit] of frontier) {
        for (const row of this.sql.neighbors.all(key, scope, +historical)) {
          const id = Number(row.key);
          if (hits.has(id)) continue;
          const note: Note = JSON.parse(String(row.note));
          const related = { note, score: 0.5 * hit.score + 0.3 * temporalScore(note, now, date, historical) };
          hits.set(id, related);
          next.push([id, related]);
        }
      }
      frontier = next.sort((a, b) => b[1].score - a[1].score).slice(0, 12);
    }
    return [...hits.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((hit) => hit.note);
  }
}
