import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROVIDER_INSTALL_SCRIPT } from "../../tools/ctl/provider-install.js";

describe("provider package verification", () => {
  it.each([true, false])("dispatches npm only for a matching digest (%s)", async (matches) => {
    const dir = await mkdtemp(join(tmpdir(), "pu-provider-test-"));
    const installed = join(dir, "installed");
    const npm = join(dir, "npm");
    const preload = join(dir, "preload.mjs");
    await writeFile(npm, '#!/bin/sh\n[ "$1 $2 $3 $4" = "install --global --prefix $EXPECTED_PREFIX" ] || exit 9\n/bin/cat "$5" > "$INSTALLED"\n', { mode: 0o700 });
    await writeFile(preload, `
process.getuid = () => 1000;
globalThis.fetch = async () => new Response(process.env.PROVIDER_FIXTURE);
`);

    const payload = "synthetic provider package bytes";
    const digest = createHash("sha512").update(matches ? payload : "a different fixture").digest("base64");
    const result = spawnSync(process.execPath, [
      "--import", preload, "--input-type=module", "--eval", PROVIDER_INSTALL_SCRIPT, "--",
      "example@1.0.0", "https://registry.npmjs.org/example/-/example-1.0.0.tgz", `sha512-${digest}`, dir,
    ], {
      env: { PATH: dir, TMPDIR: dir, EXPECTED_PREFIX: dir, INSTALLED: installed, PROVIDER_FIXTURE: payload },
      encoding: "utf8",
    });

    if (matches) {
      expect(result.status, result.stderr).toBe(0);
      expect(await readFile(installed, "utf8")).toBe(payload);
      expect((await readdir(dir)).sort()).toEqual(["installed", "npm", "preload.mjs"]);
    } else {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("provider tarball SHA-512 mismatch");
      expect((await readdir(dir)).sort()).toEqual(["npm", "preload.mjs"]);
    }
  });
});
