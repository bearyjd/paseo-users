import type { PersonNotice } from "../../shared/people.js";
import { parseConfig } from "./config.js";
import { renderNotice } from "./notice.js";
import { readSafeConfig } from "./safe-config.js";
import type { HostEnv } from "./store.js";

/**
 * The notice `render` would write for one person of the default CLI configuration. Read-only. Every failure is a bare
 * state: no path, no validation issue and no other person's name is returned.
 */
export async function readPersonNotice(env: HostEnv, input: { person: string }): Promise<PersonNotice> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return read;
  try {
    const person = parseConfig(read.snapshot.raw).people.find((entry) => entry.name === input.person);
    if (!person) return { state: "unknown-person" };
    return { state: "ready", person: person.name, notice: renderNotice(person), enforcement: "none" };
  } catch {
    return { state: "unavailable" };
  }
}
