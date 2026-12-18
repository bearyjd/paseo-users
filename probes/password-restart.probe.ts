import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { rotatePasswordFiles, rollbackPasswordFiles } from "../server/people/password-rotate.js";
import { connect, startDisposableDaemon, type Harness } from "./daemon-harness.js";

/**
 * A rotated password file is the password a restarted daemon accepts. The daemon reads `PASEO_PASSWORD` from the person's
 * `<name>.env` file (systemd `EnvironmentFile=` in a real install; here the same line is read by the probe and put in the
 * disposable daemon's environment). Disposable only: temp homes, loopback, ephemeral ports. Opt in with PASEO_PROBE=1.
 */
const enabled = process.env.PASEO_PROBE === "1";
const cli = () =>
  process.env.PASEO_PROBE_CLI ?? execFileSync("realpath", [execFileSync("which", ["paseo"], { encoding: "utf8" }).trim()], { encoding: "utf8" }).trim();

const passwordOf = async (file: string): Promise<string> => {
  const line = (await readFile(file, "utf8")).split("\n").find((l) => l.startsWith("PASEO_PASSWORD="));
  if (!line) throw new Error("no PASEO_PASSWORD line");
  return line.slice("PASEO_PASSWORD=".length);
};

describe.skipIf(!enabled)("a restart loads the rotated password", () => {
  const harnesses: Harness[] = [];
  let work = "";
  afterAll(async () => {
    await Promise.all(harnesses.map((h) => h.stop()));
    if (work) await rm(work, { recursive: true, force: true });
  });

  const start = async (file: string): Promise<Harness> => {
    const h = await startDisposableDaemon(cli(), { env: { PASEO_PASSWORD: await passwordOf(file) } });
    harnesses.push(h);
    return h;
  };
  const opens = async (h: Harness, password: string, id: string): Promise<boolean> => {
    const s = await connect(h, { password, clientId: id });
    const ok = s.serverInfo !== null;
    s.close();
    return ok;
  };

  it("accepts the new password and refuses the old one; a rollback restores the old one", async () => {
    work = await realpath(await mkdtemp(join(tmpdir(), "paseo-users-rotate-restart-")));
    const files = { env: join(work, "ann.env"), backup: join(work, "ann.env.bak") };
    await writeFile(files.env, "PASEO_PASSWORD=synthetic-old-password-1234567890\n", { mode: 0o600 });
    const before = await passwordOf(files.env);

    const first = await start(files.env);
    expect(await opens(first, before, "old-on-old")).toBe(true);

    await rotatePasswordFiles(files);
    const rotated = await passwordOf(files.env);
    expect(rotated).not.toBe(before);
    expect(await opens(first, before, "old-before-restart")).toBe(true); // a running daemon keeps the old one

    const second = await start(files.env); // the restart
    expect(await opens(second, rotated, "new-on-new")).toBe(true);
    expect(await opens(second, before, "old-on-new")).toBe(false);

    await rollbackPasswordFiles(files);
    const third = await start(files.env);
    expect(await opens(third, before, "old-after-rollback")).toBe(true);
    expect(await opens(third, rotated, "new-after-rollback")).toBe(false);
  });
});
