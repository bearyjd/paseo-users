import { ConfigError, type Person, type ResolvedConfig } from "../../server/people/config.js";
import { defaultRegistry } from "../../server/people/isolation/registry.js";
import type { Step } from "../../server/people/isolation/index.js";
import { unitName } from "../../server/people/isolation/shared.js";
import { accountLayout } from "../../server/people/isolation/unix-account.js";
import { UsageError } from "../../server/people/store.js";
import type { CommandRunner } from "./apply.js";
import { describePerson, type Plan } from "./plan.js";
import { accountFileArgv, shellQuote } from "./shell.js";

/**
 * Rotating the daemon password of a person with their own Linux account (docs/20). Terminal only, run as root.
 *
 * Every command here runs as the account, so root never opens, follows or changes a path the account controls. The state
 * lives in the account home only: the backup is a second hard link to the old password file, made before the new file is
 * renamed over the first name. The only thing that reads a password is the account's own `grep -q` in `ownFile`: it answers
 * with an exit code and prints nothing.
 */

/** `discard` clears a rotation that stopped after the backup and before the new password was installed. */
export type RotationAction = "rotate" | "keep" | "rollback" | "discard";

/**
 * - `idle`: a usable password file and no backup.
 * - `interrupted`: the backup is still the same file as the password file, so the old password is in place.
 * - `waiting`: the backup is a file of its own. Keep it or roll back.
 * - `unusable`: anything else, including a file with no password in it. Refused; look at it by hand.
 */
export type RotationState = "idle" | "interrupted" | "waiting" | "unusable";

/** The temporary names `writeAccountFile` uses (a UUID). An interrupted install can leave one with a password in it. */
const PARTIAL_FILES = `.paseo-users-${[8, 4, 4, 4, 12].map((n) => "?".repeat(n)).join("-")}`;

const isAccountPerson = (person: Person) => person.isolation === "unix-account";

function layout(person: Person, ctx: ResolvedConfig) {
  const { account, accountHome, envFile, passwordBackup } = accountLayout(person, ctx);
  const target = { path: envFile, mode: "0600", owner: account, ownerHome: accountHome };
  return { account, accountHome, envFile, passwordBackup, as: (...command: string[]) => accountFileArgv(target, ...command) };
}

/**
 * One line that certainly sets a password. A daemon without a password admits anyone as owner, so this leaves out every value
 * systemd could read as empty: nothing, only spaces, and quotes or backslashes (which `passphraseProblem` forbids too).
 * The ranges are only right in the C locale.
 */
const PASSWORD_LINE = "PASEO_PASSWORD=[]!#-&(-[^-~][] !#-&(-[^-~]*";

/**
 * Fails unless `path` itself is a regular 0600 file of the account with exactly `links` hard links, and every line in it (at
 * least one) sets a password. find never follows it, and grep only runs once the other tests passed. If grep cannot run or
 * read the file, the first grep test fails, so the file is refused.
 */
const ownFile = (path: string, account: string, links: number): string[] => [
  "find", path, "-maxdepth", "0", "(", "!", "-type", "f", "-o", "!", "-perm", "0600", "-o", "!", "-user", account,
  "-o", "!", "-links", String(links),
  "-o", "!", "-exec", "env", "LC_ALL=C", "grep", "-qaxE", PASSWORD_LINE, "{}", ";",
  "-o", "-exec", "env", "LC_ALL=C", "grep", "-qavxE", PASSWORD_LINE, "{}", ";",
  ")", "-exec", "false", "{}", "+",
];

export function restartCommand(person: Person, ctx: ResolvedConfig): string {
  return ["sudo", "systemctl", `--machine=${accountLayout(person, ctx).account}@.host`, "--user", "restart", unitName(person.name)]
    .map(shellQuote).join(" ");
}

/** Describes only. Steps run through `applyPlan`, in order, and stop at the first failure. */
export function planPasswordRotation(ctx: ResolvedConfig, name: string, action: RotationAction): Plan {
  const person = ctx.people.find((p) => p.name === name);
  if (!person) throw new Error(`unknown person "${name}"`);
  if (!isAccountPerson(person)) throw new ConfigError([`${name}: this rotation is only for a person with their own Linux account`]);
  const { account, accountHome, envFile, passwordBackup, as } = layout(person, ctx);
  const step = (id: string, description: string, ...command: string[]): Step =>
    ({ id: `${name}.rotation-${id}`, description, kind: "command", privileged: true, command: as(...command) });

  const checkCurrent = step("check-current", `Refuse unless ${envFile} is a regular 0600 file of ${account} with one hard link and holds only a password`,
    ...ownFile(envFile, account, 1));
  const checkBackup = step("check-backup", `Refuse unless ${passwordBackup} is a regular 0600 file of ${account} with one hard link and holds only a password`,
    ...ownFile(passwordBackup, account, 1));
  const clean = step("clean-partial", "Remove a partly written password file left by an interrupted install",
    "find", accountHome, "-maxdepth", "1", "-type", "f", "-name", PARTIAL_FILES, "-delete");
  const removeBackup = step("remove-backup", `Delete the backup ${passwordBackup}`, "rm", "--", passwordBackup);
  const restart: Step = {
    id: `${name}.rotation-restart-note`,
    description: `MANUAL: the running daemon keeps the password it started with. Restart it yourself: ${restartCommand(person, ctx)}`,
    kind: "manual",
  };

  const steps: Record<RotationAction, () => Step[]> = {
    rotate: () => {
      const install = defaultRegistry.get(person.isolation).plan(person, ctx).find((s) => s.id === `${name}.secret-env`);
      if (!install) throw new Error(`${name}: the account plan installs no password file`);
      return [
        checkCurrent,
        // link(2) is atomic and refuses an existing name, so an unconfirmed backup is never overwritten or half written.
        step("backup", `Keep the old password file as ${passwordBackup} (a second hard link; refuses if a backup exists)`,
          "ln", "-P", "-T", "--", envFile, passwordBackup),
        install,
        restart,
      ];
    },
    keep: () => [checkBackup, checkCurrent, clean, removeBackup],
    rollback: () => [
      checkBackup,
      clean,
      step("restore", `Rename the backup over ${envFile}, so the old password is back and no backup is left`,
        "mv", "-fT", "--", passwordBackup, envFile),
      restart,
    ],
    discard: () => [
      // Not a rename: rename(2) does nothing when both names are the same file, and GNU mv refuses.
      step("check-not-installed", `Refuse unless ${passwordBackup} and ${envFile} are still the same file (no new password was installed)`,
        "test", passwordBackup, "-ef", envFile),
      clean,
      removeBackup,
    ],
  };
  return { people: [describePerson(person, ctx)], steps: steps[action](), verify: [], warnings: [], rotate: [] };
}

/** Looks at the account's files as the account. Changes nothing. Any doubt is `unusable` or an error, never `idle`. */
export async function readRotationState(ctx: ResolvedConfig, person: Person, runner: CommandRunner): Promise<RotationState> {
  const { account, accountHome, envFile, passwordBackup, as } = layout(person, ctx);
  const passes = async (...command: string[]) => (await runner.run(as(...command), { cwd: "/" })).code === 0;
  const exists = async (path: string) => (await passes("test", "-e", path)) || (await passes("test", "-L", path));

  // A check that must succeed first: otherwise "runuser failed" would read as "there is no backup".
  if (!(await passes("test", "-d", accountHome))) {
    throw new UsageError(`cannot look inside ${account}'s home as that account. If ${person.name} was never applied, run their first apply instead: it installs the staged password`);
  }
  if (!(await exists(passwordBackup))) {
    return (await exists(envFile)) && (await passes(...ownFile(envFile, account, 1))) ? "idle" : "unusable";
  }
  if (await passes("test", passwordBackup, "-ef", envFile)) {
    return (await passes(...ownFile(passwordBackup, account, 2))) ? "interrupted" : "unusable";
  }
  return (await passes(...ownFile(passwordBackup, account, 1))) ? "waiting" : "unusable";
}

/** The plan to run for a request in this state, or a refusal. The only place that decides which transitions exist. */
export function nextRotationAction(requested: "rotate" | "keep" | "rollback", state: RotationState, name: string): RotationAction {
  if (state === "unusable") {
    throw new UsageError(
      `refusing: ${name}'s password file or its backup is missing, holds no usable password, or is not a private file this tool made. Nothing was changed. See docs/20-separate-password-rotation.md`,
    );
  }
  if (requested === "rotate") {
    if (state === "waiting") throw new UsageError(`refusing: a rotation for ${name} is waiting. Keep it or roll it back first`);
    if (state === "interrupted") {
      throw new UsageError(
        `refusing: an earlier rotation for ${name} stopped before the new password was installed. The old password is still in place. Run --rollback to clear it, then rotate again`,
      );
    }
    return "rotate";
  }
  if (state === "idle") throw new UsageError(`no rotation is waiting for ${name}`);
  if (state === "interrupted") {
    if (requested === "keep") {
      throw new UsageError(`refusing: the new password for ${name} was never installed, so there is nothing to keep. Run --rollback to clear the interrupted rotation`);
    }
    return "discard";
  }
  return requested;
}
