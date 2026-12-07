/** Runs under the destination UID. The CLI passes the reviewed values as argv. */
export const PROVIDER_INSTALL_SCRIPT = `
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const [spec, url, integrity, prefix] = process.argv.slice(1);
const maxBytes = 32 * 1024 * 1024;
try {
  if (!process.getuid() || new URL(url).origin !== "https://registry.npmjs.org" ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw new Error("invalid provider download configuration");
  }
  const temp = await mkdtemp(join(tmpdir(), "paseo-users-provider-"));
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (!response.ok || !response.body) throw new Error("npm registry download failed (HTTP " + response.status + ")");

    const hash = createHash("sha512");
    const tarball = join(temp, "package.tgz");
    await pipeline(response.body, async function* (source) {
      let bytes = 0;
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error("provider tarball exceeds the download size limit");
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(tarball, { flags: "wx", mode: 0o600 }));
    if ("sha512-" + hash.digest("base64") !== integrity) throw new Error("provider tarball SHA-512 mismatch");

    const result = spawnSync("npm", ["install", "--global", "--prefix", prefix, tarball], { stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
} catch (error) {
  console.error(spec + ": " + error.message);
  process.exitCode = 1;
}
`;
