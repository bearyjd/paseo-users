import { parseConfig, type RawConfig } from "./config.js";
import { UsageError, applyAtRevision, readConfigSnapshot, type ConfigSnapshot } from "./store.js";

/** What a hostnames change would do. Holds names only: no paths, secrets or file contents. */
export interface HostnameChangePreview {
  /** The configuration revision this preview was built from. Confirming a different revision is refused. */
  revision: string;
  person: string;
  before: string[];
  after: string[];
}

/**
 * The configuration with one person's hostnames replaced (an empty list clears them). Pure: it validates the whole
 * result with `parseConfig` and throws before anything could be written.
 */
export function withHostnames(raw: RawConfig, person: string, hostnames: readonly string[]): RawConfig {
  const people = raw.people ?? [];
  if (!people.some((x) => x.name === person)) {
    throw new UsageError(`unknown person "${person}" (known: ${people.map((x) => x.name).join(", ")})`);
  }
  const next: RawConfig = {
    ...raw,
    people: people.map((x) => {
      if (x.name !== person) return x;
      const { hostnames: _previous, ...rest } = x;
      return hostnames.length > 0 ? { ...rest, hostnames: [...hostnames] } : rest;
    }),
  };
  parseConfig(next);
  return next;
}

/** Describe the change against a snapshot already read. Writes nothing. */
export function previewHostnameChangeFrom({ raw, revision }: ConfigSnapshot, person: string, hostnames: readonly string[]): HostnameChangePreview {
  const next = withHostnames(raw, person, hostnames);
  const find = (c: RawConfig) => c.people?.find((x) => x.name === person)?.hostnames ?? [];
  return { revision, person, before: [...find(raw)], after: [...find(next)] };
}

/** Read the configuration and describe the change without writing. */
export async function previewHostnameChange(path: string, person: string, hostnames: readonly string[]): Promise<HostnameChangePreview> {
  return previewHostnameChangeFrom(await readConfigSnapshot(path), person, hostnames);
}

/**
 * Apply a previewed change. Under the configuration lock the change is rebuilt from the current file and refused when
 * the revision is no longer the preview's. Returns the new revision.
 */
export function confirmHostnameChange(path: string, preview: HostnameChangePreview, ownDir: boolean): Promise<string> {
  return applyAtRevision(path, preview.revision, (current) => withHostnames(current, preview.person, preview.after), ownDir);
}
