import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { v7 } from "uuid";
import { DateTime } from "luxon";
import { commandOf } from "./commands.ts";
import { type Settings, scopes } from "./config.ts";
import { type Note, type Turn, type Intelligence, type Operation, type Job, operation } from "./types.ts";
import { Vault } from "./vault.ts";
import { MemoryIndex, resolveTime, timeContext, duplicate } from "./search.ts";
import { queryMemory, recallContext } from "./retrieval.ts";
import { Queue } from "./jobs.ts";

const distinct = (items: string[]) => [...new Set(items)];
const now = () => new Date().toISOString();
const sourceKey = (t: Turn) => `turn:${t.id}`;
const split = "\n\n### Assistant\n\n";
export function makeNote(t: Turn, title: string, body: string, kind: string, section: string): Note {
  const stamp = now();
  return {
    id: v7(),
    title,
    kind,
    section,
    body,
    scope: t.scope,
    created: stamp,
    updated: stamp,
    mentioned: t.at,
    zone: t.zone,
    lastConfirmedAt: t.at,
    status: "active",
    sources: [t.id],
    aliases: [],
    links: [],
    certainty: "stated",
    revision: v7(),
  };
}
function fromJournal(n: Note, zone: string): Turn {
  const [user, ...assistant] = n.body.split(split);
  return {
    scope: n.scope,
    session: n.sources[0].split(":")[0],
    id: n.sources[0],
    at: n.mentioned,
    zone: n.zone || zone,
    user: user.replace(/^### You\n\n/, ""),
    assistant: assistant.join(split),
  };
}
function evidence(t: Turn, quote: string) {
  return { source: t.id, at: t.at, zone: t.zone, quote };
}
function excerpt(n: Note) {
  return { ...n, body: n.body.slice(0, 3200), evidence: n.evidence?.slice(-4) };
}
/** One server-side owner and writer for a vault. Session workers only call the adapter. */
export class Engine {
  readonly vault: Vault;
  readonly db: DatabaseSync;
  readonly index: MemoryIndex;
  readonly queue: Queue;
  readonly cfg: Settings;
  readonly models: Intelligence;
  readonly zone: string;
  #notes = new Map<string, Note>();
  #closed = false;
  #watch?: () => void;
  #timer?: NodeJS.Timeout;
  #generation = 0;
  #unavailable = false;
  constructor(root: string, dbFile: string, cfg: Settings, models: Intelligence) {
    this.cfg = cfg;
    this.models = models;
    this.zone = cfg.zone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    new Intl.DateTimeFormat("en", { timeZone: this.zone });
    this.vault = new Vault(root);
    this.vault.init();
    const db = (this.db = new DatabaseSync(dbFile));
    try {
      db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS pm_blocked(source TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS pm_clock(scope TEXT NOT NULL,source TEXT PRIMARY KEY,at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS pm_last ON pm_clock(scope,at);
        CREATE TABLE IF NOT EXISTS pm_commands(id TEXT PRIMARY KEY,result TEXT NOT NULL);`);
      this.index = new MemoryIndex(db);
      this.rebuild();
      this.queue = new Queue(db, {
        zone: this.zone,
        daily: cfg.capture && cfg.daily,
        weekly: cfg.capture && cfg.weekly,
        handle: (job) => this.process(job),
        scopes: () => this.activeScopes(),
      });
    } catch (e) {
      db.close();
      throw e;
    }
  }
  start() {
    this.#watch = this.vault.watch(() => {
      if (this.#closed) return;
      clearTimeout(this.#timer);
      this.#timer = setTimeout(() => {
        try {
          this.rebuild();
        } catch {
          this.#unavailable = true;
        }
      }, 125);
    });
    this.queue.start();
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.queue.stop();
    this.#watch?.();
    clearTimeout(this.#timer);
    try {
      await this.queue.idle();
    } finally {
      this.db.close();
    }
  }
  invalidate() {
    this.#generation++;
  }
  get size() {
    return this.#notes.size;
  }
  activeScopes() {
    return distinct([...this.#notes.values()].map((n) => n.scope)).filter((s) => this.allowed(s));
  }
  private allowed(scope: string) {
    return (
      !this.#closed &&
      this.cfg.enabled &&
      (scope === "global" || (scope.startsWith("project:") && this.cfg.projects[scope.slice(8)] !== "off"))
    );
  }
  private blocked(source: string) {
    return !!this.db.prepare("SELECT 1 FROM pm_blocked WHERE source=?").get(source);
  }
  private block(id: string) {
    this.db.prepare("INSERT OR IGNORE INTO pm_blocked VALUES(?)").run(id);
  }
  rebuild() {
    this.#unavailable = true;
    // Sync can restore an erased Markdown file later. Never re-index a forgotten ID,
    // even if the restored revision no longer lists the original source turn.
    const retired = new Set(
      this.db
        .prepare("SELECT source FROM pm_blocked WHERE source GLOB 'note:*'")
        .all()
        .map((row) => String(row.source).slice(5)),
    );
    const all = this.vault.scan().filter((n) => !retired.has(n.id));
    const map = new Map(all.map((n) => [n.id, n]));
    if (map.size !== all.length)
      throw new Error("Duplicate memory IDs. Resolve in Obsidian before rebuilding.");
    this.index.refresh(all);
    this.#notes = map;
    this.#unavailable = false;
  }
  private save(n: Note) {
    const relationships = [...(n.relationships ?? [])];
    const inline = [...n.body.matchAll(/\[\[([^\[\]#|\n]+)\]\]/g)].map((m) => m[1]);
    for (const title of distinct([...n.links, ...inline])) {
      const peers = this.selection(n.scope).filter((p) => p.id !== n.id && p.title === title);
      if (peers.length === 1 && !relationships.some((r) => r.target === peers[0].id))
        relationships.push({ id: v7(), target: peers[0].id, since: now() });
    }
    if (relationships.length) n = { ...n, relationships };
    const saved = this.vault.save({ ...n, updated: now(), revision: v7() });
    this.#notes.set(saved.id, saved);
    this.index.put(saved);
    return saved;
  }
  private readable(n: Note) {
    if (n.sources.some((s) => this.cfg.temporary.includes(s.split(":")[0]))) return false;
    if (n.kind === "journal" && n.sources.some((s) => this.blocked(s))) return false;
    return this.vault.current(n);
  }
  private selection(scope: string) {
    return [...this.#notes.values()].filter((n) => n.scope === scope && n.status === "active");
  }
  private eligible(t: Turn, project: string) {
    if (this.#closed || this.#unavailable) return [];
    const allowed = scopes(this.cfg, t.session, project);
    return allowed.includes(t.scope) ? allowed : [];
  }
  /** Repeated preparations of the same request keep the original elapsed time. */
  clock(t: Turn, project: string) {
    const allowed = this.eligible(t, project);
    if (!allowed.length) return "";
    const clock = this.db.prepare(
      "SELECT at FROM pm_clock WHERE scope=? AND source<>? AND at<=? ORDER BY at DESC LIMIT 1",
    );
    const previous = allowed
      .map((s) => clock.get(s, t.id, t.at)?.at)
      .filter(Boolean)
      .map(String)
      .sort()
      .at(-1);
    this.db.prepare("INSERT OR IGNORE INTO pm_clock VALUES(?,?,?)").run(t.scope, t.id, t.at);
    return this.cfg.temporal ? timeContext(now(), previous, this.zone) : "";
  }
  private recentJournals(current: Note[], t: Turn, count: number) {
    return current
      .filter((n) => n.kind === "journal" && n.sources[0]?.startsWith(t.session + ":") && n.mentioned < t.at)
      .sort((a, b) => b.mentioned.localeCompare(a.mentioned))
      .slice(0, count)
      .filter((n) => this.readable(n))
      .reverse();
  }
  /** Content comes from Pi, never the vault. A clock row proves this session
   * and scope admitted the turn. Temporary and shared turns have no row. */
  recent(t: Turn, project: string, previous: readonly { source: string; user: string }[]) {
    if (!previous.length || !this.eligible(t, project).length) return [];
    const prior = this.db.prepare("SELECT 1 FROM pm_clock WHERE source=? AND scope=? AND at<=?");
    const recent: string[] = [];
    for (let i = previous.length - 1; i >= 0 && recent.length < 5; i--) {
      const { source, user } = previous[i];
      const id = t.session + ":" + source;
      if (id !== t.id && !commandOf(user) && prior.get(id, t.scope, t.at) && !this.blocked(id))
        recent.push(user);
    }
    return recent.reverse();
  }
  canRecall(t: Turn, project: string) {
    const allowed = this.eligible(t, project);
    return (
      allowed.length > 0 &&
      !this.blocked(t.id) &&
      [...this.#notes.values()].some((n) => allowed.includes(n.scope) && n.status === "active")
    );
  }
  context(t: Turn, project: string, visible: string) {
    const allowed = this.eligible(t, project);
    if (!allowed.length) return "";
    const matches = this.index.matches(allowed, t.user, { readable: (n) => this.readable(n) });
    return recallContext(matches, visible, this.cfg.recallTotalChars, this.cfg.recallNoteChars);
  }
  /** /recall uses the deliberate search path, not the automatic excerpt limits.
   * The returned page carries note IDs and a continuation for the native tools. */
  explicit(t: Turn, project: string, query: string) {
    const allowed = this.eligible(t, project);
    if (!allowed.length || !query.trim()) return "";
    const result = queryMemory({ op: "search", query }, allowed, this.index, this.#notes, (n) =>
      this.readable(n),
    );
    return "items" in result && Array.isArray(result.items) && result.items.length
      ? JSON.stringify(result)
      : "";
  }
  recall(t: Turn, project: string, query = t.user) {
    return [this.clock(t, project), this.explicit(t, project, query)].filter(Boolean).join("\n");
  }
  tool(t: Turn, project: string, request: unknown) {
    const allowed = this.eligible(t, project);
    if (!this.cfg.memoryTools || !allowed.length) return { error: "Memory tools unavailable" };
    return queryMemory(request, allowed, this.index, this.#notes, (n) => this.readable(n));
  }
  capture(t: Turn) {
    if (
      !this.allowed(t.scope) ||
      this.cfg.temporary.includes(t.session) ||
      this.blocked(t.id) ||
      commandOf(t.user) ||
      (!this.cfg.capture && !this.cfg.journal)
    )
      return false;
    return this.queue.enqueue({
      key: sourceKey(t),
      scope: t.scope,
      kind: "turn",
      payload: JSON.stringify(t),
    });
  }
  compact(scope: string, session: string, checkpoint: string, ids: string[]) {
    if (
      !this.cfg.capture ||
      !this.cfg.journal ||
      !this.cfg.compaction ||
      !this.allowed(scope) ||
      this.cfg.temporary.includes(session)
    )
      return;
    this.queue.enqueue({
      scope,
      key: `compact:${session}:${checkpoint}`,
      kind: "compaction",
      payload: JSON.stringify({ session, ids }),
    });
  }
  consolidate() {
    if (!this.cfg.capture) return;
    for (const scope of this.activeScopes())
      this.queue.enqueue({ scope, key: `manual:${randomUUID()}`, kind: "weekly", payload: "{}" });
  }
  /** Trusted user text only; model proposals cannot invoke commands. */
  command(t: Turn, project: string) {
    const cmd = commandOf(t.user);
    if (this.#unavailable || this.#closed || !cmd || !scopes(this.cfg, t.session, project).includes(t.scope))
      return "";
    const verb = cmd[1].toLowerCase(),
      arg = cmd[2]?.trim() ?? "";
    if (verb === "recall") {
      const context = this.explicit(t, project, arg);
      return [this.clock(t, project), context || "No matching memories."].filter(Boolean).join("\n");
    }
    if (this.blocked(t.id)) return "This source has been forgotten.";
    const cached = this.db.prepare("SELECT result FROM pm_commands WHERE id=?").get(t.id);
    if (cached) return String(cached.result);
    let result = "Use /remember text, /recall query, /correct ID text, or /forget ID.";
    const [id, ...rest] = arg.split(/\s+/);
    const note = this.#notes.get(id);
    if (verb === "remember" && arg) {
      const n =
        this.selection(t.scope).find(
          (n) => (n.sources.includes(t.id) || n.body === arg) && this.readable(n),
        ) ?? this.save(makeNote(t, arg.split("\n")[0].slice(0, 74), arg, "explicit", "Inbox"));
      result = `Remembered: ${n.id}`;
    } else if (verb === "forget" || verb === "correct") {
      if (
        !note ||
        !this.readable(note) ||
        !scopes(this.cfg, t.session, project).includes(note.scope) ||
        !note.sources.length ||
        note.id.startsWith("human-")
      )
        return "Select a managed memory by its exact ID using /recall first.";
      if (verb === "forget" && !rest.length) {
        this.invalidate();
        const sources = new Set(note.sources);
        // Remove journals/history first. Keep the target addressable if an
        // external edit interrupts erasure so a retry can finish the operation.
        const removals = [...this.#notes.values()].filter(
          (n) =>
            n.scope === note.scope &&
            n.id !== id &&
            (n.kind === "journal" || n.previous === id) &&
            n.sources.some((s) => sources.has(s)),
        );
        if (!removals.every((n) => this.vault.current(n))) return "A file changed. Rebuild and try again.";
        for (const src of sources) this.block(src);
        for (const other of [...removals, note]) {
          this.vault.erase(other);
          this.block("note:" + other.id);
          this.index.remove(other.id);
          this.#notes.delete(other.id);
        }
        result =
          "Forgot the selected note and its source journal entries. Original Pi transcripts are unchanged.";
      } else if (verb === "correct" && rest.length) {
        this.invalidate();
        this.revise(
          note,
          { action: "CORRECT", body: rest.join(" "), evidence: rest.join(" ") },
          { ...t, scope: note.scope },
        );
        result = `Corrected ${id}; retained history.`;
      }
    }
    this.db.prepare("INSERT OR IGNORE INTO pm_commands VALUES(?,?)").run(t.id, result);
    return result;
  }
  private revise(n: Note, op: Operation, t: Turn) {
    const occurred = op.date ? resolveTime(op.date, t.at, t.zone) : undefined;
    if (op.action !== "REINFORCE") {
      if (!op.body?.trim()) return;
      const revision = {
        ...n,
        id: v7(),
        previous: n.id,
        title: `${n.title} — ${n.revision.slice(-10)}`,
        section: "Archive",
        path: undefined,
        digest: undefined,
        validUntil: occurred ?? t.at,
        status: op.action === "CORRECT" ? ("corrected" as const) : ("superseded" as const),
      };
      if (![...this.#notes.values()].some((h) => h.previous === n.id && h.title === revision.title))
        this.save(revision);
    }
    const change = op.action === "SUPERSEDE";
    this.save({
      ...n,
      body: op.body ?? n.body,
      zone: t.zone,
      lastConfirmedAt: t.at,
      ...((op.action === "CORRECT" || change) && n.kind === "explicit"
        ? { title: op.body!.slice(0, 74) }
        : {}),
      ...(op.evidence ? { evidence: [...(n.evidence ?? []), evidence(t, op.evidence)] } : {}),
      ...(op.date ? { dateExpression: op.date } : {}),
      ...(change ? { occurred, validFrom: occurred ?? t.at, validUntil: undefined } : {}),
      sources: distinct([...n.sources, t.id]),
      mentioned: t.at,
      certainty: op.certainty ?? n.certainty,
      aliases: distinct([...n.aliases, ...(op.aliases ?? [])]),
      ...(occurred && { occurred, validFrom: occurred }),
    });
  }
  private apply(ops: Operation[], existing: Note[], turns: Turn[], scope: string) {
    const selected = new Map(existing.map((n) => [n.id, n]));
    const owned = (id?: string) => {
      const n = id && this.#notes.get(id);
      return n &&
        n.scope === scope &&
        n.status === "active" &&
        !n.id.startsWith("human-") &&
        n.sources.length &&
        n.kind !== "journal" &&
        n.revision === selected.get(n.id)?.revision &&
        n.digest === selected.get(n.id)?.digest
        ? n
        : undefined;
    };
    for (const raw of ops) {
      const op = operation.parse(raw);
      if (op.action === "IGNORE" || op.action === "FORGET") continue;
      const n = owned(op.target);
      if (op.action === "LINK" && n) {
        const valid =
          op.links?.filter((title) => existing.some((x) => x.title === title && x.scope === scope)) ?? [];
        this.save({ ...n, links: distinct([...n.links, ...valid]) });
        continue;
      }
      if (op.action === "ARCHIVE" && n) {
        this.save({ ...n, status: "archived" });
        continue;
      }
      if (op.action === "MERGE" && n) {
        const peers = distinct(op.related ?? [])
          .map(owned)
          .filter((v): v is Note => !!v && v.id !== n.id && v.eventId === n.eventId);
        if (!peers.length) continue;
        this.save({
          ...n,
          sources: distinct([...n.sources, ...peers.flatMap((p) => p.sources)]),
          aliases: distinct([...n.aliases, ...peers.flatMap((p) => [p.title, ...p.aliases])]),
          links: distinct([...n.links, ...peers.flatMap((p) => p.links)]),
        });
        for (const p of peers) this.save({ ...p, status: "archived", previous: n.id });
        continue;
      }
      const t = turns.find((t) => t.scope === scope && op.evidence?.trim() && t.user.includes(op.evidence));
      if (!t || this.blocked(t.id)) continue;
      if (op.action === "CREATE" && op.body?.trim() && op.title?.trim()) {
        const active = this.selection(scope).filter(
          (n) => n.kind !== "journal" && !n.sources.some((s) => this.blocked(s)),
        );
        const occurrence = op.date ? resolveTime(op.date, t.at, t.zone) : undefined;
        if (
          active.some(
            (n) =>
              n.sources.includes(t.id) &&
              n.occurred === occurrence &&
              (n.title === op.title || n.body === op.body),
          )
        )
          continue;
        const match = duplicate(active, op, t);
        if (match) {
          if (this.readable(match) && match.sources.length && !match.sources.includes(t.id))
            this.revise(match, { action: "REINFORCE", evidence: op.evidence }, t);
          continue;
        }
        const created = makeNote(
          t,
          op.title.slice(0, 120),
          op.body,
          op.kind === "journal" ? "note" : op.kind || "note",
          op.section || "Inbox",
        );
        created.certainty = op.certainty ?? "stated";
        created.aliases = op.aliases ?? [];
        created.evidence = [evidence(t, op.evidence!)];
        if (op.date) {
          created.dateExpression = op.date;
          created.occurred = created.validFrom = occurrence;
        }
        if (created.certainty !== "stated") created.lastConfirmedAt = undefined;
        if (created.section === "People" || created.kind === "person") created.entityId = v7();
        if (created.section === "Experiences" || created.kind === "event") created.eventId = v7();
        this.save(created);
      } else if (
        n &&
        !n.sources.includes(t.id) &&
        ["REINFORCE", "UPDATE", "SUPERSEDE", "CORRECT"].includes(op.action)
      )
        this.revise(n, op, t);
    }
  }
  private async process(job: Job) {
    if (!this.allowed(job.scope)) return;
    if (this.#unavailable) throw new Error("Vault unavailable");
    const generation = this.#generation;
    const sourceSession =
      job.kind === "turn" || job.kind === "compaction" ? JSON.parse(job.payload).session : undefined;
    const valid = () => {
      if (!this.allowed(job.scope) || this.cfg.temporary.includes(sourceSession)) return false;
      if (this.#unavailable || generation !== this.#generation)
        throw new Error("Inputs changed; retry against current notes");
      return true;
    };
    if (!valid()) return;
    const scope = job.scope;
    if (job.kind === "turn") {
      const t = JSON.parse(job.payload) as Turn;
      if (t.scope !== scope || this.cfg.temporary.includes(t.session) || this.blocked(t.id)) return;
      const current = this.selection(scope);
      t.context = this.recentJournals(current, t, 3)
        .map((n) => n.body.slice(0, 800))
        .join("\n");
      const existing = this.index
        .find(scope, t.user.slice(0, 2000), 14)
        .filter((n) => n.status === "active" && n.kind !== "journal" && this.readable(n))
        .map(excerpt);
      let ops = this.cfg.capture ? await this.models.form(t, existing) : [];
      if (!valid()) return;
      if (!existing.every((n) => this.readable(n))) throw new Error("Source changed");
      if (ops.some((o) => o.kind === "no-retention")) {
        this.block(t.id);
        return;
      }
      if (ops.some((o) => o.action === "CORRECT" || o.action === "SUPERSEDE"))
        ops = await this.models.review("conflict", existing, [t], ops);
      if (!valid() || this.blocked(t.id)) return;
      if (!existing.every((n) => this.readable(n))) throw new Error("Source changed");
      this.apply(ops, existing, [t], scope);
      if (this.cfg.journal && !current.some((n) => n.kind === "journal" && n.sources.includes(t.id))) {
        const local = DateTime.fromISO(t.at, { zone: t.zone });
        const title =
          local.toFormat("yyyy-MM-dd HH.mm.ss") + " " + t.id.slice(0, 8) + "-" + t.id.split(":").at(-1);
        const journal = makeNote(
          t,
          title,
          "### You\n\n" + t.user + (t.assistant ? split + t.assistant : ""),
          "journal",
          "Journal",
        );
        journal.links = this.selection(scope)
          .filter((n) => n.sources.includes(t.id))
          .map((n) => n.title);
        this.save(journal);
      }
      return;
    }
    if (
      !this.cfg.capture ||
      (job.kind === "compaction" && !this.cfg.compaction) ||
      (job.kind === "daily" && !this.cfg.daily) ||
      (job.kind === "weekly" && !this.cfg.weekly && !job.key.startsWith("manual:"))
    )
      return;
    const active = this.selection(scope)
      .filter(
        (n) => !n.sources.some((id) => this.blocked(id) || this.cfg.temporary.includes(id.split(":")[0])),
      )
      .sort((a, b) => b.mentioned.localeCompare(a.mentioned));
    const ids = job.kind === "compaction" ? new Set<string>(JSON.parse(job.payload).ids) : undefined;
    if (ids) {
      // Never forward old transcript content from the worker. Wait for admitted
      // source jobs instead; temporary/disabled turns have no job and no journal.
      const pending = this.db.prepare(
        "SELECT 1 FROM memory_jobs WHERE scope=? AND key=? AND state='pending'",
      );
      for (const id of ids)
        if (pending.get(scope, `turn:${id}`)) throw new Error("Waiting for original turn");
    }
    const journals = active.filter(
      (n) => n.kind === "journal" && n.sources.length && (!ids || ids.has(n.sources[0])),
    );
    if (ids && !journals.length) return;
    const notes = active.filter((n) => n.kind !== "journal");
    const batch = job.kind === "weekly" ? 80 : 40;
    const length = ids
      ? journals.length
      : job.kind === "weekly"
        ? Math.max(notes.length, journals.length)
        : Math.min(batch, Math.max(notes.length, journals.length));
    for (let offset = 0; offset < length; offset += batch) {
      if (!valid()) return;
      const inputs = journals.slice(offset, offset + batch).filter((n) => this.readable(n));
      const turns = inputs
        .map((n) => fromJournal(n, this.zone))
        .map((t) => ({ ...t, user: t.user.slice(0, 2400), assistant: undefined }));
      const matches = turns
        .flatMap((t) => this.index.find(scope, t.user.slice(0, 280), 4))
        .filter(
          (n) => n.kind !== "journal" && n.status === "active" && !n.sources.some((src) => this.blocked(src)),
        );
      const sample = [
        ...new Map(
          [...notes.slice(offset, offset + batch), ...matches].map((n) => [n.id, excerpt(n)]),
        ).values(),
      ]
        .slice(0, batch + 24)
        .filter((n) => this.readable(n));
      const ops = await this.models.review(job.kind, sample, turns);
      if (valid() && [...inputs, ...sample].every((n) => this.readable(n)))
        this.apply(ops, sample, turns, scope);
    }
  }
}
