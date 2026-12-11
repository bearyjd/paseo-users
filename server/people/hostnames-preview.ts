import type { HostnamesPreview } from "../../shared/people.js";
import { ConfigError } from "./config.js";
import { previewHostnameChangeFrom } from "./hostname-change.js";
import { readSafeConfig } from "./safe-config.js";
import { UsageError, type HostEnv } from "./store.js";

const MAX_ISSUES = 10;
const MAX_ISSUE_CHARS = 400;

/** Read-only preview of a hostnames change for the default CLI configuration. Never writes and returns no paths. */
export async function readHostnamesPreview(env: HostEnv, input: { person: string; hostnames: string[] }): Promise<HostnamesPreview> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return read;
  try {
    const preview = previewHostnameChangeFrom(read.snapshot, input.person, input.hostnames);
    return { state: "ready", ...preview, enforcement: "none" };
  } catch (error) {
    if (error instanceof ConfigError) {
      return { state: "invalid", issues: error.issues.slice(0, MAX_ISSUES).map((issue) => issue.slice(0, MAX_ISSUE_CHARS)) };
    }
    // The only UsageError withHostnames throws is an unknown person; its message lists every person, so return none of it.
    return error instanceof UsageError ? { state: "unknown-person" } : { state: "unavailable" };
  }
}
