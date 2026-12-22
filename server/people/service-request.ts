import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { ConfigError, PERSON_NAME, parseConfig, type ResolvedConfig } from "./config.js";
import { DEFAULT_ISOLATION } from "./isolation/registry.js";
import { MAX_LIFETIME_SECONDS, SignatureError, signBytes, verifyBytes } from "./operator-signature.js";
import { readRequestState, RESTORED_MESSAGE } from "./request-state.js";
import { readSafeConfigFile } from "./safe-config.js";
import { ConfirmRefused } from "./signed-confirm.js";
import { UsageError, withConfigLock } from "./store.js";

/**
 * The signed request for a restart or a revoke (design: docs/19). This file only builds, signs and checks the request.
 * The queue and claim call the check before persisting a request or granting a claim.
 *
 * The message has its own prefix, so a signature made for a People change (hostnames, add, password) cannot be used here
 * and the other way round. It names the installation, the person, the mode, the request generation, the configuration
 * revision and a fingerprint of the target's state, plus an expiry and a nonce. The nonce alone records no previous use;
 * the generation (`request-state.ts`) is what stops a replay.
 */
export const SERVICE_PREFIX = "paseo-users service request v1";
export const SERVICE_ACTIONS = ["restart", "revoke"] as const;
export type ServiceAction = (typeof SERVICE_ACTIONS)[number];

/** Only a plain shared person can be asked for. Written into the message so the mode is signed. */
export const SERVICE_MODE = "same-user";

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;

export interface ServiceRequest {
  action: ServiceAction;
  person: string;
  installationId: string;
  /** The person's request generation when the request was previewed. */
  generation: number;
  /** The configuration revision it was previewed against. */
  revision: string;
  /** SHA-256 fingerprint of the target's state, from `unitStateFingerprint`. */
  state: string;
  /** Unix seconds. */
  expires: number;
  nonce: string;
}

const malformed = (message: string): never => {
  throw new SignatureError("malformed", message);
};

/** Validate every field that reaches the message. Throws SignatureError("malformed") on anything unexpected. */
export function checkServiceRequest(request: ServiceRequest): void {
  if (!(SERVICE_ACTIONS as readonly string[]).includes(request.action)) malformed("unknown action");
  if (!PERSON_NAME.test(request.person)) malformed("person is not a valid name");
  if (!HEX32.test(request.installationId)) malformed("installation ID is not 16 bytes of hex");
  if (!Number.isSafeInteger(request.generation) || request.generation < 0) malformed("generation is not a count");
  if (!HEX64.test(request.revision)) malformed("revision is not a SHA-256 hex digest");
  if (!HEX64.test(request.state)) malformed("state is not a SHA-256 hex digest");
  if (!Number.isSafeInteger(request.expires) || request.expires <= 0) malformed("expires is not a time");
  if (!HEX32.test(request.nonce)) malformed("nonce is not 16 bytes of hex");
}

/** The exact text that is signed: one field per line in a fixed order, built only from validated values. */
export function serviceSigningMessage(request: ServiceRequest): Buffer {
  checkServiceRequest(request);
  const lines = [
    SERVICE_PREFIX,
    `action: ${request.action}`,
    `installation: ${request.installationId}`,
    `person: ${request.person}`,
    `mode: ${SERVICE_MODE}`,
    `generation: ${request.generation}`,
    `revision: ${request.revision}`,
    `state: ${request.state}`,
    `expires: ${request.expires}`,
    `nonce: ${request.nonce}`,
  ];
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

/** Sign a request with the operator's private key PEM. Returns 64 bytes as 128 hex characters. */
export const signServiceRequest = (privateKeyPem: string, request: ServiceRequest): string =>
  signBytes(privateKeyPem, serviceSigningMessage(request));

/**
 * Check a signature. Order matters and every failure is a distinct code: no key → expired or too far ahead → signature.
 * `now` is unix seconds. Never throws anything but SignatureError.
 */
export function verifyServiceRequest(publicKeyHex: string | undefined, request: ServiceRequest, signatureHex: string, now: number): void {
  if (!publicKeyHex) throw new SignatureError("no-key", "no operator key is configured, so requests cannot be signed");
  const message = serviceSigningMessage(request);
  if (request.expires <= now) throw new SignatureError("expired", "the request has expired");
  if (request.expires > now + MAX_LIFETIME_SECONDS) throw new SignatureError("malformed", "the request expires too far ahead");
  verifyBytes(publicKeyHex, message, signatureHex);
}

/** What the fingerprint is built from. Every field is a short, validated value; none is a secret, a path to one, or file content. */
export interface TargetState {
  generation: number;
  /** The unit's fragment path and modification time (unix milliseconds), as the service manager reports them. */
  unitPath: string;
  unitMtimeMs: number;
  activeState: "active" | "inactive" | "failed" | "activating" | "deactivating";
  /** The T28 fingerprint of the person's credential files (identity only, never content), or "absent". */
  fileIdentity: string;
}

/** SHA-256 over a fixed encoding of the target's state. Throws SignatureError("malformed") for a value it does not accept. */
export function unitStateFingerprint(state: TargetState): string {
  if (!Number.isSafeInteger(state.generation) || state.generation < 0) malformed("generation is not a count");
  if (!/^\/[A-Za-z0-9._@\/+:-]{1,512}$/.test(state.unitPath) || state.unitPath.includes("..")) malformed("unit path is not accepted");
  if (!Number.isSafeInteger(state.unitMtimeMs) || state.unitMtimeMs < 0) malformed("unit time is not a time");
  if (!["active", "inactive", "failed", "activating", "deactivating"].includes(state.activeState)) malformed("unit state is not accepted");
  if (state.fileIdentity !== "absent" && !HEX64.test(state.fileIdentity)) malformed("file identity is not a SHA-256 hex digest");
  const text = ["paseo-users target state v1", `generation: ${state.generation}`, `unit: ${state.unitPath}`, `unit-mtime-ms: ${state.unitMtimeMs}`, `active: ${state.activeState}`, `files: ${state.fileIdentity}`].join("\n");
  return createHash("sha256").update(`${text}\n`).digest("hex");
}

/** Reads the target's live fingerprint for a person at the request's generation, or undefined when it cannot be checked. Runs under the configuration lock, after the generation has been checked. */
export type ReadTargetState = (person: string, generation: number, config: ResolvedConfig) => Promise<string | undefined>;

const invalid = (issue: string): never => {
  throw new ConfirmRefused("invalid", "the request is not valid", [issue]);
};

/**
 * Decide, under the configuration lock and against one read of the files, whether a signed request may go on. Returns
 * nothing and changes nothing by itself.
 *
 * Order: the revision must still match, then the signature (so an unsigned caller learns nothing about the installation,
 * the generation or the person), then installation, generation, the person and mode, and last the target's live state.
 * A missing or damaged request state, an unknown or non-shared person, a target that cannot be read, and any mismatch
 * all refuse. `now` is unix seconds.
 */
export async function checkServiceRequestAtLock(
  configPath: string,
  request: ServiceRequest,
  signature: string,
  now: number,
  readTarget: ReadTargetState,
): Promise<void> {
  const path = resolve(configPath);
  try {
    await withConfigLock(path, () => checkServiceRequestLocked(path, request, signature, now, readTarget));
  } catch (error) {
    throw asRefusal(error);
  }
}

/** Map anything a check can throw to a named refusal; an error that is not a refusal is passed on unchanged. */
export function asRefusal(error: unknown): unknown {
  if (error instanceof ConfirmRefused) return error;
  if (error instanceof SignatureError) return new ConfirmRefused(error.code, error.message);
  if (error instanceof ConfigError) return new ConfirmRefused("invalid", "the request is not valid", error.issues.slice(0, 10).map((i) => i.slice(0, 400)));
  if (error instanceof UsageError) return new ConfirmRefused("invalid", "the request is not valid", [error.message.slice(0, 400)]);
  return error;
}

/** The checks of `checkServiceRequestAtLock` for a caller that already holds the configuration lock. Throws the raw error; wrap with `asRefusal`. */
export async function checkServiceRequestLocked(
  path: string,
  request: ServiceRequest,
  signature: string,
  now: number,
  readTarget: ReadTargetState,
): Promise<void> {
  checkServiceRequest(request);
  const read = await readSafeConfigFile(path);
  if (read.state !== "ready") return invalid("the configuration is unavailable");
  const config = read.snapshot;
  if (config.revision !== request.revision) throw new ConfirmRefused("stale", "the configuration changed since the preview: review it again");
  verifyServiceRequest(config.raw.operatorKey, request, signature, now);
  const stored = await readRequestState(path);
  if (stored.state === "restored") throw new ConfirmRefused("stale", RESTORED_MESSAGE);
  if (stored.state !== "ready") return invalid("the request state is missing or damaged");
  if (stored.value.installationId !== request.installationId) throw new ConfirmRefused("stale", "the request is for another installation");
  const current = Object.hasOwn(stored.value.generations, request.person) ? (stored.value.generations[request.person] as number) : 0;
  if (current !== request.generation) throw new ConfirmRefused("stale", "the request is for an earlier generation");
  const resolved = parseConfig(config.raw);
  const person = resolved.people.find((p) => p.name === request.person);
  if (!person) return invalid("no such person");
  if (person.isolation !== DEFAULT_ISOLATION || person.install !== undefined) return invalid("only a plain shared person can be requested");
  const live = await readTarget(request.person, request.generation, resolved);
  if (live === undefined) return invalid("the target cannot be checked");
  if (live !== request.state) throw new ConfirmRefused("stale", "the target changed since the preview");
}
