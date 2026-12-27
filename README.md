# Pi Roam Memory

**Early alpha · Working tree.** This page describes the unreleased recall changes. The published `v0.2.0` tag predates them.

Remember facts, decisions and experiences across Pi Roam conversations. Memories live in your Obsidian vault as Markdown with dates, source references and wikilinks. Edit them in Obsidian or ask Pi to recall them in another session.

**No Obsidian plugin, database server or API keys required for local memory.** Selective recall and automatic extraction are optional. Your conversation model stays the same.

## Install

Requires Pi Roam 1.10.x or a compatible 1.x release, Git, and an existing vault accessible to the Pi server. Install as the Pi owner.

1. Open **Plugins → Add plugin**. Paste this source, choose **Look up**, review the preview and install:

   ```text
   git:github.com/silacode/pi-roam-memory
   ```

2. Open **Settings → Personal memory**. Enter the absolute path to your vault on the server. Keep `AI Memory` as a dedicated folder, preferably empty. Leave the time zone blank to use the server's time zone.
3. Review the switches, turn on **Enable personal memory** and save. Journaling saves eligible chats as Markdown by default; turn it off if you only want explicit notes. Turn **Recall selectively with Jev** and **Extract memories automatically** off to avoid memory-provider calls.

**CLI alternative to step 1** (with Pi running):

```sh
pi-roam plugin install git:github.com/silacode/pi-roam-memory
```

No clone, build or manual npm install is needed for the Git source. To pin a release, append `@v0.2.0` to the source. To update an unpinned installation, use the Plugins page or `pi-roam plugin update git:github.com/silacode/pi-roam-memory`.

## Try it

Send `/remember I grow mint on my balcony.` in a private owner session. Start another session in the same workspace and send `/recall mint`. The note should also appear in `AI Memory/10 - Inbox/`. Journals go to `02 - Journal/`.

Search runs locally. The selected conversation model sees recalled excerpts when answering. **This is not an offline chat mode.**

## Selective recall and read-only tools

**Remember continuously, recall selectively.** Automatic recall, agent tools, journaling and extraction are independent. Personal memory itself starts disabled.

### Automatic recall

| Setting | Default | Meaning |
| --- | --- | --- |
| Recall selectively with Jev | On | Use the configured Jev provider to decide if personal knowledge could improve a reply. |
| Jev provider | TypeSafe | `TypeSafe` calls Jev directly with the Global TypeSafe sign-in (`jev-latest`). `OpenRouter` calls Jev through the Global OpenRouter sign-in (`~typesafe/jev-latest`). |
| Jev timeout | 5 seconds | One deadline for authorization and all attempts. |
| Minimum probability | 80% | Search when Jev's probability is at or above this value. This does not change background classification. |
| Characters per memory | 1,000 | Maximum length of each note's body excerpt. |
| Total characters | 2,000 | Maximum across serialized automatic notes, including IDs, dates, punctuation and separators. Time and the fixed instruction identifying memory are separate. |

All five settings are adjustable. Saved switches, including a saved **off**, survive an upgrade. Configurations with no previous recall switch take the new on-by-default setting. The old estimated-token setting is retired. There is no accurate conversion between that estimate and characters, so missing character settings take the defaults above.

Jev sees the current user message and up to five previous eligible user messages in the active Pi conversation. The text comes from Pi, not the vault or the journal. Only previously admitted user turns from the same conversation and scope qualify; commands, temporary turns, shared turns and forgotten sources are excluded. The classifier does not receive the whole conversation, assistant answers or tool output. The sign-in of the configured Jev provider is required for this check. If the same input leads to more model calls during tool use, the worker does not classify it again.

Messages are sent whole. If Jev reports context overflow, the plugin drops the oldest previous message and tries again within the original deadline. The current message is never cut. If it alone is too large, authorization fails, the deadline expires or Jev returns a low probability, the conversation continues without automatic notes. Time awareness still works. Refresh processing status in Settings to see the last decision.

Local retrieval uses the current message, aliases, FTS5/BM25, dates and links. Direct matches come first, followed by related notes across up to two graph hops. The plugin favors facts over source journals, skips duplicates and checks the active model context for text and previously recalled revisions. This is not a semantic guarantee for paraphrases. Characters are Unicode code points, not token estimates. Shortened excerpts end at a sentence boundary where possible, otherwise at a word boundary. If nothing fits, no note is added.

### Deliberate retrieval

**Allow the agent to read memories with tools** is on by default. The conversation model can look up details even after a negative Jev decision. These tools do not call Jev or use the automatic character limits. They return pages: follow `nextOffset` until it is null for a complete result. The agent chooses how many pages to fetch. For explicit command-only access, disable both automatic recall and the tools.

| Tool | Use |
| --- | --- |
| `memory_search` | Find matching notes and IDs by keywords or alias. |
| `memory_read` | Read a note by ID, including its body and evidence, in pages. |
| `memory_timeline` | Trace a note ID, query or date range chronologically, including historical revisions. |
| `memory_related` | Explore linked notes and backlinks from a note ID. |

List pages default to 10 notes (up to 50) with excerpts. Reads default to 4,000 characters (up to 8,192 per page), with evidence and links on the first page. These are page sizes, not a cap on total results. An inclusive timeline can take just `from` and `to` dates in YYYY-MM-DD format, without search terms. Date filters check event, validity, mention, confirmation and evidence dates. Each result carries its qualifying date as `matchedAt`.

For example, ask **“Read everything about my balcony garden and give me a timeline of what changed.”** The agent can search first, follow links, and read more pages using the returned `nextOffset`. These are native Pi Roam tools (exposed through Code Mode), not slash commands. Tool scope and date filters narrow results, never widen access. To force a local lookup without Jev use `/recall balcony garden`.

## Optional: automatic extraction

Extraction and reviews always use OpenRouter. If you already use the standard **OpenRouter** provider at Global in Pi Roam, enable **Extract memories automatically** and save. If **Jev provider** is **TypeSafe**, also sign in to TypeSafe; choose **OpenRouter** for Jev provider to use a single OpenRouter sign-in for everything. No separate keys, environment variables, or restart are required. Otherwise, add the missing sign-in in **Global → Settings → + New → Model provider**, then refresh the memory settings.

The server asks Pi Roam for authorization on each provider request. Key rotation and removal take effect on the next request. The plugin does not save keys. It requires one unambiguous Global OpenRouter login with **Use** access for the origin, and when Jev provider is TypeSafe also one Global TypeSafe login. It does not route through custom gateways, project-only accounts, or providers with custom connection/model configuration (including `models.json` entries that require a worker-bound model revision). Provider readiness checks sign-in metadata, not billing or live inference.

This enables background classification, extraction and scheduled reviews. It sends eligible text and relevant notes to external providers and may incur charges. Refresh processing status to see pending and failed jobs. **Consolidate now** queues a deep review; **Rebuild index** refreshes search after external edits.

## Controls

Send commands as their own human message. They are processed before the conversation model replies. The reply is generated by that model; check the Markdown or `/recall` for confirmation.

- `/remember text` saves an explicit note immediately. `/recall query` returns the first search page with IDs. For complete notes and additional pages, use the agent tools.
- `/correct ID replacement text` retains the previous version in `09 - Archive`.
- `/forget ID` deletes that managed file (including edits in it), its directly associated revisions and source journals, and blocks replay of those source IDs. IDs deleted by this release are also excluded if sync restores the files. A journal may cover more than one fact. This is not global text redaction: other notes, Pi transcripts, provider records, backups and sync history are not scrubbed. A later independent mention is new evidence.
- `/memory temporary` stops memory in this session and purges waiting turns. Use **before** entering private information. `/memory resume` re-enables it. The conversation itself still exists in Pi; for a fresh context start another session.
- Within a project `/memory combined` reads project and global notes and writes to the project. `/memory project` reads and writes only that project. `/memory off` disables memory there. The immediate parent workspace determines project scope.
- Disable the global switch to pause processing. It does not delete notes, settings or previously queued work. Uninstalling is not a data erasure operation.

## Data boundaries

Memory operates in main conversations where the owner is the only person with session access. The server verifies owner, session access and workspace; the worker selects person-authored text. It does not backfill earlier chats. Never rely on private memory to protect a transcript later shared with others. Automatic excerpts and explicit recall results are made available to the current request and saved in Pi's history as a model-facing edit associated with the original input. The original message remains unchanged. This is not a new human message or new evidence for extraction. Pi manages these contributions through normal context compaction. Once an excerpt leaves active context it can be recalled again. Clock details are request-only.

**Previous recall results can remain in conversation history**, just like tool results and assistant replies. Turning off memory, changing scope, marking a file private or forgetting a note does not rewrite that history. Start a fresh conversation before sharing.

With extraction on, eligible user text and context go to OpenRouter, which routes Luna Decisions, Clairic literal spans and DeepSeek V4.1 Flash 1214 extraction and review; when Jev provider is TypeSafe, Jev runs directly through TypeSafe, otherwise through OpenRouter. DeepSeek receives text, judgments and relevant notes, with reasoning off for normal extraction and on for ambiguity, conflicts and review. Reviews can process notes across the entire eligible scope. No live provider requests are needed to run the tests. No model can directly write files or execute a forget command.

Markdown stores knowledge, relationships, dated sources and history. Use YAML `private: true` or a `Private/` folder to exclude a note. Hidden paths, symbolic links and malformed metadata are skipped. Other readable Markdown in the dedicated folder can participate in recall and model review, including manually authored notes. Files without scope metadata default to global for plain notes. Preserve managed IDs and scope. The watcher follows moves and edits. Conflicting writes are rejected; a simultaneous external edit is not protected by a cross-process file lock. Duplicate IDs require manual resolution.

Pi's data directory holds `personal-memory/config.json` and a per-owner/folder SQLite database. Pending jobs contain plaintext turn data; terminal jobs clear payloads. This is not encrypted storage. Back up and protect both locations. The FTS5/BM25 and relationship indexes rebuild from Markdown; don't delete the entire database to rebuild them, since it also stores queue, clock, deduplication and forget markers.

Journals are written after the retention decision and successful formation when extraction is on. If a provider fails persistently, a job can fail without creating a journal. Jobs retry up to five attempts; check the failed count. Local-only journaling does not classify conversational privacy requests. Use temporary mode or disable journaling for reliable exclusion. Compaction enqueues original admitted journal references, never a summary or a bulk replay of excluded messages. Without journals there is no original-turn compaction review. Daily review samples recent material; weekly review batches the scope. Relative-date rules are primarily English; ambiguous expressions are kept without inventing dates.

## Development

Use Node 26 with `node:sqlite` and FTS5. Run `npm ci --ignore-scripts` on a fresh checkout and `npm test` for standalone tests. For plugin development, link `node_modules/@earendil-works/pi-roam` to the matching bundled runtime package (not a registry dependency). `npm run check`, `npm test` and `npm run test:pi` cover the TypeScript, engine and isolated Pi worker/server fixture respectively. `node test/local-recall.ts` measures warm engine calls on synthetic Markdown, not Pi IPC, vault synchronization or provider latency. Run `pi-roam plugin check .` with the matching CLI. No real vault or credentials are required for verification.


### Deferred evaluation

Future work: measure Jev accuracy and latency, tune the probability, deadline and history length, and check retrieval completeness, character limits, redundancy, reinforcement, corrections and dated events. The defaults are configuration choices, not measured optima. The current suite checks behavior using synthetic data and mocked responses.
