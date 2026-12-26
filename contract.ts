import { bool, opt, method, obj, oneOf, str, viewer, arr } from "@earendil-works/pi-roam/v1";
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
const fields = {
  person: str(),
  project: str(),
  source: str(),
  at: str(),
  user: str(),
  answer: str(),
  ids: arr(str()),
};
export const MemoryV1 = memory.thing("memory", {
  version: 1,
  seed: { name: "Personal memory", input: {} },
  input: obj({}),
  methods: {
    control: method(obj({ action: oneOf("load", "save", "rebuild", "review"), value: str() }), str()),
    event: method(
      obj({
        kind: oneOf("recall", "capture", "compact"),
        ...fields,
      }),
      str(),
    ),
  },
  ticks: {
    manage: { label: messages.message("manage"), for: "people", gives: ["control"] },
    use: { label: messages.message("use"), for: "agents", atLeast: viewer, gives: ["event"] },
  },
});
// Workers already running during a rolling plugin update can keep their original binding.
export const MemoryV2 = MemoryV1.evolve((e) =>
  e.args(
    "event",
    obj({
      kind: oneOf("recall", "capture", "compact", "tool"),
      ...fields,
      visible: opt(str({ max: 16000 })),
    }),
  ),
);
// The worker separates durable note text from transient clock and command feedback.
export const Memory = MemoryV2.evolve((e) =>
  e.args(
    "event",
    obj({
      kind: oneOf("recall", "capture", "compact", "tool"),
      ...fields,
      visible: opt(str()),
      recent: opt(arr(obj({ source: str(), user: str() }))),
      structured: opt(bool()),
      skipGate: opt(bool()),
    }),
  ),
);
