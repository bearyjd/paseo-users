import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../../server/people/config.js";
import { confirmHostnameChange, previewHostnameChange } from "../../server/people/hostname-change.js";
import { UsageError } from "../../server/people/store.js";
import { rawCfg } from "./helpers.js";

const ACK = { acknowledge: ["shared-provider-history"] };

async function fixture() {
  const file = join(await mkdtemp(join(tmpdir(), "pu-host-")), "config.json");
  const raw = rawCfg({ people: [{ name: "ann", hostnames: ["old.example.test"], ...ACK }, { name: "bob", ...ACK }] });
  await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`);
  return file;
}
const stored = async (file: string) => JSON.parse(await readFile(file, "utf8")).people;

describe("hostname change preview", () => {
  it("describes the change without writing", async () => {
    const file = await fixture();
    const before = await readFile(file, "utf8");
    const preview = await previewHostnameChange(file, "ann", ["new.example.test", ".proxy.example.test"]);

    expect(preview).toMatchObject({ person: "ann", before: ["old.example.test"], after: ["new.example.test", ".proxy.example.test"] });
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("confirms against the previewed revision, changes only that person, and clears on an empty list", async () => {
    const file = await fixture();
    await confirmHostnameChange(file, await previewHostnameChange(file, "ann", ["new.example.test"]), false);
    expect((await stored(file)).map((p: { name: string; hostnames?: string[] }) => [p.name, p.hostnames])).toEqual([["ann", ["new.example.test"]], ["bob", undefined]]);

    await confirmHostnameChange(file, await previewHostnameChange(file, "ann", []), false);
    expect((await stored(file))[0]).not.toHaveProperty("hostnames");
  });

  it("refuses a stale preview and leaves the file as the other writer left it", async () => {
    const file = await fixture();
    const preview = await previewHostnameChange(file, "ann", ["new.example.test"]);
    await confirmHostnameChange(file, await previewHostnameChange(file, "bob", ["bob.example.test"]), false);
    const after = await readFile(file, "utf8");

    await expect(confirmHostnameChange(file, preview, false)).rejects.toThrow(UsageError);
    expect(await readFile(file, "utf8")).toBe(after);
  });

  it("rejects invalid hostnames and unknown people before any write", async () => {
    const file = await fixture();
    await expect(previewHostnameChange(file, "ann", ["*"])).rejects.toThrow(ConfigError);
    await expect(previewHostnameChange(file, "zed", ["a.example.test"])).rejects.toThrow(UsageError);
  });
});
