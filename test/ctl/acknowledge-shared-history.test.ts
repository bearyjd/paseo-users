import { spawn } from "node:child_process";
import { once } from "node:events";
import { open, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { sandbox, writeJson } from "./cli-helpers.js";
import { rawCfg } from "./helpers.js";

const ACK = "shared-provider-history";

/** An old config: two shared people, one separate person, one existing daemon, no acknowledgement. */
const oldConfig = () =>
  rawCfg({
    webUi: true,
    paseoVersion: "0.17.4",
    existingDaemons: [{ name: "main", port: 7000 }],
    people: [
      { name: "ann", port: 7300, hostnames: ["ann.example.test"] },
      { name: "bob" },
      { name: "cy", isolation: "unix-account", unixAccount: "svc-cy", install: "separate", providers: ["claude"] },
    ],
  });

async function stored(value: unknown) {
  const s = await sandbox();
  await writeJson(s.configFile, value);
  return { s, before: await readFile(s.configFile, "utf8") };
}

/** Contents and metadata through one handle, so no path is checked and then used (CodeQL js/file-system-race). */
async function snapshot(file: string) {
  const handle = await open(file, "r");
  try {
    return { text: await handle.readFile("utf8"), info: await handle.stat() };
  } finally {
    await handle.close();
  }
}

describe("acknowledge-shared-history", () => {
  it("is named by the error of an old config", async () => {
    const { s } = await stored(oldConfig());
    for (const argv of [["list"], ["plan"], ["doctor"], ["check-url", "ann"], ["hostnames", "ann", "--set", "a.example.test"]]) {
      const r = await s.run(argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain("To see who shares history and repair this config, run: paseo-users acknowledge-shared-history\n");
    }
  });

  it("names the --config, older-form and --from file in the command", async () => {
    const s = await sandbox();
    const file = await writeJson(join(s.root, "old dir", "old.json"), oldConfig());
    for (const argv of [["list", "--config", file], ["doctor", "--config", file], ["plan", file], ["init", "--from", file]]) {
      const r = await s.run(argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain(`run: paseo-users acknowledge-shared-history --config '${file}'\n`);
    }
    expect((await s.run(["acknowledge-shared-history", "--config", file, "--accept"])).code).toBe(0);
    expect((await s.run(["init", "--from", file])).code).toBe(0);
    expect((await s.run(["plan"])).code).toBe(0);
  });

  it("does not suggest the repair when only a new person lacks the acknowledgement", async () => {
    const { s } = await stored(rawCfg({ people: [{ name: "ann" }] }));
    const r = await s.run(["add", "bob", "--shared"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--acknowledge-shared-history");
    expect(r.err).not.toContain("repair this config");
  });

  it("shows who shares with whom and writes nothing without --accept", async () => {
    const { s, before } = await stored(oldConfig());
    const r = await s.run(["acknowledge-shared-history"]);
    expect(r.code).toBe(2);
    expect(r.out).toContain('ann [NOT recorded] shares with: bob, existing daemon "main"\n');
    expect(r.out).toContain('bob [NOT recorded] shares with: ann, existing daemon "main"\n');
    expect(r.out).not.toContain("cy");
    expect(r.err).toContain("nothing was written");
    expect(r.err).toContain("paseo-users acknowledge-shared-history --accept");
    expect(await readFile(s.configFile, "utf8")).toBe(before);
  });

  it("repairs with --accept, preserving every other field, by atomic replace", async () => {
    const { s } = await stored(oldConfig());
    const inode = (await snapshot(s.configFile)).info.ino;
    const r = await s.run(["acknowledge-shared-history", "--accept"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("ann, bob");
    const expected = oldConfig() as { people: Record<string, unknown>[] };
    expected.people[0]!.acknowledge = [ACK];
    expected.people[1]!.acknowledge = [ACK];
    const after = await snapshot(s.configFile);
    const written = JSON.parse(after.text);
    expect(written).toEqual(expected);
    expect(() => parseConfig(written)).not.toThrow();
    expect(after.info.mode & 0o777).toBe(0o600);
    expect(after.info.ino).not.toBe(inode);
    expect(await readdir(dirname(s.configFile))).toEqual(["config.json"]);
    expect((await s.run(["list"])).code).toBe(0);
  });

  it("changes nothing when it is already recorded or nobody shares", async () => {
    for (const people of [[{ name: "ann", acknowledge: [ACK] }, { name: "bob", acknowledge: [ACK] }], [{ name: "ann" }]]) {
      const { s, before } = await stored(rawCfg({ people }));
      const r = await s.run(["acknowledge-shared-history", "--accept"]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toContain("Nothing changed");
      expect(await readFile(s.configFile, "utf8")).toBe(before);
    }
  });

  it.each([
    ["a schema error", { surprise: true }],
    ["a rule error", { listenAddress: "0.0.0.0" }],
    ["an unknown acknowledge value", { people: [{ name: "ann", acknowledge: ["everything"] }, { name: "bob" }] }],
    ["a duplicate person", { people: [{ name: "ann" }, { name: "ann" }] }],
  ])("fails closed on %s, with and without --accept", async (_label, extra) => {
    const { s, before } = await stored(rawCfg(extra));
    for (const flags of [[], ["--accept"]]) {
      const r = await s.run(["acknowledge-shared-history", ...flags]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("invalid config");
      expect(await readFile(s.configFile, "utf8")).toBe(before);
    }
  });

  it("refuses to write while another process holds the config lock", async () => {
    const { s, before } = await stored(oldConfig());
    const holder = spawn("flock", ["--exclusive", "--no-fork", dirname(s.configFile), process.execPath,
      "--eval", 'console.log("locked"); process.stdin.resume();'], { stdio: ["pipe", "pipe", "ignore"] });
    const closed = once(holder, "close");
    try {
      await Promise.race([
        once(holder.stdout, "data"),
        closed.then(() => { throw new Error("lock fixture exited early"); }),
      ]);
      const r = await s.run(["acknowledge-shared-history", "--accept"]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("configuration is busy");
      expect(await readFile(s.configFile, "utf8")).toBe(before);
    } finally {
      holder.kill("SIGKILL");
      await closed;
    }
  });
});
