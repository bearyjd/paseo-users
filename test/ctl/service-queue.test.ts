import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { generateOperatorKey } from "../../server/people/operator-signature.js";
import { ensureRequestState, readRequestState, requestStatePath } from "../../server/people/request-state.js";
import {
  claimServiceRequest,
  clearServiceRequest,
  discardServiceRequest,
  listServiceRequests,
  queueServiceRequest,
} from "../../server/people/service-queue.js";
import { signServiceRequest, unitStateFingerprint, type ServiceRequest, type TargetState } from "../../server/people/service-request.js";
import { readConfigSnapshot } from "../../server/people/store.js";
import { sandbox } from "./cli-helpers.js";

const NOW = 1_800_000_000;
const operator = generateOperatorKey();
const TARGET: TargetState = { generation: 0, unitPath: "/home/x/.config/systemd/user/paseo-ann.service", unitMtimeMs: 1_700_000_000_000, activeState: "active", fileIdentity: "b".repeat(64) };
const STATE = unitStateFingerprint(TARGET);
const read = async () => STATE as string | undefined;

async function ready() {
  const s = await sandbox();
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
  const raw = JSON.parse(await readFile(s.configFile, "utf8"));
  await writeFile(s.configFile, `${JSON.stringify({ ...raw, operatorKey: operator.publicKeyHex }, null, 2)}\n`, { mode: 0o600 });
  const installation = await ensureRequestState(s.configFile);
  let n = 0;
  const make = async (over: Partial<ServiceRequest> = {}) => {
    const request: ServiceRequest = {
      action: "restart", person: "ann", installationId: installation.installationId, generation: 0,
      revision: (await readConfigSnapshot(s.configFile)).revision, state: STATE, expires: NOW + 120,
      nonce: (++n).toString(16).padStart(32, "0"), ...over,
    };
    return { request, signature: signServiceRequest(operator.privateKeyPem, request) };
  };
  const queue = async (over: Partial<ServiceRequest> = {}) => {
    const r = await make(over);
    await queueServiceRequest(s.configFile, r.request, r.signature, NOW, read);
    return r;
  };
  const stateText = () => readFile(requestStatePath(s.configFile), "utf8");
  const generation = async () => {
    const r = await readRequestState(s.configFile);
    if (r.state !== "ready") throw new Error("expected ready");
    return r.value.generations.ann ?? 0;
  };
  return { s, make, queue, stateText, generation };
}
const refused = (promise: Promise<unknown>) => promise.then(() => "accepted", (e) => (e as { code?: string }).code ?? String(e));

describe("queueing a verified request", () => {
  it("keeps one pending request with its signature, and changes nothing else", async () => {
    const { s, queue, generation } = await ready();
    const configBefore = await readFile(s.configFile);
    const { signature } = await queue();
    expect(await generation()).toBe(0);
    expect((await readFile(s.configFile)).equals(configBefore)).toBe(true);
    const stored = JSON.parse(await readFile(requestStatePath(s.configFile), "utf8"));
    expect(stored.pending.ann).toMatchObject({ action: "restart", status: "queued", generation: 0, signature });
    const listed = await listServiceRequests(s.configFile);
    expect(listed).toEqual([{ person: "ann", action: "restart", status: "queued", expires: NOW + 120 }]);
    expect(JSON.stringify(listed)).not.toContain(signature);
  });

  it("refuses an unverified request and writes nothing", async () => {
    const { s, make, stateText } = await ready();
    const before = await stateText();
    const r = await make();
    const other = generateOperatorKey();
    const forged = signServiceRequest(other.privateKeyPem, r.request);
    expect(await refused(queueServiceRequest(s.configFile, r.request, forged, NOW, read))).toBe("bad-signature");
    expect(await refused(queueServiceRequest(s.configFile, r.request, r.signature, NOW + 1000, read))).toBe("expired");
    expect(await refused(queueServiceRequest(s.configFile, r.request, r.signature, NOW, async () => undefined))).toBe("invalid");
    expect(await stateText()).toBe(before);
  });

  it("allows one pending request per person: a second is refused, except a revoke replaces a queued restart", async () => {
    const { s, make, queue, stateText } = await ready();
    await queue();
    const again = await make();
    expect(await refused(queueServiceRequest(s.configFile, again.request, again.signature, NOW, read))).toBe("invalid");
    await queue({ action: "revoke" });
    expect(JSON.parse(await stateText()).pending.ann).toMatchObject({ action: "revoke", status: "queued" });
    const third = await make({ action: "revoke" });
    expect(await refused(queueServiceRequest(s.configFile, third.request, third.signature, NOW, read))).toBe("invalid");
    const restart = await make();
    expect(await refused(queueServiceRequest(s.configFile, restart.request, restart.signature, NOW, read))).toBe("invalid");
  });

  it("refuses everything when the request state is damaged, and leaves it alone", async () => {
    const { s, make, stateText } = await ready();
    const r = await make();
    await writeFile(requestStatePath(s.configFile), "not json", { mode: 0o600 });
    expect(await refused(queueServiceRequest(s.configFile, r.request, r.signature, NOW, read))).toBe("invalid");
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, read))).toBe("invalid");
    expect(await refused(discardServiceRequest(s.configFile, "ann"))).toBe("invalid");
    expect(await refused(clearServiceRequest(s.configFile, "ann"))).toBe("invalid");
    expect(await stateText()).toBe("not json");
  });
});

describe("claiming a queued request", () => {
  it("drops the signature, marks it in progress and advances the generation, in one step", async () => {
    const { s, queue, stateText, generation } = await ready();
    const { signature } = await queue();
    const claim = await claimServiceRequest(s.configFile, "ann", NOW, read);
    expect(claim).toEqual({ action: "restart", person: "ann", generation: 1 });
    expect(await generation()).toBe(1);
    const text = await stateText();
    expect(text).not.toContain(signature);
    expect(JSON.parse(text).pending.ann).toMatchObject({ status: "in-progress" });
    expect(JSON.parse(text).pending.ann.signature).toBeUndefined();
  });

  it("can be done only once, even by simultaneous callers", async () => {
    const { s, queue, generation } = await ready();
    await queue();
    const results = await Promise.allSettled([1, 2, 3].map(() => claimServiceRequest(s.configFile, "ann", NOW, read)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await generation()).toBe(1);
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, read))).toBe("invalid");
  });

  it("repeats every check against live state and changes nothing when one fails", async () => {
    const { s, queue, stateText } = await ready();
    await queue();
    const before = await stateText();
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW + 1000, read))).toBe("expired");
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, async () => "9".repeat(64)))).toBe("stale");
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, async () => undefined))).toBe("invalid");
    const raw = JSON.parse(await readFile(s.configFile, "utf8"));
    await writeFile(s.configFile, `${JSON.stringify({ ...raw, listenAddress: "127.0.0.2" }, null, 2)}\n`, { mode: 0o600 });
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, read))).toBe("stale");
    await writeFile(s.configFile, `${JSON.stringify({ ...raw, operatorKey: undefined }, null, 2)}\n`, { mode: 0o600 });
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, read))).toBe("stale");
    expect(await stateText()).toBe(before);
  });

  it("refuses when nothing is queued, and for a name that is not a person", async () => {
    const { s } = await ready();
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, read))).toBe("invalid");
    expect(await refused(claimServiceRequest(s.configFile, "__proto__", NOW, read))).toBe("malformed");
  });

  it("a claimed request blocks new ones until cleared, and its signature can never be used again", async () => {
    const { s, make, queue, generation } = await ready();
    const first = await queue();
    await claimServiceRequest(s.configFile, "ann", NOW, read);
    // an unknown outcome (a crash) leaves it in progress: new requests, claims, discards are refused
    const next = await make({ generation: 1 });
    expect(await refused(queueServiceRequest(s.configFile, next.request, next.signature, NOW, read))).toBe("invalid");
    expect(await refused(claimServiceRequest(s.configFile, "ann", NOW, read))).toBe("invalid");
    expect(await refused(discardServiceRequest(s.configFile, "ann"))).toBe("invalid");
    await clearServiceRequest(s.configFile, "ann");
    expect(await generation()).toBe(1);
    // the old signature is a replay now: the generation moved on
    expect(await refused(queueServiceRequest(s.configFile, first.request, first.signature, NOW, read))).toBe("stale");
    await queueServiceRequest(s.configFile, next.request, next.signature, NOW, read);
    expect((await claimServiceRequest(s.configFile, "ann", NOW, read)).generation).toBe(2);
  });

  it("a revoke that replaced a restart leaves the restart unusable once the revoke is claimed", async () => {
    const { s, queue } = await ready();
    const restart = await queue();
    await queue({ action: "revoke" });
    await claimServiceRequest(s.configFile, "ann", NOW, read);
    await clearServiceRequest(s.configFile, "ann");
    expect(await refused(queueServiceRequest(s.configFile, restart.request, restart.signature, NOW, read))).toBe("stale");
  });
});

describe("discarding and clearing", () => {
  it("discarding a queued request advances the generation, so its signature is a replay afterwards", async () => {
    const { s, queue, generation } = await ready();
    const first = await queue();
    await discardServiceRequest(s.configFile, "ann");
    expect(await generation()).toBe(1);
    expect(await listServiceRequests(s.configFile)).toEqual([]);
    expect(await refused(queueServiceRequest(s.configFile, first.request, first.signature, NOW, read))).toBe("stale");
    expect(await refused(discardServiceRequest(s.configFile, "ann"))).toBe("invalid");
  });

  it("clears only a claimed request", async () => {
    const { s, queue } = await ready();
    expect(await refused(clearServiceRequest(s.configFile, "ann"))).toBe("invalid");
    await queue();
    expect(await refused(clearServiceRequest(s.configFile, "ann"))).toBe("invalid");
    await claimServiceRequest(s.configFile, "ann", NOW, read);
    await clearServiceRequest(s.configFile, "ann");
    expect(await listServiceRequests(s.configFile)).toEqual([]);
  });
});
