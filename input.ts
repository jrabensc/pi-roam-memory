import { inputAuthor, INPUT_ENTRY, saidParts } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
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
