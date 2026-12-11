import { parseConfig, type RawConfig, type ResolvedConfig } from "./config.js";
import { UsageError, type ConfigSnapshot } from "./store.js";

export const isSameUser = (p: { isolation?: string | undefined }) => (p.isolation ?? "same-user") === "same-user";

/** Resolved port of every person in a stored config, or undefined when it does not parse (nobody to keep in place). */
export function resolvedPorts(raw: RawConfig): Map<string, number> | undefined {
  try {
    return new Map(parseConfig(raw).people.map((x) => [x.name, x.port]));
  } catch {
    return undefined;
  }
}

/**
 * Ports without an explicit value are assigned on every parse, in order, around the explicit ones. Adding a person with
 * an explicit port that an earlier person is auto-assigned would silently move that person (and their unit and health
 * check) while their daemon still holds the old port. Refused before anything is written. `before` is the config as it
 * stands once any acknowledgement has been added, so a stored config that only the acknowledgement repairs is still compared.
 */
export function refuseMovedPorts(before: RawConfig, after: ResolvedConfig, added: string): void {
  if ((before.people ?? []).length === 0) return; // nobody to keep in place
  const was = resolvedPorts(before);
  if (!was) {
    // Ports are assigned the same way in a config that does not validate, so the existing daemons may be on them. Fail closed.
    throw new UsageError(
      `cannot confirm that adding ${added} leaves the existing ports in place, because the stored configuration does not validate on its own. ` +
        "Fix the stored configuration first.",
    );
  }
  const moved = after.people.filter((x) => was.has(x.name) && was.get(x.name) !== x.port);
  if (moved.length > 0) {
    throw new UsageError(
      `adding ${added} would move the port of ${moved.map((x) => `${x.name} (${was.get(x.name)} -> ${x.port})`).join(", ")}, ` +
        "whose daemon may be running there. Choose another --port, or give them an explicit port in the config first.",
    );
  }
}

export interface SharedPersonInput {
  name: string;
  hostnames?: readonly string[];
  /** Accept the shared provider history trade-off, for this person and every other shared person. */
  acknowledge: boolean;
  port?: number;
  workspaceRoot?: string;
}

/**
 * The configuration with a shared (same Linux user) person added. Pure: validates the whole result and refuses to move
 * anyone's port before anything could be written. `widened` lists existing shared people who gain the acknowledgement.
 */
export function withSharedPerson(raw: RawConfig, input: SharedPersonInput): { next: RawConfig; resolved: ResolvedConfig; widened: string[] } {
  let people = [...(raw.people ?? [])];
  const widened: string[] = [];
  if (input.acknowledge) {
    // The operator accepts the trade-off for the whole shared set: people who gain a neighbour now are covered too.
    people = people.map((x) => {
      if (!isSameUser(x) || (x.acknowledge ?? []).includes("shared-provider-history")) return x;
      widened.push(x.name);
      return { ...x, acknowledge: [...(x.acknowledge ?? []), "shared-provider-history"] };
    });
  }
  const existing = [...people];
  people.push({
    name: input.name,
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(input.hostnames ? { hostnames: [...input.hostnames] } : {}),
    ...(input.acknowledge ? { acknowledge: ["shared-provider-history"] } : {}),
    ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
  });
  const next: RawConfig = { ...raw, people };
  const resolved = parseConfig(next); // refuses (ConfigError) before anything is written
  refuseMovedPorts({ ...raw, people: existing }, resolved, input.name);
  return { next, resolved, widened };
}

/** What adding a shared person would do. Names, ports and hostnames only. */
export interface SharedPersonPreview {
  revision: string;
  name: string;
  port: number;
  hostnames: string[];
  acknowledge: boolean;
  widened: string[];
}

export function previewSharedPersonFrom({ raw, revision }: ConfigSnapshot, input: SharedPersonInput): SharedPersonPreview {
  const { resolved, widened } = withSharedPerson(raw, input);
  const added = resolved.people.find((x) => x.name === input.name);
  if (!added) throw new UsageError("the person could not be resolved");
  return { revision, name: input.name, port: added.port, hostnames: [...(input.hostnames ?? [])], acknowledge: input.acknowledge, widened };
}
