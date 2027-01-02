import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, isAbsolute, resolve } from "node:path";
import { applyPlan, ApplyRefused, checkFreshAccountHome, readMigrationSecret, type CommandRunner } from "./apply.js";
import { checkUrl, chooseHost, urlOf, type UrlCheckNet } from "./check-url.js";
import { ConfigError, ConfigSchema, parseConfig, PERSON_NAME, sharedHistory, type Person, type RawConfig, type ResolvedConfig } from "../../server/people/config.js";
import type { Detected, Detector } from "./detect.js";
import { describeVerdict, judge, type Verdict, type VersionProbe } from "./doctor.js";
import { renderSharedUnit, sharedLayout } from "../../server/people/isolation/same-user.js";
import { sharedUnitDir, unitName } from "../../server/people/isolation/shared.js";
import { accountLayout } from "../../server/people/isolation/unix-account.js";
import { ACCOUNT_COMMAND_PATH, transferMigrationHome } from "./migration-home.js";
import { writeNotices } from "./notice.js";
import { passphraseProblem } from "./passphrase.js";
import { personKind, personStepFilter, planForPerson, planHost, planMigrate, planRevoke, type Plan } from "./plan.js";
import { nextRotationAction, planPasswordRotation, readRotationState, restartCommand } from "./password-rotation.js";
import { importRenderDir, type RenderImport } from "./render-import.js";
import { renderPlan, type RenderOptions, type RenderResult } from "./render.js";
import { runsAsAccount, secretSourceRel, shellQuote, stepArgv } from "./shell.js";
import { relayOutput, spawnAccount } from "./account-process.js";
import { isSameUser, refuseMovedPorts, resolvedPorts, withSandboxedPerson, withSharedPerson } from "../../server/people/add-person.js";
import { sharedHistoryRepair } from "../../server/people/shared-history-repair.js";
import { withHostnames } from "../../server/people/hostname-change.js";
import { generateOperatorKey, isPublicKey, publicKeyOf, signRequest } from "../../server/people/operator-signature.js";
import { describeRequest, parseSignArgs } from "../../server/people/sign-command.js";
import { describeServiceRequest, isServiceAction, parseServiceSignArgs } from "../../server/people/service-sign.js";
import { consumeServiceRequest, clearServiceRequest, discardServiceRequest, invalidateServiceApprovalsLocked } from "../../server/people/service-queue.js";
import { readRequestState, RequestStateError } from "../../server/people/request-state.js";
import { compareInstalledUnit, type QuerySystemctl } from "../../server/people/service-diagnostics.js";
import { readServiceTarget, type TargetRead } from "../../server/people/service-target.js";
import { ConfirmRefused } from "../../server/people/signed-confirm.js";
import { readSafeConfigFile } from "../../server/people/safe-config.js";
import { signServiceRequest, type ServiceAction } from "../../server/people/service-request.js";
import { defaultConfigPath, ensurePrivateDir, readConfigSnapshot, readRawConfig, stateDir, UsageError, withConfigLock, writeRawConfig, type HostEnv } from "../../server/people/store.js";

/** Read-only command runner that captures stdout. Used to inspect services. */
export interface QueryRunner {
  query(argv: string[]): Promise<{ code: number; stdout: string }>;
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Used by host-changing commands. Defaults to a real process runner, so tests must always inject a fake. */
  runner?: CommandRunner;
  isRoot?: () => boolean;
  /** HOME, XDG dirs and PATH, resolved by the wiring code. Nothing else in the tool reads the process environment. */
  env?: HostEnv;
  /** Used by `init` without --from. Absent means nothing is detected. */
  detector?: Detector;
  /** Used for read-only service checks. */
  query?: QueryRunner;
  /** Reads ONE line from stdin (passphrases never come from argv or env). Undefined at end of input. */
  readLine?: () => Promise<string | undefined>;
  version?: string;
  /** Set by main for one run: the config file that run read, so an error can name the command that repairs it. */
  source?: Store;
  /** Used by `check-url`. Tests set it so no real name is resolved; the wiring leaves it unset. */
  urlCheck?: UrlCheckNet;
  /** Used by `doctor`: runs `<binary> --version`. Wired in bin.ts; absent means the version is unknown. */
  paseoVersionProbe?: (binary: string) => Promise<VersionProbe>;
  /** `requirements.paseo` from this package's paseo-plugin.json. Undefined when it could not be read. */
  paseoRange?: string;
}

const USAGE = `paseo-users (formerly paseo-ctl): plan and manage one Paseo daemon per person.

Setup and people (these change only the stored config, never the host):
  init [--from <config.json> [--from-render <dir>]] [--listen <addr>] [--port <n>] [--existing <name>:<port>]...
       [--paseo-binary <abs>] [--path <PATH>] [--web-ui] [--force]
       --from copies the config only. --from-render also copies the old render directory, secrets/ included, so that
       the next render keeps the passwords. The old directory is not changed.
  add <name> --shared [--port <n>] [--acknowledge-shared-history] [--hostnames <host,host,...>] [--workspace-root <abs>] [--expect-revision <sha256>]
  workspace <name> --root <abs> | --clear
       give a same-user person a project folder of their own (or take it away). Layout only, not access control:
       every same-user daemon runs as your Linux user. UNVERIFIED on a real host.
  add <name> --sandboxed --workspace-root <abs> [--operator-account <acct>] [--read-only-path <abs>]... [--port <n>] [--hostnames <host,host,...>]
       same Linux user, but the daemon is a root-installed system unit that hides the rest of your home from their agents.
       --operator-account is your own account, needed the first time. --read-only-path lists what their agents may read
       (the paseo install, provider CLIs). They sign in to providers themselves. UNVERIFIED on a real host (docs/15).
  add <name> --separate --unix-account <acct> --providers <id,id,...> [--paseo-version <x.y.z>] [--port <n>] [--hostnames <host,host,...>]
       own computer account and own installs. --paseo-version is exact (no range, no "latest"); it is stored once
       for every separate person and may be left out after the first. Providers: claude, codex, opencode.
       The person logs in to each provider by hand: the plan cannot do it. UNVERIFIED on a real host.
  remove <name>
  acknowledge-shared-history [--accept]
       upgrade a config written before the shared-history rule: shows who shares history with whom and, only with
       --accept, records "shared-provider-history" for those who lack it. Any other config problem refuses it.
  hostnames <name> [--set <host,host,...> | --clear] [--expect-revision <sha256>]
       the public hostnames a person's daemon is reached by through a proxy or tunnel (PASEO_HOSTNAMES). Without
       --set or --clear it shows them. Changes the stored config only; it prints what is left to do, including the
       restart, which this tool never does for you. add also takes --hostnames <host,host,...>. With --expect-revision the
       change is refused unless the configuration is still the revision a preview showed.
  check-url <name> [--host <host>] [--port <n>] [--http]
       request https://<host>/api/health for a person's public hostname and explain the answer. --host is needed unless
       they have exactly one exact hostname, and must be allowed by their hostnames. Sends no password or cookie and
       follows no redirect. Exit 0 only if a Paseo health answer comes back, 1 otherwise.
  keygen [--out <file>]
       make the operator's signing key. Run it on YOUR machine, not the Paseo host: the private key stays there.
  operator-key [<public-key-hex> [--replace] | --clear]
       show, set or remove the public key the People screen checks signatures against (terminal only)
  sign <hostnames|add-shared|password-rotate|password-rollback|password-keep|restart|revoke> <name> ... [--key <file>] [--yes]
       sign a change the People screen previewed (copy the command it shows). Run on YOUR machine; prints a signature
       to paste back into the screen.
  list [--json]                people, mode, port and whether the daemon is running (read-only)
  doctor                       check the host's paseo version against the range in paseo-plugin.json (read-only)
  service-request list
  service-request discard <name>               discard a queued request
  service-request clear <name> --yes           clear an in-progress request after checking the outcome
  service-request restart|revoke <name> --yes --i-understand-this-changes-the-host
       verify and execute a signed request for a plain shared person (non-root Linux only)

Plan and render (the stored config is used; pass --config <file> to use another):
  plan [<name>] [--json]
  render [--out <dir>] [--rotate <name>|all]       default dir: $XDG_STATE_HOME/paseo-users/render
  revoke-plan <name> [--out <dir>] [--json]
  password <name> [--stdin] [--out <dir>]          stage a new daemon password
  password <name> --apply --yes --i-understand-this-changes-the-host [--out <dir>]
       install only the reviewed password file, without restarting the daemon. For a person with their own Linux
       account (as root) the old file is kept as a backup until you keep or roll back:
  password <name> --status                         is a rotation waiting or interrupted? (own account, as root, read-only)
  password <name> --keep|--rollback [--apply --yes --i-understand-this-changes-the-host]
       delete the backup, or put the old password back (own account, as root). Without --apply it only shows the plan.
  revoke <name> [--out <dir>] [--apply --yes --i-understand-this-changes-the-host]
  migrate <name> [--out <dir>] [--apply --yes --i-understand-this-changes-the-host]
       move a person from the shared install to their own account (config: isolation unix-account, install separate,
       same port). Keeps their Paseo data and password; provider logins start fresh. Default dir: .../migrate-<name>.
       UNVERIFIED on a real host.

Change the host:
  apply <name> --yes --i-understand-this-changes-the-host [--out <dir>]

Older form, still supported (a config file name contains "." or "/"):
  plan <config.json> [--json]
  render <config.json> --out <dir> [--rotate <name>|all]
  revoke-plan <config.json> <name> [--out <dir>] [--json]
  apply <config.json> --out <dir> --yes --i-understand-this-changes-the-host

  help, --help, --version     --config <file> works on planning and configuration commands.
Exit codes: 0 ok, 1 runtime failure, 2 usage, validation or refusal.

apply changes the host (files, systemd, accounts). Read <dir>/apply.sh first, then use the CLI to apply validated files.
`;

/**
 * The real runner. A command that runs as another account gets its own session and no terminal (account-process.ts):
 * its input is /dev/null or the given bytes, and its output is copied here through pipes. `accountPath` is where
 * `runuser` and `useradd` are looked up; only tests change it.
 */
export function createSpawnRunner(accountPath: string = ACCOUNT_COMMAND_PATH): CommandRunner {
  const runner: CommandRunner = {
    checkAccountHome: checkFreshAccountHome,
    readMigrationSecret,
    transferMigrationHome: (transfer) => transferMigrationHome(transfer, runner),
    accountUid: (name) => new Promise((resolve, reject) => {
      execFile("id", ["-u", "--", name], { env: { PATH: ACCOUNT_COMMAND_PATH }, timeout: 5000 }, (error, stdout) => {
        if (error) reject(new Error("could not resolve the target account UID"));
        else resolve(/^\d+$/.test(stdout.trim()) ? Number(stdout.trim()) : Number.NaN);
      });
    }),
    run: (argv, { cwd, input }) =>
      new Promise((resolve, reject) => {
        const [cmd, ...args] = argv;
        if (!cmd) return reject(new Error("empty command"));
        const env = { PATH: accountPath };
        const child = runsAsAccount(argv)
          ? spawnAccount(cmd, args, { cwd, env, stdio: input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "ignore", "pipe"] })
          : spawn(cmd, args, {
              cwd, stdio: input === undefined ? "inherit" : ["pipe", "ignore", "inherit"], shell: false,
              ...(cmd === "useradd" ? { env } : {}),
            });
        if (runsAsAccount(argv)) {
          relayOutput(child.stdout, (text) => process.stdout.write(text));
          relayOutput(child.stderr, (text) => process.stderr.write(text));
        }
        child.on("error", reject);
        let inputError = false;
        child.on("close", (code) => resolve({ code: inputError ? 1 : code ?? 1 }));
        if (input !== undefined && child.stdin) {
          child.stdin.on("error", () => { inputError = true; });
          child.stdin.end(input);
        }
      }),
  };
  return runner;
}

export const spawnRunner: CommandRunner = createSpawnRunner();

/** Real read-only query runner. Wired in bin.ts; tests inject a fake. */
export const spawnQuery: QueryRunner = {
  query: (argv) =>
    new Promise((resolve, reject) => {
      const [cmd, ...args] = argv;
      if (!cmd) return reject(new Error("empty command"));
      execFile(cmd, args, { timeout: 5000, encoding: "utf8" }, (err, stdout) => {
        if (err && typeof (err as NodeJS.ErrnoException).code === "string") return reject(err);
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout });
      });
    }),
};

interface Parsed {
  positional: string[];
  values: Map<string, string[]>;
  bools: Set<string>;
  value(flag: string): string | undefined;
}

/**
 * A value flag may appear once unless it is listed in `repeatable`: a second value is refused, never last-wins, so a
 * bad earlier value cannot be hidden behind a good later one.
 */
function parseFlags(args: string[], valueFlags: string[], boolFlags: string[], repeatable: string[] = []): Parsed {
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (valueFlags.includes(a)) {
      const v = args[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      if (values.has(a) && !repeatable.includes(a)) throw new UsageError(`${a} was given more than once: give it once`);
      values.set(a, [...(values.get(a) ?? []), v]);
    } else if (boolFlags.includes(a)) bools.add(a);
    else if (a.startsWith("--")) throw new UsageError(`unknown flag ${a}`);
    else positional.push(a);
  }
  return { positional, values, bools, value: (f) => values.get(f)?.at(-1) };
}

/** A person name never contains "." or "/", so anything that does is a config file path (the older command form). */
const isConfigArg = (a: string | undefined): a is string => a !== undefined && !PERSON_NAME.test(a);

async function loadFile(path: string, io: CliIo): Promise<RawConfig> {
  io.source = { file: resolve(path), ownDir: false };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new UsageError(`cannot read ${path}: ${(e as NodeJS.ErrnoException).code ?? "error"}`);
  }
  try {
    return JSON.parse(text) as RawConfig;
  } catch {
    throw new UsageError(`${path} is not valid JSON`);
  }
}

interface Store {
  file: string;
  /** True when the path is the default one, so its directory is ours to keep at 0700. */
  ownDir: boolean;
}

const storeFor = (io: CliIo, p: Parsed): Store => {
  const given = p.value("--config");
  const store = given ? { file: resolve(given), ownDir: false } : { file: defaultConfigPath(io.env ?? {}), ownDir: true };
  io.source = store;
  return store;
};

const requirePeople = (raw: RawConfig): void => {
  if (!raw.people || raw.people.length === 0) throw new UsageError('no people yet: run "paseo-users add <name> --shared"');
};

async function loadStored(store: Store): Promise<ResolvedConfig> {
  const raw = await readRawConfig(store.file);
  requirePeople(raw);
  return parseConfig(raw);
}

function summary(plan: Plan): string {
  const out: string[] = ["People:"];
  for (const p of plan.people) {
    const install = p.install === "separate" ? `  install separate (${(p.providers ?? []).join(", ")})` : "";
    out.push(`  ${p.name}  ${p.isolation}${install}  port ${p.port}  PASEO_HOME ${p.paseoHome}${p.unixAccount ? `  account ${p.unixAccount}` : ""}`);
  }
  if (plan.warnings.length) out.push("", "Warnings:", ...plan.warnings.map((w) => `  ! ${w}`));
  out.push("", "Steps (in order):");
  for (const s of plan.steps) {
    out.push(`  [${s.kind}${s.privileged ? ", root" : ""}] ${s.id}: ${s.description}`);
    if (s.kind === "command" && s.command) out.push(`      ${s.command.map(shellQuote).join(" ")}`);
    if (s.providerPackage) out.push(`      ${s.providerPackage.tarball}  ${s.providerPackage.integrity}`);
  }
  if (plan.verify.length) {
    out.push("", "Verify by hand afterwards:", ...plan.verify.map((s) => `  ${s.id}: ${s.description}`));
  }
  return `${out.join("\n")}\n`;
}

/** Render the host plan plus a notice page per person. Revoke plans use renderPlan directly (no notices). */
async function renderHost(plan: Plan, out: string, opts: RenderOptions = {}): Promise<RenderResult> {
  const r = await renderPlan(plan, out, opts);
  await writeNotices(plan, r.outDir);
  return r;
}

const renderSummary = (r: RenderResult) =>
  `Rendered to ${r.outDir}\n  new passwords: ${r.generated.join(", ") || "none"}\n  kept passwords: ${r.kept.join(", ") || "none"}\n` +
  "  Passwords are in secrets/<name>.password. Read apply.sh before running anything.\n" +
  `  Notice pages to hand out: ${r.outDir}/notice-<name>.md\n`;

/** Default render directory, created 0700 together with its parent. An explicit --out is used as given. */
async function outDirFor(io: CliIo, p: Parsed, leaf: string): Promise<string> {
  const given = p.value("--out");
  if (given) return given;
  const dir = stateDir(io.env ?? {});
  await ensurePrivateDir(dir);
  const out = join(dir, leaf);
  await ensurePrivateDir(out);
  return out;
}

/** The path with symbolic links resolved as far as it exists; the rest (not created yet) is appended as written. */
async function resolveExisting(path: string): Promise<string> {
  const abs = resolve(path);
  const rest: string[] = [];
  for (let cur = abs; ; ) {
    try {
      return join(await realpath(cur), ...rest.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

const isInside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
};

/**
 * Refuses an output directory that overlaps the source. Otherwise staging could alter the source or end up in the data copy.
 * Compared as written and with symbolic links resolved, so a link into the source does not get past it.
 */
async function refuseOutInside(out: string, sources: string[]): Promise<void> {
  const outForms = [resolve(out), await resolveExisting(out)];
  for (const source of sources) {
    for (const src of new Set([resolve(source), await resolveExisting(source)])) {
      if (outForms.some((o) => isInside(src, o))) {
        throw new UsageError(`refusing: the output directory ${out} is, or lies inside, ${source}, which migration uses as input. Use another --out (or XDG_STATE_HOME)`);
      }
      // The other way round: rendering into a reused directory deletes <out>/files, so a source below the output directory
      // (homeBase under <out>/files, or --out a parent of homeBase) would be deleted before any apply phase runs.
      if (outForms.some((o) => isInside(o, src))) {
        throw new UsageError(`refusing: ${source}, which migration uses as input, lies inside the output directory ${out}, and rendering there deletes ${out}/files. Use another --out (or XDG_STATE_HOME) that does not contain it`);
      }
    }
  }
}

/** True when the store is the default config file, the only one the default render directory belongs to. */
function isDefaultStore(io: CliIo, store: Store): boolean {
  try {
    return store.file === resolve(defaultConfigPath(io.env ?? {}));
  } catch {
    return false;
  }
}

/**
 * Deletes the staged password and .env of person names from the default render directory, so a name that is removed
 * and later given to someone else never inherits the previous person's password. Only the default directory is known:
 * one rendered with --out is the operator's to clean. Only the default config owns that directory: editing another
 * --config file must never delete the default config's secrets.
 * "other-config": the edited config is not the default one, nothing was deleted. "unlocated": the state directory
 * cannot be located, nothing was deleted.
 */
async function forgetStagedSecrets(io: CliIo, store: Store, names: string[]): Promise<"deleted" | "other-config" | "unlocated"> {
  if (!isDefaultStore(io, store)) return "other-config";
  let secrets: string;
  try {
    secrets = join(stateDir(io.env ?? {}), "render", "secrets");
  } catch {
    return "unlocated";
  }
  for (const name of names) {
    if (!PERSON_NAME.test(name)) continue;
    await rm(join(secrets, `${name}.password`), { force: true });
    await rm(join(secrets, secretSourceRel(name).replace(/^secrets\//, "")), { force: true });
  }
  return "deleted";
}

/** Names in `before` that are gone from `after` or became a different kind of person (another account or mode). */
function replacedNames(before: RawConfig, after: RawConfig): string[] {
  const now = new Map((after.people ?? []).map((x) => [x.name, personKind(x)]));
  return (before.people ?? []).filter((x) => now.get(x.name) !== personKind(x)).map((x) => x.name);
}

const APPLY_FLAGS = ["--yes", "--i-understand-this-changes-the-host"];
const hasApplyFlags = (p: Parsed) => APPLY_FLAGS.every((f) => p.bools.has(f));
const REFUSAL = "refusing: apply changes the host. Pass --yes and --i-understand-this-changes-the-host after reading apply.sh.\n";

/**
 * What state a failed apply leaves and what to do next. apply has no resume: a second run stops at the first step that
 * cannot be repeated (useradd, or for a migration the old-home guard). A failed migration preflight (`.guard-old-*`) is the
 * exception: it is read-only and runs before anything changes, so it says a re-run is safe and how to restart the stopped
 * shared unit. The old-home guard is the one preflight that says the opposite: once an earlier run moved the data it fails
 * too, and restarting the old unit would fork the person's data. A failure between the preflight and the move (useradd and
 * the like) is not resumable but still names how to restart the stopped unit. It names the failed step, the steps after it,
 * and, once the transfer succeeds, that the data copy is already in the new account.
 */
function failureState(plan: Plan, out: string, failedId: string | undefined, executed: string[], only?: (id: string) => boolean): string {
  const failed = plan.steps.find((s) => s.id === failedId);
  const at = plan.steps.findIndex((s) => s.id === failedId);
  const later = at < 0 ? [] : plan.steps.slice(at + 1).filter((s) => (!only || only(s.id)) && s.kind !== "manual").map((s) => s.id);
  const lines: string[] = [];
  // A migration plan opens with the unprivileged stop of the shared unit; the way back is the same command with enable.
  const stopStep = plan.steps.find((s) => s.id.endsWith(".stop-shared"));
  const stopped = stopStep?.id;
  const stopArgv = stopStep ? stepArgv(stopStep) : undefined;
  const restore = stopArgv?.includes("disable") ? stopArgv.map((a) => (a === "disable" ? "enable" : a)) : undefined;
  if (failed) lines.push(`Failed step: ${failed.description}\n`);
  if (failed?.kind === "file" && only && plan.steps.filter((step) => only(step.id)).length === 1) {
    lines.push("Fix the cause and run the file-only apply again. The CLI did not restart the daemon.\n");
    return lines.join("");
  }
  const copied = executed.find((id) => id.endsWith(".transfer-paseo-home"));
  if (copied) {
    lines.push(
      `The data copy is already in the new account (${copied} ran). The original remains in place. ` +
        `Migration is not resumable. Keep the old daemon stopped while you recover the new account. Review the steps in ${join(out, "apply.sh")}.\n`,
    );
  } else if (failedId !== undefined && failedId.endsWith(".guard-old-home-dir") && restore) {
    // Either the old home is gone because an earlier run already moved it, or homeBase is wrong. Both look the same here, and
    // restarting the old unit is right only in the second case: in the first it starts a daemon on an empty PASEO_HOME.
    lines.push(
      `The old PASEO_HOME is not there. Most likely this person is already migrated (an earlier run moved it): then the old shared unit must not be re-enabled. ` +
        `It would start a second daemon on the person's port with a fresh, empty PASEO_HOME and a new server identity, next to the account's own daemon. ` +
        `Check where the data is (the new account's .paseo-daemon, and your homeBase) before you do anything else. ` +
        `If instead homeBase in the config is wrong and the shared daemon's data is still where it was, fix homeBase and run migrate again; ${stopped} stopped the old unit, and the way back is the same command with enable instead of disable.\n`,
    );
    return lines.join("");
  } else if (failedId !== undefined && /\.guard-old-/.test(failedId) && restore) {
    // A migration preflight: read-only, and it runs before the account, the move and the copy.
    lines.push(
      `Nothing on the host was changed by this run: ${failedId} is a read-only check that runs before the account, the move and the copy, so it is safe to run this command again after you fix the cause.\n` +
        `If the unprivileged phase already ran, ${stopped} has stopped and disabled the shared unit, so the old daemon is offline. To bring it back, as your normal user: ${restore.join(" ")}\n`,
    );
  } else if (restore && failedId !== undefined && failedId !== stopped) {
    // A step after the preflight but before the move (useradd, lock-password, account-home, or the move itself). The shared
    // unit was stopped and disabled by the unprivileged phase if that ran, and nothing here brings it back.
    const copying = failedId.endsWith(".transfer-paseo-home");
    lines.push(
      `apply is not resumable: a second run stops at the first step that cannot be repeated (useradd, or the old-home guard once the data moved). ` +
        `The original PASEO_HOME remains in place. ` +
        `If the unprivileged phase already ran, ${stopped} has stopped and disabled the shared unit, so the old daemon is offline. ` +
        `To bring it back, as your normal user: ${restore.join(" ")}\n` +
        (copying
          ? `The copy failed before it could be installed. Check the new account before retrying.\n`
          : `A step that already ran (see ok above) may have created the account; check before you start it again: the account steps cannot be repeated.\n`),
    );
  } else if (failedId !== undefined && /\.guard-workspace-(root|home)-/.test(failedId)) {
    // A read-only check before install -d. Running the later steps by hand would bypass it, so they are not listed.
    lines.push(
      `The project folder was not touched. Set the real path (paseo-users workspace <name> --root <abs>, or userHome in the config), then render and run apply again. ` +
        `Remove the link instead only if you created the link yourself: some systems use links for directories such as /home. ` +
        `Do not run the later steps from apply.sh by hand: that skips this check.\n`,
    );
    return lines.join("");
  } else {
    lines.push(`apply is not resumable: a second run stops at the first step that cannot be repeated. Steps after it are listed below; they are in ${join(out, "apply.sh")}.\n`);
  }
  if (later.length > 0) lines.push(`Not run: ${later.join(", ")}\n`);
  return lines.join("");
}

async function runApply(
  plan: Plan, out: string, io: CliIo, only?: (id: string) => boolean, beforeExecute?: () => Promise<void>,
  special: { failureHelp?: string; rendered?: Plan } = {},
): Promise<number> {
  const isRoot = (io.isRoot ?? (() => process.getuid?.() === 0))();
  const privileged = plan.steps.filter((s) => s.privileged && (s.migrationHome || stepArgv(s)) && (!only || only(s.id)));
  if (isRoot) {
    io.stderr("running as root: only privileged steps will run; run again as your normal user for the rest.\n");
  } else if (privileged.length > 0) {
    io.stderr(`${privileged.length} privileged step(s) need root and will NOT run now; run apply again as root for them.\n`);
  }
  const result = await applyPlan(plan, out, io.runner ?? spawnRunner, { isRoot, only, beforeExecute, rendered: special.rendered });
  for (const id of result.executed) io.stdout(`ok     ${id}\n`);
  for (const s of result.skipped) io.stdout(`skip   ${s.id} (${s.reason})\n`);
  if (!result.ok) {
    const why = result.failed?.error !== undefined ? `could not run: ${result.failed.error}` : `exit ${result.failed?.code}`;
    io.stderr(`FAILED at ${result.failed?.id} (${why}); later steps did not run.\n`);
    io.stderr(special.failureHelp ?? failureState(plan, out, result.failed?.id, result.executed, only));
    return 1;
  }
  return 0;
}

function requirePerson(config: ResolvedConfig, name: string | undefined): string {
  if (!name) throw new UsageError("person name required");
  if (!config.people.some((p) => p.name === name)) {
    throw new UsageError(`unknown person "${name}" (known: ${config.people.map((p) => p.name).join(", ")})`);
  }
  return name;
}

// ---------------------------------------------------------------- commands that only edit the stored config

/**
 * Where `init --from-render` copies to: the default render directory, which only the default config owns. Checked before the
 * config lock creates a directory, because a config or state directory inside the source would change the source.
 */
async function renderImportTarget(io: CliIo, store: Store, source: string): Promise<string> {
  if (!isDefaultStore(io, store)) {
    throw new UsageError("--from-render fills the default render directory, which belongs to the default config: do not combine it with --config. With another config, keep using the old directory: render --out <dir>");
  }
  const state = stateDir(io.env ?? {});
  const real = await resolveExisting(source);
  for (const target of [state, dirname(store.file)]) {
    if (isInside(resolve(source), target) || isInside(real, await resolveExisting(target))) {
      throw new UsageError(`refusing: ${target}, where this command writes, lies inside ${source}, which must not be changed`);
    }
  }
  return join(state, "render");
}

const FROM_WARNING =
  "Warning: only the config was copied, not the old render directory. Anyone whose password is not in the render directory you use next gets a NEW password at the next render, and apply would install it.\n";

async function cmdInit(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--from", "--from-render", "--listen", "--port", "--existing", "--paseo-binary", "--path", "--config"], ["--web-ui", "--force"], ["--existing"]);
  if (p.positional.length > 0) throw new UsageError(`unexpected argument ${p.positional[0]}`);
  const store = storeFor(io, p);
  const fromRender = p.value("--from-render");
  if (fromRender !== undefined && !p.value("--from")) throw new UsageError("--from-render needs --from <config.json>: the config the old directory was rendered from");
  const renderTarget = fromRender === undefined ? undefined : await renderImportTarget(io, store, fromRender);
  return withConfigLock(store.file, async () => {
    const exists = await stat(store.file).then(() => true, () => false);
    if (exists && !p.bools.has("--force")) {
      throw new UsageError(`${store.file} already exists: not overwriting. Pass --force to replace it.`);
    }

    const from = p.value("--from");
    let raw: RawConfig;
    if (from) {
      const others = ["--listen", "--port", "--existing", "--paseo-binary", "--path"].filter((f) => p.values.has(f));
      if (others.length > 0 || p.bools.has("--web-ui")) throw new UsageError("--from adopts a config as it is: do not combine it with other config flags");
      raw = await loadFile(from, io);
      parseConfig(raw); // throws ConfigError with every problem; nothing is written
    } else {
      const detected: Detected = await (io.detector ?? (async () => ({})))();
      const listenAddress = p.value("--listen") ?? detected.listenAddress;
      if (!listenAddress) throw new UsageError("--listen <address> is required: nothing here can tell which address the daemons should listen on");
      const userHome = detected.userHome;
      if (!userHome) throw new UsageError("cannot tell your home directory: set HOME");
      const paseoBinary = p.value("--paseo-binary") ?? detected.paseoBinary;
      if (!paseoBinary) throw new UsageError("paseo was not found on PATH: pass --paseo-binary <absolute path>");
      const portText = p.value("--port");
      const basePort = portText === undefined ? 7100 : Number(portText);
      if (!Number.isInteger(basePort)) throw new UsageError("--port must be a whole number");
      const environmentPath = p.value("--path") ?? detected.environmentPath;
      const existingDaemons = (p.values.get("--existing") ?? []).map((e) => {
        const m = /^([^:\s]+):(\d+)$/.exec(e);
        if (!m) throw new UsageError(`--existing expects <name>:<port>, got "${e}"`);
        return { name: m[1] as string, port: Number(m[2]) };
      });
      raw = {
        userHome,
        listenAddress,
        basePort,
        paseoBinary,
        ...(environmentPath ? { environmentPath } : {}),
        ...(p.bools.has("--web-ui") ? { webUi: true } : {}),
        ...(existingDaemons.length ? { existingDaemons } : {}),
        people: [],
      };
      // Validate everything but the people list, which `add` fills in (a config needs at least one person to parse).
      parseConfig({ ...raw, people: [{ name: "placeholder", acknowledge: ["shared-provider-history"] }] });
    }
    if (from && fromRender !== undefined && renderTarget !== undefined) {
      // The destination had to be empty, so there is no earlier person's staged password to forget here.
      const imported: RenderImport = await importRenderDir(fromRender, renderTarget, parseConfig(raw), {
        commit: () => writeRawConfig(store.file, raw, store.ownDir),
      });
      io.stdout(`Wrote ${store.file} (mode 0600) and copied the old render directory to ${renderTarget}. The host was not changed.\n`);
      io.stdout(`  passwords to keep: ${imported.kept.join(", ")}\n`);
      if (imported.missing.length > 0) io.stdout(`  no password in the old directory, so the next render makes a new one: ${imported.missing.join(", ")}\n`);
      io.stdout(`${resolve(fromRender)} was not changed and still holds the passwords: delete it yourself once you no longer need it.\nNext: paseo-users render\n`);
      return 0;
    }
    // Read the config being replaced, if it can be read, so that a name reused by a different person (or dropped) does not
    // leave the previous person's staged password behind to be picked up by the next render.
    const replaced = exists ? replacedNames(await readRawConfig(store.file).catch(() => ({ people: [] }) as unknown as RawConfig), raw) : [];
    await writeRawConfig(store.file, raw, store.ownDir);
    const forgotten = replaced.length > 0 && (await forgetStagedSecrets(io, store, replaced)) === "deleted";
    io.stdout(`Wrote ${store.file} (mode 0600). The host was not changed.\n`);
    if (forgotten) {
      io.stdout(`Deleted the staged passwords of ${replaced.join(", ")} from the default render directory: they are gone or are a different person now, so they get new passwords. If you rendered into another --out directory, delete secrets/<name>.* there.\n`);
    }
    if (from) {
      io.stderr(FROM_WARNING);
      io.stderr(store.ownDir
        ? "To keep the passwords, run this again before you render: paseo-users init --force --from <config.json> --from-render <old render directory>\n"
        : "To keep the passwords, pass the old render directory to every command that takes it: --out <old render directory>\n");
    }
    io.stdout(from ? "Adopted as it is. Next: paseo-users plan\n" : "Next: paseo-users add <name> --shared\n");
    return 0;
  }, { createDirectory: true });
}

const SEPARATE_ONLY_FLAGS = ["--unix-account", "--providers", "--paseo-version"];

const SANDBOX_NOTE =
  "The sandbox hides the rest of your home from this person's agents. It does not hide files outside /home that your account can read, it does not protect their files from you or from an unsandboxed same-user daemon, and it shares none of your provider logins: they sign in themselves. UNVERIFIED on a real host beyond one disposable-daemon check (docs/15).\n";

async function cmdAdd(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--port", "--config", "--hostnames", "--workspace-root", "--expect-revision", "--operator-account", "--read-only-path", ...SEPARATE_ONLY_FLAGS], ["--shared", "--separate", "--sandboxed", "--acknowledge-shared-history"], ["--read-only-path"]);
  const name = p.positional[0];
  const usage = "usage: add <name> --shared [--port <n>] [--acknowledge-shared-history] [--hostnames <host,host,...>] [--workspace-root <abs>]\n   or: add <name> --separate --unix-account <acct> --providers <id,id,...> [--paseo-version <x.y.z>] [--port <n>] [--hostnames <host,host,...>]";
  if (!name || p.positional.length > 1) throw new UsageError(usage);
  const shared = p.bools.has("--shared");
  const separate = p.bools.has("--separate");
  const sandboxed = p.bools.has("--sandboxed");
  if ([shared, separate, sandboxed].filter(Boolean).length > 1) throw new UsageError("--shared, --separate and --sandboxed exclude each other: choose one");
  if (!shared && !separate && !sandboxed) {
    throw new UsageError("choose how this person runs: --shared (same Linux user), --sandboxed (same Linux user, rest of your home hidden) or --separate (own account and own installs)");
  }
  if (!sandboxed) {
    for (const f of ["--operator-account", "--read-only-path"]) if (p.values.has(f)) throw new UsageError(`${f} is only valid with --sandboxed`);
  } else {
    for (const f of SEPARATE_ONLY_FLAGS) if (p.values.has(f)) throw new UsageError(`${f} is only valid with --separate`);
    if (p.bools.has("--acknowledge-shared-history")) throw new UsageError("--acknowledge-shared-history is only valid with --shared (a sandboxed person's agents cannot see the shared history)");
    if (!p.values.has("--workspace-root")) throw new UsageError("--sandboxed needs --workspace-root <abs>: the one folder their agents may write");
  }
  if (!separate) {
    // Fail closed: a flag that only means something for a separate person is refused, never silently ignored.
    for (const f of SEPARATE_ONLY_FLAGS) if (p.values.has(f)) throw new UsageError(`${f} is only valid with --separate`);
  } else if (p.bools.has("--acknowledge-shared-history")) {
    throw new UsageError("--acknowledge-shared-history is only valid with --shared");
  } else if (p.values.has("--workspace-root")) {
    throw new UsageError("--workspace-root is only valid with --shared (a separate person has an account home of their own)");
  }
  const expected = p.value("--expect-revision");
  if (expected !== undefined && separate) throw new UsageError("--expect-revision is only valid with --shared");
  if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) throw new UsageError("--expect-revision needs the 64-character revision a preview showed");
  const store = storeFor(io, p);
  return withConfigLock(store.file, async () => {
    const snapshot = await readConfigSnapshot(store.file);
    const raw = snapshot.raw;
    if (expected !== undefined && snapshot.revision !== expected) {
      throw new UsageError("the configuration changed since the preview: review it again before confirming");
    }
    const portText = p.value("--port");
    const port = portText === undefined ? undefined : Number(portText);
    if (port !== undefined && !Number.isInteger(port)) throw new UsageError("--port must be a whole number");

    const hostnamesText = p.value("--hostnames");
    const hostnames = hostnamesText === undefined ? undefined : parseHostnameList("--hostnames", hostnamesText);

    if (separate) return addSeparate(p, name, port, hostnames, store, raw, io);

    if (sandboxed) {
      const operatorAccount = p.value("--operator-account");
      const { next, resolved } = withSandboxedPerson(raw, {
        name,
        workspaceRoot: p.value("--workspace-root") as string,
        readOnlyPaths: p.values.get("--read-only-path") ?? [],
        ...(operatorAccount !== undefined ? { operatorAccount } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(hostnames ? { hostnames } : {}),
      });
      await writeRawConfig(store.file, next, store.ownDir);
      await forgetStagedSecrets(io, store, [name]);
      const added = resolved.people.find((x) => x.name === name);
      io.stdout(`Added ${name} (sandboxed: same Linux user, rest of your home hidden) on port ${added?.port}. The host was not changed.\n${SANDBOX_NOTE}`);
      io.stdout(`Applying installs a systemd SYSTEM unit, so it needs root and systemd 257 or later. Next: paseo-users plan ${name}   then   paseo-users render   then read apply.sh. Run apply as yourself first, then as root.\n`);
      return 0;
    }

    const ack = p.bools.has("--acknowledge-shared-history");
    const workspaceRoot = p.value("--workspace-root");
    const { next, widened, resolved } = withSharedPerson(raw, {
      name,
      acknowledge: ack,
      ...(port !== undefined ? { port } : {}),
      ...(hostnames ? { hostnames } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    });
    await writeRawConfig(store.file, next, store.ownDir);
    await forgetStagedSecrets(io, store, [name]);
    const added = resolved.people.find((x) => x.name === name);
    io.stdout(`Added ${name} (shared, same Linux user) on port ${added?.port}. The host was not changed.\n`);
    if (workspaceRoot !== undefined) io.stdout(WORKSPACE_NOTE);
    if (widened.length) io.stdout(`Also recorded the shared-history acknowledgement for: ${widened.join(", ")}\n`);
    io.stdout(`Next: paseo-users plan ${name}   then   paseo-users render   then read apply.sh and run: paseo-users apply ${name} --yes --i-understand-this-changes-the-host\n`);
    return 0;
  });
}

/**
 * `add <name> --separate`: own unix account, own installs. Every value is explicit (no default account, no default
 * version). The result is validated by parseConfig before anything is written. UNVERIFIED on a real host.
 */
async function addSeparate(p: Parsed, name: string, port: number | undefined, hostnames: string[] | undefined, store: Store, raw: RawConfig, io: CliIo): Promise<number> {
  const unixAccount = p.value("--unix-account");
  if (unixAccount === undefined) throw new UsageError("--separate needs --unix-account <acct>: there is no default account name");
  const providersText = p.value("--providers");
  if (providersText === undefined) throw new UsageError("--separate needs --providers <id,id,...> (known: claude, codex, opencode)");
  // Split on "," only: no trimming and no case folding, so what is stored is what was typed. Validation names bad entries.
  const providers = providersText.split(",");
  if (providers.some((x) => x === "")) {
    throw new UsageError(`--providers needs a comma-separated list of provider ids without empty entries, got "${providersText}"`);
  }

  const stored = raw.paseoVersion;
  const given = p.value("--paseo-version");
  if (stored !== undefined && given !== undefined && given !== stored) {
    throw new UsageError(`--paseo-version ${given} differs from the stored paseoVersion ${stored}: every separate person uses one pinned version`);
  }
  const paseoVersion = given ?? stored;
  if (paseoVersion === undefined) {
    throw new UsageError("--separate needs --paseo-version <x.y.z> (exact, no range or tag): none is stored yet");
  }

  const person = {
    name,
    isolation: "unix-account",
    unixAccount,
    install: "separate" as const,
    providers,
    ...(port !== undefined ? { port } : {}),
    ...(hostnames ? { hostnames } : {}),
  };
  const next: RawConfig = { ...raw, paseoVersion, people: [...(raw.people ?? []), person] };
  const resolved = parseConfig(next); // refuses (ConfigError) before anything is written: exact version, known providers, account rules
  refuseMovedPorts(raw, resolved, name);
  await writeRawConfig(store.file, next, store.ownDir);
  await forgetStagedSecrets(io, store, [name]);
  const added = resolved.people.find((x) => x.name === name);
  io.stdout(
    `Added ${name} (separate: own computer account, own installs of paseo ${paseoVersion} and ${providers.join(", ")}) on port ${added?.port}. The host was not changed.\n`,
  );
  io.stdout(`${name} must log in to each provider (${providers.join(", ")}) by hand, in a shell as their own account. The plan cannot do it and copies no login. UNVERIFIED on a real host.\n`);
  io.stdout(`Next: paseo-users plan ${name}   then   paseo-users render   then read apply.sh and run: paseo-users apply ${name} --yes --i-understand-this-changes-the-host\n`);
  return 0;
}

/**
 * Splits a comma-separated hostnames flag. "," only: no trimming and no case folding, so what is stored is what was typed;
 * parseConfig then names every bad entry. An empty entry is a usage error here, because it is almost always a typo.
 */
function parseHostnameList(flag: string, text: string): string[] {
  const list = text.split(",");
  if (list.some((x) => x === "")) throw new UsageError(`${flag} needs a comma-separated list of hostnames without empty entries, got "${text}"`);
  return list;
}

/**
 * `hostnames <name> [--set a,b | --clear]`: the Host header names this person's daemon accepts besides Paseo's defaults
 * (PASEO_HOSTNAMES in their unit). Changes the stored config only. Nothing here applies it: an `apply` reinstalls the unit but
 * `enable --now` leaves a running daemon alone, so the restart is printed for you to run.
 */
async function cmdHostnames(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--set", "--config", "--expect-revision"], ["--clear"]);
  const name = p.positional[0];
  if (!name || p.positional.length > 1) throw new UsageError("usage: hostnames <name> [--set <host,host,...> | --clear] [--expect-revision <sha256>]");
  const set = p.value("--set");
  const clear = p.bools.has("--clear");
  if (set !== undefined && clear) throw new UsageError("--set and --clear exclude each other: choose one");
  const expected = p.value("--expect-revision");
  if (expected !== undefined && (set === undefined && !clear)) throw new UsageError("--expect-revision only applies with --set or --clear");
  if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) throw new UsageError("--expect-revision needs the 64-character revision a preview showed");
  const store = storeFor(io, p);
  const run = async (): Promise<number> => {
    const snapshot = await readConfigSnapshot(store.file);
    const raw = snapshot.raw;
    if (expected !== undefined && snapshot.revision !== expected) {
      throw new UsageError("the configuration changed since the preview: review it again before confirming");
    }
    const people = raw.people ?? [];
    const current = people.find((x) => x.name === name);
    if (!current) throw new UsageError(`unknown person "${name}" (known: ${people.map((x) => x.name).join(", ")})`);

    if (set === undefined && !clear) {
      const have = current.hostnames ?? [];
      io.stdout(have.length > 0 ? `Hostnames for ${name}: ${have.join(", ")}\n` : `Hostnames for ${name}: none (only Paseo's own defaults are accepted)\n`);
      return 0;
    }

    const list = set !== undefined ? parseHostnameList("--set", set) : [];
    const next = withHostnames(raw, name, list); // refuses (ConfigError) before anything is written
    const resolved = parseConfig(next);
    await writeRawConfig(store.file, next, store.ownDir);
    const person = resolved.people.find((x) => x.name === name);
    io.stdout(
      list.length > 0
        ? `Hostnames for ${name} are now: ${list.join(", ")}. The host was not changed.\n`
        : `Hostnames for ${name} cleared. The host was not changed.\n`,
    );
    const unit = `paseo-${name}.service`;
    const reconnect = `Apps connected to ${name}'s daemon drop and reconnect when it restarts.`;
    if (person && person.isolation === "same-user-sandbox") {
      io.stdout(
        `Next: paseo-users render, apply ${name} (as yourself, then as root), then restart it: sudo systemctl restart ${unit}\n` + `${reconnect}\n`,
      );
    } else if (person && person.isolation === "same-user") {
      io.stdout(
        `Next: paseo-users render, then: paseo-users apply ${name} --yes --i-understand-this-changes-the-host\n` +
          `That reinstalls the unit but does NOT restart a daemon that is already running, so it will not see the change yet. Restart it yourself: systemctl --user restart ${unit}\n` +
          `${reconnect}\n`,
      );
    } else if (person) {
      const layout = accountLayout(person, resolved);
      const target = `${layout.accountHome}/.config/systemd/user/${unit}`;
      const machine = `--machine=${layout.account}@.host`;
      io.stdout(
        `Next: paseo-users render. A second apply stops at useradd for this person, so install the new unit by hand, as root, from your render directory:\n` +
          `  install -m 0644 -o ${layout.account} -g ${layout.account} <render-dir>/files${target} ${target}\n` +
          `  systemctl ${machine} --user daemon-reload\n` +
          `  systemctl ${machine} --user restart ${unit}\n` +
          `${reconnect} UNVERIFIED on a real host.\n`,
      );
    }
    return 0;
  };
  return set === undefined && !clear ? run() : withConfigLock(store.file, run);
}

const OFF_HOST_WARNING =
  "The private key must stay OFF the Paseo host. Anything running as your Linux user on that host can read a file you keep there, and could then sign for you. Run keygen and sign on your own machine.\n";

/** Where `keygen` writes and `sign` reads the operator's private key by default. */
const operatorKeyPath = (io: CliIo): string => join(dirname(defaultConfigPath(io.env ?? {})), "operator.key");

/**
 * `keygen [--out <file>]`: make the operator's Ed25519 key pair, to be run on YOUR machine, not the host. Writes the
 * private key (0600, never overwriting) and prints the public key to store on the host with `operator-key`.
 */
async function cmdKeygen(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--out"], []);
  if (p.positional.length > 0) throw new UsageError("usage: keygen [--out <file>]");
  const out = resolve(p.value("--out") ?? operatorKeyPath(io));
  const { privateKeyPem, publicKeyHex } = generateOperatorKey();
  // The default folder is ours, so it is made private. A folder you chose with --out may be shared (/tmp, your home): leave its mode alone.
  if (p.value("--out") === undefined) await ensurePrivateDir(dirname(out));
  else await mkdir(dirname(out), { recursive: true, mode: 0o700 });
  let file;
  try {
    file = await open(out, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new UsageError(`${out} already exists: choose another --out, or remove it yourself if you mean to replace the key`);
    throw e;
  }
  try {
    await file.writeFile(privateKeyPem);
    await file.chmod(0o600);
  } finally {
    await file.close();
  }
  io.stdout(`Wrote the private key to ${out} (mode 0600). Do not copy it to the Paseo host.\n${OFF_HOST_WARNING}`);
  io.stdout(`Public key: ${publicKeyHex}\nOn the Paseo host, store it with:\n  paseo-users operator-key ${publicKeyHex}\n`);
  return 0;
}

/**
 * `operator-key [<public-key-hex> [--replace] | --clear]`: show, set or remove the public key the People screen checks
 * signatures against. Terminal only: no RPC can change it. Changing an existing key needs --replace.
 */
async function cmdOperatorKey(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--config"], ["--clear", "--replace"]);
  const key = p.positional[0];
  if (p.positional.length > 1 || (key !== undefined && p.bools.has("--clear"))) throw new UsageError("usage: operator-key [<public-key-hex> [--replace] | --clear]");
  const store = storeFor(io, p);
  if (key === undefined && !p.bools.has("--clear")) {
    const have = (await readRawConfig(store.file)).operatorKey;
    io.stdout(have ? `Operator key: ${have}\nChanges from the People screen are applied only when signed by the matching private key.\n` : "No operator key. The People screen can preview changes but cannot apply them; use the printed terminal command.\n");
    return 0;
  }
  if (key !== undefined && !isPublicKey(key)) throw new UsageError("the operator key must be an Ed25519 public key: 64 lower-case hex characters, as printed by keygen");
  return withConfigLock(store.file, async () => {
    const raw = await readRawConfig(store.file);
    const { operatorKey: previous, ...rest } = raw;
    if (key !== undefined && previous !== undefined && previous !== key && !p.bools.has("--replace")) {
      throw new UsageError("an operator key is already set: pass --replace to change it. Anyone who can sign with the old key can no longer apply changes.");
    }
    const next: RawConfig = key !== undefined ? { ...rest, operatorKey: key } : rest;
    parseConfig(next); // refuses before anything is written
    await writeRawConfig(store.file, next, store.ownDir);
    io.stdout(key !== undefined ? `Operator key set. The host was not changed.\n` : "Operator key removed. The People screen can no longer apply changes. The host was not changed.\n");
    return 0;
  });
}

/**
 * `sign <hostnames|add-shared|password-rotate|password-rollback|password-keep|restart|revoke> <name> ... [--key <file>] [--yes]`: sign a change the People screen previewed. Run on YOUR
 * machine. It shows the change in words, asks, then prints the signature to paste into the screen.
 */
async function cmdSign(args: string[], io: CliIo): Promise<number> {
  let keyFile: string | undefined;
  let yes = false;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--key") {
      if (keyFile !== undefined) throw new UsageError("--key was given more than once: give it once");
      keyFile = args[++i];
      if (keyFile === undefined) throw new UsageError("--key needs a value");
    } else if (a === "--yes") yes = true;
    else rest.push(a);
  }
  const service = isServiceAction(rest[0]);
  const request = service ? parseServiceSignArgs(rest) : parseSignArgs(rest);
  const now = Math.floor(Date.now() / 1000);
  if (request.expires <= now) throw new UsageError("this request has expired: preview the change again in the People screen");
  const path = resolve(keyFile ?? operatorKeyPath(io));
  // Open once and check the handle that is read, so the file cannot change between the check and the read.
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) throw new UsageError(`no private key at ${path}: run keygen on this machine, or pass --key <file>`);
  let pem: string;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new UsageError(`no private key at ${path}: run keygen on this machine, or pass --key <file>`);
    if ((info.mode & 0o077) !== 0) throw new UsageError(`${path} is readable by other users: run chmod 600 on it first`);
    pem = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  let publicKey: string;
  try {
    publicKey = publicKeyOf(pem);
  } catch {
    throw new UsageError(`${path} is not an Ed25519 private key`);
  }
  io.stdout(`You are about to approve:\n${("installationId" in request ? describeServiceRequest(request) : describeRequest(request)).map((l) => `  ${l}`).join("\n")}\nKey: ${publicKey.slice(0, 16)}…\n`);
  if (!yes) {
    io.stdout("Type yes to sign: ");
    const answer = await io.readLine?.();
    if (answer === undefined || answer.trim().toLowerCase() !== "yes") throw new UsageError("not signed");
  }
  io.stdout(`Signature (paste it into the People screen):\n${"installationId" in request ? signServiceRequest(pem, request) : signRequest(pem, request)}\n`);
  return 0;
}

const WORKSPACE_NOTE =
  "The project folder separates people's files by layout only. It is not access control: every same-user daemon runs as your Linux user, so an agent can still read another person's folder. Applying creates the folder, or changes an existing folder to mode 0700; its parent must be one you can write to. UNVERIFIED on a real host.\n";

/** `workspace <name> --root <abs> | --clear`: set or drop a same-user person's project folder. Config only, never the host. */
async function cmdWorkspace(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--root", "--config"], ["--clear"]);
  const name = p.positional[0];
  const usage = "usage: workspace <name> --root <abs> | --clear";
  if (!name || p.positional.length > 1) throw new UsageError(usage);
  const root = p.value("--root");
  const clear = p.bools.has("--clear");
  if (clear === (root !== undefined)) throw new UsageError(usage);
  const store = storeFor(io, p);
  return withConfigLock(store.file, async () => {
    const raw = await readRawConfig(store.file);
    const people = raw.people ?? [];
    const person = people.find((x) => x.name === name);
    if (!person) throw new UsageError(`unknown person "${name}" (known: ${people.map((x) => x.name).join(", ") || "none"})`);
    const { workspaceRoot: old, ...without } = person;
    if (clear && old === undefined) {
      io.stdout(`${name} has no project folder. Nothing changed.\n`);
      return 0;
    }
    const next: RawConfig = { ...raw, people: people.map((x) => (x === person ? (clear ? without : { ...without, workspaceRoot: root as string }) : x)) };
    const after = parseConfig(next).people.find((x) => x.name === name); // refuses (ConfigError) before anything is written
    await writeRawConfig(store.file, next, store.ownDir);
    if (clear) {
      io.stdout(`Removed the project folder from ${name}'s config. The host is NOT changed: the folder and its files stay where they are.\n`);
    } else {
      io.stdout(`Set ${name}'s project folder. The host was not changed.\n${after?.isolation === "same-user-sandbox" ? SANDBOX_NOTE : WORKSPACE_NOTE}`);
      io.stdout(`Projects ${name} already added elsewhere are not moved.\n`);
    }
    // Only --clear can reach someone who is no longer same-user (the config refuses a folder for them). apply would then
    // be a fresh separate install beside the old shared daemon.
    if (after?.isolation === "same-user-sandbox") {
      io.stdout(
        `Next: paseo-users render, read apply.sh, then apply ${name} (as yourself, then as root) and restart it: sudo systemctl restart paseo-${name}.service\n`,
      );
      return 0;
    }
    if (after?.isolation !== "same-user") {
      io.stdout(
        after?.install === "separate"
          ? `${name} is no longer same-user. If they are moving from a shared daemon, the next step is: paseo-users migrate ${name}\n` +
              `The new account cannot open the old folder (yours, mode 0700). After migrate, copy the files into the new account (needs root); ` +
              `projects already added in Paseo still point at the old path.\n`
          : `${name} is no longer same-user: do not apply until you have read docs/11. The other account cannot open the old folder.\n`,
      );
      return 0;
    }
    io.stdout(
      `Next: paseo-users render, read apply.sh, then: paseo-users apply ${name} --yes --i-understand-this-changes-the-host\n` +
        `That reinstalls the unit but does NOT restart a daemon that is already running. Restart it yourself: systemctl --user restart paseo-${name}.service\n`,
    );
    return 0;
  });
}

async function cmdRemove(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--config"], []);
  const name = p.positional[0];
  if (!name || p.positional.length > 1) throw new UsageError("usage: remove <name>");
  const store = storeFor(io, p);
  return withConfigLock(store.file, async () => {
    const raw = await readRawConfig(store.file);
    const people = raw.people ?? [];
    const removed = people.find((x) => x.name === name);
    if (!removed) {
      throw new UsageError(`unknown person "${name}" (known: ${people.map((x) => x.name).join(", ") || "none"})`);
    }
    const remaining = people.filter((x) => x.name !== name);
    const { paseoVersion: _version, ...rest } = raw;
    // paseoVersion is only valid while someone is separate; drop it with the last separate person so remove stays possible.
    const next: RawConfig = remaining.some((x) => x.install === "separate") ? { ...raw, people: remaining } : { ...rest, people: remaining };
    // Everyone left keeps the port they have now: an auto-assigned port is written down when removing someone would shift it.
    const pinned: string[] = [];
    if (next.people.length > 0) {
      const was = resolvedPorts(raw);
      const nowPorts = parseConfig(next).people;
      if (was) {
        next.people = next.people.map((x) => {
          const before = was.get(x.name);
          if (x.port !== undefined || before === undefined || nowPorts.find((r) => r.name === x.name)?.port === before) return x;
          pinned.push(`${x.name} ${before}`);
          return { ...x, port: before };
        });
        if (pinned.length > 0) parseConfig(next);
      }
    }
    await writeRawConfig(store.file, next, store.ownDir);
    const forgot = await forgetStagedSecrets(io, store, [name]);
    io.stdout(`Removed ${name} from the config. The host is NOT changed: their daemon, files and password still exist.\n`);
    if (removed.workspaceRoot !== undefined) {
      io.stdout(
        `Their project folder ${removed.workspaceRoot} stays as it is, owned by your user with mode 0700 if it was applied. A separate account cannot open it, ` +
          `and giving the same folder to someone else gives them these files.\n`,
      );
    }
    if (pinned.length > 0) io.stdout(`Kept the port of everyone else where it was (written into the config): ${pinned.join(", ")}.\n`);
    io.stdout(
      forgot === "deleted"
        ? `The staged password files for ${name} in the default render directory were deleted, so a new ${name} gets a new password. If you rendered into another --out directory, delete secrets/${name}.* there.\n`
        : forgot === "other-config"
          ? `This is not the default config, so the default render directory was left alone. Delete secrets/${name}.* in any directory you rendered ${name} into, so a new ${name} gets a new password.\n`
          : `The default render directory could not be located: delete secrets/${name}.* in any directory you rendered into, so a new ${name} gets a new password.\n`,
    );
    io.stdout(`If they were ever applied, run "paseo-users revoke ${name}" BEFORE removing them (the plan needs the config entry).\n`);
    return 0;
  });
}

const ACK_COMMAND = "acknowledge-shared-history";

/**
 * `acknowledge-shared-history [--accept]`: the upgrade path for a config that lacks the shared-history acknowledgement. It
 * shows who shares history with whom and, only with --accept, records "shared-provider-history" for the people who lack
 * it. Any other validation problem refuses it. Changes the stored config only.
 */
async function cmdAcknowledgeSharedHistory(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--config"], ["--accept"]);
  if (p.positional.length > 0) throw new UsageError(`usage: ${ACK_COMMAND} [--accept] [--config <file>]`);
  const store = storeFor(io, p);
  const accept = p.bools.has("--accept");
  const run = async (): Promise<number> => {
    const raw = await readRawConfig(store.file);
    requirePeople(raw);
    const { entries, missing, next } = sharedHistoryRepair(raw); // throws ConfigError; nothing is written
    if (entries.length === 0) {
      io.stdout("Nobody in this config shares provider history, so there is nothing to acknowledge. Nothing changed.\n");
      return 0;
    }
    io.stdout("Same-user daemons run as your Linux user and share its provider session history and project directories.\n\n");
    for (const e of entries) {
      const others = [
        ...e.people.map((o) => (o.ownAccount ? `${o.name} (unix-account: own Linux account, still counted by the rule)` : o.name)),
        ...e.daemons.map((d) => `existing daemon "${d}"`),
      ];
      io.stdout(`  ${e.name} [${e.recorded ? "already recorded" : "NOT recorded"}] shares with: ${others.join(", ")}\n`);
    }
    io.stdout("\n");
    if (missing.length === 0) {
      io.stdout("The acknowledgement is already recorded for all of them. Nothing changed.\n");
      return 0;
    }
    if (!accept) {
      const command = ["paseo-users", ACK_COMMAND, "--accept", ...(store.ownDir ? [] : ["--config", store.file])].map(shellQuote).join(" ");
      io.stderr(`refusing: nothing was written. To accept this trade-off for ${missing.join(", ")}, run: ${command}\n`);
      return 2;
    }
    await writeRawConfig(store.file, next, store.ownDir);
    io.stdout(`Recorded "shared-provider-history" for ${missing.join(", ")}. Nothing else changed. The host was not changed.\n`);
    return 0;
  };
  return accept ? withConfigLock(store.file, run) : run();
}

/**
 * The line added to a validation error when the file the run read lacks a shared-history acknowledgement. Best effort: a
 * file that cannot be read or does not match the schema gets no hint.
 */
async function repairHint(source: Store | undefined): Promise<string> {
  if (!source) return "";
  try {
    if (!sharedHistory(await readRawConfig(source.file)).some((e) => !e.recorded)) return "";
  } catch {
    return "";
  }
  const command = ["paseo-users", ACK_COMMAND, ...(source.ownDir ? [] : ["--config", source.file])].map(shellQuote).join(" ");
  return `To see who shares history and repair this config, run: ${command}\n`;
}

const KNOWN_STATES = new Set(["active", "inactive", "failed", "activating", "deactivating", "reloading"]);

async function cmdList(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--config"], ["--json"]);
  const store = storeFor(io, p);
  const raw = await readRawConfig(store.file);
  const rows: { name: string; isolation: string; mode: string; port: number; state: string }[] = [];
  if ((raw.people ?? []).length > 0) {
    const config = parseConfig(raw);
    for (const person of config.people) {
      let state = "unknown";
      // Only a same-user daemon lives in this user's systemd manager; another account's is not visible from here.
      if (person.isolation === "same-user" && io.query) {
        try {
          const r = await io.query.query(["systemctl", "--user", "is-active", `paseo-${person.name}.service`]);
          const text = r.stdout.trim();
          if (KNOWN_STATES.has(text)) state = text;
        } catch {
          state = "unknown";
        }
      }
      if (person.isolation === "same-user-sandbox" && io.query) {
        // A sandboxed daemon is a system unit: asking is read-only and needs no root.
        try {
          const r = await io.query.query(["systemctl", "is-active", `paseo-${person.name}.service`]);
          const text = r.stdout.trim();
          if (KNOWN_STATES.has(text)) state = text;
        } catch {
          state = "unknown";
        }
      }
      rows.push({ name: person.name, isolation: person.isolation, mode: person.install === "separate" ? "separate" : person.isolation === "same-user" ? "shared" : person.isolation === "same-user-sandbox" ? "sandboxed" : person.isolation, port: person.port, state });
    }
  }
  if (p.bools.has("--json")) {
    io.stdout(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }
  if (rows.length === 0) {
    io.stdout('No people yet. Add one with: paseo-users add <name> --shared\n');
    return 0;
  }
  io.stdout(["NAME", "MODE", "PORT", "STATE"].join("\t") + "\n");
  for (const r of rows) io.stdout([r.name, r.mode, String(r.port), r.state].join("\t") + "\n");
  return 0;
}

async function cmdCheckUrl(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--host", "--port", "--config"], ["--http"]);
  if (p.positional.length !== 1) throw new UsageError("usage: check-url <name> [--host <host>] [--port <n>] [--http]");
  const config = await loadStored(storeFor(io, p));
  const name = requirePerson(config, p.positional[0]);
  const person = config.people.find((x) => x.name === name);
  const secure = !p.bools.has("--http");
  const given = p.value("--port");
  const port = given === undefined ? (secure ? 443 : 80) : Number(given);
  if ((given !== undefined && !/^\d{1,5}$/.test(given)) || port < 1 || port > 65535) throw new UsageError("--port must be a number from 1 to 65535");
  const target = { host: chooseHost(name, person?.hostnames ?? [], p.value("--host")), port, secure };
  const check = await checkUrl(target, io.urlCheck);
  io.stdout(`GET ${urlOf(target)}\n${check.result === "reachable" ? "PASS" : "FAIL"} ${check.result}: ${check.detail}\n`);
  return check.result === "reachable" ? 0 : 1;
}

// ---------------------------------------------------------------- plan / render / revoke / apply / password

async function cmdDoctor(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--config"], []);
  if (p.positional.length > 0) throw new UsageError("usage: doctor [--config <file>]");
  const store = storeFor(io, p);
  // Without a default config (before init) the first paseo on PATH is checked. A --config file must exist.
  const configured = !store.ownDir || (await stat(store.file).then(() => true, (e: NodeJS.ErrnoException) => e.code !== "ENOENT"));
  let binary: string | undefined;
  let people: ResolvedConfig["people"] = [];
  if (configured) {
    const raw = await readRawConfig(store.file);
    if (raw.people?.length) {
      const config = parseConfig(raw);
      binary = config.paseoBinary;
      people = config.people;
    } else {
      const parsed = ConfigSchema.shape.paseoBinary.safeParse(raw.paseoBinary);
      if (!parsed.success) throw new ConfigError(parsed.error.issues.map((i) => `paseoBinary: ${i.message}`));
      binary = parsed.data;
    }
  } else {
    binary = (await io.detector?.())?.paseoBinary;
  }

  const isRoot = (io.isRoot ?? (() => process.getuid?.() === 0))();
  let verdict: Verdict;
  if (binary === undefined) verdict = { status: "not-found" };
  // The binary is often writable by an ordinary account: never execute it with root's rights.
  else if (isRoot) verdict = { status: "unknown", reason: "not run as root; run doctor as your normal user" };
  else if (!io.paseoVersionProbe) verdict = { status: "unknown", reason: "this run cannot start processes" };
  else verdict = judge(await io.paseoVersionProbe(binary), io.paseoRange);

  const where = binary ?? "no paseo on PATH";
  io.stdout(`Supported Paseo range (paseo-plugin.json): ${io.paseoRange ?? "unknown"}\n`);
  io.stdout(`Paseo on this host (${where}): ${describeVerdict(verdict)}\n`);
  if (people.length > 0) {
    const width = Math.max(...people.map((x) => x.name.length));
    io.stdout("People:\n");
    for (const x of people) {
      const text = x.install === "separate" ? "unknown (own install in their account, not checked)" : "uses the host paseo above";
      io.stdout(`  ${x.name.padEnd(width)}  ${text}\n`);
    }
  }
  return verdict.status === "in-range" ? 0 : 1;
}

async function cmdPlan(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--config"], ["--json"]);
  const [a, b] = p.positional;
  let config: ResolvedConfig;
  let name: string | undefined;
  if (isConfigArg(a)) {
    config = parseConfig(await loadFile(a, io));
    name = b;
  } else {
    config = await loadStored(storeFor(io, p));
    name = a;
  }
  let plan = planHost(config);
  if (name) plan = planForPerson(plan, requirePerson(config, name));
  io.stdout(p.bools.has("--json") ? `${JSON.stringify(plan, null, 2)}\n` : summary(plan));
  return 0;
}

async function cmdRender(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--out", "--rotate", "--config"], []);
  const [a] = p.positional;
  const legacy = isConfigArg(a);
  let config: ResolvedConfig;
  let out: string;
  if (legacy) {
    const given = p.value("--out");
    if (!given) throw new UsageError("--out <dir> required");
    out = given;
    config = parseConfig(await loadFile(a, io));
  } else {
    if (a !== undefined) throw new UsageError(`unexpected argument ${a}`);
    config = await loadStored(storeFor(io, p));
    out = await outDirFor(io, p, "render");
  }
  const rotate = p.value("--rotate");
  const r = await renderHost(planHost(config), out, rotate ? { rotate: rotate === "all" ? "all" : [rotate] } : {});
  io.stdout(renderSummary(r));
  return 0;
}

async function cmdRevokePlan(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--out", "--config"], ["--json"]);
  const [a, b] = p.positional;
  let config: ResolvedConfig;
  let name: string | undefined;
  if (isConfigArg(a)) {
    config = parseConfig(await loadFile(a, io));
    name = b;
  } else {
    config = await loadStored(storeFor(io, p));
    name = a;
  }
  if (!name) throw new UsageError("person name required");
  const plan = planRevoke(config, requirePerson(config, name));
  io.stdout(p.bools.has("--json") ? `${JSON.stringify(plan, null, 2)}\n` : summary(plan));
  const out = p.value("--out");
  if (out) {
    const r = await renderPlan(plan, out);
    io.stdout(`Rendered to ${r.outDir} with a rotated password for ${name}. Use a directory separate from the host plan.\n`);
  }
  return 0;
}

function invalidatePlainSharedApprovals(configPath: string, config: ResolvedConfig, io: CliIo, only?: string): Promise<void> {
  if ((io.isRoot ?? (() => process.getuid?.() === 0))()) return Promise.resolve();
  const affected = config.people
    .filter((person) => person.isolation === "same-user" && person.install === undefined && (only === undefined || person.name === only))
    .map((person) => person.name);
  return invalidateServiceApprovalsLocked(configPath, affected);
}

async function cmdApply(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--out", "--config"], APPLY_FLAGS);
  // A trailing name is never ignored: `plan <config> <name>` is scoped, so `apply <config> <name>` must not widen to the
  // whole host plan, and the stored-config form takes exactly one name.
  if (p.positional.length > 1) {
    throw new UsageError(
      isConfigArg(p.positional[0])
        ? `apply <config.json> applies the whole plan and takes no person name (got "${p.positional[1]}"). To apply one person, store the config and run: paseo-users apply ${p.positional[1]}`
        : `apply takes one person name, got ${p.positional.length}: ${p.positional.join(" ")}`,
    );
  }
  if (!hasApplyFlags(p)) {
    io.stderr(REFUSAL);
    return 2;
  }
  const [a] = p.positional;
  if (isConfigArg(a)) {
    // Older form: the whole plan, into an explicit --out.
    const out = p.value("--out");
    if (!out) throw new UsageError("--out <dir> required");
    const path = await realpath(a).catch((error: NodeJS.ErrnoException) => {
      throw new UsageError(`cannot read ${a}: ${error.code ?? "error"}`);
    });
    return withConfigLock(path, async () => {
      const config = parseConfig(await loadFile(path, io));
      const plan = planHost(config);
      return runApply(plan, out, io, undefined, () => invalidatePlainSharedApprovals(path, config, io));
    });
  }
  const store = storeFor(io, p);
  return withConfigLock(store.file, async () => {
    const config = await loadStored(store);
    const name = requirePerson(config, a);
    const plan = planHost(config);
    const out = await outDirFor(io, p, "render");
    const rendered = await readFile(join(out, "plan.json"), "utf8").catch(() => undefined);
    let current = false;
    try {
      current = rendered !== undefined && JSON.stringify(JSON.parse(rendered)) === JSON.stringify(plan);
    } catch {
      current = false;
    }
    if (!current) {
      // Never apply something that was not rendered and reviewed: render now, then stop so you can read it.
      const r = await renderHost(plan, out);
      io.stdout(renderSummary(r));
      io.stderr(`refusing: ${rendered === undefined ? "nothing was rendered yet" : "the rendered plan was out of date"}. It is rendered now. Read ${r.outDir}/apply.sh, then run this command again.\n`);
      return 2;
    }
    return runApply(plan, out, io, personStepFilter(plan, name), () => invalidatePlainSharedApprovals(store.file, config, io, name));
  });
}

async function cmdRevoke(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--out", "--config"], ["--apply", ...APPLY_FLAGS]);
  const wantApply = p.bools.has("--apply");
  if (wantApply && !hasApplyFlags(p)) {
    io.stderr(REFUSAL);
    return 2;
  }
  if (p.positional.length > 1) throw new UsageError("usage: revoke <name> [--apply ...]");
  const store = storeFor(io, p);
  const run = async () => {
    const config = await loadStored(store);
    const name = requirePerson(config, p.positional[0]);
    const plan = planRevoke(config, name);
    const out = await outDirFor(io, p, `revoke-${name}`);
    io.stdout(summary(plan));
    const r = await renderPlan(plan, out);
    io.stdout(`Rendered to ${r.outDir} with a rotated password for ${name}. Read apply.sh there.\n`);
    if (!wantApply) {
      io.stdout(`Nothing was applied. To apply: paseo-users revoke ${name} --apply --yes --i-understand-this-changes-the-host\n`);
      return 0;
    }
    return runApply(plan, out, io, undefined, () => invalidatePlainSharedApprovals(store.file, config, io, name));
  };
  return wantApply ? withConfigLock(store.file, run) : run();
}

type VerifiedTarget = Extract<TargetRead, { state: "ready" }>;
const validInvocation = (id: string): boolean => /^[0-9a-f]{32}$/.test(id) && id !== "0".repeat(32);

async function executeServiceRequest(path: string, action: ServiceAction, name: string, io: CliIo): Promise<number> {
  const query: QuerySystemctl = async (args) => {
    const result = await io.query?.query(["systemctl", ...args]);
    return result?.code === 0 ? result.stdout : "";
  };
  let target: { config: ResolvedConfig; before: VerifiedTarget } | undefined;
  let started = false;
  let verified = false;
  try {
    await consumeServiceRequest(path, name, action, () => Math.floor(Date.now() / 1000),
      async (personName, generation, config) => {
        const person = config.people.find((entry) => entry.name === personName);
        if (!person) return undefined;
        const installed = join(sharedUnitDir(config.userHome), unitName(personName));
        if (await compareInstalledUnit(installed, renderSharedUnit(person, config))) return undefined;
        const before = await readServiceTarget(config, person, action, generation, query);
        if (before.state !== "ready" || (action === "restart" && !validInvocation(before.invocationId))) return undefined;
        target = { config, before };
        return before.fingerprint;
      },
      async (claim) => {
        started = true;
        if (!target) return false;
        const { config, before } = target;
        const person = config.people.find((entry) => entry.name === claim.person);
        if (!person) return false;
        if (claim.action === "restart") {
          const runner = io.runner ?? spawnRunner;
          const result = await runner.run(["systemctl", "--user", "restart", "--", unitName(claim.person)], { cwd: "/" });
          if (result.code !== 0) return false;
        } else {
          const plan = planRevoke(config, claim.person);
          io.stdout(summary(plan));
          const out = await mkdtemp(join(tmpdir(), "paseo-request-"));
          try {
            await renderPlan(plan, out);
            if (await runApply(plan, out, io) !== 0) return false;
          } finally {
            await rm(out, { recursive: true, force: true });
          }
        }
        const after = await readServiceTarget(config, person, claim.action, claim.generation - 1, query);
        if (after.state !== "ready") return false;
        verified = claim.action === "restart"
          ? validInvocation(after.invocationId) && after.invocationId !== before.invocationId && after.fingerprint === before.fingerprint
          : after.activeState === "inactive" && after.unitFileState === "disabled" && after.fileIdentity !== "absent" && after.fileIdentity !== before.fileIdentity;
        return verified;
      });
  } catch (error) {
    if (!started) throw error;
    verified = false;
  }
  if (!verified) {
    io.stderr(`Could not verify ${action} for ${name}. The request may remain in progress. Check the service and credential state before clearing it.\n`);
    return 1;
  }
  io.stdout(`Verified ${action} for ${name}.\n`);
  return 0;
}

async function cmdServiceRequest(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, [], APPLY_FLAGS);
  const [action, name, extra] = p.positional;
  if (process.platform !== "linux" || (io.isRoot ?? (() => (process.getuid?.() ?? 0) === 0))()) {
    throw new UsageError("service requests require a non-root Linux terminal on the host");
  }
  const path = defaultConfigPath(io.env ?? {});
  if (action === "list" && name === undefined && !p.bools.size) {
    if ((await readSafeConfigFile(path)).state !== "ready") throw new UsageError("the configuration is unavailable");
    const read = await readRequestState(path);
    if (read.state === "damaged") throw new RequestStateError(read.state);
    const restored = read.state === "restored";
    if (restored) io.stdout("The request state is a restored copy, or was written by an earlier version. Its queued requests no longer count, and a request started later may be missing here. Check the services you had requests for.\n");
    const pending = read.state === "missing" ? [] : Object.entries(read.value.pending).filter(([, entry]) => !restored || entry.status === "in-progress");
    for (const [person, entry] of pending) {
      io.stdout(entry.status === "queued"
        ? `queued  ${entry.action}  ${person}  expires at ${entry.expires} (Unix seconds)\n`
        : `in-progress  ${entry.action}  ${person}  outcome unknown unless a terminal is still running it: check the service and credential state, then clear it\n`);
    }
    if (!pending.length && !restored) io.stdout("No service requests.\n");
    return 0;
  }
  if (!name || extra !== undefined || !PERSON_NAME.test(name)) throw new UsageError("usage: service-request list | restart|revoke|discard|clear <name>");
  if ((await readSafeConfigFile(path)).state !== "ready") throw new UsageError("the configuration is unavailable");
  if (action === "discard" && !p.bools.size) {
    await discardServiceRequest(path, name);
  } else if (action === "clear" && p.bools.has("--yes") && p.bools.size === 1) {
    await clearServiceRequest(path, name);
  } else if (action !== undefined && isServiceAction(action)) {
    if (!hasApplyFlags(p)) throw new UsageError(REFUSAL.trim());
    if (!io.query) throw new UsageError("service checks are unavailable");
    return executeServiceRequest(path, action, name, io);
  } else {
    throw new UsageError("usage: service-request list | restart|revoke|discard|clear <name>");
  }
  io.stdout(`${action === "discard" ? "Discarded" : "Cleared"} the request for ${name}.\n`);
  return 0;
}

async function cmdMigrate(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--out", "--config"], ["--apply", ...APPLY_FLAGS]);
  const wantApply = p.bools.has("--apply");
  if (wantApply && !hasApplyFlags(p)) {
    io.stderr(REFUSAL);
    return 2;
  }
  if (p.positional.length > 1) throw new UsageError("usage: migrate <name> [--out <dir>] [--apply --yes --i-understand-this-changes-the-host]");
  const config = await loadStored(storeFor(io, p));
  const name = requirePerson(config, p.positional[0]);
  // Refuses (exit 2) unless the stored config already describes this person as separate. Nothing is rendered before that.
  const plan = planMigrate(config, name);
  const person = config.people.find((x) => x.name === name);
  if (person) {
    const old = sharedLayout(person, config);
    await refuseOutInside(p.value("--out") ?? join(stateDir(io.env ?? {}), `migrate-${name}`), [old.home, old.envFile]);
  }
  const out = await outDirFor(io, p, `migrate-${name}`);
  io.stdout(summary(plan));
  if (wantApply) {
    // Same gate as `apply <name>`: what runs is what was rendered and could be read. Without it the plan would be rendered
    // and applied in one call, and applyPlan would compare the plan with a plan.json written a moment earlier.
    const reviewed = await readFile(join(out, "plan.json"), "utf8").catch(() => undefined);
    let current = false;
    try {
      current = reviewed !== undefined && JSON.stringify(JSON.parse(reviewed)) === JSON.stringify(plan);
    } catch {
      current = false;
    }
    if (!current) {
      const fresh = await renderPlan(plan, out);
      io.stdout(`Rendered to ${fresh.outDir}.\n`);
      io.stderr(
        `refusing: ${reviewed === undefined ? "nothing was rendered yet" : "the rendered plan was out of date"}. It is rendered now. ` +
          `Read ${fresh.outDir}/apply.sh, then run this command again (as your normal user, then as root).\n`,
      );
      return 2;
    }
    return runApply(plan, out, io);
  }
  // renderPlan, not renderHost: the plan has no secret to stage (the existing password is carried by a copy step), so no
  // password is generated and no secrets/ directory is written.
  const r = await renderPlan(plan, out);
  io.stdout(`Rendered to ${r.outDir}. No password was generated; the existing one is copied across. Read apply.sh there.\n`);
  io.stdout(`Nothing was applied: the host was not changed. To apply: paseo-users migrate ${name} --apply --yes --i-understand-this-changes-the-host\n`);
  io.stdout("Run it twice: once as your normal user (stops the shared daemon), then as root (the first root step refuses while the old daemon may still run). It applies only the plan rendered here; if the config changed since, it renders again and stops.\n");
  return 0;
}

async function cmdPassword(args: string[], io: CliIo): Promise<number> {
  const p = parseFlags(args, ["--out", "--config"], ["--stdin", "--apply", "--status", "--keep", "--rollback", ...APPLY_FLAGS]);
  if (p.positional.length > 1) throw new UsageError("usage: password <name> [--stdin]  (the passphrase is read from stdin, never from the command line)");
  const wantApply = p.bools.has("--apply");
  if (["--status", "--keep", "--rollback"].some((f) => p.bools.has(f))) return cmdPasswordRotation(p, io);
  if (wantApply && (!hasApplyFlags(p) || p.bools.has("--stdin"))) {
    throw new UsageError("stage and review the password first, then use --apply with both confirmation flags and without --stdin");
  }
  const store = storeFor(io, p);
  if (wantApply) return installStagedPassword(store, p.positional[0], p.value("--out"), io);

  const config = await loadStored(store);
  const name = requirePerson(config, p.positional[0]);
  const account = config.people.find((x) => x.name === name && x.isolation === "unix-account");
  const plan = planHost(config);
  const out = await outDirFor(io, p, "render");
  const secretStep = plan.steps.find((step) => step.id === `${name}.secret-env`);
  if (!secretStep) throw new UsageError("no password file is configured for this person");
  let opts: RenderOptions;
  if (p.bools.has("--stdin")) {
    const line = await (io.readLine ?? (async () => undefined))();
    if (line === undefined) throw new UsageError("no passphrase on stdin: pipe one line in");
    const passphrase = line.replace(/\r$/, "");
    const problem = passphraseProblem(passphrase, name);
    if (problem) throw new UsageError(problem);
    opts = { passwords: { [name]: passphrase } };
  } else {
    opts = { rotate: [name] };
  }
  const r = await renderHost(plan, out, opts);
  const person = plan.people.find((x) => x.name === name);
  io.stdout(`${p.bools.has("--stdin") ? "Set the chosen passphrase" : "Generated a new random password"} for ${name} in ${r.outDir}/secrets/ (the host was NOT changed; the passphrase is not shown).\n`);
  if (account) {
    io.stdout(`If ${name} was never applied, stop here: their first apply${p.value("--out") === undefined ? "" : " (with this --out)"} installs this password. Otherwise rotate it:\n`);
  }
  io.stdout(`The running daemon keeps the old password until you do ${account ? "steps 1 and 2" : "these two steps"}:\n`);
  const applyArgs = ["paseo-users", "password", name, "--apply", "--yes", "--i-understand-this-changes-the-host",
    "--config", store.file, "--out", r.outDir].map(shellQuote).join(" ");
  io.stdout(`  1. ${secretStep.privileged ? "as root" : "as your normal user"}: ${applyArgs}\n`);
  if (person?.isolation === "same-user") {
    io.stdout(`     (or: paseo-users apply ${name} --yes --i-understand-this-changes-the-host, which also re-runs ${name}'s other steps)\n`);
  }
  io.stdout(
    person?.isolation === "same-user-sandbox"
      ? `  2. restart the daemon so it reads the new password: sudo systemctl restart paseo-${name}.service\n`
      : person?.isolation === "same-user"
      ? `  2. restart the daemon so it reads the new password: systemctl --user restart paseo-${name}.service\n`
      : `  2. restart the daemon so it reads the new password: ${account ? restartCommand(account, config) : ""}\n`,
  );
  if (account) {
    io.stdout(`  3. ${rotationChoices(name, store)}`);
    const steps = planPasswordRotation(config, name, "rotate").steps.filter((step) => step.kind !== "manual");
    io.stdout(`Step 1 runs only these, as ${account.unixAccount}. The first two are not in apply.sh:\n${steps.map((step) => `     ${step.description}\n`).join("")}`);
  }
  io.stdout(`Read ${r.outDir}/apply.sh first; it was rendered again.\n`);
  return 0;
}

const rotationCommand = (name: string, store: Store, flag: string, apply = true): string =>
  ["paseo-users", "password", name, flag, ...(apply ? ["--apply", ...APPLY_FLAGS] : []), "--config", store.file].map(shellQuote).join(" ");

const rotationChoices = (name: string, store: Store): string =>
  "Check that the new password works. Then, as root, keep it or roll back:\n" +
  `     ${rotationCommand(name, store, "--keep")}\n` +
  `     ${rotationCommand(name, store, "--rollback")}\n`;

const rotationFailureHelp = (name: string, store: Store): string =>
  `The daemon was not restarted. To see what this left behind, as root: ${rotationCommand(name, store, "--status", false)}\n`;

/** `password <name> --status|--keep|--rollback`: the rest of a rotation for a person with their own Linux account (docs/20). */
async function cmdPasswordRotation(p: Parsed, io: CliIo): Promise<number> {
  const chosen = (["--status", "--keep", "--rollback"] as const).filter((f) => p.bools.has(f));
  const wantApply = p.bools.has("--apply");
  const consent = APPLY_FLAGS.some((f) => p.bools.has(f));
  const [flag] = chosen;
  if (!flag || chosen.length > 1 || p.bools.has("--stdin") || p.value("--out") !== undefined || (flag === "--status" && (wantApply || consent))) {
    throw new UsageError("usage: password <name> --status | --keep|--rollback [--apply --yes --i-understand-this-changes-the-host]");
  }
  if (wantApply && !hasApplyFlags(p)) {
    io.stderr(REFUSAL);
    return 2;
  }
  const store = storeFor(io, p);
  const load = async () => {
    const config = await loadStored(store);
    const name = requirePerson(config, p.positional[0]);
    const person = config.people.find((x) => x.name === name);
    if (person?.isolation !== "unix-account") {
      throw new UsageError(`${flag} is only for people with their own Linux account. For a shared person, use the People screen (docs/17)`);
    }
    return { config, name, person };
  };
  const requireRoot = () => {
    if (!(io.isRoot ?? (() => process.getuid?.() === 0))()) throw new UsageError("this needs root: the files belong to the person's account");
  };
  const runner = io.runner ?? spawnRunner;

  if (flag === "--status") {
    const { config, name, person } = await load();
    requireRoot();
    const state = await readRotationState(config, person, runner);
    io.stdout({
      idle: `${name}: no rotation is waiting.\n`,
      waiting: `${name}: a rotation is waiting. The old password is kept as a backup. ${rotationChoices(name, store)}`,
      interrupted: `${name}: a rotation was interrupted. The new password was not installed and the old one is still in place. Clear it, as root:\n     ${rotationCommand(name, store, "--rollback")}\n`,
      unusable: `${name}: the password file or its backup is missing, holds no usable password, or is not a private file this tool made. Look at it by hand (docs/20-separate-password-rotation.md).\n`,
    }[state]);
    return state === "unusable" ? 1 : 0;
  }

  const requested = flag === "--keep" ? "keep" : "rollback";
  if (!wantApply) {
    const { config, name } = await load();
    io.stdout(summary(planPasswordRotation(config, name, requested)));
    if (requested === "rollback") io.stdout("If the rotation was interrupted before the new password was installed, this only deletes the backup.\n");
    io.stdout(`Nothing was changed. To run it, as root: ${rotationCommand(name, store, flag)}\n`);
    return 0;
  }
  return withConfigLock(store.file, async () => {
    const { config, name, person } = await load();
    requireRoot();
    const action = nextRotationAction(requested, await readRotationState(config, person, runner), name);
    const plan = planPasswordRotation(config, name, action);
    io.stdout(summary(plan));
    // No secret is staged for these. A directory of root's own, so root leaves nothing in the operator's state directory.
    const out = await mkdtemp(join(tmpdir(), "paseo-users-rotation-"));
    try {
      await renderPlan(plan, out);
      const result = await runApply(plan, out, io, undefined, undefined, { failureHelp: rotationFailureHelp(name, store) });
      if (result !== 0) return result;
    } finally {
      await rm(out, { recursive: true, force: true });
    }
    io.stdout(
      action === "keep"
        ? `The backup is deleted. ${name}'s new password stays.\n`
        : action === "discard"
          ? `The interrupted rotation is cleared. The old password was never replaced, so no restart is needed.\n`
          : `The old password is back in place. The render directory still holds the last password you staged, which is no longer in use. If you restarted the daemon since the rotation, restart it again: ${restartCommand(person, config)}\n`,
    );
    return 0;
  });
}

/**
 * Install the staged password for a person with their own Linux account, keeping the old file as a backup. The password comes
 * from the host render in `out`, the same copy the first `apply` installs. The caller holds the lock.
 */
async function rotateAccountPassword(config: ResolvedConfig, person: Person, store: Store, rendered: Plan, out: string, io: CliIo): Promise<number> {
  const { name } = person;
  const result = await runApply(planPasswordRotation(config, name, "rotate"), out, io, undefined, async () => {
    nextRotationAction("rotate", await readRotationState(config, person, io.runner ?? spawnRunner), name);
  }, { failureHelp: rotationFailureHelp(name, store), rendered });
  if (result === 0) {
    io.stdout(`Password installed. The old one is kept as a backup. Restart the daemon separately to load the new one:\n     ${restartCommand(person, config)}\n${rotationChoices(name, store)}`);
  }
  return result;
}

function installStagedPassword(store: Store, requestedName: string | undefined, output: string | undefined, io: CliIo): Promise<number> {
  return withConfigLock(store.file, async () => {
    const config = await loadStored(store);
    const name = requirePerson(config, requestedName);
    const plan = planHost(config);
    const out = output ?? join(stateDir(io.env ?? {}), "render");
    const secretStepId = `${name}.secret-env`;
    const secretStep = plan.steps.find((step) => step.id === secretStepId);
    if (!secretStep) throw new UsageError("no password file is configured for this person");

    const isRoot = (io.isRoot ?? (() => process.getuid?.() === 0))();
    if ((secretStep.privileged === true) !== isRoot) {
      throw new UsageError(secretStep.privileged ? "the account password install needs root" : "run the password install as your normal user");
    }
    const person = config.people.find((x) => x.name === name);
    if (person?.isolation === "unix-account") return rotateAccountPassword(config, person, store, plan, out, io);
    const result = await runApply(plan, out, io, (id) => id === secretStepId,
      () => invalidatePlainSharedApprovals(store.file, config, io, name));
    if (result === 0) io.stdout("Password installed. Restart the daemon separately to load it.\n");
    return result;
  });
}

export async function main(argv: string[], base: CliIo): Promise<number> {
  const [cmd, ...rest] = argv;
  const io: CliIo = { ...base };
  try {
    switch (cmd) {
      case "init":
        return await cmdInit(rest, io);
      case "add":
        return await cmdAdd(rest, io);
      case "remove":
        return await cmdRemove(rest, io);
      case "hostnames":
        return await cmdHostnames(rest, io);
      case "workspace":
        return await cmdWorkspace(rest, io);
      case ACK_COMMAND:
        return await cmdAcknowledgeSharedHistory(rest, io);
      case "check-url":
        return await cmdCheckUrl(rest, io);
      case "keygen":
        return await cmdKeygen(rest, io);
      case "operator-key":
        return await cmdOperatorKey(rest, io);
      case "sign":
        return await cmdSign(rest, io);
      case "list":
        return await cmdList(rest, io);
      case "doctor":
        return await cmdDoctor(rest, io);
      case "plan":
        return await cmdPlan(rest, io);
      case "render":
        return await cmdRender(rest, io);
      case "revoke-plan":
        return await cmdRevokePlan(rest, io);
      case "apply":
        return await cmdApply(rest, io);
      case "revoke":
        return await cmdRevoke(rest, io);
      case "service-request":
        return await cmdServiceRequest(rest, io);
      case "migrate":
        return await cmdMigrate(rest, io);
      case "password":
        return await cmdPassword(rest, io);
      case "--version":
        io.stdout(`${io.version ?? "unknown"}\n`);
        return 0;
      case "help":
      case "--help":
        io.stdout(USAGE);
        return 0;
      default:
        io.stderr(USAGE);
        return cmd === undefined ? 0 : 2;
    }
  } catch (e) {
    if (e instanceof Error) {
      io.stderr(`${e.message}\n`);
      if (e instanceof ConfigError && cmd !== ACK_COMMAND) io.stderr(await repairHint(io.source));
      // Refusals, validation and usage problems are 2. A file-system or process failure is a runtime failure.
      const runtime = !(e instanceof UsageError || e instanceof ConfigError || e instanceof ApplyRefused || e instanceof ConfirmRefused) && typeof (e as NodeJS.ErrnoException).code === "string";
      return runtime ? 1 : 2;
    }
    throw e;
  }
}
