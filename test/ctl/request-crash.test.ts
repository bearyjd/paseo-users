import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureRequestState, readRequestState } from "../../server/people/request-state.js";
import type { CrashSpec } from "./crash-child.js";
import { CONSENT, requestFixture, type RequestFixture } from "./request-fixture.js";

/**
 * Each test starts a real process that runs the real write, claim or execution code, and that process kills itself with
 * SIGKILL at one named point (`crash-child.ts`). The points are places in the code, not times. A killed process loses its
 * memory but not what it gave the kernel, so this says nothing about a power cut or a kernel crash.
 */
const repo = resolve(import.meta.dirname, "../..");
let compiled: string;
// Every test starts at least one Node process. Only a busy machine needs this long.
vi.setConfig({ testTimeout: 90_000 });

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>((done, fail) => {
    const child = spawn(command, args, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.once("error", fail);
    child.once("close", (code, signal) => done({ code, signal, out }));
  });
}

beforeAll(async () => {
  compiled = await mkdtemp(join(tmpdir(), "crash-build-"));
  const built = await run(process.execPath, [
    join(repo, "node_modules/typescript/bin/tsc"), "--ignoreConfig", "test/ctl/crash-child.ts", "--rootDir", ".", "--outDir", compiled,
    ..."--target ES2022 --module ESNext --moduleResolution Bundler --lib ES2023 --types node --strict --noUncheckedIndexedAccess --skipLibCheck --verbatimModuleSyntax".split(" "),
  ]);
  if (built.code !== 0) throw new Error(`could not compile the child: ${built.out}`);
  await writeFile(join(compiled, "package.json"), '{"type":"module"}');
  await symlink(join(repo, "node_modules"), join(compiled, "node_modules"));
}, 90_000);
afterAll(() => rm(compiled, { recursive: true, force: true }));

async function child(f: RequestFixture, op: CrashSpec["op"], killAt?: string) {
  const trace = join(f.s.root, "trace.log");
  const temp = join(f.s.root, "tmp");
  await rm(trace, { force: true });
  await mkdir(temp, { recursive: true, mode: 0o700 });
  const spec: CrashSpec = { op, configFile: f.s.configFile, env: f.s.env, host: f.host, trace, ...(killAt ? { killAt } : {}) };
  const file = join(f.s.root, "spec.json");
  await writeFile(file, JSON.stringify(spec));
  const result = await run(process.execPath, [join(compiled, "test/ctl/crash-child.js"), file], { PATH: process.env.PATH, HOME: f.s.env.home, TMPDIR: temp });
  return { ...result, temp, points: (await readFile(trace, "utf8").catch(() => "")).split("\n").filter(Boolean) };
}
async function killed(f: RequestFixture, op: CrashSpec["op"], point: string) {
  const result = await child(f, op, point);
  expect(result).toMatchObject({ code: null, signal: "SIGKILL" });
  expect(result.points.at(-1)).toBe(point);
  return result;
}

const BEFORE = ["start", "opened", "half-written", "written", "mode-set", "synced", "closed"];
const AFTER = ["renamed", "final-mode-set", "directory-opened", "directory-synced", "directory-closed"];
const STEPS = [...BEFORE, ...AFTER];
/** What an uninterrupted write passes. Only a run that dies there stops half way through the body. */
const written = (n: number) => STEPS.filter((step) => step !== "half-written").map((step) => `write${n}:${step}`);
const RESTART: CrashSpec["op"] = { kind: "cli", argv: ["service-request", "restart", "ann", ...CONSENT] };
const REVOKE: CrashSpec["op"] = { kind: "cli", argv: ["service-request", "revoke", "ann", ...CONSENT] };

const queued = async (action: "restart" | "revoke" = "restart") => {
  const f = await requestFixture();
  const signed = await f.sign(action);
  expect(await f.submit(signed)).toBe("queued");
  return { ...f, f, signed };
};
const inProgress = async () => {
  const q = await queued();
  await killed(q.f, RESTART, "run1:before");
  return q;
};

/** After a claim, whatever happened next: nothing repeats it, it reads as unknown, and its signature is spent. */
async function expectUnknownOutcome({ cli, execute, state, submit, signed, effects }: Awaited<ReturnType<typeof queued>>, action: "restart" | "revoke") {
  const before = effects();
  const now = await state();
  expect(now.generations.ann).toBe(1);
  expect(now.pending.ann).toMatchObject({ action, status: "in-progress" });
  expect(now.pending.ann?.signature).toBeUndefined();
  expect((await cli("service-request", "list")).out).toContain(`in-progress  ${action}  ann  outcome unknown`);
  const again = await execute(action);
  expect(again.code).toBe(2);
  expect(again.err).toContain("its outcome is unknown");
  expect(await submit(signed)).toBe("stale");
  expect((await cli("service-request", "discard", "ann")).code).toBe(2);
  expect((await cli("service-request", "clear", "ann", "--yes")).code).toBe(0);
  expect(await submit(signed)).toBe("stale");
  expect((await execute(action)).code).toBe(2);
  expect((await state()).generations.ann).toBe(1);
  expect(effects()).toEqual(before);
}

describe("the kill points cover every step", () => {
  it("of a restart: claim, command, clear", async () => {
    const { f, effects, staleTemporaries } = await queued();
    const result = await child(f, RESTART);
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.points).toEqual([...written(1), "run1:before", "run1:after", ...written(2)]);
    expect(effects()).toEqual(["restart"]);
    expect(await staleTemporaries()).toEqual([]);
  });
  it("of a revoke: claim, disable, new password, clear", async () => {
    const { f, effects } = await queued("revoke");
    const result = await child(f, REVOKE);
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.points).toEqual([...written(1), "run1:before", "run1:after", "run2:before", "run2:after", ...written(2)]);
    expect(effects()).toEqual(["disable", "install-password"]);
    expect(await readdir(result.temp)).toEqual([]);
  });
});

describe("SIGKILL while queueing", () => {
  it.each(BEFORE)("at %s: nothing was queued, and the request can still be submitted once", async (step) => {
    const f = await requestFixture();
    const signed = await f.sign();
    const before = await f.stateText();
    await killed(f, { kind: "queue", ...signed }, `write1:${step}`);
    expect(await f.stateText()).toBe(before);
    expect(await f.submit(signed)).toBe("queued");
    expect((await f.execute()).code).toBe(0);
    expect(await f.submit(signed)).toBe("stale");
    expect(f.effects()).toEqual(["restart"]);
  });
  it.each(AFTER)("at %s: it is queued, and runs once", async (step) => {
    const f = await requestFixture();
    const signed = await f.sign();
    await killed(f, { kind: "queue", ...signed }, `write1:${step}`);
    expect((await f.state()).pending.ann).toMatchObject({ status: "queued", signature: signed.signature });
    expect(await f.submit(signed)).toBe("invalid");
    expect((await f.execute()).code).toBe(0);
    expect(await f.submit(signed)).toBe("stale");
    expect(f.effects()).toEqual(["restart"]);
  });
});

describe("SIGKILL during a restart", () => {
  it.each(BEFORE)("at %s of the claim: it is still queued, nothing ran, and it runs once", async (step) => {
    const { f, signed, state, stateText, execute, submit, effects } = await queued();
    const before = await stateText();
    await killed(f, RESTART, `write1:${step}`);
    expect(await stateText()).toBe(before);
    expect(effects()).toEqual([]);
    expect((await execute()).code).toBe(0);
    expect((await state()).generations.ann).toBe(1);
    expect(await submit(signed)).toBe("stale");
    expect(effects()).toEqual(["restart"]);
  });
  it.each([...AFTER.map((step) => `write1:${step}`), "run1:before"])("at %s: claimed but not run, and the outcome is unknown", async (point) => {
    const q = await queued();
    await killed(q.f, RESTART, point);
    expect(q.effects()).toEqual([]);
    await expectUnknownOutcome(q, "restart");
  });
  it.each(["run1:after", ...BEFORE.map((step) => `write2:${step}`)])("at %s: it ran, and the outcome is unknown", async (point) => {
    const q = await queued();
    await killed(q.f, RESTART, point);
    expect(q.effects()).toEqual(["restart"]);
    await expectUnknownOutcome(q, "restart");
  });
  it.each(AFTER)("at %s of the final write: it ran, was verified, and cannot run again", async (step) => {
    const { f, signed, state, execute, submit, effects } = await queued();
    await killed(f, RESTART, `write2:${step}`);
    expect(await state()).toMatchObject({ generations: { ann: 1 }, pending: {} });
    expect((await execute()).code).toBe(2);
    expect(await submit(signed)).toBe("stale");
    expect(effects()).toEqual(["restart"]);
  });
  it("then a new request gets the next generation, never a used one", async () => {
    const { cli, sign, submit, execute, state, effects } = await inProgress();
    expect((await cli("service-request", "clear", "ann", "--yes")).code).toBe(0);
    const next = await sign();
    expect(next.request.generation).toBe(1);
    expect(await submit(next)).toBe("queued");
    expect((await execute()).code).toBe(0);
    expect((await state()).generations.ann).toBe(2);
    expect(effects()).toEqual(["restart"]);
  });
});

describe("SIGKILL during a revoke", () => {
  it.each([
    ["run1:before", []],
    ["run1:after", ["disable"]],
    ["run2:before", ["disable"]],
    ["run2:after", ["disable", "install-password"]],
    ["write2:start", ["disable", "install-password"]],
  ] as const)("at %s: nothing repeats, and a direct revoke waits until you clear it", async (point, ran) => {
    const q = await queued("revoke");
    const { temp } = await killed(q.f, REVOKE, point);
    expect(q.effects()).toEqual(ran);
    expect((await q.cli("revoke", "ann", "--apply", ...CONSENT)).code).toBe(2);
    expect(q.effects()).toEqual(ran);
    // A killed process cannot tidy up: the staged new password stays in private folders under TMPDIR.
    if (point !== "write2:start") {
      const left = await readdir(temp);
      expect(left.map((name) => name.replace(/[^-]+$/, "")).sort()).toEqual(["paseo-request-", "paseo-users-apply-"]);
      for (const name of left) expect((await stat(join(temp, name))).mode & 0o777).toBe(0o700);
    }
    await expectUnknownOutcome(q, "revoke");
    expect((await q.cli("revoke", "ann", "--apply", ...CONSENT)).code).toBe(0);
    expect((await q.state()).generations.ann).toBe(2);
  });
  it("after a direct revoke voids the approval and before it acts: the approval stays void", async () => {
    const { f, signed, state, submit, effects } = await queued();
    await killed(f, { kind: "cli", argv: ["revoke", "ann", "--apply", ...CONSENT] }, "run1:before");
    expect(effects()).toEqual([]);
    expect(await state()).toMatchObject({ generations: { ann: 1 }, pending: {} });
    expect(await submit(signed)).toBe("stale");
  });
});

describe("SIGKILL while discarding, clearing or creating the state", () => {
  it.each(STEPS)("discard at %s: still queued, or gone with its signature spent", async (step) => {
    const { f, signed, state, cli, submit, effects } = await queued();
    await killed(f, { kind: "cli", argv: ["service-request", "discard", "ann"] }, `write1:${step}`);
    const now = await state();
    if (BEFORE.includes(step)) {
      expect(now.pending.ann?.status).toBe("queued");
      expect((await cli("service-request", "discard", "ann")).code).toBe(0);
    } else {
      expect(now.pending).toEqual({});
    }
    expect((await state()).generations.ann).toBe(1);
    expect(await submit(signed)).toBe("stale");
    expect(effects()).toEqual([]);
  });
  it.each(STEPS)("clear at %s: still in progress or gone, and the generation stays used", async (step) => {
    const { f, signed, state, submit } = await inProgress();
    await killed(f, { kind: "cli", argv: ["service-request", "clear", "ann", "--yes"] }, `write1:${step}`);
    const now = await state();
    expect(now.generations.ann).toBe(1);
    expect(now.pending.ann?.status).toBe(BEFORE.includes(step) ? "in-progress" : undefined);
    expect(await submit(signed)).toBe("stale");
  });
  it.each(STEPS)("first creation at %s: no state, or one whose installation ID is kept", async (step) => {
    const f = await requestFixture();
    await killed(f, { kind: "ensure" }, `write1:${step}`);
    const read = await readRequestState(f.s.configFile);
    expect(read.state).toBe(BEFORE.includes(step) ? "missing" : "ready");
    const next = await ensureRequestState(f.s.configFile);
    if (read.state === "ready") expect(next).toEqual(read.value);
  });
  it.each(STEPS)("taking over a restored copy at %s: the old approval is never usable", async (step) => {
    const { f, s, signed, stateFile, state, execute, submit, effects } = await queued();
    await copyFile(stateFile, join(s.root, "backup"));
    expect((await execute()).code).toBe(0);
    await copyFile(join(s.root, "backup"), stateFile);
    await killed(f, { kind: "ensure" }, `write1:${step}`);
    expect((await readRequestState(s.configFile)).state).toBe(BEFORE.includes(step) ? "restored" : "ready");
    expect(await submit(signed)).toBe("stale");
    expect((await execute()).code).toBe(2);
    expect((await state()).installationId).not.toBe(signed.request.installationId);
    expect(effects()).toEqual(["restart"]);
  });
});

it("a killed write leaves at most one private temporary file, which is never read", async () => {
  const { f, state, staleTemporaries, s } = await queued();
  await killed(f, RESTART, "write1:half-written");
  const left = await staleTemporaries();
  expect(left).toHaveLength(1);
  expect((await stat(join(s.configFile, "..", left[0]!))).mode & 0o777).toBe(0o600);
  expect((await state()).pending.ann?.status).toBe("queued");
});
