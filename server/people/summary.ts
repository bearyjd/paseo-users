import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { PeopleSummary } from "../../shared/people.js";
import { parseConfig } from "./config.js";
import { unitName } from "./isolation/shared.js";
import { readSharedServiceDiagnostics, type QuerySystemctl } from "./service-diagnostics.js";
import { defaultConfigPath, type HostEnv } from "./store.js";

const MAX_CONFIG_BYTES = 1024 * 1024;

export async function readPeopleSummary(env: HostEnv, query?: QuerySystemctl): Promise<PeopleSummary> {
  try {
    const path = resolve(defaultConfigPath(env));
    if (path.split("/").includes(".paseo") || (await realpath(path)) !== path) {
      return { state: "unavailable" };
    }
    // Refuse symlinks on open and avoid blocking on a FIFO in place of the config.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    try {
      if (!(await file.stat()).isFile()) return { state: "unavailable" };
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
    } finally {
      await file.close();
    }
    if (offset > MAX_CONFIG_BYTES) return { state: "unavailable" };

    const config = parseConfig(JSON.parse(bytes.toString("utf8", 0, offset)));
    const sharedPeople = config.people.filter((person) => person.isolation === "same-user");
    const diagnostics = query && env.home && config.userHome === resolve(env.home)
      ? await readSharedServiceDiagnostics(config.userHome, sharedPeople.map((person) => person.name), query)
      : undefined;
    return {
      state: "ready",
      people: config.people.map((person) => ({
        name: person.name,
        mode: person.install === "separate" ? "separate" : person.isolation === "same-user" ? "shared" : "unix-account",
        port: person.port,
        ...(diagnostics?.get(unitName(person.name)) ?? { serviceStatus: "unknown" }),
      })),
    };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "unconfigured" : "unavailable" };
  }
}
