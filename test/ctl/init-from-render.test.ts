import { chmod, link, lstat, mkdir, readdir, readFile, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { importRenderDir } from "../../tools/ctl/render-import.js";
import { sandbox, writeJson, type Sandbox } from "./cli-helpers.js";
import { cfg } from "./helpers.js";

// `init --from <config> --from-render <dir>`. Synthetic values only; everything lives in temp directories.

/** Makes a matching open() fail, as a full disk would, so a copy can stop part way. With `instead`, runs that and goes on. */
const fault = vi.hoisted(() => ({ match: undefined as RegExp | undefined, instead: undefined as (() => Promise<void>) | undefined, hits: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: (async (path, ...rest) => {
      if (fault.match?.test(String(path))) {
        fault.hits++;
        if (fault.instead) {
          await fault.instead();
          return real.open(path, ...rest);
        }
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return real.open(path, ...rest);
    }) as typeof real.open,
  };
});
beforeEach(() => {
  fault.match = undefined;
  fault.instead = undefined;
  fault.hits = 0;
});

const YES = ["--yes", "--i-understand-this-changes-the-host"];
const read = (path: string) => readFile(path, "utf8");
const exists = (path: string) => lstat(path).then(() => true, () => false);

interface Entry { mode: number; mtimeMs: number; ino: number; content?: string }
/** Every entry below `dir`, links not followed. */
async function tree(dir: string, prefix = ""): Promise<Record<string, Entry>> {
  const out: Record<string, Entry> = {};
  const add = async (rel: string) => {
    const path = join(dir, rel);
    const info = await lstat(path);
    out[rel || "."] = {
      mode: info.mode & 0o7777, mtimeMs: info.mtimeMs, ino: info.ino,
      ...(info.isFile() && info.size < 100_000 ? { content: await read(path) } : {}),
    };
    if (info.isDirectory()) for (const name of await readdir(path)) await add(join(rel, name));
  };
  await add(prefix);
  return out;
}

interface Old { s: Sandbox; config: string; dir: string; dest: string; passwords: Record<string, string> }

/** A config and a render directory outside the default store, made by the older `render <config.json> --out` form. */
async function old(people?: unknown[]): Promise<Old> {
  const s = await sandbox();
  const config = await writeJson(join(s.root, "old", "config.json"), cfg(people ? { people } : {}));
  const dir = join(s.root, "old", "rendered");
  expect((await s.run(["render", config, "--out", dir])).code).toBe(0);
  // The older form creates directories with the umask of the shell that ran it; pin it so the tests do not depend on ours.
  for (const [rel, e] of Object.entries(await tree(dir))) if (e.content === undefined) await chmod(join(dir, rel), rel === "secrets" ? 0o700 : 0o755);
  const passwords: Record<string, string> = {};
  for (const name of await readdir(join(dir, "secrets"))) {
    if (name.endsWith(".password")) passwords[name.replace(".password", "")] = (await read(join(dir, "secrets", name))).trim();
  }
  return { s, config, dir, dest: join(s.stateRoot, "render"), passwords };
}

const adopt = (o: Old, ...extra: string[]) => o.s.run(["init", "--from", o.config, "--from-render", o.dir, ...extra]);

const noSecret = (o: Old, r: { out: string; err: string }) => {
  for (const password of Object.values(o.passwords)) expect(r.out + r.err).not.toContain(password);
};

/** The import is refused: exit code, reason, no config, no destination, no leftovers, source as it was, no secret shown. */
async function refused(o: Old, reason: RegExp, code = 2) {
  const before = await tree(o.dir);
  const r = await adopt(o);
  expect(r.err).toMatch(reason);
  expect(r.code).toBe(code);
  noSecret(o, r);
  expect(await exists(o.s.configFile)).toBe(false);
  expect(await exists(o.dest)).toBe(false);
  expect(await readdir(o.s.stateRoot).catch(() => [])).toEqual([]);
  expect(await tree(o.dir)).toEqual(before);
  return r;
}

describe("init --from --from-render", () => {
  it("brings the whole directory over, and render keeps every password", async () => {
    const o = await old();
    const before = await tree(o.dir);
    const r = await adopt(o);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("passwords to keep: ann, bob");
    noSecret(o, r);
    expect(await tree(o.dir)).toEqual(before);
    expect(o.s.runner.calls).toEqual([]);

    const after = await tree(o.dest);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    for (const [rel, entry] of Object.entries(after)) {
      expect(entry.content).toBe(before[rel]?.content);
      expect(entry.mode, rel).toBe(entry.content === undefined ? 0o700 : 0o600);
    }
    expect(await readdir(o.s.stateRoot)).toEqual(["render"]);

    const rendered = await o.s.run(["render"]);
    expect(rendered.out).toContain("new passwords: none");
    expect(rendered.out).toContain("kept passwords: ann, bob");
    for (const [name, password] of Object.entries(o.passwords)) {
      expect(await read(join(o.dest, "secrets", `${name}.password`))).toBe(`${password}\n`);
      expect(await read(join(o.dest, "secrets", `${name}.env`))).toBe(`PASEO_PASSWORD=${password}\n`);
    }
  });

  it("the imported plan is the reviewed one: apply takes it without a new render", async () => {
    const o = await old();
    expect((await adopt(o)).code).toBe(0);
    const r = await o.s.run(["apply", "ann", ...YES]);
    expect(r.code).toBe(0);
    expect(o.s.runner.calls.length).toBeGreaterThan(0);
  });

  it("fills an empty default render directory", async () => {
    const o = await old();
    await mkdir(o.dest, { recursive: true });
    expect((await adopt(o)).code).toBe(0);
    expect((await o.s.run(["render"])).out).toContain("kept passwords: ann, bob");
  });

  it("with --force, a name that changes kind keeps the imported password, not a forgotten one", async () => {
    const o = await old([{ name: "ann", isolation: "unix-account", unixAccount: "svc-ann" }]);
    expect((await o.s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
    expect((await o.s.run(["add", "ann", "--shared"])).code).toBe(0);
    expect((await adopt(o, "--force")).code).toBe(0);
    expect((await o.s.run(["render"])).out).toContain("kept passwords: ann");
    expect((await read(join(o.dest, "secrets", "ann.password"))).trim()).toBe(o.passwords.ann);
  });

  it("with --force, forgets the staged rotation of a name that is gone or is someone else now, and only that", async () => {
    const account = (name: string, unixAccount: string) => ({ name, isolation: "unix-account", unixAccount });
    const first = [account("ann", "svc-ann"), account("bob", "svc-bob"), account("cy", "svc-cy")];
    const o = await old([account("ann", "svc-ann"), account("bob", "svc-bob-two")]);
    const before = await writeJson(join(o.s.root, "before.json"), cfg({ people: first }));
    expect((await o.s.run(["init", "--from", before])).code).toBe(0);
    for (const { name } of first) expect((await o.s.run(["password", name])).code).toBe(0);
    const staged = (name: string) => join(o.s.stateRoot, `password-${name}`, "secrets");
    const waiting = await tree(staged("ann"));

    // A refused import changes nothing, the staged rotations included.
    await chmod(join(o.dir, "secrets"), 0o755);
    expect((await adopt(o, "--force")).code).toBe(2);
    for (const { name } of first) expect(await exists(staged(name)), name).toBe(true);
    await chmod(join(o.dir, "secrets"), 0o700);

    const r = await adopt(o, "--force");
    expect(r.code).toBe(0);
    noSecret(o, r);
    expect(r.out).toContain("Deleted the staged password rotations of bob, cy");
    expect(await exists(staged("bob"))).toBe(false);
    expect(await exists(staged("cy"))).toBe(false);
    expect(await tree(staged("ann"))).toEqual(waiting);
    expect((await read(join(o.dest, "secrets", "bob.password"))).trim()).toBe(o.passwords.bob);
  });

  it("names people without a password in the old directory", async () => {
    const o = await old();
    await writeJson(o.config, cfg({ people: [{ name: "ann" }, { name: "bob" }, { name: "cy" }] }));
    const r = await adopt(o);
    expect(r.code).toBe(0);
    expect(r.out).toContain("the next render makes a new one: cy");
    const rendered = await o.s.run(["render"]);
    expect(rendered.out).toContain("new passwords: cy");
    expect(rendered.out).toContain("kept passwords: ann, bob");
  });
});

describe("what the import refuses", () => {
  const swapForLink = async (o: Old, rel: string) => {
    const moved = join(o.s.root, "moved");
    await rename(join(o.dir, rel), moved);
    await symlink(moved, join(o.dir, rel));
  };

  it.each(["secrets/ann.password", "secrets", "plan.json", "apply.sh", "files"])("a symbolic link at %s", async (rel) => {
    const o = await old();
    await swapForLink(o, rel);
    await refused(o, /symbolic link/);
  });

  it("a symbolic link as the directory itself, with or without a trailing slash", async () => {
    const o = await old();
    const alias = join(o.s.root, "alias");
    await symlink(o.dir, alias);
    await refused({ ...o, dir: alias }, /the directory itself is a symbolic link/);
    await refused({ ...o, dir: `${alias}/` }, /the directory itself is a symbolic link/);
  });

  it.each(["secrets/ann.env", "plan.json", "apply.sh"])("a second hard link to %s", async (rel) => {
    const o = await old();
    await link(join(o.dir, rel), join(o.s.root, "second"));
    await refused(o, /more than one hard link/);
  });

  it("files of another user", async () => {
    const o = await old();
    const before = await tree(o.dir);
    let committed = false;
    const uid = (process.getuid?.() ?? 0) + 1;
    const config = parseConfig(JSON.parse(await read(o.config)));
    await expect(importRenderDir(o.dir, o.dest, config, { uid, commit: async () => { committed = true; } })).rejects.toThrow(/belongs to another user/);
    expect(committed).toBe(false);
    expect(await exists(o.s.stateRoot)).toBe(false);
    expect(await tree(o.dir)).toEqual(before);
  });

  it.each([
    ["secrets", 0o750, /secrets can be accessed by other users/],
    ["secrets/ann.password", 0o640, /ann\.password can be accessed by other users/],
    ["secrets/bob.env", 0o604, /bob\.env can be accessed by other users/],
    ["", 0o775, /the directory itself can be changed by other users/],
    ["plan.json", 0o664, /plan\.json can be changed by other users/],
    ["files", 0o757, /files can be changed by other users/],
  ])("unsafe mode on %s (%o)", async (rel, mode, reason) => {
    const o = await old();
    await chmod(join(o.dir, rel), mode);
    await refused(o, reason);
  });

  it.each([
    ["secrets/ann.password", 70_000],
    ["apply.sh", 1024 * 1024 + 1],
    ["plan.json", 1024 * 1024 + 1],
  ])("an oversized %s", async (rel, size) => {
    const o = await old();
    await truncate(join(o.dir, rel), size); // sparse: takes no space
    await refused(o, /too large/);
  });

  it.each(["config.json", "secrets/eve.password", "secrets/ann.password.bak", "files/etc/extra", "notice-eve.md"])("an unexpected file %s", async (rel) => {
    const o = await old();
    await mkdir(join(o.dir, rel, ".."), { recursive: true });
    await writeFile(join(o.dir, rel), "synthetic\n", { mode: 0o600 });
    await refused(o, /is not something the render in plan\.json wrote/);
  });

  it("a directory where a file belongs", async () => {
    const o = await old();
    await rm(join(o.dir, "apply.sh"));
    await mkdir(join(o.dir, "apply.sh"));
    await refused(o, /apply\.sh is not something/);
  });

  it("a plan that is missing, unreadable or names paths outside the directory", async () => {
    const o = await old();
    const plan = JSON.parse(await read(join(o.dir, "plan.json")));
    const put = (text: string) => writeFile(join(o.dir, "plan.json"), text);
    await put("{nope");
    await refused(o, /not a plan written by render/);
    await put(JSON.stringify({ ...plan, steps: [{ id: "x", file: { path: "/../../escape", content: "x" } }] }));
    await refused(o, /not a plan written by render/);
    await rm(join(o.dir, "plan.json"));
    await refused(o, /plan\.json cannot be opened \(ENOENT\)/);
  });

  it("a password pair that render would not keep, without showing it", async () => {
    const o = await old();
    const file = (name: string) => join(o.dir, "secrets", name);
    await writeFile(file("ann.password"), "SHORT-SYN\n");
    expect((await refused(o, /does not hold a valid password/)).err).not.toContain("SHORT-SYN");
    await writeFile(file("ann.password"), "another-synthetic-value\n");
    expect((await refused(o, /ann\.env does not hold the same password/)).err).not.toContain("another-synthetic-value");
    await rm(file("ann.password"));
    await refused(o, /ann\.password is missing/);
  });

  it("a directory without any password", async () => {
    const o = await old();
    for (const name of await readdir(join(o.dir, "secrets"))) await rm(join(o.dir, "secrets", name));
    await refused(o, /holds no password/);
  });

  it("a revoke render: its password is a replacement", async () => {
    const o = await old();
    await rm(o.dir, { recursive: true });
    expect((await o.s.run(["revoke-plan", o.config, "ann", "--out", o.dir])).code).toBe(0);
    for (const [rel, e] of Object.entries(await tree(o.dir))) if (e.content === undefined && rel !== "secrets") await chmod(join(o.dir, rel), 0o755);
    await refused(o, /revoke plan/);
  });

  it("a person who is gone from the config, or is someone else there", async () => {
    const o = await old();
    await writeJson(o.config, cfg({ people: [{ name: "ann" }] }));
    await refused(o, /names bob, who is not in the config/);
    await writeJson(o.config, cfg({ people: [{ name: "ann" }, { name: "bob", isolation: "unix-account", unixAccount: "svc-bob" }] }));
    await refused(o, /describes bob with another mode or account/);
  });

  it("a destination that is not an empty directory", async () => {
    const o = await old();
    await mkdir(o.dest, { recursive: true });
    await writeFile(join(o.dest, "keep"), "mine");
    const r = await adopt(o);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/not an empty directory/);
    expect(await read(join(o.dest, "keep"))).toBe("mine");
    expect(await exists(o.s.configFile)).toBe(false);

    await rm(o.dest, { recursive: true });
    const elsewhere = join(o.s.root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, o.dest);
    expect((await adopt(o)).code).toBe(2);
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("a state or config directory inside the source, and changes nothing there", async () => {
    const o = await old();
    for (const env of [{ xdgStateHome: join(o.dir, "state") }, { xdgConfigHome: join(o.dir, "conf") }]) {
      const before = await tree(o.dir);
      const r = await o.s.run(["init", "--from", o.config, "--from-render", o.dir], { env: { ...o.s.env, ...env } });
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/lies inside/);
      expect(await tree(o.dir)).toEqual(before);
    }
  });

  it("being used without --from, or with another --config", async () => {
    const o = await old();
    expect((await o.s.run(["init", "--listen", "127.0.0.1", "--from-render", o.dir])).err).toMatch(/needs --from/);
    const other = join(o.s.root, "other.json");
    const r = await adopt(o, "--config", other);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/default config/);
    expect(await exists(other)).toBe(false);
    expect(await exists(o.dest)).toBe(false);
  });
});

describe("a failure part way", () => {
  it("while the copy is written leaves nothing behind", async () => {
    const o = await old();
    fault.match = /\.render-import-.*\/bob\.env$/;
    await refused(o, /ENOSPC/, 1);
    expect(fault.hits).toBe(1);
    fault.match = undefined;
    expect((await adopt(o)).code).toBe(0);
  });

  it("while the config is written takes the imported directory away again", async () => {
    const o = await old();
    fault.match = /\.paseo-users-.*\.tmp$/;
    await refused(o, /ENOSPC/, 1);
    expect(fault.hits).toBe(1);
  });

  it("content that appears in the destination meanwhile is kept, and the import is refused", async () => {
    const o = await old();
    // While the copy is being written: after the first look at the destination, before the rename.
    fault.match = /\.render-import-.*\/bob\.env$/;
    fault.instead = async () => {
      await mkdir(o.dest);
      await writeFile(join(o.dest, "keep"), "mine");
    };
    const r = await adopt(o);
    expect(fault.hits).toBe(1);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/not an empty directory/);
    expect(await exists(o.s.configFile)).toBe(false);
    expect(await readdir(o.s.stateRoot)).toEqual(["render"]);
    expect(await read(join(o.dest, "keep"))).toBe("mine");
  });
});

describe("plain init --from", () => {
  it("still copies the config only, and warns that the next render makes new passwords", async () => {
    const o = await old();
    const r = await o.s.run(["init", "--from", o.config]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(`Wrote ${o.s.configFile} (mode 0600). The host was not changed.\nAdopted as it is. Next: paseo-users plan\n`);
    expect(r.err).toMatch(/Warning: only the config was copied/);
    expect(r.err).toMatch(/NEW password at the next render, and apply would install it/);
    expect(r.err).toContain("--from-render");
    expect(await exists(o.dest)).toBe(false);
    // The printed way out works.
    expect((await adopt(o, "--force")).code).toBe(0);
    expect((await o.s.run(["render"])).out).toContain("kept passwords: ann, bob");
  });

  it("with --config it points to --out instead, and init without --from does not warn", async () => {
    const o = await old();
    const r = await o.s.run(["init", "--from", o.config, "--config", join(o.s.root, "other.json")]);
    expect(r.err).toContain("--out <old render directory>");
    expect(r.err).not.toContain("--from-render");
    expect((await o.s.run(["init", "--listen", "127.0.0.1"])).err).toBe("");
  });
});
