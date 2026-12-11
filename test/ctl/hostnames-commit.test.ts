import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { readHostnamesPreview } from "../../server/people/hostnames-preview.js";
import { readConfigSnapshot } from "../../server/people/store.js";
import { sandbox } from "./cli-helpers.js";

async function ready() {
  const s = await sandbox();
  expect((await s.run(["init", "--listen", "127.0.0.1"])).code).toBe(0);
  expect((await s.run(["add", "ann", "--shared", "--acknowledge-shared-history"])).code).toBe(0);
  return s;
}
const stored = async (file: string) => JSON.parse(await readFile(file, "utf8")).people[0].hostnames;

describe("terminal commit of a previewed hostnames change", () => {
  it("runs the command the preview returns, then refuses it once the configuration has changed", async () => {
    const s = await ready();
    const preview = await readHostnamesPreview(s.env, { person: "ann", hostnames: ["ann.example.test"] });
    if (preview.state !== "ready") throw new Error(`expected a ready preview, got ${preview.state}`);
    const args = preview.command.split(" ").slice(1);

    const first = await s.run(args);
    expect(first.code).toBe(0);
    expect(await stored(s.configFile)).toEqual(["ann.example.test"]);

    const again = await s.run(args);
    expect(again.code).toBe(2);
    expect(again.err).toContain("changed since the preview");
  });

  it("leaves the file alone on a stale revision and rejects a malformed one or one without a change", async () => {
    const s = await ready();
    const { revision } = await readConfigSnapshot(s.configFile);
    expect((await s.run(["hostnames", "ann", "--set", "a.example.test"])).code).toBe(0);
    const after = await readFile(s.configFile, "utf8");

    expect((await s.run(["hostnames", "ann", "--set", "b.example.test", "--expect-revision", revision])).code).toBe(2);
    expect((await s.run(["hostnames", "ann", "--clear", "--expect-revision", "abc"])).code).toBe(2);
    expect((await s.run(["hostnames", "ann", "--expect-revision", revision])).code).toBe(2);
    expect(await readFile(s.configFile, "utf8")).toBe(after);
  });

  it("returns a clear command when the preview empties the list", async () => {
    const s = await ready();
    expect((await s.run(["hostnames", "ann", "--set", "a.example.test"])).code).toBe(0);
    const preview = await readHostnamesPreview(s.env, { person: "ann", hostnames: [] });
    if (preview.state !== "ready") throw new Error("expected a ready preview");
    expect(preview.command).toMatch(/^paseo-users hostnames ann --clear --expect-revision [0-9a-f]{64}$/);
    expect((await s.run(preview.command.split(" ").slice(1))).code).toBe(0);
    expect(await stored(s.configFile)).toBeUndefined();
  });
});
