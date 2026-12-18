import { link, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { sameUser } from "../../server/people/isolation/same-user.js";
import { sharedUnitDir } from "../../server/people/isolation/shared.js";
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

it("reads a configuration whose home folder is reached through a symlinked parent, such as /home -> /var/home", async () => {
  const real = await tmp();
  const parent = await tmp();
  const home = join(parent, "home-link");
  try {
    await symlink(real, home);
    await writeRawConfig(defaultConfigPath({ home: real }), { ...BASE, people: [{ name: "ann" }] }, true);
    expect(await readPeopleSummary({ home })).toMatchObject({ state: "ready", people: [{ name: "ann" }] });
  } finally {
    await rm(parent, { recursive: true, force: true });
    await rm(real, { recursive: true, force: true });
  }
});

it("checks only shared services and returns status and drift labels without unit paths or values", async () => {
  const home = await tmp();
  const env = { home };
  const acknowledge = ["shared-provider-history"];
  await writeRawConfig(defaultConfigPath(env), {
    ...BASE,
    userHome: home,
    people: [{ name: "ann", acknowledge }, { name: "bob", acknowledge },
      { name: "cy", isolation: "unix-account", unixAccount: "cy" }],
  }, true);
  const query = vi.fn(async () => [
    "Id=paseo-ann.service\nLoadState=loaded\nActiveState=active\nNeedDaemonReload=yes\n" +
      "DropInPaths=/private/drop-in.conf\nFragmentPath=/private/custom.service\nEnvironment=do-not-return-this-value",
    "Id=paseo-bob.service\nLoadState=not-found\nActiveState=inactive",
    "Id=paseo-cy.service\nLoadState=loaded\nActiveState=active",
  ].join("\n\n"));

  expect(await readPeopleSummary(env, query)).toEqual({ state: "ready", people: [
    { name: "ann", mode: "shared", port: 7100, serviceStatus: "active", serviceWarnings: ["reload-needed", "drop-ins", "unexpected-unit"] },
    { name: "bob", mode: "shared", port: 7101, serviceStatus: "not-found" },
    { name: "cy", mode: "unix-account", port: 7102, serviceStatus: "unknown" },
  ] });
  expect(query).toHaveBeenCalledExactlyOnceWith([
    "--user", "--no-pager", "show", "--all", "--property=Id,LoadState,ActiveState,NeedDaemonReload,DropInPaths,FragmentPath",
    "--", "paseo-ann.service", "paseo-bob.service",
  ]);
});

it("keeps the configuration readable when systemd is unavailable and skips a config for another home", async () => {
  const home = await tmp();
  const env = { home };
  const path = defaultConfigPath(env);
  const config = { ...BASE, userHome: home, people: [{ name: "ann" }] };
  await writeRawConfig(path, config, true);
  const query = vi.fn(async () => { throw new Error("private systemd error"); });
  const expected = { state: "ready", people: [{ name: "ann", mode: "shared", port: 7100, serviceStatus: "unknown" }] };
  expect(await readPeopleSummary(env, query)).toEqual(expected);
  expect(query).toHaveBeenCalledTimes(1);

  await writeRawConfig(path, { ...config, userHome: BASE.userHome }, true);
  expect(await readPeopleSummary(env, query)).toEqual(expected);
  expect(query).toHaveBeenCalledTimes(1);
});

async function installedSharedUnit() {
  const home = await tmp();
  const env = { home };
  const raw = { ...BASE, userHome: home, people: [{ name: "ann" }] };
  const config = parseConfig(raw);
  const person = config.people[0]!;
  const installed = sameUser.plan(person, config).find((step) => step.id === "ann.unit")?.file;
  if (!installed?.content) throw new Error("missing generated unit");
  const dir = sharedUnitDir(home);
  const configPath = defaultConfigPath(env);
  await writeRawConfig(configPath, raw, true);
  await mkdir(dir, { recursive: true });
  await writeFile(installed.path, installed.content, { mode: 0o644 });
  const query = async () => `Id=paseo-ann.service\nLoadState=loaded\nActiveState=active\nFragmentPath=${installed.path}\n`;
  return { env, raw, configPath, dir, installed, query };
}

it("flags an installed unit after a CLI configuration change even when systemd reports no pending reload", async () => {
  const { env, raw, configPath, query } = await installedSharedUnit();
  expect(await readPeopleSummary(env, query)).toEqual({ state: "ready", people: [
    { name: "ann", mode: "shared", port: 7100, serviceStatus: "active" },
  ] });

  await writeRawConfig(configPath, { ...raw, people: [{ name: "ann", port: 7101 }] }, true);
  expect(await readPeopleSummary(env, query)).toEqual({ state: "ready", people: [
    { name: "ann", mode: "shared", port: 7101, serviceStatus: "active", serviceWarnings: ["unit-drift"] },
  ] });
});

it.each(["symlink", "hardlink", "linked parent", "oversized"])("refuses to compare an installed %s unit", async (kind) => {
  const { env, dir, installed, query } = await installedSharedUnit();
  const moved = join(env.home, "outside-unit.service");
  if (kind === "linked parent") {
    await rename(dir, moved);
    await symlink(moved, dir);
  } else if (kind === "oversized") {
    await writeFile(installed.path, " ".repeat(32 * 1024 + 1));
  } else {
    await rename(installed.path, moved);
    await (kind === "symlink" ? symlink : link)(moved, installed.path);
  }

  expect(await readPeopleSummary(env, query)).toEqual({ state: "ready", people: [
    { name: "ann", mode: "shared", port: 7100, serviceStatus: "active", serviceWarnings: ["unit-unverified"] },
  ] });
});
