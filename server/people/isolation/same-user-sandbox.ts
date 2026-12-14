import { posix } from "node:path";
import type { Person, ResolvedConfig } from "../config.js";
import type { IsolationStrategy, Step } from "./index.js";
import { pathComponents, workspaceRootSteps } from "./same-user.js";
import { healthUrl, renderSandboxUnit, SANDBOX_ENV_DIR, SYSTEM_UNIT_DIR, unitName } from "./shared.js";

const { join } = posix;

const home = (p: Person, ctx: ResolvedConfig) => join(ctx.homeBase, p.name);
/** The person's own HOME inside the sandbox. A leading dot: no person name can equal it. */
const privateHome = (p: Person, ctx: ResolvedConfig) => join(ctx.homeBase, `.home-${p.name}`);
const envFile = (p: Person) => join(SANDBOX_ENV_DIR, `${p.name}.env`);
const unitPath = (p: Person) => join(SYSTEM_UNIT_DIR, unitName(p.name));

/** The sandboxed unit for one person, as root installs it. */
export function renderSandboxedUnit(person: Person, ctx: ResolvedConfig): string {
  return renderSandboxUnit({
    name: person.name,
    account: ctx.operatorAccount ?? "",
    paseoHome: home(person, ctx),
    privateHome: privateHome(person, ctx),
    workspaceRoot: person.workspaceRoot ?? "",
    readOnlyPaths: person.readOnlyPaths,
    listen: `${ctx.listenAddress}:${person.port}`,
    paseoBinary: ctx.paseoBinary,
    envFile: envFile(person),
    ...(ctx.webUi ? { webUi: true } : {}),
    ...(person.hostnames.length > 0 ? { hostnames: person.hostnames } : {}),
    // %h in a system unit is root's home, not the account's: write your real home in instead.
    ...(ctx.environmentPath ? { environmentPath: ctx.environmentPath.replaceAll(/%h(?=\/|:|$)/g, ctx.userHome) } : {}),
  });
}

const NOT_COVERED =
  "It does not hide files outside /home that your account can read, it shares the network (any service on this machine that asks " +
  "for no password is reachable), and it does not protect this person's files from you or from an unsandboxed same-user daemon.";

/**
 * Same Linux user as you, but the daemon runs as a root-installed system unit with the rest of your home hidden, so this
 * person's agents see only their own PASEO_HOME, their project folder and the read-only paths you list. Provider logins are
 * NOT shared: your login directories are hidden from them, so each person signs in themselves or uses an API key.
 *
 * Checked on one host with a disposable daemon (docs/15): your files, your user manager and session bus sockets, and other
 * processes were not reachable from inside. Everything else here is UNVERIFIED on a real host.
 */
export const sameUserSandbox: IsolationStrategy = {
  id: "same-user-sandbox",

  validate(person, ctx) {
    const errors: string[] = [];
    if (person.unixAccount) errors.push(`${person.name}: unixAccount is ignored by same-user-sandbox; remove it (the daemon runs as operatorAccount)`);
    if (ctx.homeBase === ctx.userHome) errors.push(`${person.name}: homeBase must not be userHome itself`);
    return errors;
  },

  paseoHome: home,

  plan(person, ctx) {
    const n = person.name;
    const root = person.workspaceRoot;
    const priv = (s: Omit<Step, "privileged">): Step => ({ ...s, privileged: true });
    return [
      // As you: the folders the sandbox binds in must exist and belong to your account before the unit starts.
      {
        id: "same-user.homebase",
        description: `Create ${ctx.homeBase} (0700), parent of every person's PASEO_HOME`,
        kind: "dir",
        dir: { path: ctx.homeBase, mode: "0700" },
      },
      {
        id: `${n}.paseo-home`,
        description: `Create PASEO_HOME for ${n} (0700). Never the default ~/.paseo.`,
        kind: "dir",
        dir: { path: home(person, ctx), mode: "0700" },
      },
      {
        id: `${n}.private-home`,
        description: `Create ${n}'s private HOME for the sandbox (0700): where provider logins and tool settings they create live, apart from yours`,
        kind: "dir",
        dir: { path: privateHome(person, ctx), mode: "0700" },
      },
      ...(root ? workspaceRootSteps(n, ctx, root, `${n}'s sandbox can read and write this folder and nothing else of yours.`) : []),
      // BindReadOnlyPaths follows links, so a link among these would hand the agents whatever it points at.
      ...person.readOnlyPaths.flatMap((ro, i) =>
        pathComponents(ro).map((dir, j): Step => ({
          id: `${n}.guard-read-only-${i + 1}-${j + 1}`,
          description: `Refuse to continue if ${dir} is a symbolic link: the sandbox would show ${n} what it points at`,
          kind: "command",
          command: ["test", "!", "-L", dir],
        })),
      ),
      priv({
        id: `${n}.guard-group`,
        description: `Refuse to continue if there is no group named ${ctx.operatorAccount}: the daemon runs with that group and no other`,
        kind: "command",
        command: ["getent", "group", ctx.operatorAccount ?? ""],
      }),
      // As root: the password file and the unit live outside your home, where the person's agents cannot reach them.
      priv({
        id: `${n}.env-dir`,
        description: `Create ${SANDBOX_ENV_DIR} (0700, root), where the sandboxed daemons' password files live`,
        kind: "dir",
        dir: { path: SANDBOX_ENV_DIR, mode: "0700" },
      }),
      priv({
        id: `${n}.secret-env`,
        description: `Install ${n}'s daemon password as an EnvironmentFile (0600, owned by root, plaintext at rest). systemd reads it before it drops to ${ctx.operatorAccount}.`,
        kind: "file",
        file: { path: envFile(person), mode: "0600", secretRef: n },
      }),
      priv({
        id: `${n}.unit`,
        description: `Install the sandboxed systemd SYSTEM unit for ${n} (runs as ${ctx.operatorAccount}, hides the rest of your home). ${NOT_COVERED}`,
        kind: "file",
        file: { path: unitPath(person), mode: "0644", content: renderSandboxedUnit(person, ctx) },
      }),
      priv({
        id: `${n}.daemon-reload`,
        description: "Reload the system manager",
        kind: "command",
        command: ["systemctl", "daemon-reload"],
      }),
      priv({
        id: `${n}.enable`,
        description: `Enable and start ${unitName(n)} (a system unit: it starts at boot with no linger needed)`,
        kind: "command",
        command: ["systemctl", "enable", "--now", unitName(n)],
      }),
    ];
  },

  revoke(person, ctx) {
    const n = person.name;
    return [
      {
        id: `${n}.disable`,
        description: `Stop and disable ${unitName(n)} (needs root)`,
        kind: "command",
        command: ["systemctl", "disable", "--now", unitName(n)],
        privileged: true,
      },
      {
        id: `${n}.secret-env`,
        description: `Install a ROTATED password for ${n} (the old one stops working if the unit is ever started again)`,
        kind: "file",
        file: { path: envFile(person), mode: "0600", secretRef: n },
        privileged: true,
      },
      {
        id: `${n}.revoke-note`,
        description:
          `MANUAL: the unit and ${n}'s data stay until you remove them: ${unitPath(person)}, ${home(person, ctx)}` +
          (person.workspaceRoot ? `, ${person.workspaceRoot}` : "") +
          ". Stopping a system unit ends every process in it (systemd's default); check with: ps -u \"$(id -un)\". " +
          "It cannot undo what their agents already read from the folders they could see.",
        kind: "manual",
      },
    ];
  },

  verify(person, _others, ctx) {
    const unit = unitName(person.name);
    return [
      {
        id: `${person.name}.verify-systemd-version`,
        description: "systemd is version 257 or later (PrivatePIDs needs it). Read the first line of the output.",
        kind: "command",
        command: ["systemctl", "--version"],
      },
      {
        id: `${person.name}.verify-health`,
        description: `Daemon for ${person.name} answers on its own port (health endpoint)`,
        kind: "command",
        command: ["curl", "-fsS", "--max-time", "5", healthUrl(person, ctx)],
      },
      {
        id: `${person.name}.verify-sandbox-properties`,
        description: "The running unit has the sandbox on. Expect ProtectHome=tmpfs, PrivatePIDs=yes, ProtectSystem=strict, ActiveState=active",
        kind: "command",
        command: ["systemctl", "show", unit, "-p", "ProtectHome", "-p", "PrivatePIDs", "-p", "ProtectSystem", "-p", "ActiveState"],
      },
      {
        id: `${person.name}.verify-identity`,
        description:
          `MANUAL, as root: the daemon is ${ctx.operatorAccount} with no extra groups. Expect a Uid that is not 0 and an EMPTY Groups line: ` +
          `grep -E "^(Uid|Groups):" /proc/"$(systemctl show -p MainPID --value ${unit})"/status`,
        kind: "manual",
      },
      {
        id: `${person.name}.verify-hidden-home`,
        description:
          `MANUAL, as root: look at your home from inside ${person.name}'s unit. Expect ONLY the folders named in the plan, nothing else of yours: ` +
          `nsenter -t "$(systemctl show -p MainPID --value ${unit})" -m -- ls -A ${ctx.userHome}`,
        kind: "manual",
      },
      {
        id: `${person.name}.verify-sockets`,
        description:
          "MANUAL, as root: no control socket of this machine may exist inside the unit. Expect nothing but name-resolution sockets " +
          "(/run/systemd/resolve) and the daemon's own under /tmp: " +
          `nsenter -t "$(systemctl show -p MainPID --value ${unit})" -m -- find /run /var/snap /tmp -type s`,
        kind: "manual",
      },
      {
        id: `${person.name}.verify-logins`,
        description:
          `MANUAL: ${person.name} signs in to each provider themselves, from their own Paseo, or you give their daemon an API key. ` +
          "Your provider logins are hidden from them on purpose. UNVERIFIED per provider.",
        kind: "manual",
      },
    ];
  },
};
