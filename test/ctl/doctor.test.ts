import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { judge, manifestRange, parseRange, parseVersion, probeVersion, type VersionProbe } from "../../tools/ctl/doctor.js";
import { sandbox, writeJson } from "./cli-helpers.js";
import { tmp } from "./helpers.js";

const RANGE = ">=0.17.4 <0.23.0";
const output = (stdout: string): VersionProbe => ({ kind: "output", stdout });
const status = (stdout: string, range: string | undefined = RANGE) => judge(output(stdout), range).status;

describe("doctor version judgement", () => {
  it("compares at both bounds", () => {
    expect(status("0.17.3\n")).toBe("out-of-range");
    expect(status("0.17.4\n")).toBe("in-range");
    expect(status("0.22.999\n")).toBe("in-range");
    expect(status("0.23.0\n")).toBe("out-of-range");
    expect(status("1.0.0")).toBe("out-of-range");
    // Numeric, not textual, comparison.
    expect(status("0.100.0")).toBe("out-of-range");
    expect(status("0.9.0")).toBe("out-of-range");
  });

  it("never calls a prerelease in range, and reports what Paseo's loader would do", () => {
    expect(judge(output("0.17.4-beta.1"), RANGE)).toEqual({ status: "prerelease", version: "0.17.4-beta.1", loads: true });
    expect(judge(output("0.22.1-rc.0"), RANGE)).toEqual({ status: "prerelease", version: "0.22.1-rc.0", loads: true });
    expect(judge(output("0.23.0-beta.1"), RANGE)).toEqual({ status: "prerelease", version: "0.23.0-beta.1", loads: false });
    expect(judge(output("0.17.3-beta.1"), RANGE)).toEqual({ status: "prerelease", version: "0.17.3-beta.1", loads: false });
  });

  it.each(["", "v0.22.1", "0.22", "0.22.1+build", "0.22.1\n0.22.1", "paseo 0.22.1", "latest", "01.2.3", "9".repeat(20) + ".0.0"])(
    "calls %j unparseable",
    (text) => expect(status(text)).toBe("unparseable"),
  );

  it("is unknown, never supported, when the run failed or the range is unreadable", () => {
    expect(judge({ kind: "failed", reason: "x" }, RANGE).status).toBe("unknown");
    expect(judge({ kind: "not-found" }, RANGE).status).toBe("not-found");
    for (const range of [undefined, "", "*", "^0.22.0", "~0.22.0", "0.22.x", ">=0.17.4 || <0.1.0", ">=0.17.4-beta.1", ">= 0.17.4", "0.22.1"]) {
      expect(judge(output("0.22.1"), range).status, String(range)).toBe("unknown");
    }
  });

  it("can read the range this package's manifest declares", async () => {
    const range = manifestRange(await readFile(join(__dirname, "../../paseo-plugin.json"), "utf8"));
    expect(range).toBeDefined();
    expect(parseRange(range as string)).toBeDefined();
    expect(manifestRange("not json")).toBeUndefined();
    expect(manifestRange('{"requirements":{}}')).toBeUndefined();
    expect(parseVersion("0.22.1")?.prerelease).toBe(false);
  });
});

async function script(body: string): Promise<string> {
  const path = join(await tmp(), "paseo");
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

describe("doctor subprocess", () => {
  it("returns stdout and passes only --version", async () => {
    expect(await probeVersion(await script('echo "$@"'))).toEqual(output("--version\n"));
  });

  it("tells a missing binary from one that fails", async () => {
    expect(await probeVersion(join(await tmp(), "paseo"))).toEqual({ kind: "not-found" });
    expect(await probeVersion(await script("exit 3"))).toEqual({ kind: "failed", reason: "it exited with status 3" });
    const plain = join(await tmp(), "paseo");
    await writeFile(plain, "x", { mode: 0o600 });
    expect((await probeVersion(plain)).kind).toBe("failed");
  });

  it("kills a run that takes too long", async () => {
    const started = Date.now();
    expect(await probeVersion(await script("exec sleep 30"), { timeoutMs: 200 })).toEqual({ kind: "failed", reason: "it did not finish within 200 ms" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("kills a run that prints too much", async () => {
    const binary = await script("exec head -c 100000 /dev/zero");
    expect(await probeVersion(binary)).toEqual({ kind: "failed", reason: "it printed more than 4096 bytes" });
  });
});

describe("doctor command", () => {
  const base = { userHome: "/home/tester", listenAddress: "127.0.0.1", basePort: 7100, paseoBinary: "/opt/paseo/bin/paseo" };
  const probe = (result: VersionProbe, seen: string[] = []) => ({
    paseoRange: RANGE,
    paseoVersionProbe: async (binary: string) => (seen.push(binary), result),
  });

  it("shows unknown for separate people, never their pinned version", async () => {
    const s = await sandbox();
    await writeJson(s.configFile, {
      ...base,
      paseoVersion: "0.21.0",
      people: [
        { name: "ann", isolation: "same-user" },
        { name: "cy", isolation: "unix-account", unixAccount: "svc-cy", install: "separate", providers: ["claude"] },
      ],
    });
    const seen: string[] = [];
    const r = await s.run(["doctor"], probe(output("0.22.1\n"), seen));
    expect(r.code).toBe(0);
    expect(seen).toEqual(["/opt/paseo/bin/paseo"]);
    expect(r.out).toContain("0.22.1  in range");
    expect(r.out).toMatch(/ann +uses the host paseo above/);
    expect(r.out).toMatch(/cy +unknown \(own install/);
    expect(r.out).not.toContain("0.21.0");
  });

  it.each([
    [output("0.22.1"), 0, "in range"],
    [output("0.23.0"), 1, "OUT OF RANGE"],
    [output("0.22.1-beta.1"), 1, "PRERELEASE"],
    [output("\u001b[31mhello"), 1, "UNPARSEABLE"],
    [{ kind: "not-found" } as VersionProbe, 1, "NOT FOUND"],
    [{ kind: "failed", reason: "it exited with status 3" } as VersionProbe, 1, "unknown: it exited"],
  ])("reports %j with exit %i", async (result, code, text) => {
    const s = await sandbox();
    await writeJson(s.configFile, { ...base, people: [] });
    const r = await s.run(["doctor"], probe(result));
    expect(r.code).toBe(code);
    expect(r.out).toContain(text);
    expect(r.out).not.toContain("\u001b");
  });

  it("checks the detected paseo before init, and says not found without one", async () => {
    const seen: string[] = [];
    const found = await sandbox({ detected: { paseoBinary: "/usr/local/bin/paseo" } });
    expect((await found.run(["doctor"], probe(output("0.22.1"), seen))).code).toBe(0);
    expect(seen).toEqual(["/usr/local/bin/paseo"]);
    const none = await sandbox({ detected: {} });
    const r = await none.run(["doctor"], probe(output("0.22.1")));
    expect(r.code).toBe(1);
    expect(r.out).toContain("(no paseo on PATH): NOT FOUND");
  });

  it("does not execute the binary as root", async () => {
    const s = await sandbox();
    const seen: string[] = [];
    const r = await s.run(["doctor"], { ...probe(output("0.22.1"), seen), isRoot: () => true });
    expect(r.code).toBe(1);
    expect(r.out).toContain("not run as root");
    expect(seen).toEqual([]);
  });

  it("refuses a missing --config, a relative binary and stray arguments, running nothing", async () => {
    const s = await sandbox();
    const seen: string[] = [];
    expect((await s.run(["doctor", "--config", join(s.root, "nope.json")], probe(output("0.22.1"), seen))).code).toBe(2);
    await writeJson(s.configFile, { ...base, paseoBinary: "paseo", people: [] });
    expect((await s.run(["doctor"], probe(output("0.22.1"), seen))).code).toBe(2);
    expect((await s.run(["doctor", "ann"], probe(output("0.22.1"), seen))).code).toBe(2);
    expect(seen).toEqual([]);
  });
});
