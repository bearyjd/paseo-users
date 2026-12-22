import { parseConfig, sharedHistory, type RawConfig, type SharedHistoryEntry } from "./config.js";

export interface SharedHistoryRepair {
  entries: SharedHistoryEntry[];
  /** Names that lack the acknowledgement, in config order. */
  missing: string[];
  /** The config with the acknowledgement added for `missing` and nothing else changed. */
  next: RawConfig;
}

/**
 * What it takes to add the missing shared-history acknowledgements to a stored config. Pure. Throws ConfigError when the
 * result would still not validate, so no other problem is ever repaired, hidden or written past.
 */
export function sharedHistoryRepair(raw: RawConfig): SharedHistoryRepair {
  const entries = sharedHistory(raw);
  const missing = entries.filter((e) => !e.recorded).map((e) => e.name);
  const next: RawConfig = {
    ...raw,
    people: raw.people.map((p) => (missing.includes(p.name) ? { ...p, acknowledge: [...(p.acknowledge ?? []), "shared-provider-history"] } : p)),
  };
  parseConfig(next);
  return { entries, missing, next };
}
