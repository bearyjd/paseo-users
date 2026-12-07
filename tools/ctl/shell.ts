import type { Step } from "../../server/people/isolation/index.js";
import { PROVIDER_INSTALL_SCRIPT } from "./provider-install.js";

const SAFE = /^[A-Za-z0-9_/.:=@%+,-]+$/;

export function shellQuote(arg: string): string {
  return SAFE.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function secretSourceRel(name: string): string {
  return `secrets/${name}.env`;
}

export function fileSourceRel(destPath: string): string {
  return `files/${destPath.replace(/^\/+/, "")}`;
}

/**
 * True for a command that runs as another account (the `runuser` wrapper). Such a command must not start in the render
 * directory, which may sit under the operator's home: `env -i` clears variables but not the working directory.
 * The CLI runner and the generated apply.sh both use this, so the two paths cannot disagree.
 */
export const runsAsAccount = (argv: readonly string[]): boolean => argv[0] === "runuser";

export function accountFileArgv(file: NonNullable<Step["file"]>, ...command: string[]): string[] {
  return accountArgv(file.owner, file.ownerHome, command);
}

function accountArgv(account: string | undefined, home: string | undefined, command: string[]): string[] {
  if (!account || !home || account === "root") throw new Error("invalid account step");
  return [
    "runuser", "-u", account, "--", "env", "-i",
    `HOME=${home}`, "PATH=/usr/local/bin:/usr/bin:/bin", ...command,
  ];
}

/**
 * The one place a file/dir/command step becomes an argv. Sources are relative to the rendered output directory.
 * Manual steps have no command. Account-owned files are installed from stdin as their owner.
 */
export function stepArgv(step: Step): string[] | undefined {
  switch (step.kind) {
    case "command":
      return step.command;
    case "provider-package": {
      const pkg = step.providerPackage;
      if (!pkg || !step.privileged) throw new Error("invalid provider package step");
      return accountArgv(pkg.account, pkg.accountHome, [
        "node", "--input-type=module", "--eval", PROVIDER_INSTALL_SCRIPT, "--",
        pkg.spec, pkg.tarball, pkg.integrity, pkg.prefix,
      ]);
    }
    case "dir": {
      const d = step.dir;
      if (!d) return undefined;
      return ["install", "-d", "-m", d.mode, ...(d.owner ? ["-o", d.owner, "-g", d.owner] : []), d.path];
    }
    case "file": {
      const f = step.file;
      if (!f) return undefined;
      if (f.owner) {
        if (!step.privileged) throw new Error("invalid account-owned file step");
        return accountFileArgv(f, "mv", "-fT", "--", "<staged-file>", f.path);
      }
      const src = f.secretRef ? secretSourceRel(f.secretRef) : fileSourceRel(f.path);
      return ["install", "-m", f.mode, src, f.path];
    }
    default:
      return undefined;
  }
}
