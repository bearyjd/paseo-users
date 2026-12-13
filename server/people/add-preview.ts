import type { AddPersonPreview } from "../../shared/people.js";
import { previewSharedPersonFrom, type SharedPersonPreview } from "./add-person.js";
import { ConfigError } from "./config.js";
import { challengeFor, type ChallengeOptions } from "./sign-challenge.js";
import { readSafeConfig, storedConfigValidates } from "./safe-config.js";
import { UsageError, type HostEnv } from "./store.js";

const MAX_ISSUES = 10;
const MAX_ISSUE_CHARS = 400;

/**
 * The command that commits a preview from the operator's terminal. Safe to paste: the name matches PERSON_NAME, the
 * hostnames passed config validation (lower-case labels, dots and hyphens) and the revision is hex.
 */
export function addCommand(preview: SharedPersonPreview): string {
  return [
    "paseo-users add", preview.name, "--shared",
    ...(preview.acknowledge ? ["--acknowledge-shared-history"] : []),
    ...(preview.hostnames.length > 0 ? ["--hostnames", preview.hostnames.join(",")] : []),
    "--expect-revision", preview.revision,
  ].join(" ");
}

/** Read-only preview of adding a shared person to the default CLI configuration. Never writes and returns no paths. */
export async function readAddPersonPreview(
  env: HostEnv,
  input: { name: string; hostnames: string[]; acknowledgeSharedHistory: boolean },
  options?: ChallengeOptions,
): Promise<AddPersonPreview> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return read;
  // Issues about a config that is already invalid can carry paths and other people's details. Report none of them.
  if (!storedConfigValidates(read.snapshot)) return { state: "unavailable" };
  try {
    const preview = previewSharedPersonFrom(read.snapshot, { name: input.name, hostnames: input.hostnames, acknowledge: input.acknowledgeSharedHistory });
    const sign = challengeFor(read.snapshot.raw.operatorKey, preview.revision, { action: "add-shared", name: preview.name, hostnames: preview.hostnames, acknowledge: preview.acknowledge }, options);
    return { state: "ready", ...preview, command: addCommand(preview), ...(sign ? { sign } : {}), enforcement: "none" };
  } catch (error) {
    const issues = error instanceof ConfigError ? error.issues : error instanceof UsageError ? [error.message] : undefined;
    return issues ? { state: "invalid", issues: issues.slice(0, MAX_ISSUES).map((issue) => issue.slice(0, MAX_ISSUE_CHARS)) } : { state: "unavailable" };
  }
}
