import { posix } from "node:path";
import type { Person, ResolvedConfig } from "../config.js";
import type { IsolationStrategy, Step } from "./index.js";
import { getProvider } from "../providers.js";
import { healthUrl, renderUnit, unitName } from "./shared.js";

const { join } = posix;

const acct = (p: Person): string => p.unixAccount ?? "";
const accountHome = (p: Person, ctx: ResolvedConfig) => join(ctx.unixAccountHomeBase, acct(p));
const home = (p: Person, ctx: ResolvedConfig) => join(accountHome(p, ctx), ".paseo-daemon");
const envFile = (p: Person, ctx: ResolvedConfig) => join(accountHome(p, ctx), ".paseo-daemon.env");
/** The old password while a rotation waits to be kept or rolled back (docs/20). */
const passwordBackup = (p: Person, ctx: ResolvedConfig) => `${envFile(p, ctx)}.bak`;
const optionalEnvFile = (p: Person, ctx: ResolvedConfig) => join(accountHome(p, ctx), ".paseo-provider.env");
const unitDir = (p: Person, ctx: ResolvedConfig) => join(accountHome(p, ctx), ".config", "systemd", "user");
const unitPath = (p: Person, ctx: ResolvedConfig) => join(unitDir(p, ctx), unitName(p.name));
/** The account's own npm prefix and the binaries in it (separate installs only). */
const npmPrefix = (p: Person, ctx: ResolvedConfig) => join(accountHome(p, ctx), ".local", "npm");
const npmBin = (p: Person, ctx: ResolvedConfig) => join(npmPrefix(p, ctx), "bin");
/** Fixed system PATH for account-level commands and the unit. Never derived from the operator's environment. */
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin";
/**
 * Run a command as the account, with its own HOME and a fixed PATH and nothing else: `env -i` drops every inherited
 * variable (npm tokens, API keys, NPM_CONFIG_*, NODE_OPTIONS, LD_PRELOAD) that the root apply process might carry.
 * Shaped for a privileged step: apply runs it as root, runuser drops to the account. UNVERIFIED on a real host.
 */
const asAccount = (p: Person, ctx: ResolvedConfig, ...argv: string[]) => [
  "runuser", "-u", acct(p), "--", "env", "-i", `HOME=${accountHome(p, ctx)}`, `PATH=${SYSTEM_PATH}`, ...argv,
];
const isSeparate = (p: Person) => p.install === "separate";

/** The account's own layout, for the migration planner (it moves an existing PASEO_HOME and env file to these paths) and password rotation. */
export const accountLayout = (p: Person, ctx: ResolvedConfig) => ({
  account: acct(p),
  accountHome: accountHome(p, ctx),
  home: home(p, ctx),
  envFile: envFile(p, ctx),
  passwordBackup: passwordBackup(p, ctx),
});
/** Whether `child` is `parent` or below it, by whole path segments. */
const inside = (parent: string, child: string) => {
  const rel = posix.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !posix.isAbsolute(rel));
};
/**
 * Whether a path is, or is under, an operator value that a separate person's plan must not carry: userHome (which also
 * covers every %h entry of environmentPath, as ".." is not allowed), the host paseoBinary or an absolute environmentPath entry.
 */
const isOperatorPath = (path: string, ctx: ResolvedConfig) =>
  [ctx.userHome, ctx.paseoBinary, ...(ctx.environmentPath ?? "").split(":").filter((e) => e.startsWith("/"))].some((o) => inside(o, path));
/**
 * Whether naming `path` in a separate person's plan would disclose an operator value: the path is, or is under, one,
 * or is a directory that contains one (a legacy account whose home holds the host paseoBinary).
 */
const revealsOperatorPath = (path: string, ctx: ResolvedConfig) =>
  isOperatorPath(path, ctx) ||
  [ctx.userHome, ctx.paseoBinary, ...(ctx.environmentPath ?? "").split(":").filter((e) => e.startsWith("/"))].some((o) => inside(path, o));
/** The paseo binary the unit runs: the account's own for a separate install, the host's otherwise. */
const daemonBinary = (p: Person, ctx: ResolvedConfig) => (isSeparate(p) ? join(npmBin(p, ctx), "paseo") : ctx.paseoBinary);
/** Run systemctl against another account's user manager. Works only as root. UNVERIFIED on a real host. */
const userCtl = (p: Person, ...args: string[]) => ["systemctl", `--machine=${acct(p)}@.host`, "--user", ...args];

/**
 * Each person gets their own Linux user (own uid, home, PASEO_HOME). The OS enforces separation.
 * Provider logins are NOT shared: each account needs its own login, or an API key in that daemon's env.
 * Every step here changes the host and needs root.
 */
export const unixAccount: IsolationStrategy = {
  id: "unix-account",

  validate(person, ctx) {
    const errors: string[] = [];
    if (!person.unixAccount) errors.push(`${person.name}: isolation "unix-account" requires unixAccount`);
    if (isSeparate(person) && ctx.paseoVersion === undefined) {
      errors.push(`${person.name}: install "separate" requires paseoVersion`);
    }
    return errors;
  },

  paseoHome: home,

  plan(person, ctx) {
    const n = person.name;
    const a = acct(person);
    const root = (s: Omit<Step, "privileged">): Step => ({ ...s, privileged: true });
    return [
      root({
        id: `${n}.useradd`,
        description: `Create Linux account ${a} (own uid and home, bash shell)`,
        kind: "command",
        createsAccountHome: accountHome(person, ctx),
        command: ["useradd", "--create-home", "--home-dir", accountHome(person, ctx), "--shell", "/bin/bash", "--user-group", a],
      }),
      root({
        id: `${n}.lock-password`,
        description: `Lock ${a}'s login password (the account only runs the daemon; no password login)`,
        kind: "command",
        command: ["passwd", "-l", a],
      }),
      root({
        id: `${n}.account-home`,
        description: `Set mode 0700 on ${a}'s account home as that account`,
        kind: "command",
        command: asAccount(person, ctx, "chmod", "0700", "--", accountHome(person, ctx)),
      }),
      ...accountDirSteps(person, ctx, root),
      ...(isSeparate(person) ? guardSteps(person, ctx, root) : []),
      root({
        id: `${n}.secret-env`,
        description: `Install ${n}'s daemon password as an EnvironmentFile (0600, owned by ${a}, plaintext at rest)`,
        kind: "file",
        file: { path: envFile(person, ctx), mode: "0600", owner: a, ownerHome: accountHome(person, ctx), secretRef: n },
      }),
      root({
        id: `${n}.unit`,
        description: `Install the systemd user unit for ${n} under ${a}'s home (owned by ${a})`,
        kind: "file",
        file: {
          path: unitPath(person, ctx),
          mode: "0644",
          owner: a,
          ownerHome: accountHome(person, ctx),
          content: renderUnit({
            name: n,
            paseoHome: home(person, ctx),
            listen: `${ctx.listenAddress}:${person.port}`,
            paseoBinary: daemonBinary(person, ctx),
            // A separate install gets a PATH of its own directories; others keep the unit without a PATH, as before.
            ...(isSeparate(person) ? { environmentPath: `${npmBin(person, ctx)}:${SYSTEM_PATH}` } : {}),
            envFile: envFile(person, ctx),
            optionalEnvFile: optionalEnvFile(person, ctx),
            ...(ctx.webUi ? { webUi: true } : {}),
            ...(person.hostnames.length > 0 ? { hostnames: person.hostnames } : {}),
          }),
        },
      }),
      // The account installs its configuration before npm and its lifecycle scripts run.
      ...(isSeparate(person) ? installSteps(person, ctx, root) : []),
      root({
        id: `${n}.linger`,
        description: `Start ${a}'s user manager now and at boot`,
        kind: "command",
        command: ["loginctl", "enable-linger", a],
      }),
      root({
        id: `${n}.daemon-reload`,
        description: `Reload ${a}'s user manager`,
        kind: "command",
        command: userCtl(person, "daemon-reload"),
      }),
      root({
        id: `${n}.enable`,
        description: `Enable and start ${unitName(n)} for ${a}`,
        kind: "command",
        command: userCtl(person, "enable", "--now", unitName(n)),
      }),
      {
        id: `${n}.llm-login`,
        description: isSeparate(person)
          ? `MANUAL: LLM logins are NOT shared and the plan never logs in for you. Log in as ${a} (for example: sudo -iu ${a}, with ` +
            `${npmBin(person, ctx)} on PATH), once per provider, see the ${n}.login-* steps. ` +
            `Or put an API key in ${optionalEnvFile(person, ctx)} (0600, owned by ${a}; the unit reads it if present). ` +
            `Whether these login flows work for a per-account npm install is UNVERIFIED.`
          :
          `MANUAL: LLM logins are NOT shared. Log each provider CLI in as ${a} (for example: sudo -iu ${a}), or put an API key ` +
          `in ${optionalEnvFile(person, ctx)} (0600, owned by ${a}; the unit reads it if present). Which variables each provider reads is UNVERIFIED.`,
        kind: "manual",
      },
      ...(isSeparate(person) ? loginSteps(person, ctx) : []),
    ];
  },

  revoke(person, ctx) {
    const n = person.name;
    const a = acct(person);
    return [
      {
        id: `${n}.disable`,
        description: `Stop and disable ${unitName(n)} for ${a}`,
        kind: "command",
        command: userCtl(person, "disable", "--now", unitName(n)),
        privileged: true,
      },
      {
        id: `${n}.secret-env`,
        description: `Install a ROTATED password for ${n} (0600, owned by ${a})`,
        kind: "file",
        file: { path: envFile(person, ctx), mode: "0600", owner: a, ownerHome: accountHome(person, ctx), secretRef: n },
        privileged: true,
      },
      {
        // A locked password alone still lets an SSH key, cron or at in. An expired account does not.
        id: `${n}.lock-account`,
        description: `Lock and expire account ${a} (an expired account refuses SSH key logins, cron and at)`,
        kind: "command",
        command: ["usermod", "--lock", "--expiredate", "1970-01-02", a],
        privileged: true,
      },
      {
        id: `${n}.terminate`,
        description: `End every remaining process of ${a} (agents the daemon started)`,
        kind: "command",
        command: ["loginctl", "terminate-user", a],
        privileged: true,
      },
      {
        id: `${n}.disable-linger`,
        description: `Stop ${a}'s user manager from starting at boot`,
        kind: "command",
        command: ["loginctl", "disable-linger", a],
        privileged: true,
      },
      {
        // The files, not `crontab -r`: that fails when there is no crontab, and is absent on a host without cron.
        id: `${n}.remove-crontab`,
        description: `Delete ${a}'s crontab, if the host has one for it`,
        kind: "command",
        command: ["rm", "-f", "--", `/var/spool/cron/crontabs/${a}`, `/var/spool/cron/${a}`],
        privileged: true,
      },
      {
        // By owner, as at job files are not named after the account. /var/spool exists also where at and cron do not.
        id: `${n}.remove-at-jobs`,
        description: `Delete the at jobs, and any other cron spool file, that ${a} owns`,
        kind: "command",
        command: [
          "find", "/var/spool", "-maxdepth", "3", "-type", "f", "-user", a,
          "(", ...["cron", "at", "atd", "atjobs"].flatMap((dir, i) => [...(i ? ["-o"] : []), "-path", `/var/spool/${dir}/*`]), ")",
          "-delete",
        ],
        privileged: true,
      },
      {
        // Last, so nothing the account puts at this path can stop the account from being locked and ended.
        id: `${n}.remove-password-backup`,
        description: `Delete the old password kept by an unconfirmed rotation, if any, so a rollback cannot undo this revoke`,
        kind: "command",
        command: asAccount(person, ctx, "rm", "-f", "--", passwordBackup(person, ctx)),
        privileged: true,
      },
      {
        id: `${n}.revoke-note`,
        description:
          `MANUAL: ${accountHome(person, ctx)} is kept, and so is what ${a} left in it and elsewhere: SSH keys ` +
          `(${join(accountHome(person, ctx), ".ssh", "authorized_keys")}), other systemd user units (${unitDir(person, ctx)}), ` +
          `provider logins, and any /etc/cron.d entry or sudo rule that names ${a}. Check them. Remove the account and home ` +
          `when you are sure nothing is needed. To let the person back in instead (apply cannot reuse an account): ` +
          `usermod --expiredate "" ${a}; loginctl enable-linger ${a}; systemctl --machine=${a}@.host --user enable --now ${unitName(n)}. ` +
          `Then give them the password from this revoke's render directory. Deleted cron and at jobs do not come back.`,
        kind: "manual",
      },
    ];
  },

  verify(person, others, ctx) {
    const a = acct(person);
    const steps: Step[] = [
      {
        id: `${person.name}.verify-health`,
        description: `Daemon for ${person.name} answers on its own port (health endpoint)`,
        kind: "command",
        command: ["curl", "-fsS", "--max-time", "5", healthUrl(person, ctx)],
      },
    ];
    for (const other of others) {
      if (other.isolation === "unix-account") {
        // The command below runs with the neighbour's HOME. Where that would disclose an operator path, leave the check out.
        if (isSeparate(person) && revealsOperatorPath(accountHome(other, ctx), ctx)) continue;
        steps.push({
          id: `${person.name}.${other.name}.verify-unreadable`,
          description: `${other.unixAccount} cannot read ${person.name}'s PASEO_HOME`,
          kind: "command",
          // A separate install uses the scrubbed wrapper; people without one keep the plain sudo form.
          command:
            isSeparate(person) || isSeparate(other)
              ? asAccount(other, ctx, "test", "!", "-r", home(person, ctx))
              : ["sudo", "-u", acct(other), "test", "!", "-r", home(person, ctx)],
          privileged: true,
        });
      } else if (other.isolation === "same-user") {
        // A separate person's plan must not name an operator path. A same-user PASEO_HOME under userHome (the default)
        // is covered by the MANUAL verify-operator-home step below. One that is, or sits under, the host paseoBinary or an
        // absolute environmentPath entry would put that operator value into the plan, so the check is left out there.
        const neighbour = join(ctx.homeBase, other.name);
        if (isSeparate(person) && isOperatorPath(neighbour, ctx)) continue;
        steps.push({
          id: `${person.name}.${other.name}.verify-unreadable-from-account`,
          description: `${a} cannot read ${other.name}'s PASEO_HOME (same-user daemon)`,
          kind: "command",
          command: isSeparate(person)
            ? asAccount(person, ctx, "test", "!", "-r", neighbour)
            : ["sudo", "-u", a, "test", "!", "-r", neighbour],
          privileged: true,
        });
      }
    }
    if (isSeparate(person)) {
      steps.push({
        id: `${person.name}.verify-install`,
        description: `${a}'s own paseo starts (prints its version; it is the pinned ${ctx.paseoVersion ?? "?"}) (UNVERIFIED on a real host)`,
        kind: "command",
        command: asAccount(person, ctx, daemonBinary(person, ctx), "--version"),
        privileged: true,
      });
      // MANUAL and without the path: a separate person's plan never contains userHome, not even in a hand-run check.
      steps.push({
        id: `${person.name}.verify-operator-home`,
        description:
          `MANUAL: confirm ${a} cannot read the operator's home directory (the userHome in the config): as ${a} (for example: ` +
          `sudo -iu ${a}), try to list it and expect "Permission denied". UNVERIFIED on a real host.`,
        kind: "manual",
      });
    }
    steps.push({
      id: `${person.name}.verify-app`,
      description:
        `MANUAL: confirm ${person.name} added their daemon as a separate host in the app and that providers work ` +
        `after the separate login (UNVERIFIED).`,
      kind: "manual",
    });
    return steps;
  },
};

type RootStep = (s: Omit<Step, "privileged">) => Step;

/**
 * Create a directory as the account, never as root. Root's `install -d -o` follows a symlink in any parent component
 * and chowns the target, so inside a home the account controls only the account may create directories.
 * Parents come first and the mode applies to the last component only, so each level is its own step.
 */
const accountDir = (person: Person, ctx: ResolvedConfig, root: RootStep, id: string, description: string, path: string): Step =>
  root({
    id: `${person.name}.${id}`,
    description: `${description} (0700, created as ${acct(person)}) (UNVERIFIED on a real host)`,
    kind: "command",
    command: asAccount(person, ctx, "mkdir", "-p", "-m", "0700", path),
  });

/** Directories inside the home, created as the account. Only useradd creates the account home. */
function accountDirSteps(person: Person, ctx: ResolvedConfig, root: RootStep): Step[] {
  const a = acct(person);
  const h = accountHome(person, ctx);
  return [
    accountDir(person, ctx, root, "paseo-home", `PASEO_HOME for ${person.name}`, home(person, ctx)),
    accountDir(person, ctx, root, "config-dir", `${a}'s .config`, join(h, ".config")),
    accountDir(person, ctx, root, "systemd-dir", `${a}'s .config/systemd`, join(h, ".config", "systemd")),
    accountDir(person, ctx, root, "unit-dir", `${a}'s systemd user unit directory`, unitDir(person, ctx)),
  ];
}

/**
 * Detect unexpected symlinks in an existing layout before installing files. These checks help detect
 * drift. Account-owned installs run without privilege regardless of the result.
 */
function guardSteps(person: Person, ctx: ResolvedConfig, root: RootStep): Step[] {
  const n = person.name;
  const h = accountHome(person, ctx);
  const paths: [string, string][] = [
    ["config", join(h, ".config")],
    ["systemd", join(h, ".config", "systemd")],
    ["unit-dir", unitDir(person, ctx)],
    ["secret-env", envFile(person, ctx)],
    ["unit", unitPath(person, ctx)],
  ];
  return paths.map(([id, path]) =>
    root({
      id: `${n}.guard-${id}`,
      description: `Refuse to continue if ${path} is a symbolic link (the account writes here next)`,
      kind: "command",
      command: asAccount(person, ctx, "test", "!", "-L", path),
    }),
  );
}

/**
 * Steps that give a separate person their own paseo and provider CLIs: one npm prefix inside the account home.
 * Paseo uses `paseoVersion`. Provider CLIs use the exact versions in the catalog.
 */
function installSteps(person: Person, ctx: ResolvedConfig, root: RootStep): Step[] {
  const n = person.name;
  const a = acct(person);
  const version = ctx.paseoVersion;
  // Fail closed: no silent default version, and getProvider throws on an unknown provider id.
  if (version === undefined) throw new Error(`${n}: install "separate" requires paseoVersion`);
  const providers = person.providers.map((id) => getProvider(id));
  if (providers.length === 0) throw new Error(`${n}: install "separate" requires at least one provider`);
  const prefix = npmPrefix(person, ctx);
  const npmInstall = (pkg: string) => asAccount(person, ctx, "npm", "install", "--global", "--prefix", prefix, pkg);
  return [
    accountDir(person, ctx, root, "local-dir", `${a}'s .local`, join(accountHome(person, ctx), ".local")),
    accountDir(person, ctx, root, "npm-prefix", `${a}'s own npm prefix; binaries go to ${npmBin(person, ctx)}`, prefix),
    root({
      id: `${n}.install-paseo`,
      description: `Install @getpaseo/cli@${version} into ${a}'s npm prefix, as ${a} (UNVERIFIED on a real host)`,
      kind: "command",
      command: npmInstall(`@getpaseo/cli@${version}`),
    }),
    ...providers.map((pr) => {
      const spec = `${pr.npmPackage}@${pr.version}`;
      return root({
        id: `${n}.install-${pr.id}`,
        description: `Verify and install ${spec} into ${a}'s npm prefix, as ${a} (UNVERIFIED on a real host)`,
        kind: "provider-package",
        providerPackage: { spec, tarball: pr.tarball, integrity: pr.integrity, account: a, accountHome: accountHome(person, ctx), prefix },
      });
    }),
  ];
}

/**
 * One manual login step per listed provider. Never runs a login, never copies or references a credential: the person
 * logs in themselves as their own account. Whether each login flow works for a per-account npm install is UNVERIFIED.
 */
function loginSteps(person: Person, ctx: ResolvedConfig): Step[] {
  const a = acct(person);
  return person.providers.map((id) => {
    const pr = getProvider(id);
    return {
      id: `${person.name}.login-${pr.id}`,
      description:
        `MANUAL: log in to ${pr.id} as ${a} (for example: sudo -iu ${a}, with ${npmBin(person, ctx)} on PATH): ${pr.loginHint}. ` +
        `This login is not shared with any other account. UNVERIFIED on a real host.`,
      kind: "manual",
    };
  });
}
