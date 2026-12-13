import { isPublicKey, newNonce, REQUEST_LIFETIME_SECONDS, type SignedChange } from "./operator-signature.js";
import { signCommand } from "./sign-command.js";

/** Test seams: the clock (unix seconds) and the nonce source. */
export interface ChallengeOptions {
  now?: () => number;
  nonce?: () => string;
}

/**
 * The signature request that goes with a preview, or undefined when no usable operator key is configured (then the
 * screen offers the terminal command only). It reveals nothing but the change, the revision, an expiry and a nonce.
 */
export function challengeFor(
  operatorKey: string | undefined,
  revision: string,
  change: SignedChange,
  options: ChallengeOptions = {},
): { expires: number; nonce: string; command: string } | undefined {
  if (!operatorKey || !isPublicKey(operatorKey)) return undefined;
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  const request = { revision, change, expires: now + REQUEST_LIFETIME_SECONDS, nonce: (options.nonce ?? newNonce)() };
  try {
    return { expires: request.expires, nonce: request.nonce, command: signCommand(request) };
  } catch {
    return undefined;
  }
}
