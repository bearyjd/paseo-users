import { checkSignRequest, isPasswordAction, SignatureError, type SignRequest } from "./operator-signature.js";

/**
 * The command the operator pastes on their own machine to sign a request. It is built only from validated values (lower-case
 * names and hostnames, hex, integers), so it is safe to paste, and `parseSignArgs` reads the same words back.
 */
export function signCommand(request: SignRequest): string {
  checkSignRequest(request);
  const c = request.change;
  const words = c.action === "hostnames"
    ? ["hostnames", c.person, ...(c.hostnames.length > 0 ? ["--hostnames", c.hostnames.join(",")] : ["--clear"])]
    : c.action === "add-shared"
      ? ["add-shared", c.name, ...(c.hostnames.length > 0 ? ["--hostnames", c.hostnames.join(",")] : []), ...(c.acknowledge ? ["--acknowledge-shared-history"] : [])]
      : [c.action, c.person, "--state", c.state];
  return ["paseo-users sign", ...words, "--revision", request.revision, "--expires", String(request.expires), "--nonce", request.nonce].join(" ");
}

const bad = (message: string): never => {
  throw new SignatureError("malformed", message);
};

/** Parse the words after `paseo-users sign` back into a request. Every flag may appear once; anything unknown is refused. */
export function parseSignArgs(args: readonly string[]): SignRequest {
  const [action, subject, ...rest] = args;
  if (!action || !subject || (action !== "hostnames" && action !== "add-shared" && !isPasswordAction(action))) {
    return bad("expected: sign hostnames <person> ..., sign add-shared <name> ... or sign password-rotate|password-rollback|password-keep <person> --state <hex> ...");
  }
  const seen = new Set<string>();
  let hostnames: string[] = [];
  let clear = false;
  let acknowledge = false;
  let revision = "";
  let expires = 0;
  let nonce = "";
  let state = "";
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] as string;
    if (seen.has(flag)) return bad(`${flag} was given twice`);
    seen.add(flag);
    const value = (): string => {
      const next = rest[++i];
      return next === undefined || next.startsWith("--") ? bad(`${flag} needs a value`) : next;
    };
    switch (flag) {
      case "--hostnames": hostnames = value().split(","); break;
      case "--clear": clear = true; break;
      case "--acknowledge-shared-history": acknowledge = true; break;
      case "--revision": revision = value(); break;
      case "--expires": { const v = value(); expires = /^[0-9]{1,12}$/.test(v) ? Number(v) : bad("--expires is not a unix time"); break; }
      case "--nonce": nonce = value(); break;
      case "--state": state = value(); break;
      default: return bad(`unknown flag ${flag}`);
    }
  }
  if (isPasswordAction(action)) {
    if (!seen.has("--state")) return bad("--state is required");
    if (hostnames.length > 0 || clear || acknowledge) return bad("a password change takes only --state, --revision, --expires and --nonce");
  } else {
    if (seen.has("--state")) return bad("--state only applies to password changes");
    if (action === "hostnames") {
      if (clear === (hostnames.length > 0)) return bad("give --hostnames <list> or --clear, not both and not neither");
    } else if (clear) {
      return bad("--clear only applies to hostnames");
    }
  }
  const request: SignRequest = {
    revision, expires, nonce,
    change: isPasswordAction(action)
      ? { action, person: subject, state }
      : action === "hostnames" ? { action, person: subject, hostnames: clear ? [] : hostnames } : { action, name: subject, hostnames, acknowledge },
  };
  checkSignRequest(request);
  return request;
}

/** The change in words, for the operator to read before signing. */
export function describeRequest(request: SignRequest): string[] {
  const c = request.change;
  const list = (h: string[]) => (h.length > 0 ? h.join(", ") : "none");
  const headline = c.action === "hostnames" ? `Set the hostnames of ${c.person} to: ${list(c.hostnames)}`
    : c.action === "add-shared" ? `Add the shared person ${c.name} (hostnames: ${list(c.hostnames)})`
    : c.action === "password-rotate" ? `Replace the daemon password of ${c.person} with a new random one. The old file is kept as a backup. The daemon keeps the old password until it is restarted.`
    : c.action === "password-rollback" ? `Put back the previous daemon password of ${c.person} from the backup. The daemon keeps whatever it loaded until it is restarted.`
    : `Keep the new daemon password of ${c.person} and delete the backup of the old one. You can no longer roll back.`;
  return [
    headline,
    ...(c.action === "add-shared" ? [c.acknowledge ? "It accepts the shared provider history trade-off for every shared person." : "It does not add the shared-history acknowledgement."] : []),
    `Applies only while the configuration is at revision ${request.revision.slice(0, 12)}…`,
    `Valid until ${new Date(request.expires * 1000).toISOString()}`,
  ];
}
