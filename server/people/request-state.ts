import { constants, type BigIntStats } from "node:fs";
import { chmod, open, rename, unlink } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { UsageError, withConfigLock } from "./store.js";

/**
 * The replay state, and the one pending request per person, for signed restart and revoke requests (design: docs/19).
 * The queue and claim steps in `service-queue.ts` share this file so that
 * claiming a request and advancing its generation are one atomic replacement.
 *
 * It holds one random installation ID, made once, and one counter per person (the request generation). A signed request
 * would carry both, so a request made for another installation, or for an earlier generation, is refused. Counters only
 * go up: nothing here removes a person or resets a counter, so a person removed and added again does not start over.
 *
 * It fails closed. A missing file makes a new installation ID (every earlier signature then names an ID that no longer
 * exists). A damaged, unsafe or oversized file is never repaired or replaced: the caller is told to stop, so the counters
 * cannot be rewound to a value an old signature already used. It retains the signed fields of queued requests. A process
 * running as the same Linux user can still edit the file (see T26 and T30 in the threat model).
 *
 * An older copy put back in place would rewind the counters under the same installation ID. Each write therefore records
 * the inode number and creation time of the file it is writing. A copy is a different file, or an existing file with
 * another file's record, so it reads as `restored`: nothing in it can be approved, and the next locked operation gives it a
 * new installation ID (`rebindLocked`). Putting a whole filesystem or disk image back keeps both values and is not detected.
 */
export const REQUEST_STATE_FILE = "request-state.json";
const MAX_FILE_BYTES = 64 * 1024;
const MAX_PEOPLE = 1000;
const PERSON = /^[a-z][a-z0-9_-]{0,31}$/;

export type RequestStateFailure = "missing" | "damaged" | "restored" | "stale" | "limit";

export const RESTORED_MESSAGE =
  "the request state is a restored copy, or was written by an earlier version: its queued requests no longer count, so preview again and sign a new request";

/** A refusal. The message names no file contents. A UsageError, so the CLI exits 2. */
export class RequestStateError extends UsageError {
  constructor(readonly failure: RequestStateFailure) {
    super(
      {
        missing: "the request state does not exist yet: nothing can be requested until it is created",
        damaged: "the request state is damaged or unsafe: it was left alone. Do not restore an older copy. Check any service you had a request running for, then move the file away: the next preview starts with a new installation ID, which no earlier signature names",
        restored: RESTORED_MESSAGE,
        stale: "the request is for an earlier generation: review the person again and request a new signature",
        limit: "the request state is full: no change was made",
      }[failure],
    );
    this.name = "RequestStateError";
  }
}

const HEX64 = /^[0-9a-f]{64}$/;

/** A verified request waiting to be claimed (`queued`, with its signature) or claimed and being carried out (`in-progress`, signature gone). */
const pendingSchema = z
  .object({
    action: z.enum(["restart", "revoke"]),
    status: z.enum(["queued", "in-progress"]),
    generation: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
    revision: z.string().regex(HEX64),
    state: z.string().regex(HEX64),
    expires: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    nonce: z.string().regex(/^[0-9a-f]{32}$/),
    signature: z.string().regex(/^[0-9a-f]{128}$/).optional(),
  })
  .strict()
  .refine((p) => (p.status === "queued") === (p.signature !== undefined), "only a queued request keeps its signature");
export type PendingRequest = z.infer<typeof pendingSchema>;

const stateSchema = z
  .object({
    version: z.literal(1),
    installationId: z.string().regex(/^[0-9a-f]{32}$/),
    generations: z.record(z.string().regex(PERSON), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1)),
    /** At most one per person, across both actions. */
    pending: z.record(z.string().regex(PERSON), pendingSchema).default({}),
  })
  .strict();
export type RequestState = z.infer<typeof stateSchema>;

/** What is on disk: the state, and which file it was written to. Absent in a file from 0.8.0, which reads as `restored`. */
const storedSchema = stateSchema.extend({ file: z.string().regex(/^\d{1,20}:\d{1,20}$/).optional() }).strict();

/** Inode number and creation time. Neither changes on write, chmod or rename, and no ordinary call can set the time. */
const fileIdentity = (info: BigIntStats): string => `${info.ino}:${info.birthtimeNs}`;

export const requestStatePath = (configPath: string): string => join(dirname(resolve(configPath)), REQUEST_STATE_FILE);

/** The current generation for a person: 0 when none has been used. Only meaningful for a state that was read intact. */
export const generationOf = (state: RequestState, person: string): number =>
  Object.hasOwn(state.generations, person) ? (state.generations[person] as number) : 0;

export type RequestStateRead =
  | { state: "ready"; value: RequestState }
  /** Intact, but not the file this was written to. The value may be out of date: never approve anything from it. */
  | { state: "restored"; value: RequestState }
  | { state: "missing" }
  | { state: "damaged" };

export async function readFileState(file: string): Promise<RequestStateRead> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "damaged" };
  }
  try {
    const info = await handle.stat({ bigint: true });
    const owner = typeof process.getuid === "function" ? BigInt(process.getuid()) : info.uid;
    if (!info.isFile() || info.size > BigInt(MAX_FILE_BYTES) || info.nlink !== 1n || (info.mode & 0o077n) !== 0n || info.uid !== owner) {
      return { state: "damaged" };
    }
    const parsed = storedSchema.safeParse(JSON.parse(await handle.readFile({ encoding: "utf8" })));
    if (!parsed.success || Object.keys(parsed.data.generations).length > MAX_PEOPLE || Object.keys(parsed.data.pending).length > MAX_PEOPLE) return { state: "damaged" };
    const { file: writtenTo, ...value } = parsed.data;
    return { state: writtenTo === fileIdentity(info) ? "ready" : "restored", value };
  } catch {
    return { state: "damaged" };
  } finally {
    await handle.close();
  }
}

/** Replace the file durably: the new bytes are on disk before the rename, and the rename is on disk before this returns. */
export async function writeState(file: string, value: RequestState): Promise<void> {
  if (Object.keys(value.generations).length > MAX_PEOPLE || Object.keys(value.pending).length > MAX_PEOPLE || !stateSchema.safeParse(value).success) {
    throw new RequestStateError("limit");
  }
  const dir = dirname(file);
  const tmp = join(dir, `.${basename(file)}-${randomUUID()}.tmp`);
  const out = await open(tmp, "wx", 0o600);
  try {
    try {
      const body = `${JSON.stringify({ ...value, file: fileIdentity(await out.stat({ bigint: true })) })}\n`;
      if (Buffer.byteLength(body) > MAX_FILE_BYTES) throw new RequestStateError("limit");
      await out.writeFile(body);
      await out.chmod(0o600);
      await out.sync();
    } finally {
      await out.close();
    }
    await rename(tmp, file);
    await chmod(file, 0o600);
    const directory = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/** Read without changing anything. Safe to call without the lock: the file is only ever replaced by rename. */
export const readRequestState = (configPath: string): Promise<RequestStateRead> => readFileState(requestStatePath(configPath));

const newInstallationId = (): string => randomBytes(16).toString("hex");

/**
 * Take over a restored state, under the configuration lock. A new installation ID refuses every signature made before now,
 * whatever the old counters say, so queued requests are dropped. An in-progress request stays: its outcome is still unknown.
 */
export async function rebindLocked(file: string, restored: RequestState): Promise<RequestState> {
  const pending = Object.fromEntries(Object.entries(restored.pending).filter(([, p]) => p.status === "in-progress"));
  const value: RequestState = { ...restored, installationId: newInstallationId(), pending };
  await writeState(file, value);
  return value;
}

/**
 * Create the state on first use and return it. A missing file makes a new random installation ID with no counters, and a
 * restored one gets a new ID too. A damaged file is never replaced: this throws `damaged` and leaves it in place.
 */
export async function ensureRequestState(configPath: string): Promise<RequestState> {
  return withConfigLock(configPath, async () => {
    const file = requestStatePath(configPath);
    const read = await readFileState(file);
    if (read.state === "ready") return read.value;
    if (read.state === "damaged") throw new RequestStateError("damaged");
    if (read.state === "restored") return rebindLocked(file, read.value);
    const value: RequestState = { version: 1, installationId: newInstallationId(), generations: {}, pending: {} };
    await writeState(file, value);
    return value;
  });
}

/**
 * Move a person from generation `expected` to the next one, under the configuration lock, and return the new number.
 * Refuses (and writes nothing) when the state is missing, damaged or restored, when the person's name is not valid, when another
 * request already advanced it (`stale`), or when the state is full. The new number is on disk before this returns, so a
 * caller that acts after it returns can never be replayed by a crash.
 */
export async function advanceGeneration(configPath: string, person: string, expected: number): Promise<number> {
  if (!PERSON.test(person) || !Number.isSafeInteger(expected) || expected < 0) throw new RequestStateError("stale");
  return withConfigLock(configPath, async () => {
    const file = requestStatePath(configPath);
    const read = await readFileState(file);
    if (read.state !== "ready") throw new RequestStateError(read.state);
    const current = generationOf(read.value, person);
    if (current !== expected) throw new RequestStateError("stale");
    if (current >= Number.MAX_SAFE_INTEGER - 1) throw new RequestStateError("limit");
    if (!Object.hasOwn(read.value.generations, person) && Object.keys(read.value.generations).length >= MAX_PEOPLE) {
      throw new RequestStateError("limit");
    }
    const next = current + 1;
    await writeState(file, { ...read.value, generations: { ...read.value.generations, [person]: next } });
    return next;
  });
}
