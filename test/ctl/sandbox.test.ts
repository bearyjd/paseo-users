import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "../../server/people/config.js";
import { renderNotice } from "../../tools/ctl/notice.js";
import { planHost, planMigrate, planRevoke } from "../../tools/ctl/plan.js";
import { sandbox } from "./cli-helpers.js";
import { BASE } from "./helpers.js";

const ISO = "same-user-sandbox";
const boxed = (extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  ...BASE,
  operatorAccount: "tester",
  ...top,
  people: [{ name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack", ...extra }],
});
const issues = (raw: unknown): string[] => {
  try {
    parseConfig(raw);
    return [];
  } catch (e) {
    if (e instanceof ConfigError) return e.issues;
    throw e;
  }
};
const unitOf = (raw: unknown, name = "jack") => planHost(parseConfig(raw)).steps.find((s) => s.id === `${name}.unit`)?.file?.content ?? "";

describe("same-user-sandbox config", () => {
  it("accepts a person with a folder under your home and an operator account", () => {
    expect(issues(boxed())).toEqual([]);
  });

  it("requires operatorAccount, refuses root, and refuses it when nobody is sandboxed", () => {
    const noAccount = { ...boxed(), operatorAccount: undefined };
    expect(issues(noAccount).join("\n")).toMatch(/operatorAccount is required/);
    expect(issues(boxed({}, { operatorAccount: "root" })).join("\n")).toMatch(/must not be root/);
    const plain = { ...BASE, operatorAccount: "tester", people: [{ name: "ann", acknowledge: ["shared-provider-history"] }] };
    expect(issues(plain).join("\n")).toMatch(/only used by "same-user-sandbox" people/);
  });

  it("requires a folder, and it must be inside your home", () => {
    expect(issues(boxed({ workspaceRoot: undefined })).join("\n")).toMatch(/requires workspaceRoot/);
    expect(issues(boxed({ workspaceRoot: "/srv/work/jack" })).join("\n")).toMatch(/must be inside your home/);
  });

  it("requires a home under /home, because that is what the sandbox hides", () => {
    const raw = boxed({ workspaceRoot: "/srv/h/work/jack" }, { userHome: "/srv/h" });
    expect(issues(raw).join("\n")).toMatch(/under \/home/);
  });

  it("refuses unixAccount, and readOnlyPaths for anyone who is not sandboxed", () => {
    expect(issues(boxed({ unixAccount: "jack" })).join("\n")).toMatch(/unixAccount is ignored/);
    const plain = { ...BASE, people: [{ name: "ann", acknowledge: ["shared-provider-history"], readOnlyPaths: ["/home/tester/x"] }] };
    expect(issues(plain).join("\n")).toMatch(/readOnlyPaths is only valid with isolation "same-user-sandbox"/);
  });

  it("refuses read-only paths outside your home, your home itself, and anything where keys or logins live", () => {
    expect(issues(boxed({ readOnlyPaths: ["/opt/x"] })).join("\n")).toMatch(/must be inside your home/);
    expect(issues(boxed({ readOnlyPaths: ["/home/tester"] })).join("\n")).toMatch(/must be inside your home/);
    for (const bad of ["/home/tester/.ssh", "/home/tester/.claude", "/home/tester/.codex/sessions", "/home/tester/.config", "/home/tester/.local/share", "/home/tester/.local", "/home/tester/.local/share/opencode/bin", "/home/tester/.paseo"]) {
      expect(issues(boxed({ readOnlyPaths: [bad] })).join("\n"), bad).toMatch(/where keys or provider logins live|equals, contains or is inside/);
    }
    expect(issues(boxed({ readOnlyPaths: ["/home/tester/.local/npm", "/home/tester/.local/bin", "/home/tester/.local/share/claude"] }))).toEqual([]);
  });

  it("refuses read-only paths that overlap a project folder, a PASEO_HOME or the home base", () => {
    expect(issues(boxed({ readOnlyPaths: ["/home/tester/work"] })).join("\n")).toMatch(/project folder/);
    expect(issues(boxed({ readOnlyPaths: ["/home/tester/.paseo-people"] })).join("\n")).toMatch(/homeBase|PASEO_HOME/);
  });

  it("makes you cover a paseo binary that lives in your home, since the sandbox hides it", () => {
    const raw = boxed({}, { paseoBinary: "/home/tester/.local/npm/bin/paseo" });
    expect(issues(raw).join("\n")).toMatch(/paseoBinary .* hides|add the directory that holds the paseo install/);
    const ok = boxed({ readOnlyPaths: ["/home/tester/.local/npm"] }, { paseoBinary: "/home/tester/.local/npm/bin/paseo" });
    expect(issues(ok)).toEqual([]);
  });

  it("keeps two sandboxed people's folders apart", () => {
    const raw = {
      ...BASE,
      operatorAccount: "tester",
      people: [
        { name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack" },
        { name: "ann", isolation: ISO, workspaceRoot: "/home/tester/work/jack/ann" },
      ],
    };
    expect(issues(raw).join("\n")).toMatch(/overlap/);
  });

  it("a sandboxed neighbour needs no shared-history acknowledgement from a lone shared person", () => {
    const raw = { ...BASE, operatorAccount: "tester", people: [{ name: "ann" }, { name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack" }] };
    expect(issues(raw)).toEqual([]);
  });

  it("does not ask for the shared-history acknowledgement: their agents cannot see that history", () => {
    const raw = {
      ...BASE,
      operatorAccount: "tester",
      people: [{ name: "ann", acknowledge: ["shared-provider-history"] }, { name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack" }],
    };
    expect(issues(raw)).toEqual([]);
  });
});

describe("same-user-sandbox plan", () => {
  const raw = boxed({ readOnlyPaths: ["/home/tester/.local/npm"], hostnames: ["jack.example.test"] }, { paseoBinary: "/home/tester/.local/npm/bin/paseo", webUi: true });

  it("splits the work: your folders as you, the password file and the unit as root", () => {
    const steps = planHost(parseConfig(raw)).steps;
    const byId = (id: string) => steps.find((s) => s.id === id);
    for (const id of ["same-user.homebase", "jack.paseo-home", "jack.private-home", "jack.workspace-root"]) expect(byId(id)?.privileged, id).toBeFalsy();
    for (const id of ["jack.env-dir", "jack.secret-env", "jack.unit", "jack.daemon-reload", "jack.enable"]) expect(byId(id)?.privileged, id).toBe(true);
    expect(byId("jack.secret-env")?.file).toMatchObject({ path: "/etc/paseo-users/jack.env", mode: "0600", secretRef: "jack" });
    expect(byId("jack.unit")?.file).toMatchObject({ path: "/etc/systemd/system/paseo-jack.service", mode: "0644" });
    expect(byId("jack.enable")?.command).toEqual(["systemctl", "enable", "--now", "paseo-jack.service"]);
    expect(steps.some((s) => s.id === "same-user.linger")).toBe(false);
    expect(JSON.stringify(steps.filter((s) => s.privileged))).not.toContain("--user");
  });

  it("creates the folders before the unit that binds them", () => {
    const ids = planHost(parseConfig(raw)).steps.map((s) => s.id);
    expect(ids.indexOf("jack.workspace-root")).toBeLessThan(ids.indexOf("jack.unit"));
    expect(ids.indexOf("jack.paseo-home")).toBeLessThan(ids.indexOf("jack.unit"));
    expect(ids.some((i) => i.startsWith("jack.guard-workspace-root-"))).toBe(true);
  });

  it("renders a system unit that runs as your account and hides the rest of your home", () => {
    const unit = unitOf(raw);
    for (const line of [
      "Environment=USER=tester",
      "ExecStart=/usr/bin/setpriv --reuid=tester --regid=tester --clear-groups -- /home/tester/.local/npm/bin/paseo daemon run --home /home/tester/.paseo-people/jack",
      "CapabilityBoundingSet=CAP_SETUID CAP_SETGID",
      "TemporaryFileSystem=/run:ro",
      "TemporaryFileSystem=/dev/shm:mode=1777",
      "BindReadOnlyPaths=-/run/systemd/resolve -/run/NetworkManager -/run/resolvconf",
      "InaccessiblePaths=-/var/snap -/var/lib/lxd -/var/lib/incus -/var/lib/docker",
      "WorkingDirectory=/home/tester/work/jack",
      "EnvironmentFile=/etc/paseo-users/jack.env",
      "ProtectHome=tmpfs",
      "ProtectSystem=strict",
      "PrivatePIDs=yes",
      "ProtectProc=invisible",
      "ProcSubset=pid",
      "NoNewPrivileges=yes",
      "Environment=HOME=/home/tester/.paseo-people/.home-jack",
      "BindPaths=/home/tester/.paseo-people/jack /home/tester/.paseo-people/.home-jack /home/tester/work/jack",
      "ReadWritePaths=/home/tester/.paseo-people/jack /home/tester/.paseo-people/.home-jack /home/tester/work/jack",
      "BindReadOnlyPaths=/home/tester/.local/npm",
      "Environment=PASEO_HOSTNAMES=jack.example.test",
      "Environment=PASEO_WEB_UI_ENABLED=true",
      "WantedBy=multi-user.target",
    ]) expect(unit, line).toContain(`${line}\n`.replace(/\n$/, ""));
    expect(unit).not.toMatch(/PASEO_PASSWORD|\.paseo\b(?!-people)/);
    // User= would keep the account's supplementary groups (lxd, docker, sudo), so it must never come back.
    expect(unit).not.toMatch(/^(User|SupplementaryGroups)=/m);
  });

  it("binds only that person's own folders: another sandboxed person's never appear in the unit", () => {
    const two = {
      ...BASE,
      operatorAccount: "tester",
      people: [
        { name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack" },
        { name: "ann", isolation: ISO, workspaceRoot: "/home/tester/work/ann" },
      ],
    };
    const jack = unitOf(two, "jack");
    expect(jack).toContain("/home/tester/work/jack");
    expect(jack).not.toMatch(/work\/ann|\.paseo-people\/ann|\.home-ann/);
    expect(unitOf(two, "ann")).not.toMatch(/work\/jack|\.paseo-people\/jack|\.home-jack/);
  });

  it("writes your real home into PATH: %h means root's home in a system unit", () => {
    const unit = unitOf(boxed({}, { environmentPath: "%h/.local/bin:%h/bin:/usr/bin" }));
    expect(unit).toContain("Environment=PATH=/home/tester/.local/bin:/home/tester/bin:/usr/bin\n");
    expect(unit).not.toContain("%h");
  });

  it("leaves no BindReadOnlyPaths line when there are none", () => {
    expect(unitOf(boxed())).not.toContain("BindReadOnlyPaths=/home");
  });

  it("warns that it is not whole, and that logins are not shared", () => {
    const text = planHost(parseConfig(raw)).warnings.join("\n");
    expect(text).toMatch(/hides the rest of your home/);
    expect(text).toMatch(/does not hide files outside \/home/);
    expect(text).toMatch(/provider logins are hidden/);
    expect(text).toMatch(/network is shared/);
    expect(text).toMatch(/systemd 257/);
    expect(text).toMatch(/passwords are stored in plaintext/);
  });

  it("checks every read-only path for links, and the group, before anything is installed", () => {
    const steps = planHost(parseConfig(raw)).steps;
    const ids = steps.map((s) => s.id);
    expect(steps.filter((s) => s.id.startsWith("jack.guard-read-only-")).map((s) => s.command?.at(-1))).toEqual(["/home", "/home/tester", "/home/tester/.local", "/home/tester/.local/npm"]);
    expect(steps.find((s) => s.id === "jack.guard-group")).toMatchObject({ privileged: true, command: ["getent", "group", "tester"] });
    expect(ids.indexOf("jack.guard-group")).toBeLessThan(ids.indexOf("jack.unit"));
  });

  it("warns when an unsandboxed same-user daemon sits next to a sandboxed one", () => {
    const mixed = { ...BASE, operatorAccount: "tester", people: [{ name: "ann", acknowledge: ["shared-provider-history"] }, { name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack" }] };
    expect(planHost(parseConfig(mixed)).warnings.join("\n")).toMatch(/unsandboxed same-user daemons .* can read the sandboxed people's folders/);
  });

  it("verifies the sandbox from outside it, with commands that read only", () => {
    const verify = planHost(parseConfig(raw)).verify;
    expect(verify.find((s) => s.id === "jack.verify-sandbox-properties")?.command?.[0]).toBe("systemctl");
    expect(verify.find((s) => s.id === "jack.verify-hidden-home")?.description).toMatch(/nsenter .* ls -A \/home\/tester/);
    expect(verify.find((s) => s.id === "jack.verify-systemd-version")?.command).toEqual(["systemctl", "--version"]);
  });

  it("revoke stops the system unit, rotates the password and removes nothing", () => {
    const plan = planRevoke(parseConfig(raw), "jack");
    expect(plan.steps.find((s) => s.id === "jack.disable")?.command).toEqual(["systemctl", "disable", "--now", "paseo-jack.service"]);
    expect(plan.steps.find((s) => s.id === "jack.secret-env")?.file?.path).toBe("/etc/paseo-users/jack.env");
    expect(plan.steps.every((s) => s.kind !== "command" || !["rm", "rmdir"].includes(s.command?.[0] ?? ""))).toBe(true);
    expect(plan.rotate).toEqual(["jack"]);
  });

  it("a plan with nobody sandboxed is unchanged: no system paths appear", () => {
    const plain = planHost(parseConfig({ ...BASE, people: [{ name: "ann", acknowledge: ["shared-provider-history"] }] }));
    expect(JSON.stringify(plain)).not.toMatch(/\/etc\/paseo-users|\/etc\/systemd/);
  });
});

describe("migrate and a former sandboxed person", () => {
  it("refuses, as root and before moving anything, while their system unit still exists", () => {
    const target = { ...BASE, paseoVersion: "0.17.4", people: [{ name: "jack", isolation: "unix-account", unixAccount: "jack", install: "separate", providers: ["claude"] }] };
    const steps = planMigrate(parseConfig(target), "jack").steps;
    const i = steps.findIndex((s) => s.id === "jack.guard-no-sandbox-unit");
    expect(steps[i]).toMatchObject({ privileged: true, command: ["test", "!", "-e", "/etc/systemd/system/paseo-jack.service"] });
    expect(i).toBeLessThan(steps.findIndex((s) => s.command?.[0] === "mv" || s.id.includes("transfer") || s.kind === "migrate-home" as typeof s.kind));
  });
});

describe("same-user-sandbox notice", () => {
  const page = renderNotice({ name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack" });
  it("says what is hidden and what is not, without a path, account or port", () => {
    expect(page).toMatch(/inside a sandbox/);
    expect(page).toMatch(/owner can read your files/);
    expect(page).toMatch(/not shared: the owner's logins are hidden/);
    expect(page).not.toMatch(/\/home|tester|7100/);
  });
  it("does not use the shared-account wording", () => {
    expect(page).not.toMatch(/use the owner's logins|can read the same files as the owner's agents/);
  });
});

describe("paseo-users add --sandboxed", () => {
  async function ready() {
    const s = await sandbox({ detected: { userHome: "/home/tester", paseoBinary: "/opt/paseo/bin/paseo" } });
    expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
    return s;
  }
  const stored = async (file: string) => JSON.parse(await readFile(file, "utf8")) as { operatorAccount?: string; people: Record<string, unknown>[] };

  it("adds a sandboxed person, stores the operator account once, and says what it does not cover", async () => {
    const s = await ready();
    const r = await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/home/tester/work/jack", "--operator-account", "tester", "--read-only-path", "/home/tester/.local/bin"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/does not hide files outside \/home/);
    expect(r.out).toMatch(/needs root and systemd 257/);
    const cfg = await stored(s.configFile);
    expect(cfg.operatorAccount).toBe("tester");
    expect(cfg.people[0]).toMatchObject({ name: "jack", isolation: ISO, workspaceRoot: "/home/tester/work/jack", readOnlyPaths: ["/home/tester/.local/bin"] });
    const again = await s.run(["add", "ann", "--sandboxed", "--workspace-root", "/home/tester/work/ann"]);
    expect(again.code).toBe(0);
  });

  it("refuses a missing operator account, a different one, a missing folder, and flags from another mode, leaving the config as it was", async () => {
    const s = await ready();
    const before = await readFile(s.configFile, "utf8");
    expect((await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/home/tester/work/jack"])).code).toBe(2);
    expect((await s.run(["add", "jack", "--sandboxed", "--operator-account", "tester"])).code).toBe(2);
    expect((await s.run(["add", "jack", "--sandboxed", "--shared", "--workspace-root", "/home/tester/w", "--operator-account", "tester"])).code).toBe(2);
    expect((await s.run(["add", "jack", "--sandboxed", "--acknowledge-shared-history", "--workspace-root", "/home/tester/w", "--operator-account", "tester"])).code).toBe(2);
    expect((await s.run(["add", "jack", "--shared", "--operator-account", "tester"])).code).toBe(2);
    expect((await s.run(["add", "jack", "--shared", "--read-only-path", "/home/tester/x"])).code).toBe(2);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
    expect((await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/home/tester/work/jack", "--operator-account", "tester"])).code).toBe(0);
    const other = await s.run(["add", "ann", "--sandboxed", "--workspace-root", "/home/tester/work/ann", "--operator-account", "someoneelse"]);
    expect(other.code).toBe(2);
    expect(other.err).toMatch(/already tester/);
  });

  it("refuses a folder outside your home with the config unchanged", async () => {
    const s = await ready();
    const before = await readFile(s.configFile, "utf8");
    const r = await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/srv/work/jack", "--operator-account", "tester"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/must be inside your home/);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it("adds a sandboxed person next to a lone shared person", async () => {
    const s = await ready();
    expect((await s.run(["add", "ann", "--shared"])).code).toBe(0);
    expect((await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/home/tester/work/jack", "--operator-account", "tester"])).code).toBe(0);
  });

  it("tells a sandboxed person's operator to restart the SYSTEM unit, never a user or account one", async () => {
    const s = await ready();
    await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/home/tester/work/jack", "--operator-account", "tester"]);
    await s.run(["render"]);
    for (const argv of [["password", "jack"], ["hostnames", "jack", "--set", "jack.example.test"], ["workspace", "jack", "--root", "/home/tester/work/j2"]]) {
      const r = await s.run(argv);
      expect(r.code, argv.join(" ")).toBe(0);
      expect(r.out, argv.join(" ")).toMatch(/sudo systemctl restart paseo-jack\.service/);
      expect(r.out, argv.join(" ")).not.toMatch(/systemctl --user|--machine=|no longer same-user/);
    }
  });

  it("list shows mode sandboxed and asks the SYSTEM manager, read-only", async () => {
    const { FakeQuery } = await import("./cli-helpers.js");
    const q = new FakeQuery(() => ({ code: 0, stdout: "active\n" }));
    const s = await sandbox({ detected: { userHome: "/home/tester", paseoBinary: "/opt/paseo/bin/paseo" }, query: q });
    await s.run(["init", "--listen", "127.0.0.1"]);
    await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/home/tester/work/jack", "--operator-account", "tester"]);
    const r = await s.run(["list", "--json"]);
    expect(JSON.parse(r.out)).toEqual([{ name: "jack", isolation: ISO, mode: "sandboxed", port: 7100, state: "active" }]);
    expect(q.calls).toEqual([["systemctl", "is-active", "paseo-jack.service"]]);
  });

  it("render stages the unit and the password file under their system paths, and apply.sh keeps root and user steps apart", async () => {
    const s = await ready();
    await s.run(["add", "jack", "--sandboxed", "--workspace-root", "/home/tester/work/jack", "--operator-account", "tester"]);
    expect((await s.run(["render"])).code).toBe(0);
    const dir = `${s.stateRoot}/render`;
    expect(await readFile(`${dir}/files/etc/systemd/system/paseo-jack.service`, "utf8")).toContain("ProtectHome=tmpfs");
    expect((await readFile(`${dir}/secrets/jack.env`, "utf8")).length).toBeGreaterThan(0);
    const plan = JSON.parse(await readFile(`${dir}/plan.json`, "utf8")) as { steps: { id: string; privileged?: boolean }[] };
    expect(plan.steps.find((x) => x.id === "jack.unit")?.privileged).toBe(true);
    expect(await readFile(`${dir}/apply.sh`, "utf8")).toContain("/etc/paseo-users/jack.env");
  });
});
