import { readFile, rm, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { confirmHostnameChange } from "../../server/people/hostname-change.js";
import { readHostnamesPreview } from "../../server/people/hostnames-preview.js";
import { defaultConfigPath, readConfigSnapshot, writeRawConfig } from "../../server/people/store.js";
import { hostnamesPreviewRpc } from "../../shared/people.js";
import { BASE, tmp } from "./helpers.js";

const ACK = { acknowledge: ["shared-provider-history"] };

async function setup() {
  const home = await tmp();
  const env = { home, xdgConfigHome: join(home, "config") };
  const file = defaultConfigPath(env);
  await writeRawConfig(file, { ...BASE, people: [{ name: "ann", hostnames: ["old.example.test"], ...ACK }, { name: "bob", ...ACK }] }, true);
  return { home, env, file };
}

describe("users.people.hostnames.preview", () => {
  it("describes the change, marks it unenforced and writes nothing", async () => {
    const { home, env, file } = await setup();
    try {
      const before = await readFile(file, "utf8");
      const result = await readHostnamesPreview(env, { person: "ann", hostnames: ["new.example.test"] });

      expect(result).toEqual({
        state: "ready",
        revision: (await readConfigSnapshot(file)).revision,
        person: "ann",
        before: ["old.example.test"],
        after: ["new.example.test"],
        command: `paseo-users hostnames ann --set new.example.test --expect-revision ${(await readConfigSnapshot(file)).revision}`,
        enforcement: "none",
      });
      expect(await readFile(file, "utf8")).toBe(before);
      expect(JSON.stringify(result)).not.toContain(home);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("returns a revision that the confirm step accepts only while the file is unchanged", async () => {
    const { home, env, file } = await setup();
    try {
      const result = await readHostnamesPreview(env, { person: "ann", hostnames: ["new.example.test"] });
      if (result.state !== "ready") throw new Error("expected a ready preview");
      await writeRawConfig(file, { ...BASE, people: [{ name: "ann", ...ACK }, { name: "bob", ...ACK }] }, true);

      await expect(confirmHostnameChange(file, result, true)).rejects.toThrow("changed since the preview");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports invalid hostnames, an unknown person without naming anyone else, and unconfigured or symlinked configs", async () => {
    const { home, env, file } = await setup();
    try {
      const invalid = await readHostnamesPreview(env, { person: "ann", hostnames: ["*", "true"] });
      expect(invalid.state).toBe("invalid");
      expect(invalid).toMatchObject({ issues: expect.arrayContaining([expect.stringContaining("ann:")]) });

      expect(await readHostnamesPreview(env, { person: "zed", hostnames: [] })).toEqual({ state: "unknown-person" });

      const target = `${file}.real`;
      await writeRawConfig(target, { ...BASE, people: [{ name: "ann", ...ACK }] }, true);
      await unlink(file);
      await symlink(target, file);
      expect(await readHostnamesPreview(env, { person: "ann", hostnames: [] })).toEqual({ state: "unavailable" });
      await unlink(file);
      expect(await readHostnamesPreview(env, { person: "ann", hostnames: [] })).toEqual({ state: "unconfigured" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("accepts only a narrow typed input", () => {
    const { input } = hostnamesPreviewRpc;
    expect(input.safeParse({ person: "ann", hostnames: ["a.example.test"] }).success).toBe(true);
    expect(input.safeParse({ person: "ann", hostnames: [], path: "/etc/passwd" }).success).toBe(false);
    expect(input.safeParse({ person: "", hostnames: [] }).success).toBe(false);
    expect(input.safeParse({ person: "ann", hostnames: Array(17).fill("a.example.test") }).success).toBe(false);
    expect(input.safeParse({ person: "ann", hostnames: ["a".repeat(254)] }).success).toBe(false);
  });
});
