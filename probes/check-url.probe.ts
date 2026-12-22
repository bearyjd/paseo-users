import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../tools/ctl/cli.js";
import { startDisposableDaemon } from "./daemon-harness.js";

/** `check-url` against a real disposable daemon on loopback, over plain HTTP. No proxy, TLS or real name is involved. */
const enabled = process.env.PASEO_PROBE === "1";
const cli = () =>
  process.env.PASEO_PROBE_CLI ?? execFileSync("realpath", [execFileSync("which", ["paseo"], { encoding: "utf8" }).trim()], { encoding: "utf8" }).trim();

const lookup: LookupFunction = (_hostname, options, callback) =>
  options.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4);

describe.skipIf(!enabled)("check-url against a real daemon", () => {
  it("tells a listed name (reachable) from an unlisted one (invalid-host)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-users-check-url-"));
    const daemon = await startDisposableDaemon(cli(), { env: { PASEO_HOSTNAMES: "ann.example.test" } });
    try {
      const file = join(dir, "config.json");
      await writeFile(file, JSON.stringify({
        listenAddress: "127.0.0.1",
        basePort: 6800,
        paseoBinary: "/opt/paseo/bin/paseo",
        userHome: "/home/tester",
        people: [{ name: "ann", hostnames: ["ann.example.test", "unlisted.example.test"] }],
      }));
      const run = async (host: string) => {
        let out = "";
        const code = await main(["check-url", "ann", "--config", file, "--host", host, "--port", String(daemon.port), "--http"], {
          stdout: (t) => { out += t; },
          stderr: (t) => { out += t; },
          env: { home: dir },
          urlCheck: { lookup },
        });
        return { code, out };
      };
      expect(await run("ann.example.test")).toMatchObject({ code: 0, out: expect.stringContaining("PASS reachable") });
      expect(await run("unlisted.example.test")).toMatchObject({ code: 1, out: expect.stringContaining("FAIL invalid-host") });
    } finally {
      await daemon.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
