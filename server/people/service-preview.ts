import { resolve } from "node:path";
import { parseConfig } from "./config.js";
import { ensureRequestState, generationOf } from "./request-state.js";
import { readSafeConfig, storedConfigValidates } from "./safe-config.js";
import { isPublicKey } from "./operator-signature.js";
import type { ChallengeOptions } from "./sign-challenge.js";
import type { QuerySystemctl } from "./service-diagnostics.js";
import { serviceSignCommand, issueFor } from "./service-sign.js";
import { readServiceTarget, type StatUnit, type TargetRefusal } from "./service-target.js";
import type { ServiceAction, ServiceRequest, TargetState } from "./service-request.js";
import { defaultConfigPath, type HostEnv } from "./store.js";

export type ServicePreview =
  | { state: "unavailable" | "unconfigured" | "unknown-person" | "busy" }
  | { state: "unsupported"; reason: TargetRefusal }
  | {
      state: "ready"; revision: string; person: string; action: ServiceAction; generation: number; activeState: TargetState["activeState"];
      /** Absent when no usable operator key is configured: then there is nothing to sign. */
      sign?: { expires: number; nonce: string; command: string; request: ServiceRequest };
      enforcement: "none";
    };

export interface ServicePreviewOptions extends ChallengeOptions {
  query: QuerySystemctl;
  statUnit?: StatUnit;
}

/**
 * What a restart or revoke request would be, for a plain shared person, with the command to sign it. It asks for nothing to
 * be done: nothing is started, stopped or changed on the host. The one thing it may write is the request state beside the
 * configuration (a random installation ID and no counters) the first time it is needed, because a request names it.
 */
export async function readServicePreview(
  env: HostEnv,
  input: { person: string; action: ServiceAction },
  options: ServicePreviewOptions,
): Promise<ServicePreview> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return { state: read.state };
  if (!storedConfigValidates(read.snapshot)) return { state: "unavailable" };
  const config = parseConfig(read.snapshot.raw);
  const person = config.people.find((p) => p.name === input.person);
  if (!person) return { state: "unknown-person" };
  const configPath = resolve(defaultConfigPath(env));
  try {
    const state = await ensureRequestState(configPath);
    const pending = Object.hasOwn(state.pending, person.name) ? state.pending[person.name] : undefined;
    if (pending && !(pending.status === "queued" && pending.action === "restart" && input.action === "revoke")) {
      return { state: "busy" };
    }
    const generation = generationOf(state, person.name);
    const target = await readServiceTarget(config, person, input.action, generation, options.query, options.statUnit);
    if (target.state !== "ready") return target;
    const operatorKey = read.snapshot.raw.operatorKey;
    let sign: Extract<ServicePreview, { state: "ready" }>["sign"];
    if (operatorKey && isPublicKey(operatorKey)) {
      const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
      const { expires, nonce } = issueFor(now, options.nonce);
      const request: ServiceRequest = {
        action: input.action, person: person.name, installationId: state.installationId, generation,
        revision: read.snapshot.revision, state: target.fingerprint, expires, nonce,
      };
      sign = { expires, nonce, command: serviceSignCommand(request), request };
    }
    return {
      state: "ready", revision: read.snapshot.revision, person: person.name, action: input.action, generation,
      activeState: target.activeState, ...(sign ? { sign } : {}), enforcement: "none",
    };
  } catch {
    return { state: "unavailable" };
  }
}
