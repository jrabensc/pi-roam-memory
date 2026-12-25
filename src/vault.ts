import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { watch } from "chokidar";
import { Document, isMap, parseDocument } from "yaml";
import type { Note } from "./types.ts";

const sections = [
  "Home",
  "Self",
  "Journal",
  "People",
  "Knowledge",
  "Experiences",
  "Goals & Decisions",
  "Projects",
  "Maps",
  "Archive",
  "Inbox",
];
const folders = sections.map((s, i) => `${String(i).padStart(2, "0")} - ${s}`);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const validScope = (s: unknown): s is string =>
  typeof s === "string" && (s === "global" || /^project:[^\s\0]+$/.test(s));
const hidden = (part: string) =>
  !part ||
  /^[.]/.test(part) ||
  /[\\:\x00-\x1f]/.test(part) ||
  /^(?:\d+\s*-\s*)?_?private$/i.test(part.trim());
const markdown = (path: string) => /\.md$/i.test(path);

function sectionIndex(name: string) {
  const index = sections.findIndex((s, i) =>
    [s, folders[i]].some((v) => v.toLowerCase() === name.toLowerCase()),
  );
  return index < 0 ? sections.indexOf("Inbox") : index;
}

// Only a fixed section and a single sanitized filename can influence a new path.
function stem(title: string) {
  const safe = title.replace(/[\x00-\x1f<>:"/\\|?*#^\[\]]+/g, " ").replace(/^[.\s]+/, "");
  return Array.from(safe).slice(0, 48).join("").trim() || "Untitled";
}
const suffix = (scope: string) => (scope === "global" ? "" : ` · ${hash(scope).slice(0, 12)}`);

function fileTitle(path: string, scope: string) {
  const name = basename(path).slice(0, -3);
  const tail = suffix(scope);
  return tail && name.endsWith(tail) ? name.slice(0, -tail.length) : name;
}

function wiki(title: string, scope: string) {
  const display = title.replace(/[\[\]|\r\n]/g, " ").trim();
  const target = stem(display) + suffix(scope);
  return target === display ? `[[${target}]]` : `[[${target}|${display}]]`;
}

function links(text: string, scope: string) {
  return Array.from(
    text.matchAll(/\[\[([^\[\]|#\r\n]+)(?:#[^\[\]|\r\n]*)?(?:\|([^\[\]\r\n]*))?\]\]/g),
    ([, target, display]) => (display && target === stem(display) + suffix(scope) ? display : target.trim()),
  );
}

// A block is replaceable only while it still matches what we wrote. Manual edits
// inside the block turn it into ordinary Markdown. Text around it is never owned.
function editable(raw: string) {
  const match = /^<!-- memory:([a-f0-9]{24}) -->\r?\n([\s\S]*?)\r?\n<!-- \/memory -->$/m.exec(raw);
  const body = match ? raw.slice(0, match.index) + match[2] + raw.slice(match.index + match[0].length) : raw;
  const owned = match && hash(match[2].replaceAll("\r\n", "\n")).startsWith(match[1]);
  const before = owned ? raw.slice(0, match.index) : body;
  const after = owned ? raw.slice(match.index + match[0].length) : "";
  return {
    body: body.trim(),
    update(next: string, eol: string) {
      if (next === body.trim()) return raw;
      let value = next.trim();
      // A caller may have retained the manual prefix/suffix in the new body.
      if (before.trim() && value.startsWith(before.trim())) value = value.slice(before.trim().length).trim();
      if (after.trim() && value.endsWith(after.trim())) value = value.slice(0, -after.trim().length).trim();
      if (!value) return before + after;
      value = value.replaceAll("\r\n", "\n");
      const block = [`<!-- memory:${hash(value).slice(0, 24)} -->`, value, "<!-- /memory -->"].join("\n");
      const gap = !owned && before ? (before.endsWith("\n") ? eol : eol + eol) : "";
      return before + gap + block.replaceAll("\n", eol) + (after || eol);
    },
  };
}

const fields = [
  "id",
  "kind",
  "status",
  "certainty",
  "revision",
  "previous",
  "sources",
  "entityId",
  "eventId",
  "zone",
  "lastConfirmedAt",
  "dateExpression",
  "evidence",
  "relationships",
  "created",
  "updated",
  "mentioned",
  "occurred",
  "validFrom",
  "validUntil",
] as const;
const key = (name: string) => "memory-" + name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
const str = (v: unknown, fallback?: string) => (typeof v === "string" && v.trim() ? v : fallback);
const list = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];

function decode(text: string, path: string, stats: Stats) {
  const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let raw = text.slice(bom.length);
  let yaml = "";
  const start = /^\s*---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (start) {
    raw = raw.slice(start[0].length);
    const end = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(raw);
    if (!end) return;
    yaml = raw.slice(0, end.index);
    raw = raw.slice(end.index + end[0].length);
  }
  // Don't import malformed/ambiguous frontmatter as a public note by accident.
  const doc = parseDocument(yaml, { stringKeys: true, resolveKnownTags: false });
  if (doc.errors.length || doc.warnings.length || (doc.contents && !isMap(doc.contents))) return;
  const data: Record<string, unknown> = doc.toJS({ maxAliasCount: 0 }) ?? {};
  for (const [name, value] of Object.entries(data)) {
    if (name.trim().toLowerCase() === "private" && !/^(false|no|0)$/i.test(String(value))) return;
    if (name === "<<" || (name.trim().toLowerCase() === "scope" && name !== "scope")) return;
  }
  const id = str(data["memory-id"]);
  const scope = !id && !("scope" in data) ? "global" : data.scope;
  if (!validScope(scope)) return;
  const field = (name: string) => str(data[key(name)]);
  const section = sections[sectionIndex(path.split(sep)[0])];
  const status = field("status");
  const certainty = field("certainty");
  const updated = field("updated") ?? stats.mtime.toISOString();
  const edit = editable(raw);
  const inline = links(edit.body, scope);
  const rows = (name: string, keys: string[]) => {
    const value = data[key(name)];
    return Array.isArray(value)
      ? value.filter((row) => row && keys.every((k) => typeof row[k] === "string"))
      : undefined;
  };
  const note: Note = {
    ...(field("zone") ? { zone: field("zone") } : {}),
    ...(field("lastConfirmedAt") ? { lastConfirmedAt: field("lastConfirmedAt") } : {}),
    ...(field("dateExpression") ? { dateExpression: field("dateExpression") } : {}),
    ...(doc.has(key("evidence")) ? { evidence: rows("evidence", ["source", "at", "zone", "quote"]) } : {}),
    ...(doc.has(key("relationships"))
      ? { relationships: rows("relationships", ["id", "target", "since"]) }
      : {}),
    id: id ?? `human-${hash(scope + "\0" + path).slice(0, 32)}`,
    scope,
    section,
    path,
    digest: hash(text),
    title: str(data.title) ?? fileTitle(path, scope),
    body: edit.body,
    aliases: list(data.aliases),
    links: [...new Set([...links(list(data["memory-links"]).join("\n"), scope), ...inline])],
    sources: list(data["memory-sources"]),
    kind: field("kind") ?? "note",
    status:
      status === "active" || status === "archived" || status === "superseded" || status === "corrected"
        ? status
        : section === "Archive"
          ? "archived"
          : "active",
    certainty: certainty === "inferred" || certainty === "uncertain" ? certainty : "stated",
    created: field("created") ?? stats.birthtime.toISOString(),
    updated,
    mentioned: field("mentioned") ?? updated,
    occurred: field("occurred"),
    validFrom: field("validFrom"),
    validUntil: field("validUntil"),
    entityId: field("entityId"),
    eventId: field("eventId"),
    revision: field("revision") ?? "1",
    previous: field("previous"),
  };
  return { note, doc, edit, bom, eol };
}

function encode(next: Note, path: string, current?: ReturnType<typeof decode>) {
  // Mutate YAML nodes, not a JSON projection: retain unrelated keys and comments.
  const { doc, edit, bom, eol } = current ?? { doc: new Document(), edit: editable(""), bom: "", eol: "\n" };
  doc.set("scope", next.scope);
  if (
    next.title !== current?.note.title &&
    (next.title !== fileTitle(path, next.scope) || doc.has("title"))
  ) {
    doc.set("title", next.title);
  }
  if (JSON.stringify(next.aliases) !== JSON.stringify(current?.note.aliases))
    doc.set("aliases", next.aliases);
  for (const name of fields) {
    if (next[name] === undefined) doc.delete(key(name));
    else doc.set(key(name), next[name]);
  }
  const body = edit.update(next.body, eol);
  const targets = new Set(links(body, next.scope));
  doc.set(
    "memory-links",
    next.links.filter((l) => !targets.has(l)).map((l) => wiki(l, next.scope)),
  );
  const metadata = doc.toString({ lineWidth: 0 }).replaceAll("\n", eol);
  return `${bom}---${eol}${metadata}---${eol}${body}`;
}

// Check each component, not just the leaf: O_NOFOLLOW only guards the latter.
function directory(path: string, createLeaf = false) {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split(sep)) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat && createLeaf && current === path) mkdirSync(current, { mode: 0o700 });
    else if (!stat?.isDirectory()) throw new Error("Missing or unsafe vault directory (symlink?)");
  }
}

function read(root: string, path: string) {
  if (isAbsolute(path) || path.split(sep).some(hidden) || !markdown(path))
    throw new Error("Invalid note path");
  const file = join(root, path);
  directory(dirname(file));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return;
    const bytes = readFileSync(fd);
    if (!isUtf8(bytes) || bytes.includes(0)) return;
    return decode(bytes.toString(), path, stat);
  } finally {
    closeSync(fd);
  }
}

export class Vault {
  readonly #root: string;
  #ids?: Set<string>;
  #ambiguous = new Set<string>();

  constructor(root: string) {
    if (!isAbsolute(root) || root.split(sep).includes("..") || resolve(root) === parse(root).root) {
      throw new Error("Expected an absolute, dedicated memory directory");
    }
    // Apple's standard temp directory is under /var -> /private/var.
    this.#root =
      process.platform === "darwin" ? resolve(root).replace(/^\/(var|tmp)\//, "/private/$1/") : resolve(root);
  }

  init(): void {
    directory(this.#root, true);
    for (const folder of folders) directory(join(this.#root, folder), true);
  }

  scan(): Note[] {
    const notes: Note[] = [];
    const ids = new Set<string>();
    const ambiguous = new Set<string>();
    const visit = (dir: string) => {
      directory(dir);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (hidden(entry.name)) continue;
        const file = join(dir, entry.name);
        if (entry.isDirectory()) visit(file);
        else if (entry.isFile() && markdown(entry.name)) {
          try {
            const note = read(this.#root, relative(this.#root, file))?.note;
            if (note) {
              if (ids.has(note.id)) ambiguous.add(note.id);
              ids.add(note.id);
              notes.push(note);
            }
          } catch {
            /* unreadable, concurrently removed, or unsupported YAML */
          }
        }
      }
    };
    visit(this.#root);
    this.#ids = ids;
    this.#ambiguous = ambiguous;
    return notes; // The engine checks uniqueness before refreshing its index.
  }

  #current(note: Note) {
    if (!this.#ids) this.scan();
    if (this.#ambiguous.has(note.id)) throw new Error("Duplicate note id");
    const current = note.path && note.digest && read(this.#root, note.path);
    if (
      !current ||
      current.note.digest !== note.digest ||
      current.note.scope !== note.scope ||
      current.note.id !== note.id
    ) {
      throw new Error("Note conflict: rescan before editing");
    }
    return current;
  }

  /** Fail closed between a filesystem edit and its debounced index refresh. */
  current(note: Note): boolean {
    try {
      this.#current(note);
      return true;
    } catch {
      return false;
    }
  }

  save(note: Note): Note {
    if (!validScope(note.scope) || !note.id.trim()) throw new Error("Invalid scope or id");
    const create = note.path === undefined && note.digest === undefined;
    let path: string;
    if (create) {
      if (!this.#ids) this.scan();
      if (this.#ids?.has(note.id)) throw new Error("Duplicate note id");
      const folder = folders[sectionIndex(note.section)];
      directory(join(this.#root, folder), true);
      const name = stem(note.title) + suffix(note.scope);
      path = join(folder, name + ".md");
      for (let i = 2; lstatSync(join(this.#root, path), { throwIfNoEntry: false }); i++) {
        path = join(folder, `${name} (${i}).md`);
      }
    } else path = note.path!;
    const text = encode(note, path, create ? undefined : this.#current(note));
    if (text.includes("\0") || !text.isWellFormed()) throw new Error("Invalid note text");
    const file = join(this.#root, path);
    const tmp = join(dirname(file), `.${randomUUID()}.tmp`);
    directory(dirname(file));
    const fd = openSync(tmp, "wx", 0o600);
    let consumed = false;
    try {
      writeFileSync(fd, text);
      const saved = decode(text, path, fstatSync(fd))?.note;
      if (!saved || saved.id !== note.id || saved.scope !== note.scope)
        throw new Error("Invalid note metadata");
      fsyncSync(fd);
      directory(dirname(file));
      if (create)
        linkSync(tmp, file); // atomic no-clobber publication
      else {
        this.#current(note); // revalidate after staging, immediately before replacement
        renameSync(tmp, file);
        consumed = true;
      }
      this.#ids?.add(note.id);
      return saved;
    } finally {
      closeSync(fd);
      if (!consumed) {
        directory(dirname(tmp));
        unlinkSync(tmp);
      }
    }
  }

  erase(note: Note): void {
    this.#current(note);
    unlinkSync(join(this.#root, note.path!));
    this.#ids?.delete(note.id);
  }

  watch(callback: () => void): () => void {
    directory(this.#root);
    const watcher = watch(this.#root, {
      ignoreInitial: true,
      followSymlinks: false,
      ignored: (path, stat) => {
        const rel = relative(this.#root, path);
        return (
          !!rel &&
          (rel.split(sep).some(hidden) || !!stat?.isSymbolicLink() || (!!stat?.isFile() && !markdown(path)))
        );
      },
    });
    let timer: NodeJS.Timeout | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(callback, 100);
    };
    watcher.on("ready", changed).on("all", changed).on("error", changed);
    return () => {
      clearTimeout(timer);
      void watcher.close();
    };
  }
}
