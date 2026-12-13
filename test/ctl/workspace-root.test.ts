import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "../../server/people/config.js";
import { renderNotice } from "../../tools/ctl/notice.js";
import { planHost, planRevoke } from "../../tools/ctl/plan.js";
import { sandbox } from "./cli-helpers.js";
import { cfg, FakeRunner } from "./helpers.js";

const two = (a: Record<string, unknown>, b: Record<string, unknown> = {}) =>
  cfg({ people: [{ name: "ann", ...a }, { name: "bob", ...b }] });
const issues = (raw: unknown) => {
  try {
    parseConfig(raw);
    return [];
  } catch (e) {
    if (e instanceof ConfigError) return e.issues;
    throw e;
  }
};

describe("workspaceRoot in the config", () => {
  it("is optional, and a config without it plans exactly as before", () => {
    const plan = planHost(parseConfig(cfg()));
    expect(plan.steps.some((s) => s.id.endsWith(".workspace-root"))).toBe(false);
    expect(JSON.stringify(plan)).not.toMatch(/WorkingDirectory|workspaceRoot/);
  });

  it("adds a 0700 directory step before the unit, and WorkingDirectory in that person's unit only", () => {
    const plan = planHost(parseConfig(two({ workspaceRoot: "/srv/work/ann" }, { workspaceRoot: "/srv/work/bob" })));
    const ids = plan.steps.map((s) => s.id);
    expect(ids.indexOf("ann.workspace-root")).toBeGreaterThan(-1);
    expect(ids.indexOf("ann.workspace-root")).toBeLessThan(ids.indexOf("ann.unit"));
    expect(plan.steps.find((s) => s.id === "ann.workspace-root")).toMatchObject({ kind: "dir", dir: { path: "/srv/work/ann", mode: "0700" } });
    const unit = (n: string) => plan.steps.find((s) => s.id === `${n}.unit`)?.file?.content ?? "";
    expect(unit("ann")).toContain("WorkingDirectory=/srv/work/ann\n");
    expect(unit("bob")).toContain("WorkingDirectory=/srv/work/bob\n");
    expect(unit("ann")).not.toContain("/srv/work/bob");
  });

  it("only gives a working directory to people who have a root", () => {
    const plan = planHost(parseConfig(two({ workspaceRoot: "/srv/work/ann" })));
    expect(plan.steps.find((s) => s.id === "bob.unit")?.file?.content).not.toContain("WorkingDirectory");
    expect(plan.steps.some((s) => s.id === "bob.workspace-root")).toBe(false);
  });

  it("adds a check that the folder exists and a manual note that this is not access control", () => {
    const plan = planHost(parseConfig(two({ workspaceRoot: "/srv/work/ann" })));
    expect(plan.verify.find((s) => s.id === "ann.verify-workspace-root")).toMatchObject({ kind: "command", command: ["test", "-d", "/srv/work/ann"] });
    const note = plan.verify.find((s) => s.id === "ann.verify-workspace-scope");
    expect(note?.kind).toBe("manual");
    expect(note?.description).toMatch(/not access control/);
    expect(plan.verify.some((s) => s.id === "bob.verify-workspace-root")).toBe(false);
  });

  it("the revoke note names the folder, and nothing deletes it", () => {
    const plan = planRevoke(parseConfig(two({ workspaceRoot: "/srv/work/ann" })), "ann");
    expect(plan.steps.filter((s) => s.kind === "manual").map((s) => s.description).join("\n")).toContain("project files in /srv/work/ann");
    expect(JSON.stringify(plan)).not.toMatch(/"(rm|rmdir)"/);
  });

  it("refuses a symbolic link at the folder or any directory above it, before touching the folder", () => {
    const plan = planHost(parseConfig(two({ workspaceRoot: "/srv/work/ann" })));
    const guards = plan.steps.filter((s) => s.id.startsWith("ann.guard-workspace-root"));
    expect(guards.map((s) => s.command)).toEqual(["/srv", "/srv/work", "/srv/work/ann"].map((d) => ["test", "!", "-L", d]));
    const ids = plan.steps.map((s) => s.id);
    for (const g of guards) expect(ids.indexOf(g.id)).toBeLessThan(ids.indexOf("ann.workspace-root"));
    expect(plan.steps.some((s) => s.id.startsWith("bob.guard-workspace-root"))).toBe(false);
  });

  it("says that an existing folder has its mode changed", () => {
    const plan = planHost(parseConfig(two({ workspaceRoot: "/srv/work/ann" })));
    expect(plan.steps.find((s) => s.id === "ann.workspace-root")?.description).toMatch(/already exists.*0700/);
  });

  it.each([
    ["not absolute", "work/ann"],
    ["not normalized", "/srv/work/../ann"],
    ["trailing slash", "/srv/work/ann/"],
    ["the root", "/"],
    ["a space", "/srv/work/a nn"],
    ["a quote", "/srv/work/a'nn"],
  ])("refuses a path that is %s", (_why, path) => {
    expect(issues(two({ workspaceRoot: path })).length).toBeGreaterThan(0);
  });

  it("refuses your home, a parent of it, and anything inside a hidden directory of it", () => {
    expect(issues(two({ workspaceRoot: "/home/tester" })).join("\n")).toMatch(/is, or contains, your home/);
    expect(issues(two({ workspaceRoot: "/home" })).join("\n")).toMatch(/is, or contains, your home/);
    expect(issues(two({ workspaceRoot: "/home/tester/.ssh/ann" })).join("\n")).toMatch(/hidden directory/);
    expect(issues(two({ workspaceRoot: "/home/tester/.config/ann" })).join("\n")).toMatch(/hidden directory/);
    expect(issues(two({ workspaceRoot: "/home/tester/work/ann" }))).toEqual([]);
  });

  it("refuses the default ~/.paseo, the people's home base and any PASEO_HOME", () => {
    expect(issues(two({ workspaceRoot: "/home/tester/.paseo" })).length).toBeGreaterThan(0);
    expect(issues(two({ workspaceRoot: "/home/tester/.paseo-people" })).join("\n")).toMatch(/homeBase/);
    expect(issues(two({ workspaceRoot: "/home/tester/.paseo-people/bob" })).join("\n")).toMatch(/PASEO_HOME|homeBase/);
    expect(issues(two({ workspaceRoot: "/home/tester/work/x" }, {})).length).toBe(0);
  });

  it("refuses the paseo binary's directory", () => {
    expect(issues(two({ workspaceRoot: "/opt/paseo" })).join("\n")).toMatch(/paseoBinary/);
  });

  it.each(["/tmp/ann", "/var/tmp/ann", "/etc/ann", "/usr/local/ann", "/proc/ann", "/dev/shm/ann", "/sys/ann", "/boot/ann", "/root/ann", "/run/user/1000/ann", "/run/lock/ann", "/bin/ann", "/sbin/ann", "/lib/ann", "/lib64/ann", "/var", "/run"])(
    "refuses a temporary or system directory: %s",
    (path) => {
      expect(issues(two({ workspaceRoot: path })).join("\n")).toMatch(/temporary or system directory; choose another folder.*edit workspaceRoot in the config file/);
    },
  );

  it("still allows mounted drives, other data directories and folders inside your home", () => {
    for (const path of ["/run/media/disk/ann", "/srv/work/ann", "/var/home/shared/ann", "/tmpdata/ann", "/home/tester/work/ann"]) {
      expect(issues(two({ workspaceRoot: path })), path).toEqual([]);
    }
  });

  it("allows your own home even when it sits under a system directory", () => {
    const raw = cfg({ userHome: "/usr/people/op", people: [{ name: "ann", workspaceRoot: "/usr/people/op/work/ann" }] });
    expect(issues(raw)).toEqual([]);
  });

  it("allows a folder inside a PATH entry, which puts nothing on the PATH", () => {
    const raw = cfg({ environmentPath: "%h:/srv/tools:/usr/bin", people: [{ name: "ann", workspaceRoot: "/srv/tools/ann" }] });
    expect(issues(raw)).toEqual([]);
    expect(issues(cfg({ environmentPath: "%h:/usr/bin", people: [{ name: "ann", workspaceRoot: "/home/tester/work/ann" }] }))).toEqual([]);
  });

  it.each([
    ["is a PATH entry", "/home/tester/bin"],
    ["is a PATH entry written with a dot segment", "/srv/sloppy/bin"],
    ["is a %h PATH entry", "/home/tester/tools"],
    ["contains a PATH entry", "/srv/opt"],
  ])("refuses a folder that %s", (_why, path) => {
    const raw = cfg({ environmentPath: "/home/tester/bin:%h/tools:/srv/opt/bin:/srv/sloppy/./bin:/usr/bin", people: [{ name: "ann", workspaceRoot: path }] });
    expect(issues(raw).join("\n")).toMatch(/environmentPath entry.*choose another folder.*edit workspaceRoot in the config file/);
  });

  it("checks that your home is not reached through a link either, since the home rules compare text", () => {
    const plan = planHost(parseConfig(two({ workspaceRoot: "/srv/work/ann" })));
    const guards = plan.steps.filter((s) => s.id.startsWith("ann.guard-workspace-home"));
    expect(guards.map((s) => s.command)).toEqual(["/home", "/home/tester"].map((d) => ["test", "!", "-L", d]));
    const ids = plan.steps.map((s) => s.id);
    for (const g of guards) expect(ids.indexOf(g.id)).toBeLessThan(ids.indexOf("ann.workspace-root"));
    // Components the folder's own guards already cover are not checked twice.
    const inside = planHost(parseConfig(two({ workspaceRoot: "/home/tester/work/ann" })));
    expect(inside.steps.some((s) => s.id.startsWith("ann.guard-workspace-home"))).toBe(false);
  });

  it("refuses two people whose folders are equal or nested, in either order", () => {
    for (const [a, b] of [["/srv/w/x", "/srv/w/x"], ["/srv/w", "/srv/w/bob"], ["/srv/w/ann", "/srv/w"]] as const) {
      expect(issues(two({ workspaceRoot: a }, { workspaceRoot: b })).join("\n")).toMatch(/overlap/);
    }
    expect(issues(two({ workspaceRoot: "/srv/w/ann" }, { workspaceRoot: "/srv/w/annex" }))).toEqual([]);
  });

  it("refuses it for a person who is not same-user, instead of ignoring it", () => {
    const raw = cfg({ people: [{ name: "ann", workspaceRoot: "/srv/w/ann", isolation: "unix-account", unixAccount: "ann" }] });
    expect(issues(raw).join("\n")).toMatch(/workspaceRoot is only valid with isolation "same-user"/);
  });

  it("refuses an unknown key next to it (the schema stays strict)", () => {
    expect(issues(two({ workspaceRoot: "/srv/w/ann", workspaceRoots: ["/x"] })).length).toBeGreaterThan(0);
  });
});

describe("notice", () => {
  it("mentions the folder without naming a path, and says it is not a lock", () => {
    const page = renderNotice({ name: "ann", isolation: "same-user", workspaceRoot: "/srv/work/ann" });
    expect(page).toMatch(/folder of their own/);
    expect(page).toMatch(/not a lock/);
    expect(page).toMatch(/does not put your projects there by itself/);
    expect(page).not.toContain("/srv/work/ann");
  });

  it("is unchanged for a person without one", () => {
    expect(renderNotice({ name: "ann", isolation: "same-user" })).not.toMatch(/project files have a folder/);
  });
});

describe("paseo-users add --workspace-root and workspace", () => {
  async function ready() {
    const s = await sandbox();
    expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
    return s;
  }
  const stored = async (file: string) => JSON.parse(await readFile(file, "utf8")) as { people: Record<string, unknown>[] };

  it("adds a person with a folder and says it is layout, not access control", async () => {
    const s = await ready();
    const r = await s.run(["add", "ann", "--shared", "--workspace-root", "/srv/work/ann"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/not access control/);
    expect((await stored(s.configFile)).people[0]).toMatchObject({ name: "ann", workspaceRoot: "/srv/work/ann" });
  });

  it("refuses --workspace-root with --separate, and a bad path, leaving the config as it was", async () => {
    const s = await ready();
    expect((await s.run(["add", "ann", "--separate", "--unix-account", "ann", "--providers", "claude", "--paseo-version", "0.17.4", "--workspace-root", "/srv/w/ann"])).code).toBe(2);
    const before = await readFile(s.configFile, "utf8");
    expect((await s.run(["add", "ann", "--shared", "--workspace-root", "relative/path"])).code).toBe(2);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it("sets and clears a folder for an existing person without touching their password files", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared"]);
    const set = await s.run(["workspace", "ann", "--root", "/srv/work/ann"]);
    expect(set.code).toBe(0);
    expect((await stored(s.configFile)).people[0]).toMatchObject({ workspaceRoot: "/srv/work/ann" });
    const cleared = await s.run(["workspace", "ann", "--clear"]);
    expect(cleared.code).toBe(0);
    expect(cleared.out).toMatch(/files stay where they are/);
    expect((await stored(s.configFile)).people[0]).not.toHaveProperty("workspaceRoot");
  });

  it("tells you to restart the daemon, because applying does not", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared"]);
    const set = await s.run(["workspace", "ann", "--root", "/srv/work/ann"]);
    expect(set.out).toContain("systemctl --user restart paseo-ann.service");
    expect(set.out).toMatch(/existing folder.*0700/);
    const cleared = await s.run(["workspace", "ann", "--clear"]);
    expect(cleared.out).toContain("systemctl --user restart paseo-ann.service");
  });

  it("says nothing changed when there is no folder to clear", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared"]);
    const before = await readFile(s.configFile, "utf8");
    const r = await s.run(["workspace", "ann", "--clear"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/has no project folder/);
    expect(r.out).not.toMatch(/Removed/);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it("points someone who is moving to a separate account at migrate, never at apply", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared", "--workspace-root", "/srv/work/ann"]);
    const config = await stored(s.configFile);
    Object.assign(config.people[0]!, { isolation: "unix-account", unixAccount: "acct-ann", install: "separate", providers: ["claude"], port: 7100 });
    await writeFile(s.configFile, JSON.stringify({ ...config, paseoVersion: "0.17.4" }));
    const r = await s.run(["workspace", "ann", "--clear"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("paseo-users migrate ann");
    expect(r.out).not.toMatch(/paseo-users apply|systemctl --user restart/);
    expect(r.out).toMatch(/new account cannot open/);
    expect(r.out).toMatch(/After migrate, copy/);
    expect(r.out).not.toMatch(/files yourself first/);
  });

  it("after a failed link check, says the folder was not touched and to run apply again", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared", "--workspace-root", "/srv/work/ann"]);
    await s.run(["render"]);
    const runner = new FakeRunner((argv) => argv[0] === "test" && argv[3] === "/srv/work");
    const r = await s.run(["apply", "ann", "--yes", "--i-understand-this-changes-the-host"], { runner });
    expect(r.code).not.toBe(0);
    const text = r.out + r.err;
    expect(text).toMatch(/folder was not touched/);
    expect(text).toMatch(/run apply again/);
    expect(text).toMatch(/Set the real path.*only if you created the link/);
    expect(text).not.toMatch(/not resumable/);
  });

  it("gives the same advice when the link is in your home", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared", "--workspace-root", "/srv/work/ann"]);
    await s.run(["render"]);
    const runner = new FakeRunner((argv) => argv[0] === "test" && argv[3] === "/home");
    const r = await s.run(["apply", "ann", "--yes", "--i-understand-this-changes-the-host"], { runner });
    const text = r.out + r.err;
    expect(text).toMatch(/folder was not touched/);
    expect(text).toContain("or userHome in the config");
    expect(text).toContain("paseo-users workspace <name> --root <abs>");
  });

  it("remove names the folder it leaves behind", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared", "--workspace-root", "/srv/work/ann"]);
    const r = await s.run(["remove", "ann"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("/srv/work/ann");
    expect(r.out).toMatch(/separate account cannot open it/);
  });

  it("refuses an overlapping folder with the config unchanged, and unknown people and bad usage", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared", "--workspace-root", "/srv/w/ann"]);
    await s.run(["add", "bob", "--shared", "--acknowledge-shared-history"]);
    const before = await readFile(s.configFile, "utf8");
    const r = await s.run(["workspace", "bob", "--root", "/srv/w/ann/bob"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/overlap/);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
    expect((await s.run(["workspace", "nobody", "--root", "/srv/w/n"])).code).toBe(2);
    expect((await s.run(["workspace", "ann"])).code).toBe(2);
    expect((await s.run(["workspace", "ann", "--root", "/srv/w/a", "--clear"])).code).toBe(2);
  });

  it("render writes the folder step and the working directory into plan.json and the staged unit", async () => {
    const s = await ready();
    await s.run(["add", "ann", "--shared", "--workspace-root", "/srv/work/ann"]);
    const r = await s.run(["render"]);
    expect(r.code).toBe(0);
    const plan = JSON.parse(await readFile(`${s.stateRoot}/render/plan.json`, "utf8")) as { steps: { id: string }[] };
    expect(plan.steps.some((x) => x.id === "ann.workspace-root")).toBe(true);
    const applySh = await readFile(`${s.stateRoot}/render/apply.sh`, "utf8");
    expect(applySh).toContain("install -d -m 0700 /srv/work/ann");
  });
});
