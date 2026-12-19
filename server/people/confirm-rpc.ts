import { resolve } from "node:path";
import type { ConfirmResult } from "../../shared/people.js";
import type { SignRequest } from "./operator-signature.js";
import { recordHistory } from "./history.js";
import { readSafeConfig, storedConfigValidates } from "./safe-config.js";
import { ConfirmRefused, confirmSigned } from "./signed-confirm.js";
import { defaultConfigPath, type HostEnv } from "./store.js";

const MAX_ISSUES = 10;
const MAX_ISSUE_CHARS = 400;

export interface ConfirmOptions {
  /** Unix seconds. A test seam. */
  now?: () => number;
}

/**
 * Apply a signed change to the default CLI configuration. The file is checked the way the read RPCs check it (no `.paseo`
 * path, no symlink, bounded size, valid on its own); then `confirmSigned` does the revision check, signature check and
 * write under the configuration lock. Any other failure is reported as "unavailable" with no text.
 */
export async function runConfirm(env: HostEnv, request: SignRequest, signature: string, options: ConfirmOptions = {}): Promise<ConfirmResult> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return { state: "refused", reason: read.state };
  if (!storedConfigValidates(read.snapshot)) return { state: "refused", reason: "unavailable" };
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  const configPath = resolve(defaultConfigPath(env));
  const person = request.change.action === "add-shared" ? request.change.name : "person" in request.change ? request.change.person : "";
  const log = (outcome: "applied" | "refused", reason?: Parameters<typeof recordHistory>[1]["reason"]) =>
    recordHistory(configPath, { action: request.change.action, person, outcome, ...(reason ? { reason } : {}) }, now * 1000);
  try {
    const revision = await confirmSigned(configPath, request, signature, now, true);
    await log("applied");
    return { state: "applied", revision, enforcement: "operator-signature" };
  } catch (error) {
    if (error instanceof ConfirmRefused) {
      await log("refused", error.code);
      return {
        state: "refused",
        reason: error.code,
        ...(error.issues.length > 0 ? { issues: error.issues.slice(0, MAX_ISSUES).map((i) => i.slice(0, MAX_ISSUE_CHARS)) } : {}),
      };
    }
    return { state: "refused", reason: "unavailable" };
  }
}
