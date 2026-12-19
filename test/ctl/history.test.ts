import { readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HISTORY_FILE, historyPath, readHistory, recordHistory } from "../../server/people/history.js";
import { defaultConfigPath, writeRawConfig } from "../../server/people/store.js";
import { BASE, tmp } from "./helpers.js";

const setup = async () => {
  const home = await tmp();
  const env = { home };
  const configPath = defaultConfigPath(env);
  await writeRawConfig(configPath, { ...BASE, people: [{ name: "ann" }] }, true);
  return { home, env, configPath };
};

it("starts empty, then lists entries newest first, as a 0600 file holding no secret fields", async () => {
  const { home, env, configPath } = await setup();
  try {
    expect(await readHistory(env)).toEqual({ state: "ready", entries: [] });
    await recordHistory(configPath, { action: "password-rotate", person: "ann", outcome: "applied" }, Date.UTC(2026, 11, 19, 10, 0, 0));
    await recordHistory(configPath, { action: "hostnames", person: "ann", outcome: "refused", reason: "bad-signature" }, Date.UTC(2026, 11, 19, 11, 0, 0));
    const read = await readHistory(env);
    expect(read).toEqual({
      state: "ready",
      entries: [
        { at: "2026-12-19T11:00:00.000Z", action: "hostnames", person: "ann", outcome: "refused", reason: "bad-signature" },
        { at: "2026-12-19T10:00:00.000Z", action: "password-rotate", person: "ann", outcome: "applied" },
      ],
    });
    expect((await stat(historyPath(configPath))).mode & 0o777).toBe(0o600);
    const text = await readFile(historyPath(configPath), "utf8");
    for (const line of text.trim().split("\n")) expect(Object.keys(JSON.parse(line)).every((k) => ["at", "action", "person", "outcome", "reason", "count"].includes(k))).toBe(true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("folds repeated identical refusals into one counted entry, so a flood cannot push real history out", async () => {
  const { home, env, configPath } = await setup();
  try {
    await recordHistory(configPath, { action: "password-rotate", person: "ann", outcome: "applied" }, 1_000);
    for (let i = 0; i < 500; i++) await recordHistory(configPath, { action: "hostnames", person: "ann", outcome: "refused", reason: "stale" }, 2_000 + i);
    const read = await readHistory(env);
    expect(read.state).toBe("ready");
    if (read.state !== "ready") return;
    expect(read.entries).toHaveLength(2);
    expect(read.entries[0]).toMatchObject({ outcome: "refused", reason: "stale", count: 500 });
    expect(read.entries[1]).toMatchObject({ action: "password-rotate", outcome: "applied" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("keeps at most 200 entries and replaces an oversized or damaged file", async () => {
  const { home, env, configPath } = await setup();
  try {
    for (let i = 0; i < 205; i++) await recordHistory(configPath, { action: i % 2 ? "password-keep" : "password-rotate", person: "ann", outcome: "applied" }, 1_000 + i);
    const text = await readFile(historyPath(configPath), "utf8");
    expect(text.trim().split("\n")).toHaveLength(200);
    await writeFile(historyPath(configPath), "x".repeat(200 * 1024), { mode: 0o600 });
    expect(await readHistory(env)).toEqual({ state: "unavailable" });
    await recordHistory(configPath, { action: "hostnames", person: "ann", outcome: "applied" }, 5_000);
    expect(await readHistory(env)).toMatchObject({ state: "ready", entries: [{ action: "hostnames" }] });
    await writeFile(historyPath(configPath), 'not json\n{"at":"nope"}\n', { mode: 0o600 });
    expect(await readHistory(env)).toEqual({ state: "ready", entries: [] });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("never stores an unexpected person name, and refuses a symlinked history file", async () => {
  const { home, env, configPath } = await setup();
  try {
    await recordHistory(configPath, { action: "hostnames", person: "Ann; rm -rf /", outcome: "refused", reason: "invalid" }, 1_000);
    expect(await readHistory(env)).toMatchObject({ state: "ready", entries: [{ person: "unknown" }] });
    await rm(historyPath(configPath));
    const target = join(home, "elsewhere.jsonl");
    await writeFile(target, "");
    await symlink(target, join(home, ".config", "paseo-users", HISTORY_FILE));
    expect(await readHistory(env)).toEqual({ state: "unavailable" });
    await recordHistory(configPath, { action: "hostnames", person: "ann", outcome: "applied" }, 2_000); // replaces the link, writes nothing through it
    expect(await readFile(target, "utf8")).toBe("");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
