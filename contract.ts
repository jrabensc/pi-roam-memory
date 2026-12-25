import { method, obj, oneOf, str, viewer, arr } from "@earendil-works/pi-roam/v1";
import { memoryPlugin as memory } from "./plugin.ts";
export { memory };
export const messages = memory.messages({
  en: {
    title: "Personal memory",
    manage: "Manage personal memory",
    use: "Recall memories and journal eligible conversations",
    hidden: "Memory is disabled here.",
  },
});
export const Memory = memory.thing("memory", {
  version: 1,
  seed: { name: "Personal memory", input: {} },
  input: obj({}),
  methods: {
    control: method(obj({ action: oneOf("load", "save", "rebuild", "review"), value: str() }), str()),
    event: method(
      obj({
        kind: oneOf("recall", "capture", "compact"),
        person: str(),
        project: str(),
        source: str(),
        at: str(),
        user: str(),
        answer: str(),
        ids: arr(str()),
      }),
      str(),
    ),
  },
  ticks: {
    manage: { label: messages.message("manage"), for: "people", gives: ["control"] },
    use: { label: messages.message("use"), for: "agents", atLeast: viewer, gives: ["event"] },
  },
});
