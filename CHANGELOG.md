# Changelog

## Unreleased

- Add a `Jev provider` setting: use TypeSafe directly (`jev-latest`) or route Jev through OpenRouter (`~typesafe/jev-latest`). OpenRouter keeps one sign-in for Jev and all extraction models; TypeSafe keeps the original direct route.
- Enable automatic recall by default when memory is enabled; preserve saved switches. Set the Jev deadline and minimum probability in Settings (defaults: 5 seconds and 80%).
- Use up to five complete prior user messages from Pi instead of two truncated journal entries. On a Jev context-size error, drop the oldest previous message first.
- Keep recall results in Pi's native conversation history without changing the user's original input. Check the active context for prior excerpts and keep the clock transient.
- Replace estimated tokens with configurable character counts: 1,000 per excerpt, 2,000 combined. End excerpts at sentence or word boundaries.
- Remove result cutoffs that could hide later matches. Allow a timeline by date alone. Tool results remain paginated independently of automatic recall.
- Existing releases retain their original settings schema and behavior. Review the TypeSafe and transcript disclosures in the README before upgrading.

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
