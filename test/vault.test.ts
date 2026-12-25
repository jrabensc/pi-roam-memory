import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Vault } from "../src/vault.ts";
import type { Note } from "../src/types.ts";

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "vault-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "AI Memory");
  const vault = new Vault(root);
  vault.init();
  return { base, root, vault, file: (n: Note) => join(root, n.path!) };
}

const date = "2024-01-02T03:04:05.000Z";
function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "first",
    scope: "global",
    title: "Climbing",
    section: "Experiences",
    body: "Went climbing with [[Ada]].",
    aliases: ["Climb #1"],
    sources: ["turn-1"],
    links: ["The gym", "Ada"],
    kind: "event",
    certainty: "stated",
    revision: "v1",
    created: date,
    updated: date,
    mentioned: date,
    status: "active",
    occurred: "2023-12-31",
    entityId: "person",
    eventId: "event",
    previous: "prior",
    validFrom: "2023-12-01",
    validUntil: "2024-02-01",
    ...overrides,
  };
}

test("idempotent init; rich note round-trips as YAML and readable Markdown", (t) => {
  const { root, vault, file } = setup(t);
  vault.init();
  assert.deepEqual(readdirSync(root).sort(), [
    "00 - Home",
    "01 - Self",
    "02 - Journal",
    "03 - People",
    "04 - Knowledge",
    "05 - Experiences",
    "06 - Goals & Decisions",
    "07 - Projects",
    "08 - Maps",
    "09 - Archive",
    "10 - Inbox",
  ]);
  const input = note();
  const saved = vault.save(input);
  assert.equal(input.path, undefined);
  const { path, digest, ...rest } = saved;
  assert.deepEqual(rest, input);
  assert.equal(path, "05 - Experiences/Climbing.md");
  assert.ok(digest);
  const raw = readFileSync(file(saved), "utf8");
  assert.match(raw, /^---\nscope: global/);
  assert.match(raw, /\[\[The gym\]\]/);
  assert.ok(raw.includes(input.body));
  assert.deepEqual(new Vault(root).scan(), [saved]);
  const updated = vault.save({ ...saved, revision: "v2", validUntil: undefined, body: "Climbed again." });
  assert.notEqual(updated.digest, digest);
  assert.equal(updated.validUntil, undefined);
  assert.equal(updated.body, "Climbed again.");
  assert.deepEqual(vault.scan(), [updated]);
  assert.throws(() => vault.save(input));
  assert.deepEqual(readdirSync(join(root, "05 - Experiences")), ["Climbing.md"]);
});

test("manual moves and renames follow filesystem, stale notes cannot overwrite or erase edits", (t) => {
  const { root, vault, file } = setup(t);
  const original = vault.save(note());
  const moved = join(root, "01 - Self", "New title.md");
  renameSync(file(original), moved);
  assert.throws(() => vault.save(original));
  assert.throws(() => vault.erase(original));
  const [next] = vault.scan();
  assert.equal(next.id, original.id);
  assert.equal(next.title, "New title");
  assert.equal(next.section, "Self");
  appendFileSync(moved, "\n## Personal notes\nMy own comments.\n");
  const edited = readFileSync(moved, "utf8");
  assert.throws(() => vault.save({ ...next, body: "Oops" }), /conflict/);
  assert.throws(() => vault.erase(next), /conflict/);
  assert.equal(readFileSync(moved, "utf8"), edited);
  const [fresh] = vault.scan();
  const updated = vault.save({ ...fresh, body: "Another climb" });
  assert.match(updated.body, /Another climb/);
  assert.match(updated.body, /## Personal notes\nMy own comments\./);
  assert.doesNotMatch(updated.body, /Went climbing/);
  assert.equal(file(updated), moved);
  vault.erase(updated);
  assert.equal(existsSync(moved), false);
  assert.deepEqual(vault.scan(), []);
});

test("scan is read-only; plain notes and human properties survive managed updates", (t) => {
  const { root, vault } = setup(t);
  const file = join(root, "My Note.MD");
  const original =
    "\ufeff---\r\ntags: [mine] # keep\r\nstatus: waiting\r\nid: 337\r\naliases: Alias\r\n---\r\n# My Note\r\nFree text [[Friend#Job|buddy]]\r\n";
  writeFileSync(file, original);
  const [human] = vault.scan();
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(human.scope, "global");
  assert.equal(human.title, "My Note");
  assert.deepEqual(human.links, ["Friend"]);
  assert.deepEqual(human.aliases, ["Alias"]);
  assert.equal(human.body, "# My Note\r\nFree text [[Friend#Job|buddy]]");
  const updated = vault.save({ ...human, body: "A generated observation." });
  vault.save({ ...updated, body: "New observation." });
  const text = readFileSync(file, "utf8");
  assert.ok(text.startsWith("\ufeff---\r\n"));
  assert.match(text, /tags:.*mine.*# keep/);
  assert.match(text, /status: waiting/);
  assert.match(text, /id: 337/);
  assert.ok(text.includes("# My Note\r\nFree text [[Friend#Job|buddy]]\r\n"));
  assert.match(text, /New observation/);
  assert.doesNotMatch(text, /generated observation/);
  assert.doesNotMatch(text, /(?<!\r)\n/);
  assert.equal(vault.scan()[0].id, human.id);
});

test("edits inside a formerly managed block are not lost on rescan and rewrite", (t) => {
  const { vault, file } = setup(t);
  const saved = vault.save(note());
  const raw = readFileSync(file(saved), "utf8");
  writeFileSync(file(saved), raw.replace("Went climbing", "Manually corrected"));
  const [edited] = vault.scan();
  assert.match(edited.body, /Manually corrected/);
  const next = vault.save({ ...edited, body: "First addendum" });
  const last = vault.save({ ...next, body: "Second addendum" });
  assert.match(last.body, /Manually corrected/);
  assert.match(last.body, /Second addendum/);
  assert.doesNotMatch(last.body, /First addendum/);
});

test("scope and identity are immutable; title collisions never clobber an existing note", (t) => {
  const { root, vault, file } = setup(t);
  const existing = join(root, "05 - Experiences", "Climbing.md");
  writeFileSync(existing, "Human note");
  const a = vault.save(note());
  const b = vault.save(note({ id: "second", scope: "project:test-123" }));
  assert.notEqual(file(a), existing);
  assert.notEqual(file(a), file(b));
  assert.equal(readFileSync(existing, "utf8"), "Human note");
  assert.equal(b.title, a.title);
  assert.deepEqual(b.links, a.links);
  assert.match(readFileSync(file(b), "utf8"), /\[\[The gym · \w+\|The gym\]\]/);
  for (const forged of [
    { ...a, scope: b.scope },
    { ...b, id: a.id },
    { ...a, digest: undefined },
    { ...a, path: undefined },
  ]) {
    assert.throws(() => vault.save(forged));
    assert.throws(() => vault.erase(forged));
  }
  const project = readFileSync(file(b), "utf8");
  writeFileSync(file(b), project.replace("scope: project:test-123\n", ""));
  assert.equal(vault.scan().length, 2, "a managed project note missing scope must not become global");
  writeFileSync(file(b), project.replace("memory-id: second", "memory-id: first"));
  assert.equal(vault.scan().filter((n) => n.id === a.id).length, 2, "caller can detect duplicate IDs");
  assert.throws(() => vault.save(a), /Duplicate/);
  assert.throws(() => vault.erase(a), /Duplicate/);
});

test("hidden, private, invalid and ambiguous notes are excluded; making private revokes old writes", (t) => {
  const { root, vault, file } = setup(t);
  for (const name of ["Private", "private", "_Private", "09 - PRIVATE", ".trash", ".obsidian"]) {
    const dir = join(root, "02 - Journal", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Secret.md"), "hidden");
  }
  for (const [i, data] of [
    "private: true",
    'private: "TRUE"',
    "Private: yes",
    "private:true",
    "private: true\nprivate: false",
    "scope: bad",
    "scope: null",
    "scope: project:",
    "private: [",
    "<<: { private: true }",
  ].entries())
    writeFileSync(join(root, `${i}.md`), `---\n${data}\n---\nhidden`);
  writeFileSync(join(root, "invalid.md"), "---\nprivate: true\nhidden");
  writeFileSync(join(root, ".scratch.md"), "hidden");
  writeFileSync(join(root, "other.txt"), "hidden");
  writeFileSync(join(root, "binary.md"), Buffer.from([255, 255]));
  writeFileSync(join(root, "ok.md"), "---\nprivate: false\nscope: project:visible\n---\npublic");
  const saved = vault.save(note());
  writeFileSync(file(saved), readFileSync(file(saved), "utf8").replace("---\n", "---\nprivate: true\n"));
  assert.throws(() => vault.save(saved));
  assert.throws(() => vault.erase(saved));
  assert.deepEqual(
    vault.scan().map((n) => [n.scope, n.body]),
    [["project:visible", "public"]],
  );
});

test("absolute/traversal paths, linked notes, symlink roots, ancestors and swapped folders are blocked", (t) => {
  const { base, root, vault, file } = setup(t);
  assert.throws(() => new Vault("relative"));
  assert.throws(() => new Vault(join(base, "a") + "/../b"));
  const saved = vault.save(note());
  const outside = join(base, "out.md");
  const text = readFileSync(file(saved), "utf8");
  writeFileSync(outside, text);
  for (const path of [
    "../out.md",
    outside,
    "sub/../../out.md",
    "..\\out.md",
    ".hidden/out.md",
    "Private/out.md",
  ]) {
    assert.throws(() => vault.save({ ...saved, path }));
    assert.throws(() => vault.erase({ ...saved, path }));
  }
  unlinkSync(file(saved));
  symlinkSync(outside, file(saved));
  linkSync(outside, join(root, "hardlink.md"));
  symlinkSync(base, join(root, "loop"));
  assert.deepEqual(vault.scan(), []);
  assert.throws(() => vault.save(saved));
  assert.throws(() => vault.erase(saved));
  const linked = join(base, "linked");
  symlinkSync(root, linked);
  assert.throws(() => new Vault(linked).init());
  assert.throws(() => new Vault(join(linked, "nested")).init());
  assert.equal(existsSync(join(root, "nested")), false);
  rmSync(join(root, "05 - Experiences"), { recursive: true });
  symlinkSync(base, join(root, "05 - Experiences"));
  assert.throws(() => vault.init());
  assert.throws(() => vault.save(note({ id: "new" })));
  assert.equal(readFileSync(outside, "utf8"), text);
  const safe = vault.save(note({ id: "safe", title: "../../out: weird? *", section: "../../bad" }));
  assert.match(safe.path!, /^10 - Inbox\/[^/]+\.md$/);
  assert.equal(readFileSync(outside, "utf8"), text);
});

test("watch notices adds, renames and removals; disposer stops callbacks", async (t) => {
  const { root, vault } = setup(t);
  let snapshots: string[][] = [];
  const stop = vault.watch(() => snapshots.push(vault.scan().map((n) => n.title)));
  t.after(stop);
  async function next(expected: string[]) {
    for (let i = 0; i < 100 && !snapshots.length; i++) await delay(40);
    assert.deepEqual(snapshots.at(-1), expected);
    snapshots = [];
  }
  await next([]);
  writeFileSync(join(root, "Start.md"), "new");
  await next(["Start"]);
  renameSync(join(root, "Start.md"), join(root, "Finish.md"));
  await next(["Finish"]);
  unlinkSync(join(root, "Finish.md"));
  await next([]);
  stop();
  writeFileSync(join(root, "After.md"), "new");
  await delay(250);
  assert.deepEqual(snapshots, []);
});
