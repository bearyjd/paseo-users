import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAddPersonPreview } from "../../server/people/add-preview.js";
import { readHostnamesPreview } from "../../server/people/hostnames-preview.js";
import { defaultConfigPath, writeRawConfig } from "../../server/people/store.js";
import { sandbox } from "./cli-helpers.js";
import { BASE, tmp } from "./helpers.js";

const ACK = { acknowledge: ["shared-provider-history"] };

describe("a config that is already invalid is not described to the caller", () => {
  it("returns only `unavailable`, with no path or other person's detail, from both preview RPCs", async () => {
    const home = await tmp();
    const env = { home, xdgConfigHome: join(home, "config") };
    try {
      await writeRawConfig(defaultConfigPath(env), {
        ...BASE,
        people: [{ name: "alice", ...ACK, workspaceRoot: "/tmp/alice-private" }, { name: "bob", ...ACK }],
      }, true);
      const results = [
        await readAddPersonPreview(env, { name: "zed", hostnames: [], acknowledgeSharedHistory: true }),
        await readHostnamesPreview(env, { person: "bob", hostnames: [] }),
      ];

      expect(results).toEqual([{ state: "unavailable" }, { state: "unavailable" }]);
      expect(JSON.stringify(results)).not.toContain("alice-private");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("adding a person never moves an existing person's port", () => {
  it("refuses an explicit port that the acknowledgement-repaired config would shift, and leaves the file alone", async () => {
    const s = await sandbox();
    // alice has no acknowledgement, so this stored config does not validate on its own. Her daemon is assumed to run on 7100.
    await writeRawConfig(s.configFile, { ...BASE, people: [{ name: "alice" }, { name: "bob", ...ACK }] }, true);
    const before = await readFile(s.configFile, "utf8");

    const result = await s.run(["add", "carol", "--shared", "--acknowledge-shared-history", "--port", "7100"]);

    expect(result.code).toBe(2);
    expect(result.err).toMatch(/move the port|existing ports/);
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it("still lets the acknowledgement repair a stored config when nobody's port moves", async () => {
    const s = await sandbox();
    await writeRawConfig(s.configFile, { ...BASE, people: [{ name: "alice" }, { name: "bob", ...ACK }] }, true);

    expect((await s.run(["add", "carol", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
    const stored = JSON.parse(await readFile(s.configFile, "utf8")).people;
    expect(stored.map((p: { name: string }) => p.name)).toEqual(["alice", "bob", "carol"]);
  });
});
