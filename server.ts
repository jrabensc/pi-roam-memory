import { join } from "node:path";
import {
  contribute,
  defineFacet,
  forbidden,
  untilAborted,
  Workspace,
  PI_WORKSPACE,
} from "@earendil-works/pi-roam/v1";
import {
  callerKey,
  OwnerAccess,
  RolePersons,
  SessionAccess,
  People,
  ServerRuntime,
  thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { memory, Memory } from "./contract.ts";
import { piProviders } from "./providers.ts";
import { Service } from "./src/service.ts";

export default defineFacet((host) => {
  let service: Service | undefined;
  contribute(host, memory.id("runtime"), (self) => {
    const runtime = self.registry(ServerRuntime);
    self.onLive(async (ctx) => {
      const active = new Service(
        join(runtime.value.dataDir, "personal-memory"),
        piProviders(runtime.value.host),
      );
      service = active;
      try {
        await untilAborted(ctx);
      } finally {
        if (service === active) service = undefined;
        await active.close();
      }
    });
  });
  thingServer(host, Memory, {
    accepts: {
      1: { methods: { event: { args: (old) => old } } },
      2: { methods: { event: { args: (old) => old } } },
    },
    implement: ({ caller }) => ({
      control: async ({ action, value }, ctx) => {
        if (caller.kind !== "person") throw forbidden("Owner only");
        const access = await ctx.get(OwnerAccess, { callerKey: callerKey({ ...caller, name: "" }) });
        if (!access.owner.value) throw forbidden("Owner only");
        if (!service) throw new Error("Memory is starting. Try again.");
        return service.control(caller.person, action, value);
      },
      event: async (data, ctx) => {
        if (caller.kind !== "agent" || !service?.online) return "";
        const { session } = caller;
        const server = ctx;
        // The trusted worker reports the input author. Check independently that only
        // the installation owner can enter this session, including inherited grants.
        const [people, place, roles] = await Promise.all([
          server.get(People, {}),
          server.get(Workspace, { workspace: session }),
          server.get(RolePersons, { workspace: PI_WORKSPACE }),
        ]);
        const owner = await people.owner({}, server);
        if (owner.person !== data.person) return "";
        const access = await Promise.all(
          roles.persons.value.map(async (person) => {
            const key = callerKey({ kind: "person", person, name: "" });
            return { person, ref: await server.get(SessionAccess, { session, callerKey: key }) };
          }),
        );
        const privateSession = () =>
          roles.persons.value.every((person) => access.some((a) => a.person === person)) &&
          access.every((a) => (a.ref.answer.value !== null) === (a.person === owner.person)) &&
          access.some((a) => a.person === owner.person);
        if (!privateSession()) return "";
        const parent = place.info.value.parent;
        if (parent === null) return "";
        const project = parent === PI_WORKSPACE ? "" : String(parent);
        if (data.project !== project) return "";
        const authorized = () => privateSession() && place.info.value.parent === parent;
        const result = await service.event(session, { ...data, person: owner.person, project }, authorized);
        return authorized() ? result : "";
      },
    }),
  });
});
