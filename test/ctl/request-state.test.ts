import { chmod, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import {
  REQUEST_STATE_FILE,
  advanceGeneration,
  ensureRequestState,
  generationOf,
  readRequestState,
  requestStatePath,
  writeState,
} from "../../server/people/request-state.js";
import { defaultConfigPath, writeRawConfig } from "../../server/people/store.js";
import { BASE, tmp } from "./helpers.js";

const setup = async () => {
  const home = await tmp();
  const configPath = defaultConfigPath({ home });
  await writeRawConfig(configPath, { ...BASE, people: [{ name: "ann" }] }, true);
  return { home, configPath, file: requestStatePath(configPath) };
};
const cleanup = (home: string) => rm(home, { recursive: true, force: true });

it("creates the state once as a 0600 file with a random installation ID, no counters, no pending requests and no other fields", async () => {
  const { home, configPath, file } = await setup();
  try {
    expect(await readRequestState(configPath)).toEqual({ state: "missing" });
    const first = await ensureRequestState(configPath);
    expect(first.installationId).toMatch(/^[0-9a-f]{32}$/);
    expect(first.generations).toEqual({});
    const handle = await open(file, "r");
    try {
      expect((await handle.stat()).mode & 0o777).toBe(0o600);
      expect(Object.keys(JSON.parse(await handle.readFile({ encoding: "utf8" }))).sort()).toEqual(["generations", "installationId", "pending", "version"]);
    } finally {
      await handle.close();
    }
    expect((await ensureRequestState(configPath)).installationId).toBe(first.installationId);
    expect((await readdir(dirname(file))).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  } finally {
    await cleanup(home);
  }
});

it("advances a person one step at a time and refuses an old generation", async () => {
  const { home, configPath } = await setup();
  try {
    await ensureRequestState(configPath);
    expect(await advanceGeneration(configPath, "ann", 0)).toBe(1);
    expect(await advanceGeneration(configPath, "ann", 1)).toBe(2);
    await expect(advanceGeneration(configPath, "ann", 1)).rejects.toMatchObject({ failure: "stale" });
    await expect(advanceGeneration(configPath, "ann", 0)).rejects.toMatchObject({ failure: "stale" });
    await expect(advanceGeneration(configPath, "ann", 3)).rejects.toMatchObject({ failure: "stale" });
    const read = await readRequestState(configPath);
    if (read.state !== "ready") throw new Error("expected ready");
    expect(generationOf(read.value, "ann")).toBe(2);
    expect(generationOf(read.value, "bob")).toBe(0);
  } finally {
    await cleanup(home);
  }
});

it("lets exactly one of several simultaneous requests claim a generation", async () => {
  const { home, configPath } = await setup();
  try {
    await ensureRequestState(configPath);
    const results = await Promise.allSettled([0, 1, 2].map(() => advanceGeneration(configPath, "ann", 0)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toMatchObject({ failure: "stale" });
  } finally {
    await cleanup(home);
  }
});

it("never resets a counter: a removed and re-added person, or a changed config, keeps its generation", async () => {
  const { home, configPath } = await setup();
  try {
    await ensureRequestState(configPath);
    await advanceGeneration(configPath, "ann", 0);
    await advanceGeneration(configPath, "ann", 1);
    await writeRawConfig(configPath, { ...BASE, people: [] }, true);
    await writeRawConfig(configPath, { ...BASE, people: [{ name: "ann" }] }, true);
    await ensureRequestState(configPath);
    await expect(advanceGeneration(configPath, "ann", 0)).rejects.toMatchObject({ failure: "stale" });
    expect(await advanceGeneration(configPath, "ann", 2)).toBe(3);
  } finally {
    await cleanup(home);
  }
});

it("refuses to advance when the state does not exist, and creates nothing", async () => {
  const { home, configPath, file } = await setup();
  try {
    await expect(advanceGeneration(configPath, "ann", 0)).rejects.toMatchObject({ failure: "missing" });
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanup(home);
  }
});

it("a deleted state starts over with a new installation ID, so an earlier request names an ID that no longer exists", async () => {
  const { home, configPath, file } = await setup();
  try {
    const before = await ensureRequestState(configPath);
    await advanceGeneration(configPath, "ann", 0);
    await rm(file);
    const after = await ensureRequestState(configPath);
    expect(after.installationId).not.toBe(before.installationId);
    expect(after.generations).toEqual({});
  } finally {
    await cleanup(home);
  }
});

const damage: Array<[string, (file: string) => Promise<void>]> = [
  ["not JSON", (f) => writeFile(f, "not json", { mode: 0o600 })],
  ["an unknown field", (f) => writeFile(f, JSON.stringify({ version: 1, installationId: "a".repeat(32), generations: {}, extra: 1 }), { mode: 0o600 })],
  ["a bad installation ID", (f) => writeFile(f, JSON.stringify({ version: 1, installationId: "xyz", generations: {} }), { mode: 0o600 })],
  ["a bad person name", (f) => writeFile(f, JSON.stringify({ version: 1, installationId: "a".repeat(32), generations: { "../x": 1 } }), { mode: 0o600 })],
  ["a negative counter", (f) => writeFile(f, JSON.stringify({ version: 1, installationId: "a".repeat(32), generations: { ann: -1 } }), { mode: 0o600 })],
  ["an oversized file", (f) => writeFile(f, " ".repeat(100 * 1024), { mode: 0o600 })],
  ["group-readable mode", async (f) => { await writeFile(f, JSON.stringify({ version: 1, installationId: "a".repeat(32), generations: {} })); await chmod(f, 0o640); }],
  ["a symlink", async (f) => { await writeFile(`${f}.real`, JSON.stringify({ version: 1, installationId: "a".repeat(32), generations: {} }), { mode: 0o600 }); await symlink(`${f}.real`, f); }],
];
for (const [label, make] of damage) {
  it(`never repairs or replaces a damaged state (${label}): it refuses and leaves the file as it was`, async () => {
    const { home, configPath, file } = await setup();
    try {
      await make(file);
      const before = await readFile(file);
      expect(await readRequestState(configPath)).toEqual({ state: "damaged" });
      await expect(ensureRequestState(configPath)).rejects.toMatchObject({ failure: "damaged" });
      await expect(advanceGeneration(configPath, "ann", 0)).rejects.toMatchObject({ failure: "damaged" });
      expect((await readFile(file)).equals(before)).toBe(true);
      expect((await readdir(dirname(file))).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    } finally {
      await cleanup(home);
    }
  });
}

it("refuses names that are not valid people, so a counter key can never be __proto__ or a path", async () => {
  const { home, configPath, file } = await setup();
  try {
    await ensureRequestState(configPath);
    const before = await readFile(file);
    for (const name of ["__proto__", "Ann", "", "a/b", "x".repeat(40)]) {
      await expect(advanceGeneration(configPath, name, 0)).rejects.toMatchObject({ failure: "stale" });
    }
    expect((await readFile(file)).equals(before)).toBe(true);
    // A valid name that is also an Object.prototype property still behaves like any other person.
    const fresh = await readRequestState(configPath);
    if (fresh.state !== "ready") throw new Error("expected ready");
    expect(generationOf(fresh.value, "constructor")).toBe(0);
    expect(await advanceGeneration(configPath, "constructor", 0)).toBe(1);
    expect(REQUEST_STATE_FILE).toBe("request-state.json");
  } finally {
    await cleanup(home);
  }
});


it("leaves the previous state readable when a proposed write exceeds its bounds", async () => {
  const { home, configPath, file } = await setup();
  try {
    const state = await ensureRequestState(configPath);
    const generations = Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`person-${index}`, 0]));
    await expect(writeState(file, { ...state, generations })).rejects.toMatchObject({ failure: "limit" });
    expect(await readRequestState(configPath)).toEqual({ state: "ready", value: state });
  } finally {
    await cleanup(home);
  }
});
