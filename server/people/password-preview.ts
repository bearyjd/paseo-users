import { resolve } from "node:path";
import type { PasswordPreview, PasswordConfirmResult } from "../../shared/people.js";
import { parseConfig } from "./config.js";
import type { PasswordAction, SignRequest } from "./operator-signature.js";
import { confirmPasswordSigned, passwordFilesFor, readPasswordState } from "./password-rotate.js";
import { readSafeConfig, storedConfigValidates } from "./safe-config.js";
import { ConfirmRefused } from "./signed-confirm.js";
import { challengeFor, type ChallengeOptions } from "./sign-challenge.js";
import { defaultConfigPath, type HostEnv } from "./store.js";

/** Read-only: which password actions apply to a shared person now, with a sign command for each. Writes nothing; returns no path or secret. */
export async function readPasswordPreview(env: HostEnv, input: { person: string }, options?: ChallengeOptions): Promise<PasswordPreview> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return read;
  if (!storedConfigValidates(read.snapshot)) return { state: "unavailable" };
  const resolved = parseConfig(read.snapshot.raw);
  const person = resolved.people.find((p) => p.name === input.person);
  if (!person) return { state: "unknown-person" };
  const files = passwordFilesFor(person, resolved);
  if (!files) return { state: "unsupported" };
  try {
    const state = await readPasswordState(files);
    if (!state.ready) return { state: "unsupported" };
    const offer = (action: PasswordAction) => challengeFor(read.snapshot.raw.operatorKey, read.snapshot.revision, { action, person: person.name, state: state.token }, options);
    const sign = state.hasBackup ? { rollback: offer("password-rollback"), keep: offer("password-keep") } : { rotate: offer("password-rotate") };
    const present = Object.fromEntries(Object.entries(sign).filter(([, v]) => v !== undefined));
    return {
      state: "ready", revision: read.snapshot.revision, person: person.name, hasBackup: state.hasBackup,
      ...(Object.keys(present).length > 0 ? { sign: present } : {}), enforcement: "none",
    };
  } catch {
    return { state: "unsupported" };
  }
}

/** Apply a signed password action for the default CLI configuration. Any failure that is not a named refusal is "unavailable" with no text. */
export async function runPasswordConfirm(env: HostEnv, request: SignRequest, signature: string, options: { now?: () => number } = {}): Promise<PasswordConfirmResult> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return { state: "refused", reason: read.state };
  if (!storedConfigValidates(read.snapshot)) return { state: "refused", reason: "unavailable" };
  const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
  try {
    const result = await confirmPasswordSigned(resolve(defaultConfigPath(env)), request, signature, now);
    return { ...result, enforcement: "operator-signature" };
  } catch (error) {
    if (error instanceof ConfirmRefused) {
      return { state: "refused", reason: error.code, ...(error.issues.length > 0 ? { issues: error.issues.slice(0, 10).map((i) => i.slice(0, 400)) } : {}) };
    }
    return { state: "refused", reason: "unavailable" };
  }
}
