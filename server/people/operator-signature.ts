import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { HOSTNAME_ENTRY, MAX_HOSTNAMES, PERSON_NAME } from "./config.js";

/**
 * Operator signatures for People changes (option B in docs/16).
 *
 * The operator holds an Ed25519 private key on a machine that is NOT the Paseo host. The config stores only the public
 * key. A change is applied only with a signature over the exact change, the configuration revision it was previewed
 * against and an expiry, so a signature cannot be reused for another change, on another revision or later.
 *
 * What this does and does not do: a caller that holds only a daemon password, a pairing link or the local credential
 * cannot make the plugin write, because it cannot sign. It does NOT stop a program running as the host user, which can
 * already edit the 0600 config file (including the stored public key) directly. Keep the private key off the host.
 */

export const SIGNING_PREFIX = "paseo-users confirm v1";
/** The longest a signature request stays valid when the plugin issues it. */
export const REQUEST_LIFETIME_SECONDS = 300;
/** A request that claims to live longer than this from now is refused, whatever its signature says. */
export const MAX_LIFETIME_SECONDS = 3600;

export const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/;
export const SIGNATURE_HEX = /^[0-9a-f]{128}$/;
const REVISION_HEX = /^[0-9a-f]{64}$/;
const NONCE_HEX = /^[0-9a-f]{32}$/;
const STATE_HEX = /^[0-9a-f]{64}$/;
/** What the operator is asked to approve. */
export type SignedChange =
  | { action: "hostnames"; person: string; hostnames: string[] }
  | { action: "add-shared"; name: string; hostnames: string[]; acknowledge: boolean }
  /**
   * Rotate, roll back or keep a shared person's daemon password. `state` is a non-secret fingerprint of the password
   * file's identity (not its content), so a signature stops working once the file has changed.
   */
  | { action: PasswordAction; person: string; state: string };

export const PASSWORD_ACTIONS = ["password-rotate", "password-rollback", "password-keep"] as const;
export type PasswordAction = (typeof PASSWORD_ACTIONS)[number];
export const isPasswordAction = (action: string): action is PasswordAction => (PASSWORD_ACTIONS as readonly string[]).includes(action);

export interface SignRequest {
  /** The configuration revision the change was previewed against. */
  revision: string;
  change: SignedChange;
  /** Unix seconds. */
  expires: number;
  nonce: string;
}

export class SignatureError extends Error {
  constructor(readonly code: "malformed" | "expired" | "bad-signature" | "no-key", message: string) {
    super(message);
    this.name = "SignatureError";
  }
}

function checkHostnames(hostnames: readonly string[]): void {
  if (hostnames.length > MAX_HOSTNAMES) throw new SignatureError("malformed", "too many hostnames");
  for (const h of hostnames) {
    // "true" looks like a hostname but Paseo reads PASEO_HOSTNAMES=true as "allow every Host header".
    if (h === "true" || h.length > 253 || !HOSTNAME_ENTRY.test(h)) throw new SignatureError("malformed", "a hostname is not valid");
  }
}

/** Validate every field that reaches the message. Throws SignatureError("malformed") on anything unexpected. */
export function checkSignRequest(request: SignRequest): void {
  if (!REVISION_HEX.test(request.revision)) throw new SignatureError("malformed", "revision is not a SHA-256 hex digest");
  if (!NONCE_HEX.test(request.nonce)) throw new SignatureError("malformed", "nonce is not 16 bytes of hex");
  if (!Number.isSafeInteger(request.expires) || request.expires <= 0) throw new SignatureError("malformed", "expires is not a time");
  const c = request.change;
  if (c.action === "hostnames") {
    if (!PERSON_NAME.test(c.person)) throw new SignatureError("malformed", "person is not a valid name");
    checkHostnames(c.hostnames);
  } else if (c.action === "add-shared") {
    if (!PERSON_NAME.test(c.name)) throw new SignatureError("malformed", "name is not a valid name");
    checkHostnames(c.hostnames);
  } else if (isPasswordAction(c.action)) {
    if (!PERSON_NAME.test(c.person)) throw new SignatureError("malformed", "person is not a valid name");
    if (!STATE_HEX.test(c.state)) throw new SignatureError("malformed", "state is not a SHA-256 hex digest");
  } else {
    throw new SignatureError("malformed", "unknown action");
  }
}

/** The exact text that is signed. One field per line, in a fixed order, built only from validated values. */
export function signingMessage(request: SignRequest): Buffer {
  checkSignRequest(request);
  const c = request.change;
  const lines = [
    SIGNING_PREFIX,
    `action: ${c.action}`,
    `revision: ${request.revision}`,
    ...(c.action === "hostnames"
      ? [`person: ${c.person}`, `hostnames: ${c.hostnames.join(",")}`]
      : c.action === "add-shared"
        ? [`name: ${c.name}`, `hostnames: ${c.hostnames.join(",")}`, `acknowledge-shared-history: ${c.acknowledge ? "yes" : "no"}`]
        : [`person: ${c.person}`, `password-state: ${c.state}`]),
    `expires: ${request.expires}`,
    `nonce: ${request.nonce}`,
  ];
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

// The fixed DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow it.
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function publicKeyObject(hex: string) {
  if (!PUBLIC_KEY_HEX.test(hex)) throw new SignatureError("no-key", "the operator key is not 32 bytes of lower-case hex");
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}

/** True when `hex` is a well-formed Ed25519 public key. Never throws. */
export function isPublicKey(hex: string): boolean {
  try {
    publicKeyObject(hex);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check a signature. Order matters and every failure is a distinct code: no key → expired/too far ahead → signature.
 * `now` is unix seconds. Never throws anything but SignatureError.
 */
export function verifyRequest(publicKeyHex: string | undefined, request: SignRequest, signatureHex: string, now: number): void {
  if (!publicKeyHex) throw new SignatureError("no-key", "no operator key is configured, so changes cannot be signed");
  const message = signingMessage(request);
  if (request.expires <= now) throw new SignatureError("expired", "the signature request has expired");
  if (request.expires > now + MAX_LIFETIME_SECONDS) throw new SignatureError("malformed", "the request expires too far ahead");
  verifyBytes(publicKeyHex, message, signatureHex);
}

/** Check an Ed25519 signature over exact bytes. Throws SignatureError("bad-signature") unless it matches; never anything else. */
export function verifyBytes(publicKeyHex: string, message: Buffer, signatureHex: string): void {
  if (!SIGNATURE_HEX.test(signatureHex)) throw new SignatureError("bad-signature", "the signature is not 64 bytes of lower-case hex");
  let ok = false;
  try {
    ok = verify(null, message, publicKeyObject(publicKeyHex), Buffer.from(signatureHex, "hex"));
  } catch {
    ok = false;
  }
  if (!ok) throw new SignatureError("bad-signature", "the signature does not match");
}

/** Sign exact bytes with the operator's private key PEM. Returns 64 bytes as 128 hex characters. */
export const signBytes = (privateKeyPem: string, message: Buffer): string => sign(null, message, createPrivateKey(privateKeyPem)).toString("hex");

/** A fresh nonce for a signature request. */
export const newNonce = (): string => randomBytes(16).toString("hex");

/** Make a key pair. The private key is PKCS#8 PEM; the public key is the 32 raw bytes as hex, the form the config stores. */
export function generateOperatorKey(): { privateKeyPem: string; publicKeyHex: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyHex: spki.subarray(spki.length - 32).toString("hex"),
  };
}

/** The public key (hex) that belongs to a private key PEM. */
export function publicKeyOf(privateKeyPem: string): string {
  const spki = createPublicKey(createPrivateKey(privateKeyPem)).export({ format: "der", type: "spki" });
  return spki.subarray(spki.length - 32).toString("hex");
}

/** Sign a request with the operator's private key PEM. Returns 64 bytes as 128 hex characters. */
export function signRequest(privateKeyPem: string, request: SignRequest): string {
  return signBytes(privateKeyPem, signingMessage(request));
}
