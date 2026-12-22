import { resolve } from "node:path";
import { PERSON_NAME } from "./config.js";
import { generationOf, readFileState, rebindLocked, requestStatePath, RESTORED_MESSAGE, writeState, type PendingRequest, type RequestState } from "./request-state.js";
import { ConfirmRefused } from "./signed-confirm.js";
import { asRefusal, checkServiceRequestLocked, type ReadTargetState, type ServiceAction, type ServiceRequest } from "./service-request.js";
import { withConfigLock } from "./store.js";

/**
 * Queue and claim for signed restart and revoke requests (design: docs/19, "From signature to terminal"). It runs nothing:
 * it only moves a verified request through three states in `request-state.json`, one atomic replacement at a time.
 *
 *   queue   verify the request, then keep it as the person's one pending request (`queued`, signature kept).
 *   claim   verify it again against live state, then in ONE write drop the signature, mark it `in-progress` and advance the
 *           person's generation. Only the caller whose claim returned may act, and the same request can never be claimed twice.
 *   clear   after you have checked the outcome yourself, remove an `in-progress` request.
 *   discard remove a `queued` request and advance the generation, so its signature cannot be used later.
 *
 * A crash after a claim leaves the request `in-progress`, which blocks new requests for that person until you clear it. It
 * is never retried here. A restored copy of the file gets a new installation ID and an empty queue on the first of these
 * calls, which is then refused, so nothing an older copy holds is ever acted on. Everything runs under the configuration
 * lock, against one read of the files, and fails closed.
 */

const refuse = (code: ConfirmRefused["code"], message: string): never => {
  throw new ConfirmRefused(code, message);
};

const pendingOf = (state: RequestState, person: string): PendingRequest | undefined =>
  Object.hasOwn(state.pending, person) ? (state.pending[person] as PendingRequest) : undefined;

/** The state, under the lock. A restored copy is taken over first, then refused: the caller has to look again. */
async function readReady(path: string): Promise<RequestState> {
  const file = requestStatePath(path);
  const read = await readFileState(file);
  if (read.state === "restored") {
    await rebindLocked(file, read.value);
    return refuse("stale", RESTORED_MESSAGE);
  }
  if (read.state !== "ready") return refuse("invalid", "the request state is missing or damaged");
  return read.value;
}

const withoutPending = (state: RequestState, person: string): Record<string, PendingRequest> => {
  const { [person]: _gone, ...rest } = state.pending;
  return rest;
};

function checkPerson(person: string): void {
  if (!PERSON_NAME.test(person)) refuse("malformed", "person is not a valid name");
}

/**
 * Verify a signed request and keep it as the person's pending request. Changes nothing when it refuses. A person has at most
 * one pending request: a second one is refused, except that a revoke replaces a restart that is still only queued (the
 * restart can then never be claimed, and claiming the revoke advances the generation past it).
 */
export async function queueServiceRequest(
  configPath: string,
  request: ServiceRequest,
  signature: string,
  now: number | (() => number),
  readTarget: ReadTargetState,
): Promise<void> {
  const path = resolve(configPath);
  try {
    await withConfigLock(path, async () => {
      await checkServiceRequestLocked(path, request, signature, typeof now === "function" ? now() : now, readTarget);
      const state = await readReady(path);
      const existing = pendingOf(state, request.person);
      if (existing && !(existing.status === "queued" && existing.action === "restart" && request.action === "revoke")) {
        return refuse("invalid", "a request is already pending for this person: wait for it, discard it or clear it first");
      }
      const entry: PendingRequest = {
        action: request.action, status: "queued", generation: request.generation, revision: request.revision,
        state: request.state, expires: request.expires, nonce: request.nonce, signature,
      };
      await writeState(requestStatePath(path), { ...state, pending: { ...state.pending, [request.person]: entry } });
    });
  } catch (error) {
    throw asRefusal(error);
  }
}

/** What a successful claim hands the one caller that may act. */
export interface Claim {
  action: ServiceAction;
  person: string;
  /** The generation after the claim. */
  generation: number;
}

/**
 * Take a queued request. Every check is repeated against live state (revision, signature, expiry, installation, generation,
 * person, mode, target), then one write drops the signature, marks it `in-progress` and advances the generation. Refuses and
 * changes nothing otherwise. The caller must act only on a returned claim, and report the result by `clearServiceRequest`.
 */
export async function claimServiceRequest(configPath: string, person: string, now: number, readTarget: ReadTargetState): Promise<Claim> {
  return claimAtLock(configPath, person, () => now, readTarget);
}

async function claimAtLock(
  configPath: string,
  person: string,
  now: () => number,
  readTarget: ReadTargetState,
  consume?: { action: ServiceAction; run: (claim: Claim) => Promise<boolean> },
): Promise<Claim> {
  const path = resolve(configPath);
  try {
    checkPerson(person);
    return await withConfigLock(path, async () => {
      const state = await readReady(path);
      const pending = pendingOf(state, person);
      if (pending?.status === "in-progress") {
        return refuse("invalid", "an earlier request was started and its outcome is unknown: check the service and credential state, then clear it");
      }
      if (!pending || pending.signature === undefined) return refuse("invalid", "nothing is queued for this person");
      if (consume && consume.action !== pending.action) return refuse("stale", "the queued action changed; list the requests again");
      const request: ServiceRequest = {
        action: pending.action, person, installationId: state.installationId, generation: pending.generation,
        revision: pending.revision, state: pending.state, expires: pending.expires, nonce: pending.nonce,
      };
      await checkServiceRequestLocked(path, request, pending.signature, now(), readTarget);
      if (request.expires <= now()) return refuse("expired", "the request expired while checking the target");
      const next = generationOf(state, person) + 1;
      const { signature: _dropped, ...rest } = pending;
      const claimed: RequestState = {
        ...state,
        generations: { ...state.generations, [person]: next },
        pending: { ...state.pending, [person]: { ...rest, status: "in-progress" } },
      };
      await writeState(requestStatePath(path), claimed);
      const claim = { action: pending.action, person, generation: next };
      if (consume && await consume.run(claim)) {
        await writeState(requestStatePath(path), { ...claimed, pending: withoutPending(claimed, person) });
      }
      return claim;
    });
  } catch (error) {
    throw asRefusal(error);
  }
}

/** Hold the lock through execution and verification. An error or unknown result leaves the claim in progress. */
export function consumeServiceRequest(
  configPath: string, person: string, action: ServiceAction, now: () => number, readTarget: ReadTargetState,
  run: (claim: Claim) => Promise<boolean>,
): Promise<Claim> {
  return claimAtLock(configPath, person, now, readTarget, { action, run });
}

/** Invalidate all affected approvals in one write. The caller holds the configuration lock through the change. */
export async function invalidateServiceApprovalsLocked(configPath: string, people: readonly string[]): Promise<void> {
  if (!people.length) return;
  people.forEach(checkPerson);
  const file = requestStatePath(configPath);
  const read = await readFileState(file);
  if (read.state === "missing") return;
  if (read.state === "damaged") return refuse("invalid", "the request state is damaged; resolve it before changing these services");
  const state = read.state === "restored" ? await rebindLocked(file, read.value) : read.value;
  const inProgress = people.find((person) => pendingOf(state, person)?.status === "in-progress");
  if (inProgress !== undefined) {
    return refuse("invalid", `a service request is in progress for ${inProgress}; verify its outcome and clear it first`);
  }
  const generations = { ...state.generations };
  const pending = { ...state.pending };
  for (const person of people) {
    generations[person] = generationOf(state, person) + 1;
    delete pending[person];
  }
  await writeState(file, { ...state, generations, pending });
}

/** Remove a request that is still only queued, and advance the generation so its signature can never be used. */
export async function discardServiceRequest(configPath: string, person: string): Promise<void> {
  const path = resolve(configPath);
  try {
    checkPerson(person);
    await withConfigLock(path, async () => {
      const state = await readReady(path);
      const pending = pendingOf(state, person);
      if (!pending || pending.status !== "queued") return refuse("invalid", "no queued request to discard for this person");
      await writeState(requestStatePath(path), {
        ...state,
        generations: { ...state.generations, [person]: generationOf(state, person) + 1 },
        pending: withoutPending(state, person),
      });
    });
  } catch (error) {
    throw asRefusal(error);
  }
}

/** Remove a claimed request once you have checked the result yourself. The generation was already advanced by the claim. */
export async function clearServiceRequest(configPath: string, person: string): Promise<void> {
  const path = resolve(configPath);
  try {
    checkPerson(person);
    await withConfigLock(path, async () => {
      const state = await readReady(path);
      const pending = pendingOf(state, person);
      if (!pending || pending.status !== "in-progress") return refuse("invalid", "no claimed request to clear for this person");
      await writeState(requestStatePath(path), { ...state, pending: withoutPending(state, person) });
    });
  } catch (error) {
    throw asRefusal(error);
  }
}

/** The pending request for each person, without its signature, for showing as "Requested" or "In progress". */
export async function listServiceRequests(configPath: string): Promise<Array<{ person: string; action: ServiceAction; status: "queued" | "in-progress"; expires: number }>> {
  const read = await readFileState(requestStatePath(resolve(configPath)));
  if (read.state === "missing" || read.state === "damaged") return [];
  // A queued request in a restored copy can never be claimed, so it is not shown as waiting.
  const shown = Object.entries(read.value.pending).filter(([, p]) => read.state === "ready" || p.status === "in-progress");
  return shown.map(([person, p]) => ({ person, action: p.action, status: p.status, expires: p.expires }));
}
