import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, join, dirname, resolve } from "node:path";
import { parseConfig } from "./config.js";
import { defaultConfigPath, snapshotFromBytes, type ConfigSnapshot, type HostEnv } from "./store.js";

const MAX_CONFIG_BYTES = 1024 * 1024;

export type SafeConfigRead =
  | { state: "ready"; snapshot: ConfigSnapshot }
  | { state: "unconfigured" }
  | { state: "unavailable" };

/**
 * Read the default CLI configuration for a plugin RPC. Refuses `.paseo` paths and symlinks, never blocks on a FIFO,
 * and caps the size. The result carries no path and no error text.
 */
export async function readSafeConfig(env: HostEnv): Promise<SafeConfigRead> {
  try {
    return await readSafeConfigFile(defaultConfigPath(env));
  } catch {
    return { state: "unavailable" };
  }
}

export async function readSafeConfigFile(configPath: string): Promise<SafeConfigRead> {
  try {
    const path = resolve(configPath);
    // Refuse `.paseo` and a symlinked file. A symlinked parent is fine: on ostree systems `/home` is a link to `/var/home`.
    const real = await realpath(path);
    if (path.split("/").includes(".paseo") || real.split("/").includes(".paseo") || real !== join(await realpath(dirname(path)), basename(path))) return { state: "unavailable" };
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let offset = 0;
    try {
      if (!(await file.stat()).isFile()) return { state: "unavailable" };
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
    } finally {
      await file.close();
    }
    if (offset > MAX_CONFIG_BYTES) return { state: "unavailable" };
    return { state: "ready", snapshot: snapshotFromBytes(bytes.subarray(0, offset), "the configuration") };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "unconfigured" : "unavailable" };
  }
}

/** True when the stored configuration validates on its own. A preview of a change to one that does not says nothing about why. */
export function storedConfigValidates(snapshot: ConfigSnapshot): boolean {
  try {
    parseConfig(snapshot.raw);
    return true;
  } catch {
    return false;
  }
}
