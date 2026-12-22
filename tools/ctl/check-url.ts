import { lookup as systemLookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { z } from "zod";
import { HOSTNAME_ENTRY } from "../../server/people/config.js";
import { UsageError } from "../../server/people/store.js";

/**
 * One unauthenticated GET of a person's public URL, and what the answer means. It sends no password, cookie or token,
 * follows no redirect and reads a bounded amount. Everything the other end says is untrusted.
 */

export const HEALTH_PATH = "/api/health";
const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 4096;
const MAX_HEADER_BYTES = 16_384;
const MAX_SHOWN = 120;

/** Test seams. The CLI wiring leaves them all unset. */
export interface UrlCheckNet {
  lookup?: LookupFunction;
  ca?: string;
  timeoutMs?: number;
}

export interface UrlTarget {
  host: string;
  port: number;
  secure: boolean;
}

export type UrlResult =
  | "reachable"
  | "invalid-host"
  | "tls-failure"
  | "dns-failure"
  | "timeout"
  | "redirect"
  | "no-connection"
  | "other-answer";

export interface UrlCheck {
  result: UrlResult;
  /** Plain explanation. Any remote text in it has been through `sanitize`. */
  detail: string;
}

const HEALTH = z.object({ status: z.literal("ok"), timestamp: z.string() });
const BAD_HOST = z.object({ error: z.literal("Invalid Host header") });

/** Printable ASCII only, so remote text cannot move the cursor, recolor the terminal or forge a line. Bounded. */
export function sanitize(text: string): string {
  const flat = text.replace(/\s+/g, " ").replace(/[^\x20-\x7e]/g, "?").trim();
  return flat.length > MAX_SHOWN ? `${flat.slice(0, MAX_SHOWN)}...` : flat;
}

/** A configured entry is an exact hostname, or ".suffix", which covers the suffix itself and every subdomain. */
const covers = (entry: string, host: string): boolean =>
  entry.startsWith(".") ? host === entry.slice(1) || host.endsWith(entry) : host === entry;

/** The host to request. Only a host the person's own hostnames allow is ever returned. */
export function chooseHost(person: string, hostnames: readonly string[], asked: string | undefined): string {
  if (hostnames.length === 0) {
    throw new UsageError(`${person} has no public hostnames. Set them first: paseo-users hostnames ${person} --set <host>`);
  }
  if (asked === undefined) {
    const exact = hostnames.filter((h) => !h.startsWith("."));
    if (exact.length === 1 && hostnames.length === 1) return exact[0] as string;
    throw new UsageError(`say which host to check with --host <host>. ${person}'s hostnames: ${hostnames.join(", ")}`);
  }
  const plain = !asked.startsWith(".") && asked.length <= 253 && HOSTNAME_ENTRY.test(asked);
  if (!plain || !hostnames.some((entry) => covers(entry, asked))) {
    throw new UsageError(`refusing: ${JSON.stringify(sanitize(asked))} is not allowed by ${person}'s hostnames (${hostnames.join(", ")})`);
  }
  return asked;
}

export const urlOf = (t: UrlTarget): string =>
  `${t.secure ? "https" : "http"}://${t.host}${t.port === (t.secure ? 443 : 80) ? "" : `:${t.port}`}${HEALTH_PATH}`;

const json = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Where a redirect points, without user info, query or fragment: those can carry one-time sign-in values. */
function redirectTarget(location: string | undefined, base: string): string {
  if (location === undefined) return "no Location header";
  let to: URL;
  try {
    to = new URL(location, base);
  } catch {
    return "an unreadable Location header";
  }
  return to.protocol === "http:" || to.protocol === "https:" ? sanitize(`${to.origin}${to.pathname}`) : sanitize(`a ${to.protocol} URL`);
}

function answered(status: number, body: string, truncated: boolean): UrlCheck {
  const parsed = truncated ? undefined : json(body);
  if (status === 200 && HEALTH.safeParse(parsed).success) {
    return {
      result: "reachable",
      detail: "a Paseo health answer came back. Every Paseo daemon answers this the same way, so it does not show that this is their daemon: check where your proxy sends the name.",
    };
  }
  if (status === 403 && BAD_HOST.safeParse(parsed).success) {
    return {
      result: "invalid-host",
      detail: "the daemon refused the Host header (403 Invalid Host header). Check the name is in their hostnames, that the unit was applied and the daemon restarted since, and that your proxy sends this name as Host.",
    };
  }
  const shown = sanitize(body);
  const said = shown ? ` The answer starts (remote text): ${JSON.stringify(shown)}` : "";
  const size = truncated ? ` The answer is over ${MAX_BODY_BYTES} bytes; the rest was not read.` : "";
  return {
    result: "other-answer",
    detail: `HTTP ${status}, which is not a Paseo health answer. A proxy error page, a sign-in page or another service may be answering.${size}${said}`,
  };
}

export function checkUrl(target: UrlTarget, net: UrlCheckNet = {}): Promise<UrlCheck> {
  const timeoutMs = net.timeoutMs ?? TIMEOUT_MS;
  return new Promise((resolve) => {
    let stage: "resolving the name" | "connecting" | "in the TLS handshake" | "waiting for the answer" = isIP(target.host) ? "connecting" : "resolving the name";
    let dnsFailed = false;
    let done = false;
    // Wrapped so a failure is known to be the lookup's, whatever its error code says.
    const resolver: LookupFunction = net.lookup ?? systemLookup;
    const lookup: LookupFunction = (hostname, lookupOptions, callback) => {
      resolver(hostname, lookupOptions, (error, address, family) => {
        if (error) dnsFailed = true;
        else stage = "connecting";
        callback(error, address, family);
      });
    };
    const options = {
      host: target.host,
      port: target.port,
      path: HEALTH_PATH,
      method: "GET",
      // A fresh connection: no shared agent, so no environment proxy and no reused socket.
      agent: false,
      maxHeaderSize: MAX_HEADER_BYTES,
      headers: { accept: "application/json", "user-agent": "paseo-users-check-url" },
      lookup,
    };
    const req = target.secure
      // Verification is stated here so NODE_TLS_REJECT_UNAUTHORIZED=0 cannot turn it off.
      ? httpsRequest({ ...options, rejectUnauthorized: true, ...(net.ca ? { ca: net.ca } : {}) })
      : httpRequest(options);
    const finish = (check: UrlCheck): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(check);
    };
    // One deadline for the whole exchange: an answer sent a byte at a time does not extend it.
    const timer = setTimeout(() => finish({ result: "timeout", detail: `no complete answer in ${timeoutMs} ms; stopped while ${stage}.` }), timeoutMs);

    req.on("socket", (socket) => {
      socket.once("connect", () => { stage = target.secure ? "in the TLS handshake" : "waiting for the answer"; });
      socket.once("secureConnect", () => { stage = "waiting for the answer"; });
    });

    req.on("error", (error: NodeJS.ErrnoException) => {
      // Only the error code is shown: a message can quote the certificate or the response.
      const code = sanitize(error.code ?? "unknown error");
      if (dnsFailed) return finish({ result: "dns-failure", detail: `the name did not resolve on this machine (${code}).` });
      if (stage === "in the TLS handshake") {
        return finish({
          result: "tls-failure",
          detail: `the TLS handshake failed (${code}). Check the certificate covers this name, is in date and has its full chain. A private CA is trusted only if NODE_EXTRA_CA_CERTS names it.`,
        });
      }
      if (stage === "waiting for the answer") {
        return finish({ result: "other-answer", detail: `it accepted the connection but did not send a usable HTTP answer (${code}).` });
      }
      return finish({ result: "no-connection", detail: `could not connect (${code}). Check the proxy or tunnel is running and the port is right.` });
    });

    req.on("response", (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        return finish({
          result: "redirect",
          detail: `HTTP ${status} to ${redirectTarget(res.headers.location, urlOf(target))} (not followed). The app needs the daemon at this name without a redirect.`,
        });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const body = () => Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString("utf8");
      res.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > MAX_BODY_BYTES) finish(answered(status, body(), true));
      });
      res.on("end", () => finish(answered(status, body(), false)));
      res.on("error", () => undefined);
      res.on("close", () => {
        if (!res.complete) finish({ result: "other-answer", detail: `HTTP ${status}, and the connection closed before the answer was complete.` });
      });
    });

    req.end();
  });
}
