import { execFile } from "node:child_process";
import { chmod, link, mkdir, open, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { applyPlan } from "../../tools/ctl/apply.js";
import { spawnRunner } from "../../tools/ctl/cli.js";
import { passphraseProblem } from "../../tools/ctl/passphrase.js";
import { nextRotationAction, planPasswordRotation, type RotationState } from "../../tools/ctl/password-rotation.js";
import { planHost, planRevoke } from "../../tools/ctl/plan.js";
import { renderPlan } from "../../tools/ctl/render.js";
import { sandbox, writeJson, type Sandbox } from "./cli-helpers.js";
import { FakeRunner, cfg } from "./helpers.js";

// Rotation for people with their own Linux account (docs/20). Synthetic values, temp directories. No other account is used:
// LocalRunner drops the runuser wrapper and runs the rest as the test user, so the real coreutils and find decide the outcome.

const ACCOUNT = "acct-cy";
const OLD = "old-synthetic-password";
const NEW = "new-synthetic-password";
const YES = ["--yes", "--i-understand-this-changes-the-host"];
const WRAPPER = (home: string) => ["runuser", "-u", ACCOUNT, "--", "env", "-i", `HOME=${home}`, "PATH=/usr/local/bin:/usr/bin:/bin"];

const raw = (homeBase = "/home") => cfg({
  paseoVersion: "0.17.4",
  unixAccountHomeBase: homeBase,
  people: [
    { name: "ann" },
    { name: "cy", isolation: "unix-account", unixAccount: ACCOUNT, install: "separate", providers: ["claude"] },
  ],
});

class LocalRunner extends FakeRunner {
  inputs: string[] = [];
  /** Stop running anything from this call on, as if the CLI had been killed. */
  dieAt = Infinity;
  constructor(private home: string) { super(); }
  override async run(argv: string[], opts?: { cwd: string; input?: Buffer }) {
    await super.run(argv, opts);
    if (this.calls.length > this.dieAt) return { code: 137 };
    const wrapper = WRAPPER(this.home);
    if (JSON.stringify(argv.slice(0, wrapper.length)) !== JSON.stringify(wrapper)) throw new Error(`not run as the account: ${argv.join(" ")}`);
    if (opts?.input) this.inputs.push(opts.input.toString());
    const command = argv.slice(wrapper.length).map((a) => (a === ACCOUNT ? String(process.getuid?.()) : a));
    // Expected failures (a missing file, for example) must not write to the test output.
    return spawnRunner.run(["sh", "-c", 'exec "$@" 2>/dev/null', "sh", ...command], { cwd: opts?.cwd ?? "/", ...(opts?.input ? { input: opts.input } : {}) });
  }
}

interface Host {
  s: Sandbox;
  home: string;
  env: string;
  backup: string;
  runner: LocalRunner;
  /** Runs as root with the current runner. */
  root(args: string[]): Promise<{ code: number; out: string; err: string }>;
  password(): Promise<string>;
  files(): Promise<string[]>;
}

async function host(): Promise<Host> {
  const s = await sandbox({ stdin: [NEW] });
  const base = join(s.root, "accounts");
  const home = join(base, ACCOUNT);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const env = join(home, ".paseo-daemon.env");
  await writeFile(env, `PASEO_PASSWORD=${OLD}\n`, { mode: 0o600 });
  await writeJson(s.configFile, raw(base));
  const h: Host = {
    s, home, env, backup: `${env}.bak`, runner: new LocalRunner(home),
    root: (args) => s.run(args, { runner: h.runner, isRoot: () => true }),
    password: async () => /^PASEO_PASSWORD=(.+)\n$/.exec(await readFile(env, "utf8"))?.[1] ?? "?",
    files: async () => (await readdir(home)).sort(),
  };
  expect((await s.run(["password", "cy", "--stdin"])).code).toBe(0);
  return h;
}
/** Content and metadata from one open file, so both describe the same file. */
async function inspect(path: string) {
  const file = await open(path, "r");
  try {
    const { mode, nlink, uid } = await file.stat();
    return { text: await file.readFile("utf8"), mode: mode & 0o777, nlink, uid };
  } finally {
    await file.close();
  }
}
/** What `apply` and `password --apply` would install, after checking that both staged files agree. */
async function stagedPassword(s: Sandbox) {
  const secrets = join(s.stateRoot, "render", "secrets");
  const password = (await readFile(join(secrets, "cy.password"), "utf8")).trim();
  expect(await readFile(join(secrets, "cy.env"), "utf8")).toBe(`PASEO_PASSWORD=${password}\n`);
  return password;
}
const rotate = (h: Host) => h.root(["password", "cy", "--apply", ...YES]);
const finish = (h: Host, flag: "--keep" | "--rollback") => h.root(["password", "cy", flag, "--apply", ...YES]);
const status = async (h: Host) => (await h.root(["password", "cy", "--status"])).out;

describe("the plans", () => {
  const ctx = parseConfig(raw());
  const env = `/home/${ACCOUNT}/.paseo-daemon.env`;
  const ids = (action: Parameters<typeof planPasswordRotation>[2]) =>
    planPasswordRotation(ctx, "cy", action).steps.map((s) => s.id.replace("cy.", ""));

  it("have these steps in this order", () => {
    expect(ids("rotate")).toEqual(["rotation-check-current", "rotation-backup", "secret-env", "rotation-restart-note"]);
    expect(ids("keep")).toEqual(["rotation-check-backup", "rotation-check-current", "rotation-clean-partial", "rotation-remove-backup"]);
    expect(ids("rollback")).toEqual(["rotation-check-backup", "rotation-clean-partial", "rotation-restore", "rotation-restart-note"]);
    expect(ids("discard")).toEqual(["rotation-check-not-installed", "rotation-clean-partial", "rotation-remove-backup"]);
  });

  it("run every command as the account, never restart anything, and reuse the normal password install step", () => {
    for (const action of ["rotate", "keep", "rollback", "discard"] as const) {
      for (const step of planPasswordRotation(ctx, "cy", action).steps) {
        if (step.kind === "manual") continue;
        expect(step.privileged).toBe(true);
        if (step.command) expect(step.command.slice(0, 8)).toEqual(WRAPPER(`/home/${ACCOUNT}`));
        expect((step.command ?? []).join(" ")).not.toMatch(/systemctl/);
      }
    }
    const install = planPasswordRotation(ctx, "cy", "rotate").steps.find((s) => s.id === "cy.secret-env");
    expect(install).toEqual(planHost(ctx).steps.find((s) => s.id === "cy.secret-env"));
    expect(install?.file).toMatchObject({ path: env, mode: "0600", owner: ACCOUNT, secretRef: "cy" });
  });

  it("refuse a shared person, and revoke removes a waiting backup after ending the account", () => {
    expect(() => planPasswordRotation(ctx, "ann", "rotate")).toThrow(/own Linux account/);
    const steps = planRevoke(ctx, "cy").steps.filter((s) => s.kind !== "manual");
    expect(steps.at(-1)?.command).toEqual([...WRAPPER(`/home/${ACCOUNT}`), "rm", "-f", "--", `${env}.bak`]);
    const ids = steps.map((step) => step.id);
    expect(ids.indexOf("cy.terminate")).toBeLessThan(ids.indexOf("cy.remove-password-backup"));
  });
});

describe("transitions", () => {
  const next = (state: RotationState) => (["rotate", "keep", "rollback"] as const).map((r) => {
    try { return nextRotationAction(r, state, "cy"); } catch { return "refused"; }
  });
  it("allow only these", () => {
    expect(next("idle")).toEqual(["rotate", "refused", "refused"]);
    expect(next("waiting")).toEqual(["refused", "keep", "rollback"]);
    expect(next("interrupted")).toEqual(["refused", "refused", "discard"]);
    expect(next("unusable")).toEqual(["refused", "refused", "refused"]);
  });
});

describe("rotate, then keep or roll back", () => {
  it("rotates with a private backup, refuses a second rotate, and keep removes the backup", async () => {
    const h = await host();
    expect(await status(h)).toContain("no rotation is waiting");
    const r = await rotate(h);
    expect(r.err).not.toContain("FAILED");
    expect(r.code).toBe(0);
    expect(await h.password()).toBe(NEW);
    const backup = { text: `PASEO_PASSWORD=${OLD}\n`, mode: 0o600, nlink: 1, uid: process.getuid?.() };
    expect(await inspect(h.backup)).toEqual(backup);
    expect((await inspect(h.env)).mode).toBe(0o600);
    expect(r.out).toContain(`sudo systemctl --machine=${ACCOUNT}@.host --user restart paseo-cy.service`);
    expect(await status(h)).toContain("is waiting");

    const again = await rotate(h);
    expect(again.code).toBe(2);
    expect(again.err).toContain("is waiting");
    expect(await inspect(h.backup)).toEqual(backup);

    expect((await finish(h, "--keep")).code).toBe(0);
    expect(await h.password()).toBe(NEW);
    expect(await h.files()).toEqual([".paseo-daemon.env"]);
    expect((await finish(h, "--keep")).err).toContain("no rotation is waiting");
  });

  it("rolls back to the old password and leaves no backup", async () => {
    const h = await host();
    await rotate(h);
    expect((await finish(h, "--rollback")).code).toBe(0);
    expect(await h.password()).toBe(OLD);
    expect(await h.files()).toEqual([".paseo-daemon.env"]);
    expect((await finish(h, "--rollback")).code).toBe(2);
    expect((await rotate(h)).code).toBe(0);
  });

  it("puts no password in output, arguments or the rendered plan, and restarts nothing", async () => {
    const h = await host();
    const staged = join(h.s.stateRoot, "render");
    const text = [
      await h.s.run(["password", "cy", "--keep"]), await rotate(h), await h.root(["password", "cy", "--status"]), await finish(h, "--rollback"),
    ].map((r) => r.out + r.err).join("\n") + JSON.stringify(h.runner.calls) +
      (await readFile(join(staged, "plan.json"), "utf8")) + (await readFile(join(staged, "apply.sh"), "utf8"));
    expect(text).not.toContain(NEW);
    expect(text).not.toContain(OLD);
    expect(h.runner.inputs).toEqual([`PASEO_PASSWORD=${NEW}\n`]);
    expect(h.runner.calls.flat()).not.toContain("systemctl");
  });
});

describe("the one staged copy", () => {
  /** What the first apply installs as cy's password file. The fake runner creates no account and changes nothing. */
  async function firstApply(s: Sandbox) {
    const inputs: string[] = [];
    const runner = new FakeRunner();
    const run = runner.run.bind(runner);
    runner.run = (argv: string[], opts?: { cwd: string; input?: Buffer }) => {
      if (opts?.input?.toString().startsWith("PASEO_PASSWORD=")) inputs.push(opts.input.toString());
      return run(argv, opts);
    };
    expect((await s.run(["apply", "cy", ...YES], { runner, isRoot: () => true })).code).toBe(0);
    return inputs;
  }

  it("a password chosen or rotated before the first apply is the one apply installs", async () => {
    const s = await sandbox({ stdin: [NEW] });
    await writeJson(s.configFile, raw());
    expect((await s.run(["render"])).code).toBe(0);
    const chosen = await s.run(["password", "cy", "--stdin"]);
    expect(chosen.out).toContain("If cy was never applied, stop here: their first apply installs this password.");
    expect((await s.run(["render"])).code).toBe(0);
    expect(await firstApply(s)).toEqual([`PASEO_PASSWORD=${NEW}\n`]);

    expect((await s.run(["password", "cy"])).code).toBe(0);
    const random = await stagedPassword(s);
    expect(random).not.toBe(NEW);
    expect(await firstApply(s)).toEqual([`PASEO_PASSWORD=${random}\n`]);
  });

  it("points to the first apply when the account does not exist yet", async () => {
    const h = await host();
    await rm(h.home, { recursive: true });
    const r = await rotate(h);
    expect(r.code).toBe(2);
    expect(r.err).toContain("If cy was never applied, run their first apply instead");
  });

  it("holds the password in use after keep, and later renders and an import keep it", async () => {
    const h = await host();
    await rotate(h);
    expect((await finish(h, "--keep")).code).toBe(0);
    expect((await h.s.run(["render"])).code).toBe(0);
    expect(await stagedPassword(h.s)).toBe(await h.password());

    // The import refuses the group-writable directories that a umask of 002 makes (docs/13).
    await promisify(execFile)("chmod", ["-R", "go-w", join(h.s.stateRoot, "render")]);
    const other = await sandbox();
    const config = await writeJson(join(other.root, "adopt.json"), raw(join(h.s.root, "accounts")));
    const adopted = await other.run(["init", "--from", config, "--from-render", join(h.s.stateRoot, "render")]);
    expect(adopted.err).toBe("");
    expect(adopted.code).toBe(0);
    expect(await stagedPassword(other)).toBe(NEW);
  });

  it("holds the rolled-back password after a rollback, which says so", async () => {
    const h = await host();
    await rotate(h);
    const r = await finish(h, "--rollback");
    expect(r.out).toContain("still holds the last password you staged, which is no longer in use");
    expect([await h.password(), await stagedPassword(h.s)]).toEqual([OLD, NEW]);
  });

  it("render --rotate replaces it for the next rotation too", async () => {
    const h = await host();
    expect((await h.s.run(["render", "--rotate", "cy"])).code).toBe(0);
    expect((await rotate(h)).code).toBe(0);
    expect(await h.password()).toBe(await stagedPassword(h.s));
    expect(await h.password()).not.toBe(NEW);
  });

  it("staging lists the steps that run, and a rotation runs only those", async () => {
    const h = await host();
    const ctx = parseConfig(raw(join(h.s.root, "accounts")));
    const shown = (await h.s.run(["password", "cy"])).out;
    const r = await rotate(h);
    const steps = planPasswordRotation(ctx, "cy", "rotate").steps.filter((step) => step.kind !== "manual");
    for (const step of steps) expect(shown).toContain(step.description);
    expect([...r.out.matchAll(/^ok +(\S+)$/gm)].map((m) => m[1])).toEqual(steps.map((step) => step.id));
  });

  it("applyPlan takes a file step only from the rendered plan", async () => {
    const h = await host();
    const ctx = parseConfig(raw(join(h.s.root, "accounts")));
    const out = join(h.s.stateRoot, "render");
    const rendered = planHost(ctx);
    const plan = planPasswordRotation(ctx, "cy", "rotate");
    const changed = { ...plan, steps: plan.steps.map((step) => (step.file ? { ...step, file: { ...step.file, mode: "0644" } } : step)) };
    await expect(applyPlan(changed, out, h.runner, { isRoot: true, rendered })).rejects.toThrow("not part of the rendered plan");
    await expect(applyPlan(plan, out, h.runner, { isRoot: true })).rejects.toThrow("does not match the config");
    expect(h.runner.calls).toEqual([]);
  });
});

describe("each step refuses on its own, whatever state was read before", () => {
  const plan = (h: Host, action: Parameters<typeof planPasswordRotation>[2]) =>
    planPasswordRotation(parseConfig(raw(join(h.s.root, "accounts"))), "cy", action);
  /** Runs a whole plan without reading the state first, as if another run with a different config file changed it meanwhile. */
  async function runPlan(h: Host, action: "rotate" | "discard") {
    const out = join(h.s.root, `plan-${action}`);
    await renderPlan(plan(h, action), out);
    return applyPlan(plan(h, action), out, h.runner, { isRoot: true });
  }

  it("the backup step never replaces an existing backup", async () => {
    const h = await host();
    await writeFile(h.backup, "PASEO_PASSWORD=unconfirmed backup\n", { mode: 0o600 });
    expect((await runPlan(h, "rotate")).failed?.id).toBe("cy.rotation-backup");
    expect(await readFile(h.backup, "utf8")).toBe("PASEO_PASSWORD=unconfirmed backup\n");
    expect(await h.password()).toBe(OLD);
  });

  it("clearing an interrupted rotation never deletes the backup of a waiting one", async () => {
    const h = await host();
    await rotate(h);
    expect((await runPlan(h, "discard")).failed?.id).toBe("cy.rotation-check-not-installed");
    expect(await readFile(h.backup, "utf8")).toBe(`PASEO_PASSWORD=${OLD}\n`);
  });

  it("the file checks refuse a file of another user", async () => {
    const h = await host();
    await writeFile(h.backup, `PASEO_PASSWORD=${OLD}\n`, { mode: 0o600 });
    const me = process.getuid?.() ?? 0;
    for (const step of plan(h, "keep").steps.slice(0, 2)) {
      const command = (step.command ?? []).slice(WRAPPER(h.home).length);
      const as = (uid: number) => spawnRunner.run(command.map((a) => (a === ACCOUNT ? String(uid) : a)), { cwd: "/" });
      expect([(await as(me)).code, (await as(me + 1)).code]).toEqual([0, 1]);
    }
  });
});

describe("a run killed at any command", () => {
  const partials = (files: string[]) => files.filter((f) => f.startsWith(".paseo-users-"));

  async function killedAt(n: number, before: (h: Host) => Promise<unknown>, act: (h: Host) => Promise<{ code: number }>) {
    const h = await host();
    await before(h);
    h.runner = new LocalRunner(h.home);
    h.runner.dieAt = n;
    const { code } = await act(h);
    h.runner = new LocalRunner(h.home);
    return { h, code };
  }
  /** Runs `check` for each command the action has, until it completes. Returns how many kill points there were. */
  async function everyKill(before: (h: Host) => Promise<unknown>, act: (h: Host) => Promise<{ code: number }>, check: (h: Host) => Promise<unknown>) {
    for (let n = 0; ; n++) {
      const { h, code } = await killedAt(n, before, act);
      if (code === 0) return n;
      await check(h);
    }
  }

  it("rotate: is detected, and rollback always gets back to the old password", async () => {
    const seen = new Set<string>();
    const points = await everyKill(async () => undefined, rotate, async (h) => {
      const state = await status(h);
      if (state.includes("no rotation is waiting")) {
        seen.add("idle");
      } else {
        expect(state).toContain("was interrupted");
        seen.add("interrupted");
        expect((await rotate(h)).err).toContain("stopped before the new password was installed");
        expect((await finish(h, "--keep")).err).toContain("nothing to keep");
        const { code, out } = await finish(h, "--rollback");
        expect(code).toBe(0);
        expect(out).toContain("no restart is needed");
      }
      expect(await h.password()).toBe(OLD);
      expect(await h.files()).toEqual([".paseo-daemon.env"]);
      expect((await rotate(h)).code).toBe(0);
    });
    expect(points).toBeGreaterThan(6);
    expect([...seen].sort()).toEqual(["idle", "interrupted"]);
  }, 60_000);

  it("a killed install can leave a partly written file, which rollback removes", async () => {
    const h = await host();
    const stray = join(h.home, ".paseo-users-00000000-0000-4000-8000-000000000000");
    const other = join(h.home, ".paseo-users-notes");
    await link(h.env, h.backup);
    await writeFile(stray, `PASEO_PASSWORD=${NEW}\n`, { mode: 0o600 });
    await writeFile(other, "not ours");
    expect((await finish(h, "--rollback")).code).toBe(0);
    expect(partials(await h.files())).toEqual([".paseo-users-notes"]);
    expect(await h.password()).toBe(OLD);
  });

  it("keep and rollback: can be run again, and never lose the password in use", async () => {
    const keep = await everyKill(rotate, (h) => finish(h, "--keep"), async (h) => {
      expect(await h.password()).toBe(NEW);
      expect(await status(h)).toContain("is waiting");
      expect((await finish(h, "--keep")).code).toBe(0);
      expect(await h.files()).toEqual([".paseo-daemon.env"]);
    });
    const rollback = await everyKill(rotate, (h) => finish(h, "--rollback"), async (h) => {
      expect(await h.password()).toBe(NEW);
      expect((await finish(h, "--rollback")).code).toBe(0);
      expect(await h.password()).toBe(OLD);
      expect(await h.files()).toEqual([".paseo-daemon.env"]);
    });
    expect(Math.min(keep, rollback)).toBeGreaterThan(4);
  }, 60_000);
});

describe("files the account changed", () => {
  const cases: [string, (h: Host) => Promise<unknown>][] = [
    ["a password file that is a link", async (h) => { await writeFile(join(h.s.root, "other"), "keep me", { mode: 0o600 }); await rm(h.env); await symlink(join(h.s.root, "other"), h.env); }],
    ["a loose password file", (h) => chmod(h.env, 0o640)],
    ["a missing password file", (h) => rm(h.env)],
    ["a password file with another hard link", (h) => link(h.env, join(h.home, "extra"))],
    ["a dangling link as the backup", (h) => symlink("/nonexistent/target", h.backup)],
    ["a directory as the backup", (h) => mkdir(h.backup)],
    ["a loose backup", (h) => writeFile(h.backup, "x\n", { mode: 0o644 })],
  ];
  it.each(cases)("refuses %s and changes nothing", async (_label, change) => {
    const h = await host();
    await change(h);
    const before = await h.files();
    for (const act of [rotate, (x: Host) => finish(x, "--keep"), (x: Host) => finish(x, "--rollback")]) {
      const r = await act(h);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/Nothing was changed/);
    }
    expect((await h.root(["password", "cy", "--status"])).code).toBe(1);
    expect(await h.files()).toEqual(before);
  });

  it("still rolls back when the new password file is gone, but does not keep", async () => {
    const h = await host();
    await rotate(h);
    await rm(h.env);
    expect((await finish(h, "--keep")).code).toBe(1);
    expect((await stat(h.backup)).isFile()).toBe(true);
    expect((await finish(h, "--rollback")).code).toBe(0);
    expect(await h.password()).toBe(OLD);
  });

  // An empty PASEO_PASSWORD means "no password" to Paseo: anyone who reaches the daemon is owner.
  const noPassword: [string, string][] = [
    ["an empty file", ""],
    ["a blank line", "\n"],
    ["no value", "PASEO_PASSWORD=\n"],
    ["only spaces", "PASEO_PASSWORD=   \n"],
    ["an empty quoted value", 'PASEO_PASSWORD=""\n'],
    ["a line continuation", "PASEO_PASSWORD=\\\n"],
    ["a comment", `#PASEO_PASSWORD=${OLD}\n`],
    ["another variable", `OTHER=${OLD}\n`],
    ["a password that a later line clears", `PASEO_PASSWORD=${OLD}\nPASEO_PASSWORD=\n`],
    ["a NUL byte", `PASEO_PASSWORD=${OLD}\0\n`],
  ];
  it.each(noPassword)("never backs up or restores a file with %s", async (_label, text) => {
    // As the password file: no rotation starts, so it cannot become a backup.
    const idle = await host();
    await writeFile(idle.env, text);
    const r = await rotate(idle);
    expect([r.code, r.err]).toEqual([2, expect.stringMatching(/holds no usable password.*Nothing was changed/)]);
    expect((await idle.root(["password", "cy", "--status"])).code).toBe(1);
    expect(await idle.files()).toEqual([".paseo-daemon.env"]);

    // As the backup: not put back over the password in use.
    const waiting = await host();
    await rotate(waiting);
    await writeFile(waiting.backup, text);
    expect((await finish(waiting, "--rollback")).code).toBe(2);
    expect(await waiting.password()).toBe(NEW);

    // As the new password file: the good backup is not deleted, and still goes back.
    const damaged = await host();
    await rotate(damaged);
    await writeFile(damaged.env, text);
    expect((await finish(damaged, "--keep")).code).toBe(1);
    expect((await finish(damaged, "--rollback")).code).toBe(0);
    expect(await damaged.password()).toBe(OLD);

    // Emptied while both names are one file: not reported as "the old password is still in place".
    const interrupted = await host();
    await link(interrupted.env, interrupted.backup);
    await writeFile(interrupted.env, text);
    expect((await finish(interrupted, "--rollback")).code).toBe(2);
  }, 60_000);

  it("the plans check the content too, not only the state that was read before", async () => {
    const h = await host();
    const ctx = parseConfig(raw(join(h.s.root, "accounts")));
    const check = (action: "rotate" | "rollback") => planPasswordRotation(ctx, "cy", action).steps[0]?.command ?? [];
    await writeFile(h.backup, `PASEO_PASSWORD=${OLD}\n`, { mode: 0o600 });
    expect([(await h.runner.run(check("rotate"))).code, (await h.runner.run(check("rollback"))).code]).toEqual([0, 0]);
    await writeFile(h.env, "");
    await writeFile(h.backup, "");
    expect((await h.runner.run(check("rotate"))).code).not.toBe(0);
    expect((await h.runner.run(check("rollback"))).code).not.toBe(0);
  });

  it("accepts every character a chosen passphrase may have", async () => {
    const all = Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i)).filter((c) => !"\"'\\$%".includes(c));
    const h = await host();
    // Every line is checked, so one file covers each of them as the first character.
    const values = all.map((first) => `${first} ${all.join("")}`);
    expect(values.map((v) => passphraseProblem(v)).filter(Boolean)).toEqual([]);
    await writeFile(h.env, values.map((v) => `PASEO_PASSWORD=${v}\n`).join(""));
    expect(await status(h)).toContain("no rotation is waiting");
  });

  it("the repair in docs/20 always leaves a password, also after a rollback", async () => {
    const doc = await readFile(new URL("../../docs/20-separate-password-rotation.md", import.meta.url), "utf8");
    expect(doc).not.toContain("/dev/null");
    const repair = /```bash\n(\(\n[\s\S]*?\n\))\n```/.exec(doc)?.[1] ?? "";
    expect(repair).toContain("mktemp");
    for (const damage of [(h: Host) => rm(h.env), (h: Host) => writeFile(h.env, "")]) {
      const h = await host();
      await damage(h);
      expect((await rotate(h)).code).toBe(2);
      const { stdout, stderr } = await promisify(execFile)("bash", ["-c", repair], { env: { HOME: h.home, PATH: process.env["PATH"] } });
      expect(stdout + stderr).toBe("");
      const random = await h.password();
      expect(random).toMatch(/^[0-9a-f]{48}$/);
      expect((await inspect(h.env)).mode).toBe(0o600);
      expect((await rotate(h)).code).toBe(0);
      expect((await finish(h, "--rollback")).code).toBe(0);
      expect(await h.password()).toBe(random);
      expect(await h.files()).toEqual([".paseo-daemon.env"]);
    }
  }, 60_000);

  it("does not read a failing runuser as 'no backup'", async () => {
    const h = await host();
    const r = await h.s.run(["password", "cy", "--apply", ...YES], { runner: new FakeRunner(() => true), isRoot: () => true });
    expect(r.code).toBe(2);
    expect(r.err).toContain("cannot look inside");
  });
});

describe("flags and refusals", () => {
  it("needs root and both consent flags, and shows the plan without --apply", async () => {
    const h = await host();
    for (const flag of ["--keep", "--rollback"]) {
      expect((await h.root(["password", "cy", flag, "--apply", "--yes"])).code).toBe(2);
      const user = await h.s.run(["password", "cy", flag, "--apply", ...YES], { runner: h.runner });
      expect([user.code, user.err]).toEqual([2, "this needs root: the files belong to the person's account\n"]);
      const shown = await h.s.run(["password", "cy", flag], { runner: h.runner });
      expect(shown.code).toBe(0);
      expect(shown.out).toContain("Nothing was changed");
    }
    expect((await h.s.run(["password", "cy", "--apply", ...YES], { runner: h.runner })).err).toContain("needs root");
    for (const bad of [["--keep", "--rollback"], ["--keep", "--stdin"], ["--status", "--apply", ...YES], ["--keep", "--out", "x"]]) {
      expect((await h.root(["password", "cy", ...bad])).code).toBe(2);
    }
    expect(h.runner.calls).toEqual([]);
  });

  it("applies only a rotation that was staged for the current config", async () => {
    const h = await host();
    await writeJson(h.s.configFile, { ...raw(join(h.s.root, "accounts")), unixAccountHomeBase: join(h.s.root, "elsewhere") });
    const r = await rotate(h);
    expect(r.code).toBe(2);
    expect(r.err).toContain("does not match the config");
    expect(h.runner.calls).toEqual([]);
  });

  it("leaves shared people as they were: same install, no backup, no keep or rollback", async () => {
    const h = await host();
    expect((await h.s.run(["password", "ann"])).code).toBe(0);
    expect((await h.s.run(["password", "ann", "--apply", ...YES], { runner: h.s.runner })).code).toBe(0);
    expect(h.s.runner.calls).toHaveLength(1);
    expect(h.s.runner.calls[0]?.slice(0, 3)).toEqual(["install", "-m", "0600"]);
    for (const flag of ["--status", "--keep", "--rollback"]) {
      const r = await h.root(["password", "ann", flag]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("own Linux account");
    }
  });

  it("removing the person deletes the staged password", async () => {
    const h = await host();
    expect(await stagedPassword(h.s)).toBe(NEW);
    expect((await h.s.run(["remove", "cy"])).code).toBe(0);
    expect(await readdir(join(h.s.stateRoot, "render", "secrets"))).toEqual(["ann.env", "ann.password"]);
  });
});
