import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { posix } from "node:path";
import type { ServiceStatus, ServiceWarning } from "../../shared/people.js";
import type { Person, ResolvedConfig } from "./config.js";
import { renderSharedUnit } from "./isolation/same-user.js";
import { sharedUnitDir, unitName } from "./isolation/shared.js";
import { openWithoutLinks } from "./linux-path.js";

export type QuerySystemctl = (args: string[]) => Promise<string>;
export interface ServiceDiagnostics {
  serviceStatus: ServiceStatus;
  serviceWarnings?: ServiceWarning[];
}

const MAX_UNITS = 128;
const MAX_UNIT_BYTES = 32 * 1024;
const ACTIVE_STATES: readonly ServiceStatus[] = ["active", "inactive", "failed", "activating", "deactivating", "reloading"];
const PROPERTIES = "Id,LoadState,ActiveState,NeedDaemonReload,DropInPaths,FragmentPath";

export const querySystemctl: QuerySystemctl = (args) => new Promise((resolve) => {
  execFile("systemctl", args, { timeout: 2000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 }, (error, stdout) => {
    // `show` can return 1 when at least one requested unit is missing, with valid records for the others.
    resolve(!error || error.code === 1 ? stdout : "");
  });
});

export async function compareInstalledUnit(path: string, rendered: string): Promise<ServiceWarning | undefined> {
  const expected = Buffer.from(rendered);
  if (expected.length > MAX_UNIT_BYTES || path.split("/").includes(".paseo")) return "unit-unverified";
  try {
    const file = await openWithoutLinks(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid?.() || (before.mode & 0o022) !== 0 ||
          before.size > MAX_UNIT_BYTES) return "unit-unverified";
      if (before.size !== expected.length) return "unit-drift";

      const installed = Buffer.alloc(expected.length);
      let offset = 0;
      while (offset < installed.length) {
        const { bytesRead } = await file.read(installed, offset, installed.length - offset, offset);
        if (bytesRead === 0) return "unit-unverified";
        offset += bytesRead;
      }
      const after = await file.stat();
      if (after.size !== before.size || after.ctimeMs !== before.ctimeMs) return "unit-unverified";
      return installed.equals(expected) ? undefined : "unit-drift";
    } finally {
      await file.close();
    }
  } catch {
    return "unit-unverified";
  }
}

/** Inspect configured shared units in one bounded, read-only query. Return only predefined labels. */
export async function readSharedServiceDiagnostics(
  config: ResolvedConfig, people: readonly Person[], query: QuerySystemctl,
): Promise<Map<string, ServiceDiagnostics>> {
  const results = new Map<string, ServiceDiagnostics>();
  if (people.length === 0 || people.length > MAX_UNITS) return results;

  const units = new Map(people.map((person) => [unitName(person.name), person]));
  let output: string;
  try {
    output = await query(["--user", "--no-pager", "show", "--all", `--property=${PROPERTIES}`, "--", ...units.keys()]);
  } catch {
    return results;
  }

  for (const block of output.split(/\n\s*\n/)) {
    const properties = new Map<string, string>();
    for (const line of block.split("\n")) {
      const separator = line.indexOf("=");
      if (separator > 0) properties.set(line.slice(0, separator), line.slice(separator + 1));
    }
    const unit = properties.get("Id");
    const person = unit ? units.get(unit) : undefined;
    if (!unit || !person) continue;

    const load = properties.get("LoadState");
    if (load === "not-found") {
      results.set(unit, { serviceStatus: "not-found" });
      continue;
    }
    if (load !== "loaded") continue;

    const active = properties.get("ActiveState");
    const serviceStatus = ACTIVE_STATES.find((state) => state === active) ?? "unknown";
    const warnings: ServiceWarning[] = [];
    if (properties.get("NeedDaemonReload") === "yes") warnings.push("reload-needed");
    if (properties.get("DropInPaths")) warnings.push("drop-ins");
    const fragment = properties.get("FragmentPath");
    const expectedPath = posix.join(sharedUnitDir(config.userHome), unit);
    if (fragment === expectedPath) {
      const warning = await compareInstalledUnit(expectedPath, renderSharedUnit(person, config));
      if (warning) warnings.push(warning);
    } else if (fragment) warnings.push("unexpected-unit");
    results.set(unit, { serviceStatus, ...(warnings.length ? { serviceWarnings: warnings } : {}) });
  }
  return results;
}
