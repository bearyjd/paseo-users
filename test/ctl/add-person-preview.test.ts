import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAddPersonPreview } from "../../server/people/add-preview.js";
import { defaultConfigPath, readConfigSnapshot, writeRawConfig } from "../../server/people/store.js";
import { addPersonPreviewRpc } from "../../shared/people.js";
import { sandbox } from "./cli-helpers.js";
import { BASE, tmp } from "./helpers.js";

const ACK = { acknowledge: ["shared-provider-history"] };
const input = (extra: Partial<{ name: string; hostnames: string[]; acknowledgeSharedHistory: boolean }> = {}) =>
  ({ name: "cy", hostnames: [], acknowledgeSharedHistory: false, ...extra });

describe("users.people.add.preview", () => {
  it("shows the port the person would get and the command, without writing or returning paths", async () => {
    const home = await tmp();
    const env = { home, xdgConfigHome: join(home, "config") };
    const file = defaultConfigPath(env);
    try {
      await writeRawConfig(file, { ...BASE, people: [{ name: "ann", ...ACK }, { name: "bob", ...ACK }] }, true);
      const before = await readFile(file, "utf8");
      const result = await readAddPersonPreview(env, input({ hostnames: ["cy.example.test"], acknowledgeSharedHistory: true }));

      expect(result).toEqual({
        state: "ready",
        revision: (await readConfigSnapshot(file)).revision,
        name: "cy",
        port: 7102,
        hostnames: ["cy.example.test"],
        acknowledge: true,
        widened: [],
        command: expect.stringMatching(/^paseo-users add cy --shared --acknowledge-shared-history --hostnames cy\.example\.test --expect-revision [0-9a-f]{64}$/),
        enforcement: "none",
      });
      expect(await readFile(file, "utf8")).toBe(before);
      expect(JSON.stringify(result)).not.toContain(home);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports the missing acknowledgement as invalid and lists who the acknowledgement would cover", async () => {
    const home = await tmp();
    const env = { home, xdgConfigHome: join(home, "config") };
    try {
      await writeRawConfig(defaultConfigPath(env), { ...BASE, people: [{ name: "ann" }] }, true);
      expect(await readAddPersonPreview(env, input())).toMatchObject({ state: "invalid", issues: expect.arrayContaining([expect.stringContaining("shared-provider-history")]) });
      expect(await readAddPersonPreview(env, input({ acknowledgeSharedHistory: true }))).toMatchObject({
        state: "ready", acknowledge: true, widened: ["ann"],
        command: expect.stringContaining("--acknowledge-shared-history"),
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports duplicates, bad names and bad hostnames as invalid, and an unconfigured or missing config", async () => {
    const home = await tmp();
    const env = { home, xdgConfigHome: join(home, "config") };
    try {
      expect(await readAddPersonPreview(env, input())).toEqual({ state: "unconfigured" });
      await writeRawConfig(defaultConfigPath(env), { ...BASE, people: [{ name: "ann", ...ACK }] }, true);
      for (const bad of [input({ name: "ann" }), input({ name: "Bad Name" }), input({ hostnames: ["*"] })]) {
        expect((await readAddPersonPreview(env, bad)).state).toBe("invalid");
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("accepts only a narrow typed input", () => {
    const { input: schema } = addPersonPreviewRpc;
    expect(schema.safeParse({ name: "cy", hostnames: [], acknowledgeSharedHistory: false }).success).toBe(true);
    expect(schema.safeParse({ name: "cy", hostnames: [], acknowledgeSharedHistory: false, port: 7000 }).success).toBe(false);
    expect(schema.safeParse({ name: "cy", hostnames: [], acknowledgeSharedHistory: "yes" }).success).toBe(false);
    expect(schema.safeParse({ name: "", hostnames: [], acknowledgeSharedHistory: false }).success).toBe(false);
  });
});

describe("terminal commit of a previewed new person", () => {
  async function ready() {
    const s = await sandbox();
    expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
    expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
    return s;
  }
  const names = async (file: string) => JSON.parse(await readFile(file, "utf8")).people.map((p: { name: string }) => p.name);

  it("runs the returned command, then refuses it once the configuration has changed", async () => {
    const s = await ready();
    const preview = await readAddPersonPreview(s.env, input({ hostnames: ["cy.example.test"], acknowledgeSharedHistory: true }));
    if (preview.state !== "ready") throw new Error(`expected a ready preview, got ${preview.state}`);
    const args = preview.command.split(" ").slice(1);

    expect((await s.run(args)).code).toBe(0);
    expect(await names(s.configFile)).toEqual(["ann", "cy"]);
    const again = await s.run(args);
    expect(again.code).toBe(2);
    expect(again.err).toContain("changed since the preview");
    expect(await names(s.configFile)).toEqual(["ann", "cy"]);
  });

  it("refuses a stale revision without writing, and rejects a malformed one or its use with --separate", async () => {
    const s = await ready();
    const { revision } = await readConfigSnapshot(s.configFile);
    expect((await s.run(["hostnames", "ann", "--set", "a.example.test"])).code).toBe(0);
    const after = await readFile(s.configFile, "utf8");

    expect((await s.run(["add", "cy", "--shared", "--expect-revision", revision])).code).toBe(2);
    expect((await s.run(["add", "cy", "--shared", "--expect-revision", "abc"])).code).toBe(2);
    expect((await s.run(["add", "cy", "--separate", "--unix-account", "svc-cy", "--providers", "claude", "--expect-revision", revision])).code).toBe(2);
    expect(await readFile(s.configFile, "utf8")).toBe(after);
  });
});
