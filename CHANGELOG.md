# Changelog

## [0.2.0]

Early alpha. This release follows 1.0.1 chronologically; historical Git tags have not been changed.

- Replace automatic keyword injection with optional, confidence-gated TypeSafe Jev recall. Keep time awareness independent.
- Share local BM25, alias, relationship and temporal retrieval across recall and four paginated, read-only native agent tools.
- Add separate switches for automatic recall and agent access, a recall budget and status. Explicit `/recall` bypasses the classifier.
- Existing settings default to selective recall off and tool access on. No new credentials or storage migration required.

## [1.0.1]

- Use Pi Roam's native TypeSafe and OpenRouter authorizations per request. No plugin-specific API keys or environment lookup.
- Reflect provider readiness in Settings. Stop dispatch on denied or revoked authorization.
- Test native sign-in, credential rotation and removal using an isolated Pi server and synthetic credentials.

## [1.0.0]

- Install directly from GitHub using Pi Roam's Plugins page.
- Store dated Markdown notes and optional conversation journals in a dedicated Obsidian folder.
- Recall memories locally with full-text search, aliases, links and time context.
- Control project scope, temporary sessions, corrections and forgetting.
- Optionally extract and reconcile memories in the background with TypeSafe and OpenRouter.
