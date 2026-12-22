import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { MAX_PASSPHRASE_LENGTH, passphraseProblem } from "./passphrase.js";
import type { MigrationHomeTransfer } from "../../server/people/isolation/index.js";
import { DIRECTORY_FLAGS, openWithoutLinks } from "../../server/people/linux-path.js";
import type { Plan } from "./plan.js";
import { accountFileArgv, fileSourceRel, runsAsAccount, secretSourceRel, stepArgv } from "./shell.js";

export interface CommandRunner {
  /** Runs one argv (no shell) with the output directory as cwd, or "/" for a command that runs as another account. Never called by tests with a real implementation. */
  run(argv: string[], opts: { cwd: string; input?: Buffer }): Promise<{ code: number }>;
  /** Resolve the destination account before dispatching account-owned file writes. */
  accountUid(name: string): Promise<number>;
  checkAccountHome(path: string): Promise<void>;
  readMigrationSecret(source: MigrationSecret): Promise<Buffer>;
  transferMigrationHome(transfer: MigrationHomeTransfer): Promise<{ code: number }>;
}

export interface ApplyOptions {
  /** Whether the current process is root. Root runs only privileged steps; a normal user runs only the others. */
  isRoot: boolean;
  /** Run only steps whose id passes. The staleness check still covers the whole plan. Steps filtered out are not reported. */
  only?: (stepId: string) => boolean;
  /** Runs after validation and before the first host change. */
  beforeExecute?: () => Promise<void>;
  /**
   * The plan that `plan.json` must match when it is not `plan` itself (a password rotation takes its password from the host
   * render). Every file step of `plan` must then be one of its steps, unchanged.
   */
  rendered?: Plan | undefined;
}

export interface ApplyResult {
  ok: boolean;
  /** Step ids in the order they ran successfully. */
  executed: string[];
  failed?: {
    id: string;
    code: number;
    /** Set when the runner could not run the command at all (it rejected, for example a spawn error), so there is no exit code. */
    error?: string;
  };
  /** Steps left for the other phase, and manual steps. Never run here. */
  skipped: { id: string; reason: "needs-root" | "must-not-run-as-root" | "manual" }[];
  /** argv of every command handed to the runner, in order. */
  commands: string[][];
}

export class ApplyRefused extends Error {}

type FileStep = NonNullable<Plan["steps"][number]["file"]>;
type MigrationSecret = NonNullable<FileStep["migrationSecret"]>;

const MAX_SECRET_BYTES = MAX_PASSPHRASE_LENGTH + "PASEO_PASSWORD=\n".length;

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function readFileBytes(file: FileHandle, limit: number, owners?: readonly number[]): Promise<Buffer> {
  const info = await file.stat();
  if (!info.isFile() || info.size > limit) throw new ApplyRefused("invalid apply input file");
  if (owners && (info.nlink !== 1 || (info.mode & 0o077) !== 0 || !owners.includes(info.uid))) {
    throw new ApplyRefused("password file must be private, singly linked and owned by the expected user");
  }
  const buffer = Buffer.alloc(limit + 1);
  let size = 0;
  while (size < buffer.length) {
    const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
    if (bytesRead === 0) break;
    size += bytesRead;
  }
  if (size > limit) throw new ApplyRefused("invalid apply input file");
  return buffer.subarray(0, size);
}

async function readStagedFile(path: string, limit: number, owners?: readonly number[]): Promise<Buffer> {
  const file = await open(path, READ_FLAGS);
  try {
    return await readFileBytes(file, limit, owners);
  } finally {
    await file.close();
  }
}

function openMigrationPath(path: string, flags: number): Promise<FileHandle> {
  if (!isAbsolute(path) || resolve(path) !== path || path === sep) throw new ApplyRefused("invalid migration path");
  return openWithoutLinks(path, flags);
}

export async function migrationOperatorUid(operatorHome: string): Promise<number> {
  const home = await openMigrationPath(operatorHome, DIRECTORY_FLAGS);
  try {
    const { uid } = await home.stat();
    if (uid === 0) throw new ApplyRefused("the operator home must belong to a non-root user");
    return uid;
  } finally {
    await home.close();
  }
}

export async function openMigrationHome(path: string, operatorUid: number): Promise<FileHandle> {
  const directory = await openMigrationPath(path, DIRECTORY_FLAGS);
  try {
    if ((await directory.stat()).uid !== operatorUid) throw new ApplyRefused("the old PASEO_HOME must belong to the operator");
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

export async function readMigrationSecret(source: MigrationSecret): Promise<Buffer> {
  const uid = await migrationOperatorUid(source.operatorHome);
  const input = await openMigrationPath(source.path, READ_FLAGS);
  try {
    return await readFileBytes(input, MAX_SECRET_BYTES, [uid]);
  } finally {
    await input.close();
  }
}

function validatePasswordFile(bytes: Buffer, person: string, error: string): void {
  const value = /^PASEO_PASSWORD=([^\n]+)\n$/.exec(bytes.toString("latin1"))?.[1];
  if (value === undefined || passphraseProblem(value, person) !== undefined) throw new ApplyRefused(error);
}

/** The acting user must control the snapshot path, even when TMPDIR came from the caller. */
async function createSnapshotDirectory(): Promise<string> {
  const parent = resolve(tmpdir());
  const uid = process.getuid?.();
  let current: string = sep;
  for (const component of parent.split(sep).filter(Boolean)) {
    current = join(current, component);
    const info = await lstat(current);
    if (!info.isDirectory() || (info.uid !== 0 && info.uid !== uid) ||
        ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) {
      throw new ApplyRefused("cannot create a private apply snapshot in this temporary directory");
    }
  }
  return mkdtemp(join(parent, "paseo-users-apply-"));
}

/**
 * A fresh account home must be absent below a directory chain that only root can change.
 * Use lstat so links, including dangling links, never count as directories or absent targets.
 */
export async function checkFreshAccountHome(path: string): Promise<void> {
  if (!isAbsolute(path) || resolve(path) !== path || path === sep) {
    throw new ApplyRefused("the account home must be a normalized absolute path");
  }
  let directory: string = sep;
  const components = dirname(path).split(sep).filter(Boolean);
  for (const component of ["", ...components]) {
    directory = join(directory, component);
    const info = await lstat(directory).catch(() => undefined);
    if (!info?.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) {
      throw new ApplyRefused(`account home requires existing root-owned parent directories without links or group or other write permission: ${directory}`);
    }
  }
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new ApplyRefused(`cannot verify the account home: ${path}`);
  }
  throw new ApplyRefused(`the account home already exists: ${path}`);
}

/**
 * Validate the reviewed plan and retain the exact staged bytes for this phase before executing any commands.
 */
export async function applyPlan(plan: Plan, outDirInput: string, runner: CommandRunner, opts: ApplyOptions): Promise<ApplyResult> {
  const outDir = resolve(outDirInput);
  const rendered = await readFile(resolve(outDir, "plan.json"), "utf8").catch(() => undefined);
  if (rendered === undefined) throw new ApplyRefused(`${outDir}/plan.json not found: run render first`);
  const expectedPlan = opts.rendered ?? plan;
  if (JSON.stringify(JSON.parse(rendered)) !== JSON.stringify(expectedPlan)) {
    throw new ApplyRefused("the rendered plan.json does not match the config: render again and review it");
  }
  if (expectedPlan !== plan) {
    const known = new Set(expectedPlan.steps.map((step) => JSON.stringify(step)));
    if (plan.steps.some((step) => step.file && !known.has(JSON.stringify(step)))) {
      throw new ApplyRefused("a file step is not part of the rendered plan");
    }
  }

  const steps = plan.steps.filter((step) => !opts.only || opts.only(step.id));
  if (opts.isRoot) {
    for (const step of steps) {
      if (step.privileged && step.createsAccountHome) await runner.checkAccountHome(step.createsAccountHome);
    }
  }
  const stageOwner = (await lstat(outDir)).uid;
  const staged = new Map<string, Buffer>();
  const accountInputs = new Map<string, Buffer>();
  for (const step of steps) {
    if (step.kind !== "file" || !step.file) continue;
    const file = step.file;
    if (file.migrationSecret) {
      if (!step.privileged || !file.owner) throw new ApplyRefused("invalid migration password step");
      if (!opts.isRoot) continue;
      const source = file.migrationSecret;
      const bytes = await runner.readMigrationSecret(source).catch(() => {
        throw new ApplyRefused(`cannot read the old password file safely: ${source.path}`);
      });
      validatePasswordFile(bytes, source.person, `the old password file must contain one valid PASEO_PASSWORD entry: ${source.path}`);
      accountInputs.set(step.id, bytes);
      continue;
    }
    const src = file.secretRef ? secretSourceRel(file.secretRef) : fileSourceRel(file.path);
    const expected = file.content === undefined ? undefined : Buffer.from(file.content);
    if (!file.secretRef && expected === undefined) throw new ApplyRefused("file step has no staged content");
    const bytes = await readStagedFile(resolve(outDir, src), expected?.length ?? MAX_SECRET_BYTES,
      file.secretRef ? [stageOwner, process.getuid?.() ?? -1] : undefined).catch(() => {
      throw new ApplyRefused(`${src} is missing, unsafe, or no longer matches the plan: render again`);
    });
    if (file.secretRef) {
      validatePasswordFile(bytes, file.secretRef, `${src} has an invalid staged password: render again`);
    } else if (expected && !bytes.equals(expected)) {
      throw new ApplyRefused(`${src} no longer matches the plan: render again and review it`);
    }
    if ((step.privileged === true) !== opts.isRoot) continue;
    if (file.owner) accountInputs.set(step.id, bytes);
    else staged.set(src, bytes);
  }

  const snapshot = staged.size ? await createSnapshotDirectory() : undefined;
  try {
    if (snapshot) {
      for (const [src, bytes] of staged) {
        const path = join(snapshot, src);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      }
    }
    await opts.beforeExecute?.();
    return await executeSteps(steps, runner, opts.isRoot, outDir, snapshot, accountInputs);
  } finally {
    if (snapshot) await rm(snapshot, { recursive: true, force: true });
  }
}

async function executeSteps(
  steps: Plan["steps"], runner: CommandRunner, isRoot: boolean, outDir: string, snapshot: string | undefined, accountInputs: ReadonlyMap<string, Buffer>,
): Promise<ApplyResult> {
  const result: ApplyResult = { ok: true, executed: [], skipped: [], commands: [] };
  for (const step of steps) {
    const argv = stepArgv(step);
    if (!argv && !step.migrationHome) {
      result.skipped.push({ id: step.id, reason: "manual" });
      continue;
    }
    const privileged = step.privileged === true;
    if (privileged !== isRoot) {
      result.skipped.push({ id: step.id, reason: privileged ? "needs-root" : "must-not-run-as-root" });
      continue;
    }
    const file = step.kind === "file" ? step.file : undefined;
    const input = accountInputs.get(step.id);
    if (file?.owner && input === undefined) throw new ApplyRefused("missing validated input for account-owned file");
    const cwd = argv && runsAsAccount(argv) ? "/" : file ? snapshot : outDir;
    if (!cwd) throw new ApplyRefused("cannot install a file without a validated snapshot");
    // File installs use the snapshot. Account commands must leave the operator's working directory: the
    // directory may sit under the operator's home, and env -i does not change the working directory.
    // A runner that cannot start the command rejects. That is a failed step like any other: it must be reported with its id
    // so the caller can say what was left half done, not escape as a bare process error.
    let code: number;
    try {
      if (step.migrationHome) {
        if (step.kind !== "migration-home" || !privileged) throw new ApplyRefused("invalid migration home step");
        ({ code } = await runner.transferMigrationHome(step.migrationHome));
      } else if (file?.owner && input !== undefined) {
        code = await writeAccountFile(file, input, runner, result.commands);
      } else if (argv) {
        result.commands.push(argv);
        ({ code } = await runner.run(argv, { cwd }));
      } else {
        throw new ApplyRefused("missing command for apply step");
      }
    } catch (e) {
      result.ok = false;
      result.failed = { id: step.id, code: -1, error: e instanceof Error ? e.message : String(e) };
      return result;
    }
    if (code !== 0) {
      result.ok = false;
      result.failed = { id: step.id, code };
      return result;
    }
    result.executed.push(step.id);
  }
  return result;
}

async function writeAccountFile(
  file: FileStep, input: Buffer, runner: CommandRunner, commands: string[][],
): Promise<number> {
  const uid = await runner.accountUid(file.owner ?? "");
  if (!Number.isSafeInteger(uid) || uid <= 0) throw new ApplyRefused("the file owner must be a non-root account");
  const temporary = join(dirname(file.path), `.paseo-users-${randomUUID()}`);
  const run = (command: string[], stdin?: Buffer) => {
    const argv = accountFileArgv(file, ...command);
    commands.push(argv);
    return runner.run(argv, stdin === undefined ? { cwd: "/" } : { cwd: "/", input: stdin });
  };

  let installed = false;
  try {
    // Create privately before copying, then replace the destination only after the entire input arrived.
    let result = await run(["install", "-m", "0600", "-T", "--", "/dev/null", temporary]);
    if (result.code !== 0) return result.code;
    result = await run(["dd", `of=${temporary}`, "conv=nocreat", "status=none"], input);
    if (result.code !== 0) return result.code;
    result = await run(["chmod", "--", file.mode, temporary]);
    if (result.code !== 0) return result.code;
    result = await run(["mv", "-fT", "--", temporary, file.path]);
    installed = result.code === 0;
    return result.code;
  } finally {
    if (!installed) await run(["rm", "-f", "--", temporary]).catch(() => undefined);
  }
}
