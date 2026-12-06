import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { defaultConfigPath, writeRawConfig } from "../../server/people/store.js";
import { readPeopleSummary } from "../../server/people/summary.js";
import { BASE, tmp } from "./helpers.js";

it("summarizes the default CLI configuration without exposing filesystem paths", async () => {
  const home = await tmp();
  const env = { home, xdgConfigHome: join(home, "config") };
  try {
    await writeRawConfig(defaultConfigPath(env), {
      ...BASE,
      people: [
        { name: "ann", acknowledge: ["shared-provider-history"] },
        { name: "bob", isolation: "unix-account", unixAccount: "bob" },
      ],
    }, true);
    expect(await readPeopleSummary(env)).toEqual({
      state: "ready",
      people: [
        { name: "ann", mode: "shared", port: 7100, serviceStatus: "unknown" },
        { name: "bob", mode: "unix-account", port: 7101, serviceStatus: "unknown" },
      ],
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("reports missing, invalid, oversized and symlinked configurations without returning their contents", async () => {
  const home = await tmp();
  const env = { home };
  const configPath = defaultConfigPath(env);
  const config = { ...BASE, people: [{ name: "ann" }] };
  try {
    expect(await readPeopleSummary(env)).toEqual({ state: "unconfigured" });
    await writeRawConfig(configPath, config, true);
    await writeFile(configPath, "not JSON");
    expect(await readPeopleSummary(env)).toEqual({ state: "unavailable" });
    await writeFile(configPath, " ".repeat(1024 * 1024) + JSON.stringify(config));
    expect(await readPeopleSummary(env)).toEqual({ state: "unavailable" });
    const target = join(home, "another-config.json");
    await writeFile(target, JSON.stringify(config));
    await rm(configPath);
    await symlink(target, configPath);
    expect(await readPeopleSummary(env)).toEqual({ state: "unavailable" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
