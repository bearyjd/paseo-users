import { execFile } from "node:child_process";
import { posix } from "node:path";
import type { ServiceStatus, ServiceWarning } from "../../shared/people.js";
import { sharedUnitDir, unitName } from "./isolation/shared.js";

export type QuerySystemctl = (args: string[]) => Promise<string>;
export interface ServiceDiagnostics {
  serviceStatus: ServiceStatus;
  serviceWarnings?: ServiceWarning[];
}

const MAX_UNITS = 128;
const ACTIVE_STATES: readonly ServiceStatus[] = ["active", "inactive", "failed", "activating", "deactivating", "reloading"];
const PROPERTIES = "Id,LoadState,ActiveState,NeedDaemonReload,DropInPaths,FragmentPath";

export const querySystemctl: QuerySystemctl = (args) => new Promise((resolve) => {
  execFile("systemctl", args, { timeout: 2000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 }, (error, stdout) => {
    // `show` can return 1 when at least one requested unit is missing, with valid records for the others.
    resolve(!error || error.code === 1 ? stdout : "");
  });
});

/** Inspect configured shared units in one bounded, read-only query. Return only predefined labels. */
export async function readSharedServiceDiagnostics(
  home: string, people: readonly string[], query: QuerySystemctl,
): Promise<Map<string, ServiceDiagnostics>> {
  const results = new Map<string, ServiceDiagnostics>();
  if (people.length === 0 || people.length > MAX_UNITS) return results;

  const units = new Set(people.map(unitName));
  let output: string;
  try {
    output = await query(["--user", "--no-pager", "show", "--all", `--property=${PROPERTIES}`, "--", ...units]);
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
    if (!unit || !units.has(unit)) continue;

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
    if (fragment && fragment !== posix.join(sharedUnitDir(home), unit)) warnings.push("unexpected-unit");
    results.set(unit, { serviceStatus, ...(warnings.length ? { serviceWarnings: warnings } : {}) });
  }
  return results;
}
