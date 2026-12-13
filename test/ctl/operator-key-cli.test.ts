import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runConfirm } from "../../server/people/confirm-rpc.js";
import { readHostnamesPreview } from "../../server/people/hostnames-preview.js";
import { signCommand } from "../../server/people/sign-command.js";
import { readConfigSnapshot } from "../../server/people/store.js";
import { sandbox, type Sandbox } from "./cli-helpers.js";

const NONCE = "0123456789abcdef0123456789abcdef";
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function configured(stdin: string[] = []): Promise<Sandbox> {
  const s = await sandbox({ stdin });
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
  return s;
}
const keyFile = (s: Sandbox) => join(s.root, "laptop", "operator.key");
const publicKeyOf = (out: string) => /Public key: ([0-9a-f]{64})/.exec(out)?.[1] as string;

describe("keygen", () => {
  it("writes a 0600 key, prints the public key, and never overwrites", async () => {
    const s = await sandbox();
    const r = await s.run(["keygen", "--out", keyFile(s)]);
    expect(r.code).toBe(0);
    expect(publicKeyOf(r.out)).toMatch(/^[0-9a-f]{64}$/);
    expect(r.out).not.toContain("PRIVATE KEY");
    expect(((await stat(keyFile(s))).mode & 0o777).toString(8)).toBe("600");
    const before = await readFile(keyFile(s), "utf8");
    const again = await s.run(["keygen", "--out", keyFile(s)]);
    expect(again.code).not.toBe(0);
    expect(await readFile(keyFile(s), "utf8")).toBe(before);
  });
});

describe("keygen --out", () => {
  it("does not change the mode of a folder that already exists", async () => {
    const s = await sandbox();
    const dir = join(s.root, "shared-dir");
    await mkdir(dir, { mode: 0o755 });
    await chmod(dir, 0o755);
    expect((await s.run(["keygen", "--out", join(dir, "k.key")])).code).toBe(0);
    expect(((await stat(dir)).mode & 0o777).toString(8)).toBe("755");
  });
});

describe("operator-key", () => {
  it("shows none, sets, refuses a change without --replace, replaces, and clears", async () => {
    const s = await configured();
    const a = publicKeyOf((await s.run(["keygen", "--out", keyFile(s)])).out);
    const b = publicKeyOf((await s.run(["keygen", "--out", `${keyFile(s)}2`])).out);
    expect((await s.run(["operator-key"])).out).toContain("No operator key");
    expect((await s.run(["operator-key", a])).code).toBe(0);
    expect((await s.run(["operator-key"])).out).toContain(a);
    expect((await s.run(["operator-key", b])).code).not.toBe(0);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).operatorKey).toBe(a);
    expect((await s.run(["operator-key", b, "--replace"])).code).toBe(0);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).operatorKey).toBe(b);
    expect((await s.run(["operator-key", "--clear"])).code).toBe(0);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).operatorKey).toBeUndefined();
  });

  it("refuses a value that is not a public key", async () => {
    const s = await configured();
    for (const bad of ["abc", "G".repeat(64), "A".repeat(64)]) expect((await s.run(["operator-key", bad])).code).not.toBe(0);
    expect(JSON.parse(await readFile(s.configFile, "utf8")).operatorKey).toBeUndefined();
  });
});

describe("sign, end to end", () => {
  it("signs a previewed hostnames change that the host then applies", async () => {
    const s = await configured(["yes"]);
    const pub = publicKeyOf((await s.run(["keygen", "--out", keyFile(s)])).out);
    expect((await s.run(["operator-key", pub])).code).toBe(0);

    const preview = await readHostnamesPreview(s.env, { person: "ann", hostnames: ["ann.example.test"] }, { now: nowSeconds, nonce: () => NONCE });
    expect(preview.state).toBe("ready");
    const sign = preview.state === "ready" ? preview.sign : undefined;
    expect(sign).toBeDefined();
    const argv = (sign as { command: string }).command.split(" ").slice(1);
    const r = await s.run([...argv, "--key", keyFile(s)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("You are about to approve");
    const signature = /([0-9a-f]{128})\s*$/.exec(r.out)?.[1] as string;
    expect(signature).toBeDefined();

    const request = { revision: (await readConfigSnapshot(s.configFile)).revision, expires: (sign as { expires: number }).expires, nonce: NONCE, change: { action: "hostnames" as const, person: "ann", hostnames: ["ann.example.test"] } };
    const done = await runConfirm(s.env, request, signature, { now: nowSeconds });
    expect(done.state).toBe("applied");
  });

  it("refuses without confirmation, with an expired request, a loose key file, or no key", async () => {
    const s = await configured(["no"]);
    await s.run(["keygen", "--out", keyFile(s)]);
    const fresh = signCommand({ revision: "a".repeat(64), expires: nowSeconds() + 100, nonce: NONCE, change: { action: "hostnames", person: "ann", hostnames: ["ann.example.test"] } }).split(" ").slice(1);
    const stale = signCommand({ revision: "a".repeat(64), expires: nowSeconds() - 1, nonce: NONCE, change: { action: "hostnames", person: "ann", hostnames: ["ann.example.test"] } }).split(" ").slice(1);

    const declined = await s.run([...fresh, "--key", keyFile(s)]);
    expect(declined.code).not.toBe(0);
    expect(declined.out).not.toMatch(/[0-9a-f]{128}/);
    expect((await s.run([...stale, "--key", keyFile(s), "--yes"])).code).not.toBe(0);
    expect((await s.run([...fresh, "--key", join(s.root, "missing.key"), "--yes"])).code).not.toBe(0);

    await chmod(keyFile(s), 0o644);
    const loose = await s.run([...fresh, "--key", keyFile(s), "--yes"]);
    expect(loose.code).not.toBe(0);
    expect(loose.out).not.toMatch(/[0-9a-f]{128}/);

    await chmod(keyFile(s), 0o600);
    await writeFile(keyFile(s), "not a key", { mode: 0o600 });
    expect((await s.run([...fresh, "--key", keyFile(s), "--yes"])).code).not.toBe(0);
  });
});
