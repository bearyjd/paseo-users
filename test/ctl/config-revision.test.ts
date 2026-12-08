import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyAtRevision, readConfigSnapshot, UsageError } from "../../server/people/store.js";

async function fixture() {
  const file = join(await mkdtemp(join(tmpdir(), "pu-rev-")), "config.json");
  await writeFile(file, `${JSON.stringify({ version: 1, people: [] }, null, 2)}\n`);
  return file;
}

describe("revision-bound configuration changes", () => {
  it("applies a change when the revision still matches and returns the new revision", async () => {
    const file = await fixture();
    const before = await readConfigSnapshot(file);
    const next = await applyAtRevision(file, before.revision, (raw) => ({ ...raw, note: "a" }), false);

    expect(JSON.parse(await readFile(file, "utf8")).note).toBe("a");
    expect(next).not.toBe(before.revision);
    expect((await readConfigSnapshot(file)).revision).toBe(next);
  });

  it("rejects a stale preview without writing, including after a whitespace-only direct edit", async () => {
    const file = await fixture();
    const before = await readConfigSnapshot(file);
    await writeFile(file, `${await readFile(file, "utf8")}\n`);
    const edited = await readFile(file, "utf8");

    await expect(applyAtRevision(file, before.revision, (raw) => ({ ...raw, note: "x" }), false))
      .rejects.toThrow(UsageError);
    expect(await readFile(file, "utf8")).toBe(edited);
  });

  it("lets only one of two confirmations of the same preview win", async () => {
    const file = await fixture();
    const { revision } = await readConfigSnapshot(file);
    const results = await Promise.allSettled(["a", "b"].map((note) =>
      applyAtRevision(file, revision, (raw) => ({ ...raw, note }), false)));

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});
