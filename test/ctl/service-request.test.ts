import { readFile, rm, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { generateOperatorKey, signRequest, verifyRequest } from "../../server/people/operator-signature.js";
import { advanceGeneration, ensureRequestState, requestStatePath } from "../../server/people/request-state.js";
import {
  SERVICE_PREFIX,
  checkServiceRequestAtLock,
  serviceSigningMessage,
  signServiceRequest,
  unitStateFingerprint,
  verifyServiceRequest,
  type ServiceRequest,
  type TargetState,
} from "../../server/people/service-request.js";
import { readConfigSnapshot } from "../../server/people/store.js";
import { sandbox } from "./cli-helpers.js";

const NOW = 1_800_000_000;
const NONCE = "0123456789abcdef0123456789abcdef";
const operator = generateOperatorKey();
const stranger = generateOperatorKey();
const TARGET: TargetState = { generation: 0, unitPath: "/home/x/.config/systemd/user/paseo-ann.service", unitMtimeMs: 1_700_000_000_000, activeState: "active", fileIdentity: "b".repeat(64) };
const STATE = unitStateFingerprint(TARGET);
const reads = () => {
  const calls: string[] = [];
  return { calls, read: async (person: string) => { calls.push(person); return STATE as string | undefined; } };
};

/** A configured sandbox with ann (shared), the operator key and the request state. */
async function ready(operatorKey: string | null = operator.publicKeyHex) {
  const s = await sandbox();
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
  if (operatorKey !== null) {
    const raw = JSON.parse(await readFile(s.configFile, "utf8"));
    await writeFile(s.configFile, `${JSON.stringify({ ...raw, operatorKey }, null, 2)}\n`, { mode: 0o600 });
  }
  const installation = await ensureRequestState(s.configFile);
  const request = async (over: Partial<ServiceRequest> = {}): Promise<ServiceRequest> => ({
    action: "restart", person: "ann", installationId: installation.installationId, generation: 0,
    revision: (await readConfigSnapshot(s.configFile)).revision, state: STATE, expires: NOW + 120, nonce: NONCE, ...over,
  });
  return { s, request, installation };
}
const refused = async (promise: Promise<unknown>) => promise.then(() => "accepted", (e) => (e as { code?: string }).code ?? String(e));

describe("the target fingerprint", () => {
  it("is stable and changes with every field", () => {
    expect(unitStateFingerprint(TARGET)).toBe(STATE);
    expect(STATE).toMatch(/^[0-9a-f]{64}$/);
    const variants: TargetState[] = [
      { ...TARGET, generation: 1 }, { ...TARGET, unitPath: "/home/x/.config/systemd/user/paseo-bob.service" }, { ...TARGET, unitMtimeMs: TARGET.unitMtimeMs + 1 },
      { ...TARGET, activeState: "inactive" }, { ...TARGET, fileIdentity: "c".repeat(64) }, { ...TARGET, fileIdentity: "absent" },
    ];
    for (const v of variants) expect(unitStateFingerprint(v)).not.toBe(STATE);
    expect(new Set(variants.map(unitStateFingerprint)).size).toBe(variants.length);
  });
  it("refuses values it does not accept", () => {
    for (const bad of [{ unitPath: "relative.service" }, { unitPath: "/a/../b" }, { unitPath: "/a b" }, { unitMtimeMs: -1 }, { generation: 1.5 }, { fileIdentity: "secret" }, { activeState: "weird" as never }]) {
      expect(() => unitStateFingerprint({ ...TARGET, ...bad })).toThrow();
    }
  });
});

describe("the signed message", () => {
  it("has a fixed layout of validated fields and its own prefix", async () => {
    const { request } = await ready();
    const r = await request();
    const lines = serviceSigningMessage(r).toString("utf8").split("\n");
    expect(lines[0]).toBe(SERVICE_PREFIX);
    expect(lines.slice(1, -1).map((l) => l.split(":")[0])).toEqual(["action", "installation", "person", "mode", "generation", "revision", "state", "expires", "nonce"]);
    expect(lines).toContain("mode: same-user");
    expect(SERVICE_PREFIX).not.toBe("paseo-users confirm v1");
  });

  it("is bound to every field: changing any one breaks the signature", async () => {
    const { request } = await ready();
    const r = await request();
    const signature = signServiceRequest(operator.privateKeyPem, r);
    verifyServiceRequest(operator.publicKeyHex, r, signature, NOW);
    const changes: Array<Partial<ServiceRequest>> = [
      { action: "revoke" }, { person: "bob" }, { installationId: "f".repeat(32) }, { generation: 1 },
      { revision: "e".repeat(64) }, { state: "d".repeat(64) }, { expires: r.expires + 1 }, { nonce: "f".repeat(32) },
    ];
    for (const change of changes) {
      expect(() => verifyServiceRequest(operator.publicKeyHex, { ...r, ...change }, signature, NOW)).toThrow(/signature does not match/);
    }
  });

  it("cannot be swapped with a People change signature, in either direction", async () => {
    const { request } = await ready();
    const r = await request();
    const service = signServiceRequest(operator.privateKeyPem, r);
    const change = { revision: r.revision, expires: r.expires, nonce: r.nonce, change: { action: "hostnames" as const, person: "ann", hostnames: [] } };
    expect(() => verifyRequest(operator.publicKeyHex, change, service, NOW)).toThrow(/signature does not match/);
    expect(() => verifyServiceRequest(operator.publicKeyHex, r, signRequest(operator.privateKeyPem, change), NOW)).toThrow(/signature does not match/);
  });

  it("refuses malformed fields before anything is signed", async () => {
    const { request } = await ready();
    const r = await request();
    for (const bad of [{ action: "restart; rm" as never }, { person: "Ann" }, { installationId: "short" }, { generation: -1 }, { revision: "x" }, { state: "x" }, { nonce: "x" }, { expires: 0 }]) {
      expect(() => serviceSigningMessage({ ...r, ...bad })).toThrow();
      expect(() => signServiceRequest(operator.privateKeyPem, { ...r, ...bad })).toThrow();
    }
  });
});

describe("checking a signed request under the lock", () => {
  it("accepts a good request and changes nothing", async () => {
    const { s, request } = await ready();
    const r = await request();
    const sig = signServiceRequest(operator.privateKeyPem, r);
    const before = [await readFile(s.configFile), await readFile(requestStatePath(s.configFile))];
    const target = reads();
    await checkServiceRequestAtLock(s.configFile, r, sig, NOW, target.read);
    expect(target.calls).toEqual(["ann"]);
    expect((await readFile(s.configFile)).equals(before[0] as Buffer)).toBe(true);
    expect((await readFile(requestStatePath(s.configFile))).equals(before[1] as Buffer)).toBe(true);
  });

  it("works for a revoke too", async () => {
    const { s, request } = await ready();
    const r = await request({ action: "revoke" });
    await checkServiceRequestAtLock(s.configFile, r, signServiceRequest(operator.privateKeyPem, r), NOW, reads().read);
  });

  it("refuses with a named reason for each kind of failure, and never reads the target when the signature is bad", async () => {
    const { s, request, installation } = await ready();
    const good = await request();
    const sign = (r: ServiceRequest, key = operator.privateKeyPem) => signServiceRequest(key, r);
    const run = (r: ServiceRequest, sig: string, read = reads().read, now = NOW) => refused(checkServiceRequestAtLock(s.configFile, r, sig, now, read));

    expect(await run(good, sign(good, stranger.privateKeyPem))).toBe("bad-signature");
    expect(await run(good, "0".repeat(128))).toBe("bad-signature");
    expect(await run(good, sign(good), undefined, NOW + 1000)).toBe("expired");
    const far = await request({ expires: NOW + 7200 });
    expect(await run(far, sign(far))).toBe("malformed");
    // an unsigned or wrongly signed caller learns nothing about the installation or generation, and the target is not read
    const wrongInstall = await request({ installationId: "a".repeat(32), generation: 9 });
    const probe = reads();
    expect(await run(wrongInstall, sign(wrongInstall, stranger.privateKeyPem), probe.read)).toBe("bad-signature");
    expect(probe.calls).toEqual([]);

    const otherInstall = await request({ installationId: "a".repeat(32) });
    expect(await run(otherInstall, sign(otherInstall))).toBe("stale");
    expect(await run(wrongInstall, sign(wrongInstall))).toBe("stale");
    const wrongGeneration = await request({ generation: 1 });
    expect(await run(wrongGeneration, sign(wrongGeneration))).toBe("stale");
    const changedTarget = await request({ state: "9".repeat(64) });
    expect(await run(changedTarget, sign(changedTarget))).toBe("stale");
    expect(await run(good, sign(good), async () => undefined)).toBe("invalid");
    const unknown = await request({ person: "nobody" });
    expect(await run(unknown, sign(unknown))).toBe("invalid");

    // a generation that has moved on refuses the old request, even though everything else matches
    await advanceGeneration(s.configFile, "ann", 0);
    expect(await run(good, sign(good))).toBe("stale");
    expect(installation.installationId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("refuses when the configuration changed since the preview", async () => {
    const { s, request } = await ready();
    const r = await request();
    const raw = JSON.parse(await readFile(s.configFile, "utf8"));
    await writeFile(s.configFile, `${JSON.stringify({ ...raw, listenAddress: "127.0.0.2" }, null, 2)}\n`, { mode: 0o600 });
    expect(await refused(checkServiceRequestAtLock(s.configFile, r, signServiceRequest(operator.privateKeyPem, r), NOW, reads().read))).toBe("stale");
  });

  it("refuses without an operator key", async () => {
    const { s, request } = await ready(null);
    const r = await request();
    expect(await refused(checkServiceRequestAtLock(s.configFile, r, signServiceRequest(operator.privateKeyPem, r), NOW, reads().read))).toBe("no-key");
  });

  it("refuses when the request state is missing or damaged, and leaves it alone", async () => {
    const { s, request } = await ready();
    const r = await request();
    const sig = signServiceRequest(operator.privateKeyPem, r);
    await writeFile(requestStatePath(s.configFile), "not json", { mode: 0o600 });
    expect(await refused(checkServiceRequestAtLock(s.configFile, r, sig, NOW, reads().read))).toBe("invalid");
    expect(await readFile(requestStatePath(s.configFile), "utf8")).toBe("not json");
    await rm(requestStatePath(s.configFile));
    expect(await refused(checkServiceRequestAtLock(s.configFile, r, sig, NOW, reads().read))).toBe("invalid");
  });

  it("refuses a person who is not a plain shared person", async () => {
    const { s, request } = await ready();
    const raw = JSON.parse(await readFile(s.configFile, "utf8"));
    raw.people.push({ name: "bob", isolation: "unix-account", unixAccount: "bobacct" });
    await writeFile(s.configFile, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
    const r = await request({ person: "bob" });
    expect(await refused(checkServiceRequestAtLock(s.configFile, r, signServiceRequest(operator.privateKeyPem, r), NOW, reads().read))).toBe("invalid");
  });
});
