import { readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseConfig, type RawConfig } from "../../server/people/config.js";
import { readPersonNotice } from "../../server/people/notice-preview.js";
import { defaultConfigPath, writeRawConfig } from "../../server/people/store.js";
import { personNoticeRpc } from "../../shared/people.js";
import { writeNotices } from "../../tools/ctl/notice.js";
import { planHost } from "../../tools/ctl/plan.js";
import { BASE, tmp } from "./helpers.js";

const acknowledge = ["shared-provider-history"];
const config: RawConfig = {
  ...BASE,
  paseoVersion: "1.2.3",
  operatorKey: "ab".repeat(32),
  people: [
    { name: "ann", acknowledge, workspaceRoot: "/home/tester/work/ann", hostnames: ["ann.example.test"] },
    { name: "bob", isolation: "unix-account", unixAccount: "acct-bob", install: "separate", providers: ["claude", "codex"] },
    { name: "cy", isolation: "unix-account", unixAccount: "acct-cy" },
  ],
};

const withHome = async (body: (env: { home: string }, configPath: string) => Promise<void>) => {
  const home = await tmp();
  try {
    await body({ home }, defaultConfigPath({ home }));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
};

it("returns exactly the notice render writes, with no path or configuration value and enforcement none", () =>
  withHome(async (env, configPath) => {
    await writeRawConfig(configPath, config, true);
    const before = await readFile(configPath);
    const out = await tmp();
    try {
      await writeNotices(planHost(parseConfig(config)), out);
      for (const name of ["ann", "bob", "cy"]) {
        const result = await readPersonNotice(env, { person: name });
        expect(result).toEqual({ state: "ready", person: name, notice: await readFile(join(out, `notice-${name}.md`), "utf8"), enforcement: "none" });
        expect(personNoticeRpc.output.parse(result)).toEqual(result);
        expect(JSON.stringify(result)).not.toMatch(/\/home|\/opt|acct-|127\.0\.0|example\.test|\b71\d\d\b|abababab|1\.2\.3|PASEO_/);
        expect(JSON.stringify(result)).not.toContain(env.home);
      }
    } finally {
      await rm(out, { recursive: true, force: true });
    }
    expect(await readFile(configPath)).toEqual(before);
    expect(await readdir(join(configPath, ".."))).toEqual(["config.json"]);
  }));

it("fails closed on an unknown person and on a missing, invalid or symlinked configuration", () =>
  withHome(async (env, configPath) => {
    expect(await readPersonNotice(env, { person: "ann" })).toEqual({ state: "unconfigured" });
    await writeRawConfig(configPath, config, true);
    expect(await readPersonNotice(env, { person: "dee" })).toEqual({ state: "unknown-person" });
    // Parses as JSON and names the person, but breaks a rule: no notice, and no issue text.
    await writeFile(configPath, JSON.stringify({ ...config, people: [{ name: "ann" }, { name: "bob" }] }));
    expect(await readPersonNotice(env, { person: "ann" })).toEqual({ state: "unavailable" });
    await writeFile(configPath, "not JSON");
    expect(await readPersonNotice(env, { person: "ann" })).toEqual({ state: "unavailable" });
    const target = join(env.home, "elsewhere.json");
    await writeFile(target, JSON.stringify(config));
    await rm(configPath);
    await symlink(target, configPath);
    expect(await readPersonNotice(env, { person: "ann" })).toEqual({ state: "unavailable" });
  }));

it("accepts a person name only", () => {
  expect(personNoticeRpc.input.safeParse({ person: "ann" }).success).toBe(true);
  for (const input of [{}, { person: "" }, { person: "../ann" }, { person: "/etc/x" }, { person: "Ann" }, { person: "ann", path: "/x" }]) {
    expect(personNoticeRpc.input.safeParse(input).success, JSON.stringify(input)).toBe(false);
  }
});
