import { SignatureError, newNonce, REQUEST_LIFETIME_SECONDS } from "./operator-signature.js";
import { SERVICE_ACTIONS, checkServiceRequest, type ServiceAction, type ServiceRequest } from "./service-request.js";

/**
 * The command the operator pastes on their own machine to sign a restart or revoke request, read back by `parseServiceSignArgs`.
 * It is built only from validated values (lower-case names, hex, integers), so it is safe to paste.
 */
export function serviceSignCommand(request: ServiceRequest): string {
  checkServiceRequest(request);
  return [
    "paseo-users sign", request.action, request.person,
    "--installation", request.installationId, "--generation", String(request.generation), "--revision", request.revision,
    "--state", request.state, "--expires", String(request.expires), "--nonce", request.nonce,
  ].join(" ");
}

export const isServiceAction = (word: string | undefined): word is ServiceAction => (SERVICE_ACTIONS as readonly string[]).includes(word ?? "");

const bad = (message: string): never => {
  throw new SignatureError("malformed", message);
};

/** Parse the words after `paseo-users sign restart|revoke` (the action first) back into a request. Every flag is required, once. */
export function parseServiceSignArgs(args: readonly string[]): ServiceRequest {
  const [action, person, ...rest] = args;
  if (!isServiceAction(action) || !person) return bad("expected: sign restart|revoke <person> --installation <hex> --generation <n> --revision <hex> --state <hex> --expires <unix> --nonce <hex>");
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] as string;
    if (!["--installation", "--generation", "--revision", "--state", "--expires", "--nonce"].includes(flag)) return bad(`unknown flag ${flag}`);
    if (values.has(flag)) return bad(`${flag} was given twice`);
    const value = rest[++i];
    if (value === undefined || value.startsWith("--")) return bad(`${flag} needs a value`);
    values.set(flag, value);
  }
  const need = (flag: string): string => values.get(flag) ?? bad(`${flag} is required`);
  const count = (flag: string): number => (/^[0-9]{1,16}$/.test(need(flag)) ? Number(need(flag)) : bad(`${flag} is not a number`));
  const request: ServiceRequest = {
    action, person, installationId: need("--installation"), generation: count("--generation"), revision: need("--revision"),
    state: need("--state"), expires: count("--expires"), nonce: need("--nonce"),
  };
  checkServiceRequest(request);
  return request;
}

/** The request in words, for the operator to read before signing. */
export function describeServiceRequest(request: ServiceRequest): string[] {
  const headline = request.action === "restart"
    ? `Ask for a restart of the daemon service of the shared person ${request.person}. It interrupts their running agents and loads the settings the service has installed. You restart it yourself from your terminal; this only records the request.`
    : `Ask for ${request.person} to be revoked: stop and disable their service and replace their password. You review and apply the revoke plan yourself in your terminal; this only records the request. It does not end every session or process, and it does not undo access to shared files.`;
  return [
    headline,
    `Applies only while the configuration is at revision ${request.revision.slice(0, 12)}… and this is request number ${request.generation + 1} for this person`,
    `Valid until ${new Date(request.expires * 1000).toISOString()}`,
  ];
}

/** A fresh expiry and nonce for a request the plugin issues. `now` is unix seconds. */
export const issueFor = (now: number, nonce: () => string = newNonce): { expires: number; nonce: string } => ({ expires: now + REQUEST_LIFETIME_SECONDS, nonce: nonce() });
