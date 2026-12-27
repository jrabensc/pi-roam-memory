import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
  HistoryIcon,
  RowHeading,
  RowNote,
  RowList,
  SwitchRow,
  ErrorLine,
  useAction,
  thingPage,
  type ThingSettingsProps,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { Memory, messages } from "./contract.ts";
import type { Settings } from "./src/config.ts";

type Snapshot = {
  settings: Settings;
  online: boolean;
  notes?: number;
  ready: boolean;
  jevReady: boolean;
  lastRecall: string;
  error: string;
  queue?: { pending: number; failed: number; done: number };
};
const switches = {
  enabled: "Enable personal memory",
  autoRecall: "Recall selectively with Jev",
  memoryTools: "Allow the agent to read memories with tools",
  temporal: "Include time and elapsed time",
  journal: "Journal conversations in Markdown",
  capture: "Extract memories automatically",
  compaction: "Review at compaction",
  daily: "Daily consolidation",
  weekly: "Weekly relationship review",
};
const recallFields = [
  ["recallTimeoutSeconds", "Jev timeout (seconds)", 0.001, 2147483647 / 1000, "any"],
  ["recallConfidencePercent", "Minimum probability that memory helps (%)", 0, 100, "any"],
  ["recallNoteChars", "Characters per memory", 1, Number.MAX_SAFE_INTEGER, 1],
  ["recallTotalChars", "Total characters per automatic recall", 1, Number.MAX_SAFE_INTEGER, 1],
] as const;
const field = {
  padding: "8px",
  border: "1px solid color-mix(in srgb,currentColor 22%, transparent)",
  borderRadius: 6,
  background: "transparent",
  color: "inherit",
  font: "inherit",
  minWidth: 0,
};
function Panel({ held, readOnly }: ThingSettingsProps<typeof Memory>) {
  const access = held.can.manage;
  const action = useAction(held);
  const [snap, setSnap] = useState<Snapshot>();
  const [draft, setDraft] = useState<Settings>();
  const [feedback, setFeedback] = useState("");
  async function invoke(op: "load" | "save" | "rebuild" | "review") {
    if (!access) return;
    const result = await action.run((ctx) =>
      access.control({ action: op, value: op === "save" ? JSON.stringify(draft) : "" }, ctx),
    );
    if (result.kind === "done") {
      const next = JSON.parse(result.value) as Snapshot;
      setSnap(next);
      if (!draft || op === "save") setDraft(next.settings);
      setFeedback(
        { load: "", save: "Settings saved.", rebuild: "Index rebuilt.", review: "Review requested." }[op],
      );
    }
  }
  useEffect(() => {
    void invoke("load");
  }, [!!access]);
  if (!access) return <RowNote>Only the owner can configure the vault.</RowNote>;
  if (!draft || !snap)
    return (
      <>
        <ErrorLine text={action.error} />
        <RowNote>Loading personal memory…</RowNote>
      </>
    );
  const disabled = readOnly || action.pending;
  const invalid = recallFields.some(([key, , min, max, step]) => {
    const value = draft[key];
    return (
      !Number.isFinite(value) || value < min || value > max || (step === 1 && !Number.isSafeInteger(value))
    );
  });
  return (
    <div style={{ display: "grid", gap: 12 }}>
      <RowHeading>Obsidian vault</RowHeading>
      {(
        [
          ["vault", "Vault path on this device", "/Users/you/Documents/Vault"],
          ["folder", "Memory folder", "AI Memory"],
          ["zone", "Time zone", "Automatic"],
        ] as const
      ).map(([key, label, example]) => (
        <label key={key} style={{ display: "grid", gap: 4 }}>
          {label}
          <input
            style={field}
            disabled={disabled}
            value={draft[key]}
            placeholder={example}
            onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
          />
        </label>
      ))}
      <label style={{ display: "grid", gap: 4 }}>
        Jev provider
        <select
          style={field}
          disabled={disabled}
          value={draft.jevProvider}
          onChange={(e) => setDraft({ ...draft, jevProvider: e.target.value as Settings["jevProvider"] })}
        >
          <option value="typesafe">TypeSafe (direct)</option>
          <option value="openrouter">OpenRouter</option>
        </select>
      </label>
      <RowNote>
        Use a dedicated folder. Automatic extraction sends eligible conversations and relevant notes to
        OpenRouter. Jev recall uses {draft.jevProvider === "typesafe" ? "TypeSafe directly" : "OpenRouter"}. Use
        /memory temporary before a private chat.
      </RowNote>
      <RowNote>
        {snap.ready
          ? snap.settings.jevProvider === "typesafe"
            ? "Automatic extraction uses your TypeSafe and OpenRouter sign-ins from Pi Roam."
            : "Automatic extraction uses your OpenRouter sign-in from Pi Roam."
          : snap.settings.jevProvider === "typesafe"
            ? "For automatic extraction, sign in to TypeSafe and OpenRouter in Pi Roam’s Global settings. Use one standard provider of each kind with Use access. Memory tools, /recall and journaling need neither."
            : "For automatic extraction, sign in to OpenRouter in Pi Roam’s Global settings. Use one standard provider with Use access. Memory tools, /recall and journaling need neither."}
      </RowNote>
      <RowNote>
        Selective recall sends your current message and up to five previous messages from this conversation to{" "}
        {draft.jevProvider === "typesafe" ? "TypeSafe (Jev)" : "OpenRouter (Jev)"}, even with journaling off.
        Recalled notes and tool results go to your chat model and can remain in conversation history.
      </RowNote>
      <RowList>
        {(Object.keys(switches) as (keyof typeof switches)[]).map((key) => (
          <SwitchRow
            key={key}
            label={switches[key]}
            checked={draft[key]}
            onChange={disabled ? undefined : (value) => setDraft({ ...draft, [key]: value })}
          />
        ))}
      </RowList>
      {(draft.autoRecall || invalid) && (
        <>
          <RowHeading>Automatic recall</RowHeading>
          {recallFields.map(([key, label, min, max, step]) => (
            <label key={key} style={{ display: "grid", gap: 4 }}>
              {label}
              <input
                type="number"
                min={min}
                max={max}
                step={step}
                style={field}
                disabled={disabled}
                value={Number.isFinite(draft[key]) ? draft[key] : ""}
                onChange={(e) => setDraft({ ...draft, [key]: e.currentTarget.valueAsNumber })}
              />
            </label>
          ))}
          {invalid && (
            <RowNote>
              Enter a positive timeout (at least 0.001 seconds), a percentage from 0 to 100 and positive whole
              character counts.
            </RowNote>
          )}
          <RowNote>
            The total includes note details such as dates and IDs. These limits do not apply to tool searches.
          </RowNote>
        </>
      )}
      <RowNote>
        In a project, use /memory project, /memory combined or /memory off. In this chat, /memory resume ends
        temporary mode.
      </RowNote>
      <div>
        <button style={field} disabled={disabled || invalid} onClick={() => invoke("save")}>
          Save settings
        </button>
      </div>
      <RowHeading>Processing</RowHeading>
      <RowNote>
        Selective recall:{" "}
        {!snap.online || !snap.settings.autoRecall
          ? "Off"
          : snap.jevReady
            ? snap.lastRecall
            : snap.settings.jevProvider === "typesafe"
              ? "TypeSafe unavailable"
              : "OpenRouter unavailable"}{" "}
        · Tools: {snap.online && snap.settings.memoryTools ? "On" : "Off"}
      </RowNote>
      <output>
        {snap.online
          ? `${snap.notes} notes · ${snap.queue?.pending} pending · ${snap.queue?.failed} failed · ${snap.queue?.done} completed`
          : "Off"}
      </output>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {(["load", "rebuild", "review"] as const).map((op) => (
          <button
            key={op}
            style={field}
            disabled={
              disabled || (!snap.online && op !== "load") || (op === "review" && !snap.settings.capture)
            }
            onClick={() => invoke(op)}
          >
            {{ load: "Refresh status", rebuild: "Rebuild index", review: "Consolidate now" }[op]}
          </button>
        ))}
      </div>
      <ErrorLine text={action.error || snap.error || undefined} />
      <output>{feedback}</output>
    </div>
  );
}
export default defineFacet((_host, self) => {
  thingPage(self, Memory, {
    title: messages.message("title"),
    icon: HistoryIcon,
    views: [],
    configuration: true,
    settings: { component: Panel },
    hiddenLine: messages.message("hidden"),
  });
  self.contribute(Translations, messages.translations);
});
