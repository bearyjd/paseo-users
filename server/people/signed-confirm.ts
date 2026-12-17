import { ConfigError, type RawConfig } from "./config.js";
import { withSharedPerson } from "./add-person.js";
import { withHostnames } from "./hostname-change.js";
import { SignatureError, verifyRequest, type SignRequest } from "./operator-signature.js";
import { StaleConfigError, UsageError, applyAtRevision } from "./store.js";

export type RefusalCode = "no-key" | "expired" | "bad-signature" | "malformed" | "stale" | "invalid";

/** A signed change that was refused. `code` is safe to show; the message names no file content. */
export class ConfirmRefused extends Error {
  constructor(readonly code: RefusalCode, message: string, readonly issues: string[] = []) {
    super(message);
    this.name = "ConfirmRefused";
  }
}

/** The configuration with the signed change applied. Pure; validates the whole result before anything is written. */
function applyChange(raw: RawConfig, request: SignRequest): RawConfig {
  const c = request.change;
  if (c.action === "hostnames") return withHostnames(raw, c.person, c.hostnames);
  // Password actions change a file, not the configuration; they go through confirmPasswordSigned. Fail closed here.
  if (c.action !== "add-shared") throw new ConfirmRefused("malformed", "not a configuration change");
  return withSharedPerson(raw, { name: c.name, hostnames: c.hostnames, acknowledge: c.acknowledge }).next;
}

/**
 * Apply a change the operator signed. Everything that decides the outcome happens under the configuration lock, against
 * one read of the file: the revision must still match, the signature is checked against the `operatorKey` stored in that
 * same read, and only then is the change built, validated and written. Nothing is written on any refusal.
 * Returns the new revision. `now` is unix seconds.
 */
export async function confirmSigned(
  path: string,
  request: SignRequest,
  signature: string,
  now: number,
  ownDir: boolean,
): Promise<string> {
  try {
    return await applyAtRevision(path, request.revision, (current) => {
      verifyRequest(current.operatorKey, request, signature, now);
      return applyChange(current, request);
    }, ownDir);
  } catch (error) {
    if (error instanceof SignatureError) throw new ConfirmRefused(error.code, error.message);
    if (error instanceof StaleConfigError) throw new ConfirmRefused("stale", error.message);
    if (error instanceof ConfigError) throw new ConfirmRefused("invalid", "the change is not valid", error.issues.slice(0, 10).map((i) => i.slice(0, 400)));
    if (error instanceof UsageError) throw new ConfirmRefused("invalid", "the change is not valid", [error.message.slice(0, 400)]);
    throw error;
  }
}
