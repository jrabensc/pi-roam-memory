# Pi Roam Memory

**v0.2.0 · Early alpha.** This release starts pre-1.0 numbering. The older `v1.0.0` and `v1.0.1` tags are preserved. Use the Git source below or pin `@v0.2.0`.

Remember facts, decisions and experiences across Pi Roam conversations. Memories live in your Obsidian vault as Markdown with dates, source references and wikilinks. Edit them in Obsidian or ask Pi to recall them in another session.

**No Obsidian plugin, database server or API keys required for local memory.** Selective recall and automatic extraction are optional. Your conversation model stays the same.

## Install

Requires Pi Roam 1.10.x or a compatible 1.x release, Git, and an existing vault accessible to the Pi server. Install as the Pi owner.

1. Open **Plugins → Add plugin**. Paste this source, choose **Look up**, review the preview and install:

   ```text
   git:github.com/silacode/pi-roam-memory
   ```

2. Open **Settings → Personal memory**. Enter the absolute path to your vault on the server. Keep `AI Memory` as a dedicated folder, preferably empty. Leave the time zone blank to use the server's time zone.
3. Review the switches, turn on **Enable personal memory** and save. Journaling saves eligible chats as Markdown by default; turn it off if you only want explicit notes. Leave **Recall selectively with Jev** and **Extract memories automatically** off to avoid memory-provider calls.

**CLI alternative to step 1** (with Pi running):

```sh
pi-roam plugin install git:github.com/silacode/pi-roam-memory
```

No clone, build or manual npm install is needed for the Git source. To pin a release, append `@v0.2.0` to the source. To update an unpinned installation, use the Plugins page or `pi-roam plugin update git:github.com/silacode/pi-roam-memory`.

## Try it

Send `/remember I grow mint on my balcony.` in a private owner session. Start another session in the same workspace and send `/recall mint`. The note should also appear in `AI Memory/10 - Inbox/`. Journals go to `02 - Journal/`.

Search runs locally. The selected conversation model sees recalled excerpts when answering. **This is not an offline chat mode.**

## Selective recall and read-only tools

**Remember continuously, recall selectively.** The plugin no longer injects keyword matches on every turn. These controls are independent:

- **Recall selectively with Jev** (off until enabled, including upgrades): before an eligible reply, Pi authorizes TypeSafe Jev. The question is whether outside personal knowledge would materially improve this answer. Input is the current user message and, when journaling is on, up to two prior eligible journaled user messages from this session (400 characters apiece). No OpenRouter account is needed for this check.
- With a probability of at least 0.90 the plugin searches locally using SQLite FTS5, BM25, aliases, dates and links. It removes duplicates and skips excerpts already visible in recent conversation. The budget is adjustable from 100 to 2,000 estimated tokens (default 500). Token counts are estimates, not a guarantee for every chat model.
- The gate has a 250 ms deadline including authorization, not a guarantee for the entire request. A timeout, unavailable provider, low confidence or no usable match means **no automatic note excerpts**. Repeated hooks share the decision for that input. Time awareness works independently. Refresh status in Settings to see the last decision.
- **Allow the agent to read memories with tools** (on by default): the conversation model may investigate when useful, even after a negative Jev decision. These tools do not invoke a classifier themselves. Tool responses are visible to the conversation model and may remain in Pi's transcript. Disable this switch as well as selective recall to use only explicit commands for retrieval.

| Tool | Use |
| --- | --- |
| `memory_search` | Find matching notes and IDs by keywords or alias. |
| `memory_read` | Read a note by ID, including its body and evidence, in pages. |
| `memory_timeline` | Trace a note ID or query chronologically, including historical revisions. |
| `memory_related` | Explore linked notes and backlinks from a note ID. |

For example, ask **“Read everything about my balcony garden and give me a timeline of what changed.”** The agent can search first, follow links, and read more pages using the returned `nextOffset`. These are native Pi Roam tools (exposed through Code Mode), not slash commands. Tool scope and date filters narrow results, never widen access. To force a local lookup without Jev use `/recall balcony garden`.

## Optional: automatic extraction

If you already use the standard **TypeSafe** and **OpenRouter** providers at Global in Pi Roam, enable **Extract memories automatically** and save. No separate keys, environment variables, or restart are required. Otherwise, add the missing sign-ins in **Global → Settings → + New → Model provider**, then refresh the memory settings.

The server asks Pi Roam for authorization on each provider request. Key rotation and removal take effect on the next request. The plugin does not save keys. It requires one unambiguous Global login of each kind with **Use** access for the origin. It does not route through custom gateways, project-only accounts, or providers with custom connection/model configuration (including `models.json` entries that require a worker-bound model revision). Provider readiness checks sign-in metadata, not billing or live inference.

This enables background classification, extraction and scheduled reviews. It sends eligible text and relevant notes to external providers and may incur charges. Refresh processing status to see pending and failed jobs. **Consolidate now** queues a deep review; **Rebuild index** refreshes search after external edits.

## Controls

Send commands as their own human message. They are processed before the conversation model replies. The reply is generated by that model; check the Markdown or `/recall` for confirmation.

- `/remember text` saves an explicit note immediately. `/recall query` retrieves matches with IDs.
- `/correct ID replacement text` retains the previous version in `09 - Archive`.
- `/forget ID` deletes that managed file (including edits in it), its directly associated revisions and source journals, and blocks replay of those source IDs. IDs deleted by this release are also excluded if sync restores the files. A journal may cover more than one fact. This is not global text redaction: other notes, Pi transcripts, provider records, backups and sync history are not scrubbed. A later independent mention is new evidence.
- `/memory temporary` stops memory in this session and purges waiting turns. Use **before** entering private information. `/memory resume` re-enables it. The conversation itself still exists in Pi; for a fresh context start another session.
- Within a project `/memory combined` reads project and global notes and writes to the project. `/memory project` reads and writes only that project. `/memory off` disables memory there. The immediate parent workspace determines project scope.
- Disable the global switch to pause processing. It does not delete notes, settings or previously queued work. Uninstalling is not a data erasure operation.

## Data boundaries

Memory operates in main conversations where the owner is the only person with session access. The server verifies owner, session access and workspace; the worker selects person-authored text. It does not backfill earlier chats. Never rely on private memory to protect a transcript later shared with others. Recalled excerpts and time are included in the current request to the selected conversation model, not appended as new transcript entries. Replies may quote those excerpts.

With extraction on, eligible user text and context go to direct TypeSafe Jev and, conditionally, OpenRouter Luna Decisions. OpenRouter Clairic supplies literal spans. DeepSeek V4.1 Flash 1214 on OpenRouter receives text, judgments and relevant notes, with reasoning off for normal extraction and on for ambiguity, conflicts and review. Reviews can process notes across the entire eligible scope. No live provider requests are needed to run the tests. No model can directly write files or execute a forget command.

Markdown stores knowledge, relationships, dated sources and history. Use YAML `private: true` or a `Private/` folder to exclude a note. Hidden paths, symbolic links and malformed metadata are skipped. Other readable Markdown in the dedicated folder can participate in recall and model review, including manually authored notes. Files without scope metadata default to global for plain notes. Preserve managed IDs and scope. The watcher follows moves and edits. Conflicting writes are rejected; a simultaneous external edit is not protected by a cross-process file lock. Duplicate IDs require manual resolution.

Pi's data directory holds `personal-memory/config.json` and a per-owner/folder SQLite database. Pending jobs contain plaintext turn data; terminal jobs clear payloads. This is not encrypted storage. Back up and protect both locations. The FTS5/BM25 and relationship indexes rebuild from Markdown; don't delete the entire database to rebuild them, since it also stores queue, clock, deduplication and forget markers.

Journals are written after the retention decision and successful formation when extraction is on. If a provider fails persistently, a job can fail without creating a journal. Jobs retry up to five attempts; check the failed count. Local-only journaling does not classify conversational privacy requests. Use temporary mode or disable journaling for reliable exclusion. Compaction enqueues original admitted journal references, never a summary or a bulk replay of excluded messages. Without journals there is no original-turn compaction review. Daily review samples recent material; weekly review batches the scope. Relative-date rules are primarily English; ambiguous expressions are kept without inventing dates.

## Development

Use Node 26 with `node:sqlite` and FTS5. Run `npm ci --ignore-scripts` on a fresh checkout and `npm test` for standalone tests. For plugin development, link `node_modules/@earendil-works/pi-roam` to the matching bundled runtime package (not a registry dependency). `npm run check`, `npm test` and `npm run test:pi` cover the TypeScript, engine and isolated Pi worker/server fixture respectively. `node test/local-recall.ts` measures warm engine calls on synthetic Markdown, not Pi IPC, vault synchronization or provider latency. Run `pi-roam plugin check .` with the matching CLI. No real vault or credentials are required for verification.
