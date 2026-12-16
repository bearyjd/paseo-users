import { chmod, link, lstat, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { generateOperatorKey, signRequest, type PasswordAction, type SignRequest } from "../../server/people/operator-signature.js";
import { readPasswordPreview, runPasswordConfirm } from "../../server/people/password-preview.js";
import { parseSignArgs, signCommand } from "../../server/people/sign-command.js";
import { readConfigSnapshot } from "../../server/people/store.js";
import { sandbox } from "./cli-helpers.js";

const NOW = 1_800_000_000;
const NONCE = "0123456789abcdef0123456789abcdef";
const operator = generateOperatorKey();
const stranger = generateOperatorKey();
const now = () => NOW;
const OLD = "PASEO_PASSWORD=old-synthetic-password-0001\n";

async function ready(opts: { key?: string | null; envText?: string | null } = {}) {
  const s = await sandbox();
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
  const key = opts.key === undefined ? operator.publicKeyHex : opts.key;
  // The sandbox's detected home is a fake path; keep the password files inside the temp directory.
  const raw = JSON.parse(await readFile(s.configFile, "utf8"));
  await writeFile(s.configFile, `${JSON.stringify({ ...raw, userHome: s.env.home, ...(key !== null ? { operatorKey: key } : {}) }, null, 2)}\n`, { mode: 0o600 });
  const ctx = parseConfig(JSON.parse(await readFile(s.configFile, "utf8")));
  const env = join(ctx.homeBase, "ann.env");
  if (opts.envText !== null) {
    await mkdir(ctx.homeBase, { recursive: true, mode: 0o700 });
    await writeFile(env, opts.envText ?? OLD, { mode: 0o600 });
    await chmod(env, 0o600);
  }
  return { s, env, backup: `${env}.bak` };
}

async function previewToken(s: Awaited<ReturnType<typeof ready>>["s"], action: PasswordAction, person = "ann"): Promise<SignRequest> {
  const p = await readPasswordPreview(s.env, { person }, { now, nonce: () => NONCE });
  if (p.state !== "ready") throw new Error(`preview was ${p.state}`);
  const key = action === "password-rotate" ? "rotate" : action === "password-rollback" ? "rollback" : "keep";
  const challenge = p.sign?.[key];
  if (!challenge) throw new Error(`no ${key} challenge offered`);
  return parseSignArgs(challenge.command.split(" ").slice(2));
}
const signed = (r: SignRequest, k = operator) => signRequest(k.privateKeyPem, r);

describe("password preview", () => {
  it("offers only rotate when there is no backup, and only rollback and keep when there is", async () => {
    const { s, backup } = await ready();
    const before = await readPasswordPreview(s.env, { person: "ann" }, { now, nonce: () => NONCE });
    expect(before).toMatchObject({ state: "ready", hasBackup: false, enforcement: "none" });
    if (before.state === "ready") expect(Object.keys(before.sign ?? {})).toEqual(["rotate"]);
    const request = await previewToken(s, "password-rotate");
    expect((await runPasswordConfirm(s.env, request, signed(request), { now })).state).toBe("applied");
    const after = await readPasswordPreview(s.env, { person: "ann" }, { now, nonce: () => NONCE });
    if (after.state === "ready") expect(Object.keys(after.sign ?? {}).sort()).toEqual(["keep", "rollback"]);
    expect((await lstat(backup)).isFile()).toBe(true);
  });

  it("returns no password, hash, path or file name", async () => {
    const { s, env } = await ready();
    const text = JSON.stringify(await readPasswordPreview(s.env, { person: "ann" }, { now, nonce: () => NONCE }));
    expect(text).not.toContain("old-synthetic-password");
    expect(text).not.toContain(env);
    expect(text).not.toMatch(/\.env/);
  });

  it("offers no signing when no operator key is set", async () => {
    const { s } = await ready({ key: null });
    const p = await readPasswordPreview(s.env, { person: "ann" });
    expect(p).toMatchObject({ state: "ready" });
    if (p.state === "ready") expect(p.sign).toBeUndefined();
  });

  it("reports unknown people and files that are not as expected, without detail", async () => {
    const { s } = await ready();
    expect(await readPasswordPreview(s.env, { person: "nobody" })).toEqual({ state: "unknown-person" });
    expect(await readPasswordPreview((await ready({ envText: null })).s.env, { person: "ann" })).toEqual({ state: "unsupported" });
  });
});

describe("rotating", () => {
  it("writes a new random password, keeps the old file as the backup, and never returns the password", async () => {
    const { s, env, backup } = await ready();
    const request = await previewToken(s, "password-rotate");
    const result = await runPasswordConfirm(s.env, request, signed(request), { now });
    expect(result).toEqual({ state: "applied", action: "password-rotate", hasBackup: true, enforcement: "operator-signature" });
    expect(JSON.stringify(result)).not.toMatch(/PASEO_PASSWORD|password=/i);

    const fresh = await readFile(env, "utf8");
    expect(fresh).toMatch(/^PASEO_PASSWORD=[A-Za-z0-9_-]{32}\n$/);
    expect(fresh).not.toBe(OLD);
    expect(await readFile(backup, "utf8")).toBe(OLD);
    expect((await lstat(env)).mode & 0o777).toBe(0o600);
    expect((await lstat(backup)).mode & 0o777).toBe(0o600);
    expect((await readdir(join(env, ".."))).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("does not change the configuration", async () => {
    const { s } = await ready();
    const before = (await readConfigSnapshot(s.configFile)).revision;
    const request = await previewToken(s, "password-rotate");
    await runPasswordConfirm(s.env, request, signed(request), { now });
    expect((await readConfigSnapshot(s.configFile)).revision).toBe(before);
  });

  it("cannot be replayed: the same signature is refused once the files have changed", async () => {
    const { s, env } = await ready();
    const request = await previewToken(s, "password-rotate");
    const signature = signed(request);
    expect((await runPasswordConfirm(s.env, request, signature, { now })).state).toBe("applied");
    const afterFirst = await readFile(env, "utf8");
    expect(await runPasswordConfirm(s.env, request, signature, { now })).toEqual({ state: "refused", reason: "stale" });
    expect(await readFile(env, "utf8")).toBe(afterFirst);
  });

  it("refuses a second rotation while one waits to be kept or rolled back", async () => {
    const { s, env, backup } = await ready();
    const first = await previewToken(s, "password-rotate");
    await runPasswordConfirm(s.env, first, signed(first), { now });
    // A rotate request built against the new file state, as if the screen had offered it.
    const stateless = parseSignArgs(signCommand({ ...first, change: { action: "password-rotate", person: "ann", state: (await state(s.env)) } }).split(" ").slice(2));
    expect(await runPasswordConfirm(s.env, stateless, signed(stateless), { now })).toMatchObject({ state: "refused", reason: "invalid" });
    expect(await readFile(backup, "utf8")).toBe(OLD);
    expect(await readFile(env, "utf8")).toMatch(/^PASEO_PASSWORD=[A-Za-z0-9_-]{32}\n$/);
  });
});

async function state(env: Awaited<ReturnType<typeof ready>>["s"]["env"]): Promise<string> {
  const p = await readPasswordPreview(env, { person: "ann" }, { now, nonce: () => NONCE });
  if (p.state !== "ready") throw new Error("not ready");
  const request = parseSignArgs((p.sign?.keep ?? p.sign?.rotate)!.command.split(" ").slice(2));
  return (request.change as { state: string }).state;
}

describe("rolling back and keeping", () => {
  it("roll back restores the old password and removes the backup", async () => {
    const { s, env, backup } = await ready();
    const rotate = await previewToken(s, "password-rotate");
    await runPasswordConfirm(s.env, rotate, signed(rotate), { now });
    const rollback = await previewToken(s, "password-rollback");
    expect(await runPasswordConfirm(s.env, rollback, signed(rollback), { now })).toMatchObject({ state: "applied", action: "password-rollback", hasBackup: false });
    expect(await readFile(env, "utf8")).toBe(OLD);
    await expect(lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keep deletes the backup and leaves the new password", async () => {
    const { s, env, backup } = await ready();
    const rotate = await previewToken(s, "password-rotate");
    await runPasswordConfirm(s.env, rotate, signed(rotate), { now });
    const fresh = await readFile(env, "utf8");
    const keep = await previewToken(s, "password-keep");
    expect(await runPasswordConfirm(s.env, keep, signed(keep), { now })).toMatchObject({ state: "applied", action: "password-keep", hasBackup: false });
    expect(await readFile(env, "utf8")).toBe(fresh);
    await expect(lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses rollback and keep when there is no backup", async () => {
    const { s } = await ready();
    const base = await previewToken(s, "password-rotate");
    for (const action of ["password-rollback", "password-keep"] as const) {
      const request: SignRequest = { ...base, change: { action, person: "ann", state: (base.change as { state: string }).state } };
      expect(await runPasswordConfirm(s.env, request, signed(request), { now })).toMatchObject({ state: "refused", reason: "invalid" });
    }
  });
});

describe("a used signature never works again", () => {
  it("a rotation signature cannot be replayed after a rollback", async () => {
    const { s, env } = await ready();
    const rotate = await previewToken(s, "password-rotate");
    const rotateSignature = signed(rotate);
    expect((await runPasswordConfirm(s.env, rotate, rotateSignature, { now })).state).toBe("applied");
    const rollback = await previewToken(s, "password-rollback");
    expect((await runPasswordConfirm(s.env, rollback, signed(rollback), { now })).state).toBe("applied");
    expect(await readFile(env, "utf8")).toBe(OLD);
    // The files hold the old password again, but they are not the files the first signature named.
    expect(await runPasswordConfirm(s.env, rotate, rotateSignature, { now })).toEqual({ state: "refused", reason: "stale" });
    expect(await readFile(env, "utf8")).toBe(OLD);
  });

  it("a rollback or keep signature cannot be replayed after a second rotation", async () => {
    const { s } = await ready();
    const first = await previewToken(s, "password-rotate");
    await runPasswordConfirm(s.env, first, signed(first), { now });
    const keep = await previewToken(s, "password-keep");
    const keepSignature = signed(keep);
    await runPasswordConfirm(s.env, keep, keepSignature, { now });
    const second = await previewToken(s, "password-rotate");
    await runPasswordConfirm(s.env, second, signed(second), { now });
    expect(await runPasswordConfirm(s.env, keep, keepSignature, { now })).toEqual({ state: "refused", reason: "stale" });
  });
});

describe("an interrupted rotation does not strand the person", () => {
  it("a backup next to an unchanged password file can be kept or rolled back", async () => {
    const { s, env, backup } = await ready();
    await writeFile(backup, OLD, { mode: 0o600 });
    const p = await readPasswordPreview(s.env, { person: "ann" }, { now, nonce: () => NONCE });
    expect(p).toMatchObject({ state: "ready", hasBackup: true });
    const keep = await previewToken(s, "password-keep");
    expect((await runPasswordConfirm(s.env, keep, signed(keep), { now })).state).toBe("applied");
    expect(await readFile(env, "utf8")).toBe(OLD);
    await expect(lstat(backup)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("refusals change nothing", () => {
  const untouched = async (r: Awaited<ReturnType<typeof ready>>) => ({ env: await readFile(r.env, "utf8"), backup: await lstat(r.backup).then(() => true, () => false) });

  it("a wrong key, an expired request, a bad signature and no key", async () => {
    const r = await ready();
    const request = await previewToken(r.s, "password-rotate");
    const before = await untouched(r);
    expect(await runPasswordConfirm(r.s.env, request, signed(request, stranger), { now })).toMatchObject({ reason: "bad-signature" });
    expect(await runPasswordConfirm(r.s.env, request, signed(request), { now: () => NOW + 4000 })).toMatchObject({ reason: "expired" });
    expect(await runPasswordConfirm(r.s.env, request, "0".repeat(128), { now })).toMatchObject({ reason: "bad-signature" });
    const keyless = await ready({ key: null });
    const k = await previewToken(keyless.s, "password-rotate").catch(() => undefined);
    expect(k).toBeUndefined();
    expect(await untouched(r)).toEqual(before);
  });

  it("a signature for a different action or person does not carry over", async () => {
    const r = await ready();
    const request = await previewToken(r.s, "password-rotate");
    const signature = signed(request);
    const other: SignRequest = { ...request, change: { action: "password-keep", person: "ann", state: (request.change as { state: string }).state } };
    expect(await runPasswordConfirm(r.s.env, other, signature, { now })).toMatchObject({ reason: "bad-signature" });
    const wrongPerson: SignRequest = { ...request, change: { action: "password-rotate", person: "bob", state: (request.change as { state: string }).state } };
    expect(await runPasswordConfirm(r.s.env, wrongPerson, signature, { now })).toMatchObject({ state: "refused" });
    await expect(lstat(r.backup)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("a stale configuration revision", async () => {
    const r = await ready();
    const request = await previewToken(r.s, "password-rotate");
    const raw = JSON.parse(await readFile(r.s.configFile, "utf8"));
    await writeFile(r.s.configFile, `${JSON.stringify({ ...raw, webUi: true }, null, 2)}\n`, { mode: 0o600 });
    expect(await runPasswordConfirm(r.s.env, request, signed(request), { now })).toEqual({ state: "refused", reason: "stale" });
    expect(await readFile(r.env, "utf8")).toBe(OLD);
  });

  it("a password file that changed after the preview", async () => {
    const r = await ready();
    const request = await previewToken(r.s, "password-rotate");
    await writeFile(`${r.env}.new`, OLD, { mode: 0o600 });
    const { rename } = await import("node:fs/promises");
    await rename(`${r.env}.new`, r.env);
    expect(await runPasswordConfirm(r.s.env, request, signed(request), { now })).toEqual({ state: "refused", reason: "stale" });
  });
});

describe("files that are not as expected are never touched", () => {
  const cases: [string, (r: Awaited<ReturnType<typeof ready>>) => Promise<void>][] = [
    ["extra variables in the file", async (r) => writeFile(r.env, `${OLD}OTHER=1\n`, { mode: 0o600 })],
    ["a mode other than 0600", async (r) => chmod(r.env, 0o640)],
    ["a hard link to another name", async (r) => link(r.env, `${r.env}.other`)],
    ["a symbolic link", async (r) => { const { rename } = await import("node:fs/promises"); await rename(r.env, `${r.env}.real`); await symlink(`${r.env}.real`, r.env); }],
  ];
  for (const [name, mutate] of cases) {
    it(`refuses rotation with ${name}`, async () => {
      const r = await ready();
      await mutate(r);
      const p = await readPasswordPreview(r.s.env, { person: "ann" }, { now, nonce: () => NONCE });
      // Either the preview already says "unsupported", or a request built anyway is refused. Nothing is written.
      if (p.state === "ready") {
        const request = parseSignArgs(p.sign!.rotate!.command.split(" ").slice(2));
        expect(await runPasswordConfirm(r.s.env, request, signed(request), { now })).toMatchObject({ state: "refused" });
      } else {
        expect(p).toEqual({ state: "unsupported" });
      }
      await expect(lstat(r.backup)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }

  it("only a plain shared person's password can be changed", async () => {
    const r = await ready();
    const request = await previewToken(r.s, "password-rotate");
    const unknown: SignRequest = { ...request, change: { action: "password-rotate", person: "zed", state: (request.change as { state: string }).state } };
    expect(await runPasswordConfirm(r.s.env, unknown, signed(unknown), { now })).toMatchObject({ state: "refused", reason: "invalid" });
  });
});

describe("the sign command", () => {
  it("round-trips and shows the change in words", async () => {
    const r = await ready();
    const request = await previewToken(r.s, "password-rotate");
    const command = signCommand(request);
    expect(command).toMatch(/^paseo-users sign password-rotate ann --state [0-9a-f]{64} --revision [0-9a-f]{64} --expires \d+ --nonce [0-9a-f]{32}$/);
    expect(parseSignArgs(command.split(" ").slice(2))).toEqual(request);
  });

  it("refuses password flags that do not belong", () => {
    const base = ["password-rotate", "ann", "--revision", "a".repeat(64), "--expires", "1800000100", "--nonce", NONCE];
    expect(() => parseSignArgs(base)).toThrow(/--state is required/);
    expect(() => parseSignArgs([...base, "--state", "b".repeat(64), "--hostnames", "x.test"])).toThrow();
    expect(() => parseSignArgs(["hostnames", "ann", "--clear", "--state", "b".repeat(64), "--revision", "a".repeat(64), "--expires", "1800000100", "--nonce", NONCE])).toThrow(/only applies to password/);
  });
});
