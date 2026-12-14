import { posix } from "node:path";
import type { Person, ResolvedConfig } from "../config.js";
import type { IsolationStrategy, Step } from "./index.js";
import { healthUrl, renderUnit, sharedUnitDir, unitName } from "./shared.js";

const { join } = posix;

const home = (p: Person, ctx: ResolvedConfig) => join(ctx.homeBase, p.name);
const envFile = (p: Person, ctx: ResolvedConfig) => join(ctx.homeBase, `${p.name}.env`);
const unitPath = (p: Person, ctx: ResolvedConfig) => join(sharedUnitDir(ctx.userHome), unitName(p.name));

export function renderSharedUnit(person: Person, ctx: ResolvedConfig): string {
  return renderUnit({
    name: person.name,
    paseoHome: home(person, ctx),
    listen: `${ctx.listenAddress}:${person.port}`,
    paseoBinary: ctx.paseoBinary,
    envFile: envFile(person, ctx),
    ...(ctx.webUi ? { webUi: true } : {}),
    ...(person.hostnames.length > 0 ? { hostnames: person.hostnames } : {}),
    ...(ctx.environmentPath ? { environmentPath: ctx.environmentPath } : {}),
    ...(person.workspaceRoot ? { workingDirectory: person.workspaceRoot } : {}),
  });
}

/**
 * Where a person's shared (same-user) layout lives, whatever their configured isolation is now. Used by the migration
 * planner to name the SOURCE of a move; nothing else should reach into the operator's layout this way.
 */
export const sharedLayout = (p: Person, ctx: ResolvedConfig) => ({
  home: home(p, ctx),
  envFile: envFile(p, ctx),
  unit: unitName(p.name),
});

/**
 * All daemons run as the CURRENT Linux user. Separation is by data only: separate PASEO_HOME, project registry,
 * agents, password, port. Agents of one daemon can read the files of every other (same uid). Not OS isolation.
 * Provider CLIs keep using the user's own home, so LLM logins are shared (UNVERIFIED per provider).
 */
/** Every directory from the top (not "/") down to the path itself. */
export function pathComponents(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  return parts.map((_, i) => `/${parts.slice(0, i + 1).join("/")}`);
}

/** Why a same-user project folder is layout only. Written into the plan so it is read before apply. */
const SAME_USER_ROOT_NOTE =
  "Layout only: every daemon runs as your Linux user, so this does not stop another person's agents from reading it.";

/**
 * The steps that make a person's project folder: a guard for every symbolic link on the way, then the folder itself (0700).
 * The config checks compare paths as text, and install -d follows a link and re-modes its target. One argv each, no shell;
 * test ! -L also passes for a component that does not exist yet. The home rules compare text too, so a home reached through
 * a link would let its real path slip past them.
 */
export function workspaceRootSteps(n: string, ctx: ResolvedConfig, root: string, note: string): Step[] {
  return [
    ...pathComponents(ctx.userHome)
      .filter((dir) => !pathComponents(root).includes(dir))
      .map((dir, i) => ({
        id: `${n}.guard-workspace-home-${i + 1}`,
        description: `Refuse to continue if ${dir}, part of your home, is a symbolic link: set userHome in the config to the real path`,
        kind: "command" as const,
        command: ["test", "!", "-L", dir],
      })),
    ...pathComponents(root).map((dir, i) => ({
      id: `${n}.guard-workspace-root-${i + 1}`,
      description: `Refuse to continue if ${dir} is a symbolic link: ${n}'s project folder would really be somewhere else`,
      kind: "command" as const,
      command: ["test", "!", "-L", dir],
    })),
    {
      id: `${n}.workspace-root`,
      description: `Create ${n}'s project folder ${root} (0700). If it already exists, its mode is changed to 0700. ${note}`,
      kind: "dir" as const,
      dir: { path: root, mode: "0700" },
    },
  ];
}

export const sameUser: IsolationStrategy = {
  id: "same-user",

  validate(person, ctx) {
    const errors: string[] = [];
    if (person.unixAccount) errors.push(`${person.name}: unixAccount is ignored by same-user; remove it or use isolation "unix-account"`);
    if (ctx.homeBase === ctx.userHome) errors.push(`${person.name}: homeBase must not be userHome itself`);
    return errors;
  },

  paseoHome: home,

  plan(person, ctx) {
    const n = person.name;
    const root = person.workspaceRoot;
    const steps: Step[] = [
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
        id: `${n}.secret-env`,
        description: `Install ${n}'s daemon password as an EnvironmentFile (0600, plaintext at rest)`,
        kind: "file",
        file: { path: envFile(person, ctx), mode: "0600", secretRef: n },
      },
      ...(root ? workspaceRootSteps(n, ctx, root, SAME_USER_ROOT_NOTE) : []),
      {
        id: "same-user.unit-dir",
        description: `Create the systemd user unit directory ${sharedUnitDir(ctx.userHome)}`,
        kind: "command",
        command: ["mkdir", "-p", sharedUnitDir(ctx.userHome)],
      },
      {
        id: `${n}.unit`,
        description: `Install the systemd user unit for ${n}`,
        kind: "file",
        file: {
          path: unitPath(person, ctx),
          mode: "0644",
          content: renderSharedUnit(person, ctx),
        },
      },
      {
        id: `${n}.daemon-reload`,
        description: "Reload the user manager",
        kind: "command",
        command: ["systemctl", "--user", "daemon-reload"],
        privileged: false,
      },
      {
        id: `${n}.enable`,
        description: `Enable and start ${unitName(n)}`,
        kind: "command",
        command: ["systemctl", "--user", "enable", "--now", unitName(n)],
        privileged: false,
      },
      {
        id: "same-user.linger",
        description:
          'MANUAL, needs root: so the daemons survive logout and start at boot, run: loginctl enable-linger "$(id -un)"',
        kind: "manual",
        privileged: true,
      },
    ];
    return steps;
  },

  revoke(person, ctx) {
    const n = person.name;
    return [
      {
        id: `${n}.disable`,
        description: `Stop and disable ${unitName(n)}`,
        kind: "command",
        command: ["systemctl", "--user", "disable", "--now", unitName(n)],
        privileged: false,
      },
      {
        id: `${n}.secret-env`,
        description: `Install a ROTATED password for ${n} (the old one stops working if the unit is ever started again)`,
        kind: "file",
        file: { path: envFile(person, ctx), mode: "0600", secretRef: n },
      },
      {
        id: `${n}.revoke-note`,
        description:
          "MANUAL: same-user mode cannot stop a revoked person's agents from reading your files while they had access, " +
          "and stopping the unit may not end every process an agent started. Check with: ps -u \"$(id -un)\". " +
          "Their data stays in " + home(person, ctx) + (person.workspaceRoot ? ` and their project files in ${person.workspaceRoot}` : "") + " until you remove it.",
        kind: "manual",
      },
    ];
  },

  verify(person, others, ctx) {
    const steps: Step[] = [
      {
        id: `${person.name}.verify-health`,
        description: `Daemon for ${person.name} answers on its own port (health endpoint)`,
        kind: "command",
        command: ["curl", "-fsS", "--max-time", "5", healthUrl(person, ctx)],
      },
    ];
    for (const other of others) {
      if (other.isolation !== "same-user" || other.name < person.name) continue;
      steps.push({
        id: `${person.name}.${other.name}.verify-distinct-homes`,
        description:
          `Confirm the PASEO_HOME of ${person.name} and ${other.name} differ and the ports differ: ` +
          `${home(person, ctx)}:${person.port} vs ${home(other, ctx)}:${other.port}`,
        kind: "command",
        command: [
          "grep",
          "-H",
          "-e",
          "^Environment=PASEO_HOME=",
          "-e",
          "^Environment=PASEO_LISTEN=",
          unitPath(person, ctx),
          unitPath(other, ctx),
        ],
      });
    }
    if (person.workspaceRoot) {
      steps.push({
        id: `${person.name}.verify-workspace-root`,
        description: `${person.name}'s project folder exists and is a directory (the mode is not checked; run: ls -ld)`,
        kind: "command",
        command: ["test", "-d", person.workspaceRoot],
      });
      steps.push({
        id: `${person.name}.verify-workspace-scope`,
        description:
          `MANUAL: ${person.name}'s projects must be added from ${person.workspaceRoot}. Paseo does not stop a person adding another ` +
          "path, and same-user agents can read each other's folders. This is layout, not access control. Both are UNVERIFIED on a real host.",
        kind: "manual",
      });
    }
    steps.push({
      id: `${person.name}.verify-app`,
      description:
        `MANUAL: confirm ${person.name} added their daemon as a separate host in the app, and that provider logins ` +
        "(Claude, Codex, ...) work from that daemon without logging in again. Both are UNVERIFIED.",
      kind: "manual",
    });
    return steps;
  },
};
