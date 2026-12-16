import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { posix } from "node:path";
import { ConfigError, parseConfig, type Person, type ResolvedConfig } from "./config.js";
import { ConfirmRefused } from "./signed-confirm.js";
import { SignatureError, verifyRequest, type PasswordAction, type SignRequest } from "./operator-signature.js";
import { StaleConfigError, UsageError, readConfigSnapshot, withConfigLock } from "./store.js";

/**
 * Rotating a shared person's daemon password (docs/16, phase 3).
 *
 * The password lives in `<homeBase>/<name>.env` as one line, `PASEO_PASSWORD=<value>`, mode 0600, owned by the operator
 * (the user this plugin runs as). A rotation keeps the old file as `<name>.env.bak` until the operator keeps or rolls
 * back. Nothing here returns, logs or hashes a password: the new one is only ever written to the file, and the operator
 * reads it on the host. The running daemon is never touched; it loads the new password when it is next restarted.
 */

const LINE = /^PASEO_PASSWORD=[\x21-\x7e]+\n$/;
const MAX_FILE_BYTES = 4096;
/** 24 random bytes as base64url: 32 characters of A-Z a-z 0-9 - _, all accepted by `passphraseProblem`. */
const generate = (): string => randomBytes(24).toString("base64url");

export interface PasswordFiles {
  env: string;
  backup: string;
}

/** Where a person's password file and its backup live, or undefined for anyone but a plain same-user person. */
export function passwordFilesFor(person: Person, ctx: ResolvedConfig): PasswordFiles | undefined {
  if (person.isolation !== "same-user") return undefined;
  const env = posix.join(ctx.homeBase, `${person.name}.env`);
  return { env, backup: `${env}.bak` };
}

export interface PasswordState {
  /** True when the password file exists and has the expected owner, mode and shape. */
  ready: boolean;
  hasBackup: boolean;
  /** SHA-256 over the identity (device, inode, mtime, size) of both files. It says nothing about their content. */
  token: string;
}

async function identity(path: string, uid: number): Promise<string | undefined> {
  const info = await lstat(path, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined;
    throw e;
  });
  if (!info) return undefined;
  // A link, a directory, someone else's file or a loose mode is not a password file this plugin will touch.
  if (!info.isFile() || info.nlink !== 1n || Number(info.uid) !== uid || (Number(info.mode) & 0o777) !== 0o600 || info.size > BigInt(MAX_FILE_BYTES)) {
    throw new UsageError("unexpected password file");
  }
  return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.size}`;
}

/** Read the state of a person's password files. Throws UsageError("unexpected password file") for anything unusual. */
export async function readPasswordState(files: PasswordFiles, uid = process.getuid?.() ?? -1): Promise<PasswordState> {
  const env = await identity(files.env, uid);
  const backup = await identity(files.backup, uid);
  const token = createHash("sha256").update(`env=${env ?? "none"}\nbak=${backup ?? "none"}\n`).digest("hex");
  return { ready: env !== undefined, hasBackup: backup !== undefined, token };
}

/** The file must be exactly one `PASEO_PASSWORD=` line. Anything else (extra variables, comments) is left alone. */
async function readEnvLine(path: string): Promise<string> {
  const text = await readFile(path, "utf8");
  if (!LINE.test(text)) throw new UsageError("unexpected password file");
  return text;
}

async function writeNew(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const file = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      await file.writeFile(text);
      await file.chmod(0o600);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/** New password in place, the old file kept as the backup. A failure leaves both files as they were. */
export async function rotatePasswordFiles(files: PasswordFiles): Promise<void> {
  await readEnvLine(files.env);
  // `link` fails if the backup exists, so an unconfirmed rotation can never be overwritten by the next one.
  await link(files.env, files.backup);
  try {
    await writeNew(files.env, `PASEO_PASSWORD=${generate()}\n`);
  } catch (error) {
    await unlink(files.backup).catch(() => undefined);
    throw error;
  }
  // The hard link is the old file's inode, so the backup holds the old content and the old password was never copied.
}

/** Put the backup back. Atomic: the password file is the old one or the new one, never missing. */
export async function rollbackPasswordFiles(files: PasswordFiles): Promise<void> {
  await readEnvLine(files.backup);
  await rename(files.backup, files.env);
}

/** Delete the backup. */
export async function keepPasswordFiles(files: PasswordFiles): Promise<void> {
  await unlink(files.backup);
}

export type PasswordResult = { state: "applied"; action: PasswordAction; hasBackup: boolean };

const STEP: Record<PasswordAction, (files: PasswordFiles) => Promise<void>> = {
  "password-rotate": rotatePasswordFiles,
  "password-rollback": rollbackPasswordFiles,
  "password-keep": keepPasswordFiles,
};

/** What must be true of the backup before each action. */
const NEEDS_BACKUP: Record<PasswordAction, boolean> = { "password-rotate": false, "password-rollback": true, "password-keep": true };

/**
 * Apply a signed password action. Under the configuration lock, against one read of the file: the configuration revision
 * must still match, the signature is checked against the `operatorKey` in that read, the person must be a plain
 * same-user person, and the files' identity must still be what the operator signed. Only then is a file touched.
 * Nothing is written on any refusal. `now` is unix seconds.
 */
export async function confirmPasswordSigned(configPath: string, request: SignRequest, signature: string, now: number): Promise<PasswordResult> {
  const change = request.change;
  if (change.action !== "password-rotate" && change.action !== "password-rollback" && change.action !== "password-keep") {
    throw new ConfirmRefused("malformed", "not a password change");
  }
  try {
    return await withConfigLock(configPath, async () => {
      const snapshot = await readConfigSnapshot(configPath);
      if (snapshot.revision !== request.revision) throw new StaleConfigError();
      verifyRequest(snapshot.raw.operatorKey, request, signature, now);
      const resolved = parseConfig(snapshot.raw);
      const person = resolved.people.find((p) => p.name === change.person);
      const files = person && passwordFilesFor(person, resolved);
      if (!files) throw new ConfirmRefused("invalid", "the change is not valid", ["only a plain shared person's password can be changed here"]);
      const state = await readPasswordState(files);
      if (state.token !== change.state) throw new StaleConfigError();
      if (!state.ready || state.hasBackup !== NEEDS_BACKUP[change.action]) {
        throw new ConfirmRefused("invalid", "the change is not valid", [NEEDS_BACKUP[change.action] ? "there is no backup to use" : "a rotation is waiting to be kept or rolled back"]);
      }
      await STEP[change.action](files);
      return { state: "applied" as const, action: change.action, hasBackup: change.action === "password-rotate" };
    });
  } catch (error) {
    if (error instanceof ConfirmRefused) throw error;
    if (error instanceof SignatureError) throw new ConfirmRefused(error.code, error.message);
    if (error instanceof StaleConfigError) throw new ConfirmRefused("stale", error.message);
    if (error instanceof ConfigError) throw new ConfirmRefused("invalid", "the change is not valid");
    if (error instanceof UsageError) throw new ConfirmRefused("invalid", "the change is not valid", [error.message.slice(0, 400)]);
    throw error;
  }
}
