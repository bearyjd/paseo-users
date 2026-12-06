import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig, revalidateResolved } from "../../server/people/config.js";
import { planHost, planMigrate, type Plan } from "../../tools/ctl/plan.js";
import { sandbox } from "./cli-helpers.js";
import { cfg } from "./helpers.js";

// Synthetic names only. The daemon rejects a request whose Host header is not on its allowlist ("Invalid Host header"),
// so a person reached through a reverse proxy needs their public hostname listed. Paseo reads PASEO_HOSTNAMES: a
// comma-separated list of exact hostnames or ".example.test" suffix patterns. `true` would switch the protection off.

const unitOf = (p: Plan, name: string) => p.steps.find((s) => s.id === `${name}.unit`)?.file?.content ?? "";
const SEP = { isolation: "unix-account", install: "separate", providers: ["claude"] };
const withSeparate = (extra: Record<string, unknown>) =>
  cfg({ paseoVersion: "0.17.4", people: [{ name: "cy", unixAccount: "svc-cy", ...SEP, ...extra }] });

describe("hostnames in the config", () => {
  it("defaults to none: resolved people have an empty list and units have no PASEO_HOSTNAMES", () => {
    const ctx = parseConfig(cfg({ people: [{ name: "ann" }] }));
    expect(ctx.people[0]?.hostnames).toEqual([]);
    expect(unitOf(planHost(ctx), "ann")).not.toContain("PASEO_HOSTNAMES");
  });

  it("accepts exact hostnames and a leading-dot suffix pattern, and keeps the order given", () => {
    const ctx = parseConfig(cfg({ people: [{ name: "ann", hostnames: ["ann.example.test", ".proxy.example.test"] }] }));
    expect(ctx.people[0]?.hostnames).toEqual(["ann.example.test", ".proxy.example.test"]);
  });

  it.each([
    ["true", "true switches the Host check off for everyone"],
    ["*", "a wildcard"],
    ["*.example.test", "a wildcard"],
    ["", "an empty entry"],
    [" ann.example.test", "leading space"],
    ["ann.example.test ", "trailing space"],
    ["ann example.test", "inner space"],
    ["a,b.example.test", "a comma would split into two entries"],
    ["ann.example.test:6768", "a port is not part of the hostname"],
    ["https://ann.example.test", "a URL"],
    ["ann.example.test/", "a path"],
    ["Ann.Example.test", "upper case: the header is compared as stored, so store it lower case"],
    ["%h", "a systemd specifier"],
    ["ann.example.test%", "a percent sign"],
    ['ann"x', "a quote"],
    ["ann.example.test\n", "a line break would start a new unit line"],
    [".", "only a dot"],
    ["..example.test", "two leading dots"],
    ["ann..example.test", "an empty label"],
    ["-ann.example.test", "a label starting with a hyphen"],
    ["ann.example.test-", "a label ending with a hyphen"],
  ])("rejects %j (%s)", (value) => {
    expect(() => parseConfig(cfg({ people: [{ name: "ann", hostnames: [value] }] }))).toThrow(ConfigError);
  });

  it("rejects a non-array, a duplicate entry and more than 16 entries, naming the person", () => {
    expect(() => parseConfig(cfg({ people: [{ name: "ann", hostnames: "ann.example.test" }] }))).toThrow(ConfigError);
    expect(() => parseConfig(cfg({ people: [{ name: "ann", hostnames: ["a.example.test", "a.example.test"] }] }))).toThrow(
      /ann.*duplicate hostname/,
    );
    const many = Array.from({ length: 17 }, (_, i) => `h${i}.example.test`);
    expect(() => parseConfig(cfg({ people: [{ name: "ann", hostnames: many }] }))).toThrow(/ann.*16/);
  });

  it("an empty list is valid and means none", () => {
    expect(parseConfig(cfg({ people: [{ name: "ann", hostnames: [] }] })).people[0]?.hostnames).toEqual([]);
  });

  it("reports every bad entry in one error", () => {
    try {
      parseConfig(cfg({ people: [{ name: "ann", hostnames: ["*", "a b"] }] }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).issues.filter((i) => i.startsWith("ann:")).length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("hostnames in the unit", () => {
  it("every kind of person gets PASEO_HOSTNAMES as one comma-separated line", () => {
    const plan = planHost(
      parseConfig(
        cfg({
          paseoVersion: "0.17.4",
          people: [
            { name: "ann", hostnames: ["ann.example.test", ".proxy.example.test"] },
            { name: "bob", isolation: "unix-account", unixAccount: "svc-bob", hostnames: ["bob.example.test"] },
            { name: "cy", unixAccount: "svc-cy", ...SEP, hostnames: ["cy.example.test"] },
          ],
        }),
      ),
    );
    expect(unitOf(plan, "ann")).toContain("Environment=PASEO_HOSTNAMES=ann.example.test,.proxy.example.test\n");
    expect(unitOf(plan, "bob")).toContain("Environment=PASEO_HOSTNAMES=bob.example.test\n");
    expect(unitOf(plan, "cy")).toContain("Environment=PASEO_HOSTNAMES=cy.example.test\n");
  });

  it("a person's hostnames appear only in their own unit", () => {
    const plan = planHost(parseConfig(cfg({ people: [{ name: "ann", hostnames: ["ann.example.test"] }, { name: "bob" }] })));
    expect(unitOf(plan, "bob")).not.toContain("ann.example.test");
    expect(unitOf(plan, "bob")).not.toContain("PASEO_HOSTNAMES");
  });

  it("never emits the literal value true, and never uses the PASEO_ALLOWED_HOSTS alias", () => {
    const unit = unitOf(planHost(parseConfig(cfg({ people: [{ name: "ann", hostnames: ["ann.example.test"] }] }))), "ann");
    expect(unit).not.toMatch(/PASEO_HOSTNAMES=true/i);
    expect(unit).not.toContain("PASEO_ALLOWED_HOSTS");
  });

  it("the plan names no hostname outside units and the descriptions that mention them", () => {
    const plan = planHost(parseConfig(cfg({ people: [{ name: "ann", hostnames: ["ann.example.test"] }] })));
    for (const s of plan.steps) {
      if (s.id === "ann.unit") continue;
      expect(JSON.stringify(s.command ?? [])).not.toContain("ann.example.test");
    }
  });

  it("a separate person's unit still names nothing of the operator's, with hostnames set", () => {
    const ctx = parseConfig(withSeparate({ hostnames: ["cy.example.test"] }));
    const unit = unitOf(planHost(ctx), "cy");
    expect(unit).toContain("PASEO_HOSTNAMES=cy.example.test");
    expect(unit).not.toContain(ctx.userHome);
    expect(unit).not.toContain(ctx.paseoBinary);
  });
});

describe("hostnames survive re-validation and migration", () => {
  it("revalidateResolved checks them: a hand-built config with a bad entry is refused", () => {
    const ctx = parseConfig(withSeparate({ hostnames: ["cy.example.test"] }));
    const bad = { ...ctx, people: ctx.people.map((p) => ({ ...p, hostnames: ["*"] })) };
    expect(() => revalidateResolved(bad)).toThrow(ConfigError);
    expect(() => revalidateResolved(ctx)).not.toThrow();
  });

  it("migrate puts the hostnames into the new account's unit", () => {
    const ctx = parseConfig(withSeparate({ port: 7300, hostnames: ["cy.example.test"] }));
    expect(unitOf(planMigrate(ctx, "cy"), "cy")).toContain("Environment=PASEO_HOSTNAMES=cy.example.test\n");
  });
});

describe("add --hostnames", () => {
  it("stores them for a shared and for a separate person", async () => {
    const s = await sandbox();
    await s.run(["init", "--listen", "127.0.0.1"]);
    expect((await s.run(["add", "ann", "--shared", "--hostnames", "ann.example.test,.proxy.example.test"])).code).toBe(0);
    expect(
      (await s.run(["add", "cy", "--separate", "--unix-account", "svc-cy", "--providers", "claude", "--paseo-version", "0.17.4", "--hostnames", "cy.example.test"])).code,
    ).toBe(0);
    const people = JSON.parse(await readFile(s.configFile, "utf8")).people;
    expect(people[0].hostnames).toEqual(["ann.example.test", ".proxy.example.test"]);
    expect(people[1].hostnames).toEqual(["cy.example.test"]);
  });

  it("refuses an invalid list or an empty entry with exit 2 and writes nothing", async () => {
    const s = await sandbox();
    await s.run(["init", "--listen", "127.0.0.1"]);
    const before = await readFile(s.configFile, "utf8");
    for (const bad of ["*", "a.example.test,,b.example.test", "true", "a.example.test:6768"]) {
      const r = await s.run(["add", "ann", "--shared", "--hostnames", bad]);
      expect(r.code).toBe(2);
    }
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });
});

describe("hostnames <name>", () => {
  const start = async () => {
    const s = await sandbox();
    await s.run(["init", "--listen", "127.0.0.1"]);
    await s.run(["add", "ann", "--shared"]);
    return s;
  };
  const stored = async (s: Awaited<ReturnType<typeof start>>) => JSON.parse(await readFile(s.configFile, "utf8")).people[0];

  it("prints the current list, or says there is none, and changes nothing", async () => {
    const s = await start();
    const before = await readFile(s.configFile, "utf8");
    expect((await s.run(["hostnames", "ann"])).out).toMatch(/none/i);
    await s.run(["hostnames", "ann", "--set", "ann.example.test"]);
    const r = await s.run(["hostnames", "ann"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("ann.example.test");
    expect(before).not.toContain("ann.example.test");
    expect(s.runner.calls).toEqual([]);
  });

  it("--set replaces the whole list, is validated first, and never touches the host", async () => {
    const s = await start();
    expect((await s.run(["hostnames", "ann", "--set", "a.example.test,b.example.test"])).code).toBe(0);
    expect((await stored(s)).hostnames).toEqual(["a.example.test", "b.example.test"]);
    expect((await s.run(["hostnames", "ann", "--set", "c.example.test"])).code).toBe(0);
    expect((await stored(s)).hostnames).toEqual(["c.example.test"]);
    expect(s.runner.calls).toEqual([]);
  });

  it("--clear removes the setting from the config", async () => {
    const s = await start();
    await s.run(["hostnames", "ann", "--set", "a.example.test"]);
    expect((await s.run(["hostnames", "ann", "--clear"])).code).toBe(0);
    expect((await stored(s)).hostnames).toBeUndefined();
  });

  it("refuses bad input with exit 2 and leaves the config byte for byte as it was", async () => {
    const s = await start();
    await s.run(["hostnames", "ann", "--set", "a.example.test"]);
    const before = await readFile(s.configFile, "utf8");
    for (const args of [
      ["hostnames", "ann", "--set", "*"],
      ["hostnames", "ann", "--set", "a.example.test,"],
      ["hostnames", "ann", "--set", ""],
      ["hostnames", "ann", "--set", "a.example.test", "--clear"],
      ["hostnames", "nobody", "--set", "a.example.test"],
      ["hostnames", "nobody"],
      ["hostnames"],
      ["hostnames", "ann", "extra", "--set", "a.example.test"],
      ["hostnames", "ann", "--set", "a.example.test", "--set", "b.example.test"],
    ]) {
      const r = await s.run(args);
      expect(r.code, args.join(" ")).toBe(2);
    }
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it("tells you what still has to happen: render, apply or install the unit, and RESTART, because enable --now keeps a running daemon", async () => {
    const s = await start();
    const r = await s.run(["hostnames", "ann", "--set", "a.example.test"]);
    expect(r.out).toContain("The host was not changed");
    expect(r.out).toContain("paseo-users render");
    expect(r.out).toContain("systemctl --user restart paseo-ann.service");
    expect(r.out).toMatch(/signed out|sign in again|reconnect/i);
  });

  it("for a separate person it does not offer apply (a second apply stops at useradd) and names the account's manager", async () => {
    const s = await sandbox();
    await s.run(["init", "--listen", "127.0.0.1"]);
    await s.run(["add", "cy", "--separate", "--unix-account", "svc-cy", "--providers", "claude", "--paseo-version", "0.17.4"]);
    const r = await s.run(["hostnames", "cy", "--set", "cy.example.test"]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("paseo-users apply cy");
    expect(r.out).toContain("systemctl --machine=svc-cy@.host --user restart paseo-cy.service");
  });

  it("shows up in help", async () => {
    const s = await start();
    expect((await s.run(["help"])).out).toContain("hostnames");
  });
});
