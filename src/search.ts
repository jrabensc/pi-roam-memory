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
  const words = new Set(tokens.filter((word) => !stop.has(word)));
  return [...words].map((word) => `"${word}"`).join(" OR ") || undefined;
}

type FindOptions = {
  readable?: (note: Note) => boolean;
  history?: boolean; // Explicit timeline only, never automatic recall.
};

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
    // Exact names have a separate lookup: aliases can be stop words or punctuation.
    // Otherwise preserve FTS5's own ranking. Calendar matches and validity are
    // discrete ordering rules, not coefficients added to a relevance score.
    const visible = `n.scope IN (SELECT value FROM json_each($scopes)) AND
      (n.status='active' OR ($past AND n.status='superseded') OR $history)`;
    const order = (rank: string) => `ORDER BY
      (coalesce(substr(json_extract(n.note,'$.occurred'),1,10),'')=$date) DESC,
      ${rank}
      (coalesce(substr(json_extract(n.note,'$.validFrom'),1,10),'') <= $asOf AND
       coalesce(substr(json_extract(n.note,'$.validUntil'),1,10),'9999-12-31') >= $asOf) DESC,
      coalesce(json_extract(n.note,'$.occurred'),json_extract(n.note,'$.mentioned')) DESC, n.id`;
    this.sql = {
      insert: db.prepare("INSERT INTO pm_search(id,scope,status,note) VALUES(?,?,?,?)"),
      index: db.prepare(
        "INSERT INTO pm_fts(rowid,title,aliases,body,links,metadata,dates) VALUES(?,?,?,?,?,?,?)",
      ),
      ref: db.prepare("INSERT OR IGNORE INTO pm_refs(owner,term,side) VALUES(?,?,?)"),
      remove: db.prepare("DELETE FROM pm_search WHERE id=? RETURNING key"),
      unindex: db.prepare("DELETE FROM pm_fts WHERE rowid=?"),
      unlink: db.prepare("DELETE FROM pm_refs WHERE owner=?"),
      exact: db.prepare(`
        SELECT n.id, n.note FROM pm_refs a JOIN pm_search n ON n.key=a.owner
        WHERE a.term=$text AND a.side='name' AND ${visible} ${order("")}`),
      search: db.prepare(`
        SELECT n.id, n.note FROM pm_fts JOIN pm_search n ON n.key=pm_fts.rowid
        WHERE pm_fts MATCH $match AND ${visible} ${order("bm25(pm_fts),")}`),
      // Follow names, backlinks, durable identities and revision pointers. No
      // edges between notes merely mentioning the same name. Never cross scopes.
      neighbors: db.prepare(`
        SELECT DISTINCT n.id, n.note FROM pm_search root JOIN pm_refs a ON a.owner=root.key
        JOIN pm_refs b ON a.term=b.term JOIN pm_search n ON n.key=b.owner
        WHERE root.id=? AND root.scope=? AND n.scope=root.scope AND n.id<>root.id
          AND (n.status='active' OR (? AND n.status='superseded') OR ?)
          AND ((a.side IN ('entity','event') AND a.side=b.side) OR
               (a.side IN ('name','id') AND b.side='link') OR
               (a.side='link' AND b.side IN ('name','id')) OR
               (a.side='id' AND b.side='previous') OR (a.side='previous' AND b.side='id'))
        ORDER BY n.id`),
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
    this.sql.ref.run(key, normalize(note.id), "id");
    if (note.previous) this.sql.ref.run(key, normalize(note.previous), "previous");
    if (note.eventId) this.sql.ref.run(key, note.eventId, "event");
    for (const name of [note.title, ...note.aliases]) {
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

  related(note: Note, history = true, past = true): Note[] {
    return this.sql.neighbors
      .all(note.id, note.scope, +past, +history)
      .map((row) => JSON.parse(String(row.note)));
  }

  find(scope: Scope | Scope[], query: string, limit?: number, options: FindOptions = {}): Note[] {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) return [];
    const hits: Note[] = [];
    for (const note of this.matches(scope, query, options)) {
      hits.push(note);
      if (hits.length === limit) break;
    }
    return hits;
  }

  /** Consume only as far as needed for a page or the automatic context budget. */
  *matches(scope: Scope | Scope[], query: string, options: FindOptions = {}): Generator<Note> {
    const text = normalize(query);
    if (!text) return;
    const match = matchQuery(text);
    const date = text.match(/\b\d{4}-\d\d-\d\d\b/)?.[0];
    const past =
      !!date ||
      /\b(history|historical|former(?:ly)?|previous(?:ly)?|earlier|past|used to|before|as of|superseded|(?:19|20)\d\d)\b/.test(
        text,
      );
    const history = options.history ?? false;
    const params = {
      $scopes: JSON.stringify(Array.isArray(scope) ? scope : [scope]),
      $past: +past,
      $history: +history,
      $date: date ?? null,
      $asOf: date ?? new Date().toISOString().slice(0, 10),
    };
    const seen = new Set<string>();
    const frontier: { id: string; scope: string }[] = [];
    function* accept(rows: Iterable<Record<string, unknown>>): Generator<Note> {
      for (const row of rows) {
        const id = String(row.id);
        if (seen.has(id)) continue;
        seen.add(id);
        const note: Note = JSON.parse(String(row.note));
        if (options.readable && !options.readable(note)) continue;
        frontier.push({ id, scope: note.scope });
        yield note;
      }
    }
    yield* accept(this.sql.exact.iterate({ ...params, $text: text }));
    if (match) yield* accept(this.sql.search.iterate({ ...params, $match: match }));

    // Direct matches first, then both graph hops in breadth-first order. Only
    // readable vertices seed the next hop; each id is considered at most once.
    let cursor = 0;
    for (let hop = 0; hop < 2; hop++) {
      const end = frontier.length;
      while (cursor < end) {
        const root = frontier[cursor++];
        yield* accept(this.sql.neighbors.iterate(root.id, root.scope, +past, +history));
      }
    }
  }
}
