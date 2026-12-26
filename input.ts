import { inputAuthor, INPUT_ENTRY, saidParts } from "@earendil-works/pi-roam/v1/harness";
import type { ContextView, EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { commandOf } from "./src/commands.ts";

/** Only the human's own text, excluding tool output, sender metadata, mentions and attached files. */
export function personal(entry: EntryRecord) {
  if (entry.kind !== INPUT_ENTRY) return;
  const author = inputAuthor(entry),
    msg = entry.model?.find((m) => m.role === "user");
  if (!msg || author?.kind !== "person" || typeof msg.content === "string") return;
  const user = saidParts(msg.content, entry)
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
    .join("\n");
  if (!user.trim()) return;
  return {
    user,
    person: author.person,
    source: `${entry.conversationId}:${entry.id}`,
    at: new Date(msg.timestamp).toISOString(),
  };
}

/** Don't fall back to an earlier person when the latest user is a plugin, agent or omitted input. */
export function latestInput(view: ContextView) {
  const i = view.entries.findLastIndex(
    (entry, index) =>
      entry.model?.some((m) => m.role === "user") || view.contributions[index].some((m) => m.role === "user"),
  );
  if (view.contributions[i]?.some((m) => m.role === "user")) return view.entries[i];
}

/** Only original inputs in this active conversation. The service checks each source's eligibility. */
export function recentInputs(view: ContextView, current: EntryRecord, person: string) {
  const recent: { source: string; user: string }[] = [];
  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i];
    if (entry === current) break;
    if (entry.conversationId !== current.conversationId || entry.kind !== INPUT_ENTRY) continue;
    if (!view.contributions[i].some((m) => m.role === "user")) continue;
    const prior = personal(entry);
    if (prior?.person === person && !commandOf(prior.user))
      recent.push({ source: prior.source, user: prior.user });
  }
  return recent;
}
