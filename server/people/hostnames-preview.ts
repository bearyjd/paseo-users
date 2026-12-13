import type { HostnamesPreview } from "../../shared/people.js";
import { ConfigError } from "./config.js";
import { previewHostnameChangeFrom, type HostnameChangePreview } from "./hostname-change.js";
import { challengeFor, type ChallengeOptions } from "./sign-challenge.js";
import { readSafeConfig, storedConfigValidates } from "./safe-config.js";
import { UsageError, type HostEnv } from "./store.js";

/**
 * The command that commits a preview from the operator's terminal. Safe to paste: the person name matches PERSON_NAME,
 * the hostnames passed config validation (lower-case labels, dots and hyphens) and the revision is hex.
 */
export function commitCommand(preview: HostnameChangePreview): string {
  const change = preview.after.length > 0 ? `--set ${preview.after.join(",")}` : "--clear";
  return `paseo-users hostnames ${preview.person} ${change} --expect-revision ${preview.revision}`;
}

const MAX_ISSUES = 10;
const MAX_ISSUE_CHARS = 400;

/** Read-only preview of a hostnames change for the default CLI configuration. Never writes and returns no paths. */
export async function readHostnamesPreview(env: HostEnv, input: { person: string; hostnames: string[] }, options?: ChallengeOptions): Promise<HostnamesPreview> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return read;
  // Issues about a config that is already invalid can carry paths and other people's details. Report none of them.
  if (!storedConfigValidates(read.snapshot)) return { state: "unavailable" };
  try {
    const preview = previewHostnameChangeFrom(read.snapshot, input.person, input.hostnames);
    const sign = challengeFor(read.snapshot.raw.operatorKey, preview.revision, { action: "hostnames", person: preview.person, hostnames: preview.after }, options);
    return { state: "ready", ...preview, command: commitCommand(preview), ...(sign ? { sign } : {}), enforcement: "none" };
  } catch (error) {
    if (error instanceof ConfigError) {
      return { state: "invalid", issues: error.issues.slice(0, MAX_ISSUES).map((issue) => issue.slice(0, MAX_ISSUE_CHARS)) };
    }
    // The only UsageError withHostnames throws is an unknown person; its message lists every person, so return none of it.
    return error instanceof UsageError ? { state: "unknown-person" } : { state: "unavailable" };
  }
}
