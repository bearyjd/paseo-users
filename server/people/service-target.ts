import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import type { Person, ResolvedConfig } from "./config.js";
import { sharedUnitDir, unitName } from "./isolation/shared.js";
import { passwordFilesFor, readPasswordState as readCredentialFileIdentity } from "./password-rotate.js";
import type { QuerySystemctl } from "./service-diagnostics.js";
import type { ServiceAction, TargetState } from "./service-request.js";
import { unitStateFingerprint } from "./service-request.js";

/**
 * What a signed restart or revoke request is about, read live: the person's user unit and their password files. Read-only:
 * one bounded `systemctl --user show` (the query the service diagnostics already make), one `lstat` of the unit file and the
 * T28 identity of the password files. It starts, stops and changes nothing, and never reads a file's content.
 *
 * A disposable systemd 252 probe verified the reported properties and stable unit file modification time with a
 * synthetic service (docs/19, "Disposable systemd probe").
 */
const PROPERTIES = "Id,LoadState,ActiveState,NeedDaemonReload,DropInPaths,FragmentPath,InvocationID,UnitFileState";
const STATES = ["active", "inactive", "failed", "activating", "deactivating"] as const;

export type TargetRefusal = "not-plain-shared" | "unit-unavailable" | "unit-unexpected" | "unit-changed" | "files-unexpected" | "not-active";

export type TargetRead =
  | { state: "ready"; activeState: TargetState["activeState"]; fingerprint: string; invocationId: string; unitFileState: string; fileIdentity: string }
  | { state: "unsupported"; reason: TargetRefusal };

/** Test seam: the unit file's modification time in whole milliseconds, or undefined when it is not a safe regular file of ours. */
export type StatUnit = (path: string) => Promise<number | undefined>;

export const statUnitFile: StatUnit = async (path) => {
  try {
    const info = await lstat(path);
    const owner = process.getuid?.();
    if (!info.isFile() || info.nlink !== 1 || (owner !== undefined && info.uid !== owner) || (info.mode & 0o022) !== 0) return undefined;
    return Math.floor(info.mtimeMs);
  } catch {
    return undefined;
  }
};

/**
 * Read the live state of a plain shared person's unit and password files and fingerprint it with the person's request
 * generation. A restart needs a running service (`not-active` otherwise); a revoke does not.
 */
export async function readServiceTarget(
  config: ResolvedConfig,
  person: Person,
  action: ServiceAction,
  generation: number,
  query: QuerySystemctl,
  statUnit: StatUnit = statUnitFile,
): Promise<TargetRead> {
  if (person.isolation !== "same-user" || person.install !== undefined) return { state: "unsupported", reason: "not-plain-shared" };
  const unit = unitName(person.name);
  const expectedPath = posix.join(sharedUnitDir(config.userHome), unit);
  let output: string;
  try {
    output = await query(["--user", "--no-pager", "show", "--all", `--property=${PROPERTIES}`, "--", unit]);
  } catch {
    return { state: "unsupported", reason: "unit-unavailable" };
  }
  const properties = new Map<string, string>();
  for (const line of output.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) properties.set(line.slice(0, separator), line.slice(separator + 1));
  }
  if (properties.get("Id") !== unit || properties.get("LoadState") !== "loaded") return { state: "unsupported", reason: "unit-unavailable" };
  // The unit must be exactly the one this plugin installed: where it should be, no drop-ins, nothing waiting to be reloaded.
  if (properties.get("FragmentPath") !== expectedPath || properties.get("DropInPaths") !== "" || properties.get("NeedDaemonReload") !== "no") {
    return { state: "unsupported", reason: "unit-unexpected" };
  }
  const activeState = STATES.find((s) => s === properties.get("ActiveState"));
  if (!activeState) return { state: "unsupported", reason: "unit-unexpected" };
  if (action === "restart" && activeState !== "active") return { state: "unsupported", reason: "not-active" };
  const unitMtimeMs = await statUnit(expectedPath);
  if (unitMtimeMs === undefined) return { state: "unsupported", reason: "unit-changed" };
  const files = passwordFilesFor(person, config);
  let fileIdentity = "absent";
  if (files) {
    try {
      const identity = await readCredentialFileIdentity(files);
      if (identity.hasBackup) return { state: "unsupported", reason: "files-unexpected" };
      if (identity.ready) fileIdentity = identity.token;
    } catch {
      return { state: "unsupported", reason: "files-unexpected" };
    }
  }
  try {
    return {
      state: "ready", activeState, fileIdentity,
      invocationId: properties.get("InvocationID") ?? "",
      unitFileState: properties.get("UnitFileState") ?? "",
      fingerprint: unitStateFingerprint({ generation, unitPath: expectedPath, unitMtimeMs, activeState, fileIdentity }),
    };
  } catch {
    return { state: "unsupported", reason: "unit-unexpected" };
  }
}

/**
 * The reader the queue and claim use: the live fingerprint for one person at the request's generation, or undefined when the
 * target cannot be read or is not fit for this action. It runs under the configuration lock, after the generation was checked.
 */
export function targetReader(config: ResolvedConfig, action: ServiceAction, query: QuerySystemctl, statUnit?: StatUnit) {
  return async (name: string, generation: number) => {
    const person = config.people.find((p) => p.name === name);
    if (!person) return undefined;
    const read = await readServiceTarget(config, person, action, generation, query, statUnit);
    return read.state === "ready" ? read.fingerprint : undefined;
  };
}
