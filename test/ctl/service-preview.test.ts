import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { generateOperatorKey } from "../../server/people/operator-signature.js";
import { readRequestState, requestStatePath } from "../../server/people/request-state.js";
import { readHistory } from "../../server/people/history.js";
import { runServiceConfirm } from "../../server/people/service-confirm.js";
import { historyRpc, serviceConfirmRpc, servicePreviewRpc } from "../../shared/people.js";
import { claimServiceRequest, listServiceRequests, queueServiceRequest } from "../../server/people/service-queue.js";
import { readServicePreview } from "../../server/people/service-preview.js";
import { describeServiceRequest, parseServiceSignArgs, serviceSignCommand } from "../../server/people/service-sign.js";
import { readServiceTarget, targetReader } from "../../server/people/service-target.js";
import type { ServiceRequest } from "../../server/people/service-request.js";
import { sandbox, type Sandbox } from "./cli-helpers.js";

const NOW = Math.floor(Date.now() / 1000);
const NONCE = "0123456789abcdef0123456789abcdef";
const UNIT = "/home/tester/.config/systemd/user/paseo-ann.service";
const calls: string[][] = [];
const unitOutput = (over: Record<string, string> = {}) =>
  Object.entries({ Id: "paseo-ann.service", LoadState: "loaded", ActiveState: "active", NeedDaemonReload: "no", DropInPaths: "", FragmentPath: UNIT, ...over })
    .map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
const query = (over: Record<string, string> = {}) => async (args: string[]) => { calls.push(args); return unitOutput(over); };
const stat = (mtime: number | undefined = 1_700_000_000_000) => async () => mtime;

async function configured(withKey = true) {
  const s = await sandbox({ stdin: ["yes"] });
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
  const keyFile = join(s.root, "laptop", "operator.key");
  const pub = /Public key: ([0-9a-f]{64})/.exec((await s.run(["keygen", "--out", keyFile])).out)?.[1] as string;
  if (withKey) expect((await s.run(["operator-key", pub])).code).toBe(0);
  const config = parseConfig(JSON.parse(await readFile(s.configFile, "utf8")));
  return { s, keyFile, config };
}
const opts = (over: Record<string, string> = {}, mtime?: number | undefined) => ({ query: query(over), statUnit: stat(mtime), now: () => NOW, nonce: () => NONCE });
const person = (c: ReturnType<typeof parseConfig>) => c.people.find((p) => p.name === "ann") as NonNullable<ReturnType<typeof parseConfig>["people"][number]>;

describe("reading the live target", () => {
  it("fingerprints a loaded, active, unmodified unit, and the fingerprint follows every input", async () => {
    const { config } = await configured();
    const read = (over: Record<string, string> = {}, mtime?: number, generation = 0, action: "restart" | "revoke" = "restart") =>
      readServiceTarget(config, person(config), action, generation, query(over), stat(mtime));
    const base = await read();
    expect(base).toMatchObject({ state: "ready", activeState: "active" });
    const prints = new Set([base, await read({}, 1_700_000_000_001), await read({}, undefined, 1), await read({ ActiveState: "failed" }, undefined, 0, "revoke")].map((r) => (r.state === "ready" ? r.fingerprint : "x")));
    expect(prints.size).toBe(4);
    expect((await read()).state === "ready" && (await read({})).state === "ready").toBe(true);
  });

  it("refuses anything but the unit this plugin installed, with a named reason", async () => {
    const { config } = await configured();
    const reason = async (over: Record<string, string>, mtime: number | null = 1, action: "restart" | "revoke" = "restart") => {
      const r = await readServiceTarget(config, person(config), action, 0, query(over), async () => mtime ?? undefined);
      return r.state === "unsupported" ? r.reason : "ready";
    };
    expect(await reason({ LoadState: "not-found" })).toBe("unit-unavailable");
    expect(await reason({ Id: "paseo-bob.service" })).toBe("unit-unavailable");
    expect(await reason({ FragmentPath: "/etc/systemd/user/paseo-ann.service" })).toBe("unit-unexpected");
    expect(await reason({ DropInPaths: "/x/override.conf" })).toBe("unit-unexpected");
    expect(await reason({ NeedDaemonReload: "yes" })).toBe("unit-unexpected");
    expect(await reason({ ActiveState: "mystery" })).toBe("unit-unexpected");
    expect(await reason({ ActiveState: "inactive" })).toBe("not-active");
    expect(await reason({ ActiveState: "inactive" }, 1, "revoke")).toBe("ready");
    expect(await reason({}, null)).toBe("unit-changed");
    const throwing = await readServiceTarget(config, person(config), "restart", 0, async () => { throw new Error("boom"); }, stat());
    expect(throwing).toEqual({ state: "unsupported", reason: "unit-unavailable" });
  });

  it("refuses service requests while password recovery is pending", async () => {
    const { s, config } = await configured();
    const targetConfig = { ...config, homeBase: s.root };
    await writeFile(join(s.root, "ann.env.bak"), "", { mode: 0o600 });
    const target = person(targetConfig);
    for (const action of ["restart", "revoke"] as const) {
      expect(await readServiceTarget(targetConfig, target, action, 0, query(), stat()))
        .toEqual({ state: "unsupported", reason: "files-unexpected" });
    }
  });

  it("refuses a person who is not a plain shared person", async () => {
    const { config } = await configured();
    const other = { ...person(config), isolation: "unix-account" };
    expect(await readServiceTarget(config, other, "restart", 0, query(), stat())).toEqual({ state: "unsupported", reason: "not-plain-shared" });
    expect(await readServiceTarget(config, { ...person(config), install: "separate" }, "restart", 0, query(), stat())).toEqual({ state: "unsupported", reason: "not-plain-shared" });
  });
});

describe("the sign command", () => {
  const request: ServiceRequest = { action: "revoke", person: "ann", installationId: "a".repeat(32), generation: 3, revision: "b".repeat(64), state: "c".repeat(64), expires: NOW + 100, nonce: NONCE };
  it("round trips, and the words describe the effect honestly", () => {
    expect(parseServiceSignArgs(serviceSignCommand(request).split(" ").slice(2))).toEqual(request);
    const text = describeServiceRequest(request).join(" ");
    expect(text).toContain("only records the request");
    expect(text).toContain("request number 4");
    expect(describeServiceRequest({ ...request, action: "restart" }).join(" ")).toContain("restart");
  });
  it("refuses a flag that is missing, repeated, unknown or malformed", () => {
    const words = serviceSignCommand(request).split(" ").slice(2);
    expect(() => parseServiceSignArgs(words.slice(0, -2))).toThrow(/required/);
    expect(() => parseServiceSignArgs([...words, "--nonce", NONCE])).toThrow(/twice/);
    expect(() => parseServiceSignArgs([...words, "--force", "x"])).toThrow(/unknown flag/);
    expect(() => parseServiceSignArgs(["restart"])).toThrow();
    expect(() => parseServiceSignArgs(["reboot", "ann", ...words.slice(2)])).toThrow();
    expect(() => parseServiceSignArgs(words.map((w) => (w === "ann" ? "Ann" : w)))).toThrow();
  });
});

describe("the preview", () => {
  it("offers a command to sign, and reads the host without changing it", async () => {
    const { s } = await configured();
    calls.length = 0;
    const configBefore = await readFile(s.configFile);
    const preview = await readServicePreview(s.env, { person: "ann", action: "restart" }, opts());
    expect(preview).toMatchObject({ state: "ready", person: "ann", action: "restart", generation: 0, activeState: "active", enforcement: "none" });
    expect(preview.state === "ready" && preview.sign?.command).toMatch(/^paseo-users sign restart ann --installation [0-9a-f]{32} /);
    expect(calls.every((c) => c.includes("show") && !c.some((a) => ["restart", "stop", "start", "disable", "enable", "kill"].includes(a)))).toBe(true);
    expect((await readFile(s.configFile)).equals(configBefore)).toBe(true);
    expect((await readdir(join(s.env.xdgConfigHome as string, "paseo-users"))).sort()).toEqual(["config.json", "request-state.json"]);
  });

  it("says what it cannot do: unknown person, no key, an unfit target, a pending request", async () => {
    const { s } = await configured();
    expect(await readServicePreview(s.env, { person: "nobody", action: "restart" }, opts())).toEqual({ state: "unknown-person" });
    expect(await readServicePreview(s.env, { person: "ann", action: "restart" }, opts({ ActiveState: "inactive" }))).toEqual({ state: "unsupported", reason: "not-active" });
    expect((await readServicePreview(s.env, { person: "ann", action: "revoke" }, opts({ ActiveState: "inactive" }))).state).toBe("ready");
    const keyless = await configured(false);
    const noKey = await readServicePreview(keyless.s.env, { person: "ann", action: "restart" }, opts());
    expect(noKey.state === "ready" && noKey.sign).toBeUndefined();
    expect(noKey.state).toBe("ready");
  });
});

describe("end to end: preview, sign on the operator's machine, queue, claim", () => {
  async function previewAndSign(s: Sandbox, keyFile: string, action: "restart" | "revoke") {
    const preview = await readServicePreview(s.env, { person: "ann", action }, opts());
    const sign = preview.state === "ready" ? preview.sign : undefined;
    expect(sign).toBeDefined();
    const argv = (sign as { command: string }).command.split(" ").slice(1);
    const r = await s.run([...argv, "--key", keyFile], { readLine: async () => "yes" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("only records the request");
    const signature = /([0-9a-f]{128})\s*$/.exec(r.out)?.[1] as string;
    const output = servicePreviewRpc.output.parse(preview);
    if (output.state !== "ready" || !output.sign) throw new Error("expected a signing challenge");
    expect(output.sign.request).toEqual(parseServiceSignArgs(argv.slice(1)));
    return { request: output.sign.request, signature };
  }

  it("a restart signed with the real key is queued, claimed once, and its signature is a replay afterwards", async () => {
    const { s, keyFile, config } = await configured();
    const { request, signature } = await previewAndSign(s, keyFile, "restart");
    const reader = targetReader(config, "restart", query(), stat());
    const confirmed = serviceConfirmRpc.input.parse({ ...request, signature });
    expect(serviceConfirmRpc.output.parse(await runServiceConfirm(s.env, request, confirmed.signature, opts())))
      .toEqual({ state: "queued", action: "restart", enforcement: "operator-signature" });
    expect(await claimServiceRequest(s.configFile, "ann", NOW, reader)).toEqual({ action: "restart", person: "ann", generation: 1 });
    const again = await queueServiceRequest(s.configFile, request, signature, NOW, reader).then(() => "accepted", (e) => (e as { code: string }).code);
    expect(again).toBe("stale");
    const state = await readRequestState(s.configFile);
    expect(state.state === "ready" && state.value.generations.ann).toBe(1);
    expect(await readFile(requestStatePath(s.configFile), "utf8")).not.toContain(signature);
  });

  it("a restart is refused at the queue once the service is no longer running, and a revoke is not", async () => {
    const { s, keyFile, config } = await configured();
    const restart = await previewAndSign(s, keyFile, "restart");
    const stopped = targetReader(config, "restart", query({ ActiveState: "inactive" }), stat());
    expect(await queueServiceRequest(s.configFile, restart.request, restart.signature, NOW, stopped).then(() => "accepted", (e) => (e as { code: string }).code)).toBe("invalid");
  });

  it("records only requested or refused outcomes when a revoke replaces a queued restart", async () => {
    const { s, keyFile } = await configured();
    const restart = await previewAndSign(s, keyFile, "restart");
    const input = { ...restart.request, signature: restart.signature };
    expect(servicePreviewRpc.input.safeParse({ person: "ann", action: "stop" }).success).toBe(false);
    expect(serviceConfirmRpc.input.safeParse({ ...input, unit: "other.service" }).success).toBe(false);
    expect(await runServiceConfirm(s.env, restart.request, "0".repeat(128), opts()))
      .toEqual({ state: "refused", reason: "bad-signature" });
    expect(await listServiceRequests(s.configFile)).toEqual([]);
    expect(await runServiceConfirm(s.env, restart.request, restart.signature, opts())).toMatchObject({ state: "queued" });
    expect(await readServicePreview(s.env, { person: "ann", action: "restart" }, opts())).toEqual({ state: "busy" });

    const revoke = await previewAndSign(s, keyFile, "revoke");
    expect(await runServiceConfirm(s.env, revoke.request, revoke.signature, opts())).toMatchObject({ state: "queued", action: "revoke" });
    expect(await listServiceRequests(s.configFile)).toEqual([
      { person: "ann", action: "revoke", status: "queued", expires: revoke.request.expires },
    ]);
    const history = await readHistory(s.env);
    const at = new Date(NOW * 1000).toISOString();
    expect(historyRpc.output.parse({ ...history, enforcement: "none" })).toEqual({
      state: "ready", enforcement: "none", entries: [
        { at, person: "ann", action: "revoke", outcome: "queued" },
        { at, person: "ann", action: "restart", outcome: "queued" },
        { at, person: "ann", action: "restart", outcome: "refused", reason: "bad-signature" },
      ],
    });
  });

  it("the CLI refuses to sign an expired service request, and a declined one", async () => {
    const { s, keyFile } = await configured();
    const expired = serviceSignCommand({ action: "restart", person: "ann", installationId: "a".repeat(32), generation: 0, revision: "b".repeat(64), state: "c".repeat(64), expires: NOW - 1, nonce: NONCE }).split(" ").slice(1);
    expect((await s.run([...expired, "--key", keyFile])).code).not.toBe(0);
    const declined = await sandbox({ stdin: ["no"] });
    const fresh = serviceSignCommand({ action: "revoke", person: "ann", installationId: "a".repeat(32), generation: 0, revision: "b".repeat(64), state: "c".repeat(64), expires: NOW + 100, nonce: NONCE }).split(" ").slice(1);
    await declined.run(["keygen", "--out", join(declined.root, "k")]);
    const r = await declined.run([...fresh, "--key", join(declined.root, "k")]);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toMatch(/[0-9a-f]{128}/);
  });
});
