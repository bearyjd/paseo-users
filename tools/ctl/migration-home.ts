import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { MigrationHomeTransfer } from "../../server/people/isolation/index.js";
import { ApplyRefused, migrationOperatorUid, openMigrationHome, type CommandRunner } from "./apply.js";
import { spawnAccount } from "./account-process.js";
import { accountFileArgv } from "./shell.js";

const execute = promisify(execFile);
export const ACCOUNT_COMMAND_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";

export async function streamArchive(source: string[], destination: string[], sourceDirectory: number): Promise<void> {
  const [sourceCommand, ...sourceArgs] = source;
  const [destinationCommand, ...destinationArgs] = destination;
  if (!sourceCommand || !destinationCommand) throw new ApplyRefused("missing migration command");
  const env = { PATH: ACCOUNT_COMMAND_PATH };
  const reader = spawnAccount(sourceCommand, sourceArgs, { cwd: "/", env, stdio: ["ignore", "pipe", "pipe", sourceDirectory] });
  const writer = spawnAccount(destinationCommand, destinationArgs, { cwd: "/", env, stdio: ["pipe", "ignore", "pipe"] });

  // Do not print tar output. Warnings can describe skipped files, so treat them as a failed transfer.
  let warning = false;
  for (const child of [reader, writer]) child.stderr?.on("data", () => { warning = true; });
  const status = (child: typeof reader | typeof writer) => new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  const reading = status(reader);
  const writing = status(writer);
  const flow = pipeline(reader.stdout!, writer.stdin!).catch(() => {
    reader.kill();
    writer.kill();
    return false;
  });
  const [readCode, writeCode, drained] = await Promise.all([reading, writing, flow]);
  if (readCode !== 0 || writeCode !== 0 || drained === false || warning) {
    throw new ApplyRefused("could not copy the complete old PASEO_HOME");
  }
}

export async function transferMigrationHome(transfer: MigrationHomeTransfer, runner: CommandRunner): Promise<{ code: number }> {
  const sourceUid = await migrationOperatorUid(transfer.operatorHome);
  const targetUid = await runner.accountUid(transfer.account);
  if (targetUid <= 0 || !Number.isSafeInteger(targetUid) || targetUid === sourceUid) {
    throw new ApplyRefused("migration needs a distinct non-root target account");
  }
  const { stdout } = await execute("id", ["-nu", "--", String(sourceUid)], {
    env: { PATH: ACCOUNT_COMMAND_PATH }, timeout: 5000,
  }).catch(() => { throw new ApplyRefused("could not resolve the migration operator account"); });
  const operator = stdout.trim();
  if (!operator || await runner.accountUid(operator) !== sourceUid) throw new ApplyRefused("invalid migration operator account");

  const temporary = join(transfer.accountHome, `.paseo-users-migration-${randomUUID()}`);
  const source = { owner: operator, ownerHome: transfer.operatorHome, mode: "0700", path: transfer.source };
  const destination = { owner: transfer.account, ownerHome: transfer.accountHome, mode: "0700", path: transfer.destination };
  const runTarget = async (...command: string[]) => {
    const result = await runner.run(accountFileArgv(destination, ...command), { cwd: "/" });
    return result.code === 0;
  };

  if (!(await runTarget("test", "!", "-e", transfer.destination)) ||
      !(await runTarget("test", "!", "-L", transfer.destination))) {
    throw new ApplyRefused("the migration destination already exists");
  }
  if (!(await runTarget("mkdir", "-m", "0700", "--", temporary))) {
    throw new ApplyRefused("could not create a private migration destination");
  }
  let complete = false;
  try {
    const sourceDirectory = await openMigrationHome(transfer.source, sourceUid);
    try {
      await streamArchive(
        accountFileArgv(source, "tar", "--create", "--file=-", "--warning=all", "--one-file-system", "--check-links", "--directory", "/proc/self/fd/3", "."),
        accountFileArgv(destination, "tar", "--extract", "--file=-", "--warning=all", "--no-same-owner", "--no-same-permissions", "--directory", temporary),
        sourceDirectory.fd,
      );
    } finally {
      await sourceDirectory.close();
    }
    complete = await runTarget("chmod", "0700", "--", temporary) &&
      await runTarget("mv", "-T", "--no-clobber", "--", temporary, transfer.destination) &&
      await runTarget("test", "!", "-e", temporary);
    if (!complete) throw new ApplyRefused("could not publish the migration copy at the destination");
    return { code: 0 };
  } finally {
    if (!complete) await runTarget("rm", "-rf", "--", temporary).catch(() => undefined);
  }
}
