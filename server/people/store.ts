import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { RawConfig } from "./config.js";

/** Raised for usage errors, validation failures and refusals. The CLI exits 2 for these. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** The configuration is no longer at the revision a preview was built from. A UsageError, so the CLI still exits 2. */
export class StaleConfigError extends UsageError {
  constructor() {
    super("the configuration changed since the preview: review it again before confirming");
    this.name = "StaleConfigError";
  }
}

/** The pieces of the process environment the tool needs, resolved once by the wiring code and passed down. */
export interface HostEnv {
  home?: string;
  xdgConfigHome?: string;
  xdgStateHome?: string;
  /** PATH, used only to find the paseo binary. */
  path?: string;
}

const abs = (p: string | undefined) => (p && isAbsolute(p) ? p : undefined);

/** `$XDG_CONFIG_HOME/paseo-users/config.json`, default `~/.config/paseo-users/config.json`. */
export function defaultConfigPath(env: HostEnv): string {
  const base = abs(env.xdgConfigHome) ?? (abs(env.home) ? join(env.home as string, ".config") : undefined);
  if (!base) throw new UsageError("cannot locate the config: set HOME or XDG_CONFIG_HOME, or pass --config <file>");
  return join(base, "paseo-users", "config.json");
}

/** `$XDG_STATE_HOME/paseo-users`, default `~/.local/state/paseo-users`. */
export function stateDir(env: HostEnv): string {
  const base = abs(env.xdgStateHome) ?? (abs(env.home) ? join(env.home as string, ".local", "state") : undefined);
  if (!base) throw new UsageError("cannot locate the state directory: set HOME or XDG_STATE_HOME, or pass --out <dir>");
  return join(base, "paseo-users");
}

/** Create `dir` (and parents) and make sure the leaf is 0700. Only used for directories this tool owns. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

function missingConfig(path: string): UsageError {
  return new UsageError(`no config at ${path}: run "paseo-users init" first (or "init --from <config.json>" to adopt one)`);
}

function lockDirectory(fd: number): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn("flock", ["--exclusive", "--timeout", "5", "--conflict-exit-code", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
    });
    child.once("error", (error: NodeJS.ErrnoException) => fail(error.code === "ENOENT"
      ? new UsageError("configuration writes require flock from util-linux")
      : error));
    child.once("close", (code) => {
      if (code === 0) done();
      else if (code === 75) fail(new UsageError("configuration is busy: another write holds its directory lock; retry shortly"));
      else fail(new Error("could not lock the configuration directory"));
    });
  });
}

/** Hold the directory lock across the complete read/modify/write, including any staged-secret cleanup. */
export async function withConfigLock<T>(path: string, action: () => Promise<T>, { createDirectory = false } = {}): Promise<T> {
  const dir = dirname(resolve(path));
  if (createDirectory) await mkdir(dir, { recursive: true, mode: 0o700 });
  const directory = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw missingConfig(path);
    throw error;
  });
  try {
    // flock(2) follows the shared open file description passed to fd 3. The lock stays held by Node after flock exits.
    // The parent directory is stable when the config file is replaced by atomic rename.
    await lockDirectory(directory.fd);
    return await action();
  } finally {
    await directory.close();
  }
}

/** The configuration and a revision: the SHA-256 of the exact file bytes, so any edit changes it. */
export interface ConfigSnapshot {
  raw: RawConfig;
  revision: string;
}

export async function readConfigSnapshot(path: string): Promise<ConfigSnapshot> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw missingConfig(path);
    }
    throw e;
  }
  return snapshotFromBytes(bytes, path);
}

/** Parse file bytes into a snapshot. `label` names the source in the error; it is never file content. */
export function snapshotFromBytes(bytes: Buffer, label: string): ConfigSnapshot {
  let raw: RawConfig;
  try {
    raw = JSON.parse(bytes.toString("utf8")) as RawConfig;
  } catch {
    throw new UsageError(`${label} is not valid JSON`);
  }
  return { raw, revision: createHash("sha256").update(bytes).digest("hex") };
}

export async function readRawConfig(path: string): Promise<RawConfig> {
  return (await readConfigSnapshot(path)).raw;
}

/**
 * Confirm a previewed change. Under the configuration lock, re-read the file and refuse when its revision is not the
 * one the preview was built from; otherwise let `change` return the new configuration and replace the file atomically.
 * The error names no file contents.
 */
export async function applyAtRevision(
  path: string,
  expectedRevision: string,
  change: (current: RawConfig) => RawConfig | Promise<RawConfig>,
  ownDir: boolean,
): Promise<string> {
  return withConfigLock(path, async () => {
    const current = await readConfigSnapshot(path);
    if (current.revision !== expectedRevision) {
      throw new StaleConfigError();
    }
    await writeRawConfig(path, await change(current.raw), ownDir);
    return (await readConfigSnapshot(path)).revision;
  });
}

/**
 * Write the config atomically. The file is 0600. The directory is 0700 when this tool created it or when it is the
 * default `paseo-users` directory (`ownDir`); a directory the user chose with --config is not chmod-ed if it existed.
 * Run read/modify/write operations inside `withConfigLock` so validation and replacement share the same lock.
 */
export async function writeRawConfig(path: string, raw: RawConfig, ownDir: boolean): Promise<void> {
  const dir = dirname(resolve(path));
  const existed = await stat(dir).then(() => true, () => false);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!existed || ownDir) await chmod(dir, 0o700);
  const tmp = join(dir, `.paseo-users-${randomUUID()}.tmp`);
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(raw, null, 2)}\n`);
      await file.chmod(0o600);
    } finally {
      await file.close();
    }
    await rename(tmp, resolve(path));
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}
