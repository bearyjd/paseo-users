import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { runConfirm } from "../../server/people/confirm-rpc.js";
import { generateOperatorKey, signRequest, type SignRequest } from "../../server/people/operator-signature.js";
import { readHostnamesPreview } from "../../server/people/hostnames-preview.js";
import { readAddPersonPreview } from "../../server/people/add-preview.js";
import { readConfigSnapshot } from "../../server/people/store.js";
import { sandbox } from "./cli-helpers.js";

const NOW = 1_800_000_000;
const NONCE = "0123456789abcdef0123456789abcdef";
const operator = generateOperatorKey();
const stranger = generateOperatorKey();

/** A configured sandbox: ann (shared), and the operator key stored in the config. */
async function ready(publicKeyHex: string | null = operator.publicKeyHex) {
  const s = await sandbox();
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
  if (publicKeyHex !== null) {
    const raw = JSON.parse(await readFile(s.configFile, "utf8"));
    await writeFile(s.configFile, `${JSON.stringify({ ...raw, operatorKey: publicKeyHex }, null, 2)}\n`, { mode: 0o600 });
  }
  return s;
}
const hostnamesRequest = async (file: string, hostnames: string[], over: Partial<SignRequest> = {}): Promise<SignRequest> => ({
  revision: (await readConfigSnapshot(file)).revision, expires: NOW + 120, nonce: NONCE,
  change: { action: "hostnames", person: "ann", hostnames }, ...over,
});
const stored = async (file: string) => JSON.parse(await readFile(file, "utf8"));
const now = () => NOW;

describe("a signed change is applied", () => {
  it("applies a hostnames change signed by the operator, once", async () => {
    const s = await ready();
    const request = await hostnamesRequest(s.configFile, ["ann.example.test"]);
    const signature = signRequest(operator.privateKeyPem, request);

    const result = await runConfirm(s.env, request, signature, { now });
    expect(result.state).toBe("applied");
    expect((await stored(s.configFile)).people[0].hostnames).toEqual(["ann.example.test"]);
    expect((await stored(s.configFile)).operatorKey).toBe(operator.publicKeyHex);
    if (result.state === "applied") expect(result.revision).toBe((await readConfigSnapshot(s.configFile)).revision);

    // The same signature cannot be replayed: the configuration is at a new revision.
    expect(await runConfirm(s.env, request, signature, { now })).toEqual({ state: "refused", reason: "stale" });
  });

  it("applies adding a shared person, and widens the acknowledgement only as signed", async () => {
    const s = await ready();
    const request: SignRequest = {
      revision: (await readConfigSnapshot(s.configFile)).revision, expires: NOW + 60, nonce: NONCE,
      change: { action: "add-shared", name: "bob", hostnames: [], acknowledge: true },
    };
    expect((await runConfirm(s.env, request, signRequest(operator.privateKeyPem, request), { now })).state).toBe("applied");
    expect((await stored(s.configFile)).people.map((p: { name: string }) => p.name)).toEqual(["ann", "bob"]);
  });
});

describe("a change that is not signed by the operator is refused and writes nothing", () => {
  async function refused(request: SignRequest, signature: string, file: string, env: Parameters<typeof runConfirm>[0], reason: string) {
    const before = await readFile(file, "utf8");
    expect(await runConfirm(env, request, signature, { now })).toMatchObject({ state: "refused", reason });
    expect(await readFile(file, "utf8")).toBe(before);
  }

  it("refuses a signature from another key", async () => {
    const s = await ready();
    const request = await hostnamesRequest(s.configFile, ["ann.example.test"]);
    await refused(request, signRequest(stranger.privateKeyPem, request), s.configFile, s.env, "bad-signature");
  });

  it("refuses a signature that covers a different change, person, revision, expiry or nonce", async () => {
    const s = await ready();
    const signed = await hostnamesRequest(s.configFile, ["ann.example.test"]);
    const signature = signRequest(operator.privateKeyPem, signed);
    await refused({ ...signed, change: { action: "hostnames", person: "ann", hostnames: ["evil.example.test"] } }, signature, s.configFile, s.env, "bad-signature");
    await refused({ ...signed, expires: signed.expires + 1 }, signature, s.configFile, s.env, "bad-signature");
    await refused({ ...signed, nonce: "f".repeat(32) }, signature, s.configFile, s.env, "bad-signature");
    // The same words signed as a different action are a different message.
    await refused({ ...signed, change: { action: "add-shared", name: "ann", hostnames: ["ann.example.test"], acknowledge: false } }, signature, s.configFile, s.env, "bad-signature");
  });

  it("refuses a request for a revision the configuration is no longer at, even with a valid signature", async () => {
    const s = await ready();
    const old = await hostnamesRequest(s.configFile, ["a.example.test"]);
    expect((await s.run(["hostnames", "ann", "--set", "other.example.test"])).code).toBe(0);
    await refused(old, signRequest(operator.privateKeyPem, old), s.configFile, s.env, "stale");
  });

  it("refuses an expired request and one that claims to live too long", async () => {
    const s = await ready();
    const expired = await hostnamesRequest(s.configFile, ["a.example.test"], { expires: NOW });
    await refused(expired, signRequest(operator.privateKeyPem, expired), s.configFile, s.env, "expired");
    const long = await hostnamesRequest(s.configFile, ["a.example.test"], { expires: NOW + 7200 });
    await refused(long, signRequest(operator.privateKeyPem, long), s.configFile, s.env, "malformed");
  });

  it("refuses a malformed signature, and never throws on junk", async () => {
    const s = await ready();
    const request = await hostnamesRequest(s.configFile, ["a.example.test"]);
    for (const junk of ["", "00", "g".repeat(128), "0".repeat(128), "A".repeat(128), "0".repeat(129)]) {
      await refused(request, junk, s.configFile, s.env, "bad-signature");
    }
  });

  it("refuses everything when no operator key is configured, signed or not", async () => {
    const s = await ready(null);
    const request = await hostnamesRequest(s.configFile, ["a.example.test"]);
    await refused(request, signRequest(operator.privateKeyPem, request), s.configFile, s.env, "no-key");
  });

  it("refuses when the stored key is not a valid public key", async () => {
    const s = await ready("0".repeat(64)); // right shape, but the point is not on the curve for verification purposes
    const request = await hostnamesRequest(s.configFile, ["a.example.test"]);
    const result = await runConfirm(s.env, request, signRequest(operator.privateKeyPem, request), { now });
    expect(result.state).toBe("refused");
  });

  it("refuses values that could change what is signed (newlines, spaces, a leading flag, 'true')", async () => {
    const s = await ready();
    for (const hostnames of [["a.example.test\nperson: root"], ["a b.example.test"], ["--x"], ["true"], ["A.example.test"]]) {
      const request = await hostnamesRequest(s.configFile, hostnames);
      const result = await runConfirm(s.env, request, "0".repeat(128), { now });
      expect(result).toMatchObject({ state: "refused", reason: "malformed" });
    }
    const person = await hostnamesRequest(s.configFile, [], { change: { action: "hostnames", person: "ann\nrevision: x", hostnames: [] } });
    expect(await runConfirm(s.env, person, "0".repeat(128), { now })).toMatchObject({ state: "refused", reason: "malformed" });
  });

  it("applies nothing when the signed change itself is invalid, and reports why without a path", async () => {
    const s = await ready();
    const request = await hostnamesRequest(s.configFile, [], { change: { action: "hostnames", person: "nobody", hostnames: ["a.example.test"] } });
    const before = await readFile(s.configFile, "utf8");
    const result = await runConfirm(s.env, request, signRequest(operator.privateKeyPem, request), { now });
    expect(result).toMatchObject({ state: "refused", reason: "invalid" });
    expect(JSON.stringify(result)).not.toContain(s.configFile);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it("reports an absent configuration without a path", async () => {
    const s = await sandbox();
    const request: SignRequest = { revision: "0".repeat(64), expires: NOW + 60, nonce: NONCE, change: { action: "hostnames", person: "ann", hostnames: [] } };
    expect(await runConfirm(s.env, request, "0".repeat(128), { now })).toEqual({ state: "refused", reason: "unconfigured" });
  });
});

describe("the preview offers a signature request only when an operator key is configured", () => {
  it("returns a sign command for a hostnames preview, bound to the revision and an expiry", async () => {
    const s = await ready();
    const preview = await readHostnamesPreview(s.env, { person: "ann", hostnames: ["ann.example.test"] }, { now, nonce: () => NONCE });
    if (preview.state !== "ready") throw new Error("expected ready");
    expect(preview.sign).toEqual({
      expires: NOW + 300, nonce: NONCE,
      command: `paseo-users sign hostnames ann --hostnames ann.example.test --revision ${preview.revision} --expires ${NOW + 300} --nonce ${NONCE}`,
    });
  });

  it("returns one for an add-person preview, and none without a key", async () => {
    const s = await ready();
    const preview = await readAddPersonPreview(s.env, { name: "bob", hostnames: [], acknowledgeSharedHistory: true }, { now, nonce: () => NONCE });
    if (preview.state !== "ready") throw new Error("expected ready");
    expect(preview.sign?.command).toBe(`paseo-users sign add-shared bob --acknowledge-shared-history --revision ${preview.revision} --expires ${NOW + 300} --nonce ${NONCE}`);

    const bare = await ready(null);
    const none = await readHostnamesPreview(bare.env, { person: "ann", hostnames: ["a.example.test"] });
    expect(none.state === "ready" && none.sign).toBeFalsy();
  });
});

describe("the signed-change history", () => {
  it("records an applied change, a replay and a forged signature, and nothing else about them", async () => {
    const { readHistory } = await import("../../server/people/history.js");
    const s = await ready();
    const request = await hostnamesRequest(s.configFile, ["ann.example.test"]);
    await runConfirm(s.env, request, signRequest(operator.privateKeyPem, request), { now });
    await runConfirm(s.env, request, signRequest(operator.privateKeyPem, request), { now }); // replay: stale
    const next = await hostnamesRequest(s.configFile, ["ann2.example.test"]);
    await runConfirm(s.env, next, signRequest(stranger.privateKeyPem, next), { now }); // wrong key
    const read = await readHistory(s.env);
    expect(read.state).toBe("ready");
    if (read.state !== "ready") return;
    expect(read.entries.map((e) => [e.action, e.person, e.outcome, e.reason])).toEqual([
      ["hostnames", "ann", "refused", "bad-signature"],
      ["hostnames", "ann", "refused", "stale"],
      ["hostnames", "ann", "applied", undefined],
    ]);
    expect(read.entries[0]?.at).toBe(new Date(NOW * 1000).toISOString());
    expect(JSON.stringify(read)).not.toContain(NONCE);
  });
});
