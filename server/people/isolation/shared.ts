import { posix } from "node:path";
import type { Person, ResolvedConfig } from "../config.js";

/** URL for the health check. An all-interfaces listen address is probed through loopback. */
export function healthUrl(person: Person, ctx: ResolvedConfig): string {
  const host = ["0.0.0.0", "::", "[::]"].includes(ctx.listenAddress) ? "127.0.0.1" : ctx.listenAddress;
  return `http://${host}:${person.port}/api/health`;
}

export interface UnitInput {
  name: string;
  paseoHome: string;
  listen: string;
  paseoBinary: string;
  envFile: string;
  /** Serve the bundled web UI. */
  webUi?: boolean;
  /** Extra Host header names the daemon accepts, as PASEO_HOSTNAMES. Validated by the config; never `true` or a wildcard. */
  hostnames?: string[];
  /** PATH for the daemon (same-user only). */
  environmentPath?: string;
  /** Working directory for the daemon and what it starts (same-user only). The directory must exist before the unit starts. */
  workingDirectory?: string;
  /** Optional extra EnvironmentFile (prefixed with "-" so a missing file is fine). */
  optionalEnvFile?: string;
}

/**
 * systemd USER unit. The password is read from EnvironmentFile; it never appears in the unit.
 * No ProtectHome: provider CLIs need to read the user's home for their logins.
 * Whether these hardening directives take effect inside a user manager is UNVERIFIED (docs/11).
 */
export function renderUnit(i: UnitInput): string {
  const lines = [
    "[Unit]",
    `Description=Paseo daemon for ${i.name}`,
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `Environment=PASEO_HOME=${i.paseoHome}`,
    `Environment=PASEO_LISTEN=${i.listen}`,
    "Environment=PASEO_RELAY_ENABLED=false",
    ...(i.webUi ? ["Environment=PASEO_WEB_UI_ENABLED=true"] : []),
    ...(i.hostnames && i.hostnames.length > 0 ? [`Environment=PASEO_HOSTNAMES=${i.hostnames.join(",")}`] : []),
    ...(i.environmentPath ? [`Environment=PATH=${i.environmentPath}`] : []),
    `EnvironmentFile=${i.envFile}`,
    ...(i.workingDirectory ? [`WorkingDirectory=${i.workingDirectory}`] : []),
  ];
  if (i.optionalEnvFile) lines.push(`EnvironmentFile=-${i.optionalEnvFile}`);
  lines.push(
    `ExecStart=${i.paseoBinary} daemon run --home ${i.paseoHome}`,
    "Restart=on-failure",
    "RestartSec=5",
    "NoNewPrivileges=yes",
    "PrivateTmp=yes",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  );
  return lines.join("\n");
}

export function unitName(name: string): string {
  return `paseo-${name}.service`;
}

export function sharedUnitDir(home: string): string {
  return posix.join(home, ".config", "systemd", "user");
}

export interface SandboxUnitInput {
  name: string;
  /** The Linux account the daemon runs as: your own. */
  account: string;
  paseoHome: string;
  /**
   * The person's own HOME inside the sandbox. Your home is hidden there, so anything a tool writes to ~ would sit in memory and
   * vanish at restart: provider logins, git config. A private folder keeps them, and keeps them apart from yours.
   */
  privateHome: string;
  workspaceRoot: string;
  /** Directories under your home the daemon may read but not write (the paseo install, provider CLIs). */
  readOnlyPaths: string[];
  listen: string;
  paseoBinary: string;
  /** Root-owned file with the daemon password. systemd reads it before it drops to `account`. */
  envFile: string;
  webUi?: boolean;
  hostnames?: string[];
  environmentPath?: string;
}

/**
 * systemd SYSTEM unit, installed by root, that runs the daemon as `account` (your own user) with the rest of your home
 * hidden. There is no User= on purpose: setpriv switches to the account and clears ALL supplementary groups. With User=
 * the daemon would keep them, and groups such as lxd or docker are as good as root through their sockets. /run (except DNS),
 * the snap and container state directories and /dev/shm are hidden for the same reason. The network is NOT separated.
 * ProtectHome=tmpfs empties /home, /root and /run/user, and only the person's own home and project folder are
 * bound back in, read-write; readOnlyPaths come back read-only. PrivatePIDs hides every other process, so an agent
 * cannot read another process's environment. This is what hides your files and your user manager's sockets from the
 * person's agents; a user unit cannot do it (the same directives are accepted there and do nothing on the host tested).
 * Needs systemd 257 or later for PrivatePIDs. The password is read from EnvironmentFile; it never appears in the unit.
 * Checked with a disposable daemon on one host (docs/15); everything else about it is UNVERIFIED.
 */
export function renderSandboxUnit(i: SandboxUnitInput): string {
  const lines = [
    "[Unit]",
    `Description=Paseo daemon for ${i.name} (sandboxed, runs as ${i.account})`,
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `Environment=HOME=${i.privateHome}`,
    `Environment=USER=${i.account}`,
    `Environment=LOGNAME=${i.account}`,
    "Environment=SHELL=/bin/bash",
    `Environment=PASEO_HOME=${i.paseoHome}`,
    `Environment=PASEO_LISTEN=${i.listen}`,
    "Environment=PASEO_RELAY_ENABLED=false",
    ...(i.webUi ? ["Environment=PASEO_WEB_UI_ENABLED=true"] : []),
    ...(i.hostnames && i.hostnames.length > 0 ? [`Environment=PASEO_HOSTNAMES=${i.hostnames.join(",")}`] : []),
    ...(i.environmentPath ? [`Environment=PATH=${i.environmentPath}`] : []),
    `EnvironmentFile=${i.envFile}`,
    `WorkingDirectory=${i.workspaceRoot}`,
    // The group is the account's own (user-private group). If no group has that name the unit fails to start.
    `ExecStart=/usr/bin/setpriv --reuid=${i.account} --regid=${i.account} --clear-groups -- ${i.paseoBinary} daemon run --home ${i.paseoHome}`,
    "Restart=on-failure",
    "RestartSec=5",
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=CAP_SETUID CAP_SETGID",
    "PrivateTmp=yes",
    "ProtectHome=tmpfs",
    "TemporaryFileSystem=/run:ro",
    "TemporaryFileSystem=/dev/shm:mode=1777",
    "BindReadOnlyPaths=-/run/systemd/resolve -/run/NetworkManager -/run/resolvconf",
    "InaccessiblePaths=-/var/snap -/var/lib/lxd -/var/lib/incus -/var/lib/docker",
    "ProtectSystem=strict",
    "PrivatePIDs=yes",
    "ProtectProc=invisible",
    "ProcSubset=pid",
    `BindPaths=${i.paseoHome} ${i.privateHome} ${i.workspaceRoot}`,
    `ReadWritePaths=${i.paseoHome} ${i.privateHome} ${i.workspaceRoot}`,
    ...(i.readOnlyPaths.length > 0 ? [`BindReadOnlyPaths=${i.readOnlyPaths.join(" ")}`] : []),
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ];
  return lines.join("\n");
}

/** Where root installs the sandboxed units and their password files. Fixed: nothing here comes from a person's input. */
export const SYSTEM_UNIT_DIR = "/etc/systemd/system";
export const SANDBOX_ENV_DIR = "/etc/paseo-users";
