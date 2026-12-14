import { resolve } from "node:path";
import type { PeopleSummary } from "../../shared/people.js";
import { parseConfig } from "./config.js";
import { unitName } from "./isolation/shared.js";
import { readSharedServiceDiagnostics, type QuerySystemctl } from "./service-diagnostics.js";
import { readSafeConfig } from "./safe-config.js";
import type { HostEnv } from "./store.js";

export async function readPeopleSummary(env: HostEnv, query?: QuerySystemctl): Promise<PeopleSummary> {
  try {
    const read = await readSafeConfig(env);
    if (read.state !== "ready") return read;
    const config = parseConfig(read.snapshot.raw);
    const sharedPeople = config.people.filter((person) => person.isolation === "same-user");
    const diagnostics = query && env.home && config.userHome === resolve(env.home)
      ? await readSharedServiceDiagnostics(config, sharedPeople, query)
      : undefined;
    return {
      state: "ready",
      people: config.people.map((person) => ({
        name: person.name,
        mode: person.install === "separate" ? "separate" : person.isolation === "same-user" ? "shared" : person.isolation === "same-user-sandbox" ? "sandboxed" : "unix-account",
        port: person.port,
        ...(diagnostics?.get(unitName(person.name)) ?? { serviceStatus: "unknown" }),
      })),
    };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "unconfigured" : "unavailable" };
  }
}
