import { mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { AuditEventSchema, type AuditEvent, type AuditEventType } from "../../shared/model.js";
import type { Clock } from "./clock.js";

export interface AuditLog {
  record(
    type: AuditEventType,
    fields?: { actorId?: string | null; targetId?: string | null; detail?: AuditEvent["detail"] },
  ): Promise<void>;
  list(options?: { limit?: number; type?: AuditEventType }): Promise<AuditEvent[]>;
}

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const NEWLINE = 10;
const pending = new Map<string, Promise<void>>();

/** Read at most the requested tail, dropping a partial line at the start. */
async function readTail(file: FileHandle, size: number, maxBytes: number): Promise<Buffer> {
  if (maxBytes === 0) return Buffer.alloc(0);
  // Include the preceding byte to recognize when the first retained line starts at the boundary.
  const start = Math.max(0, size - maxBytes - 1);
  const buffer = Buffer.alloc(size - start);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  const tail = buffer.subarray(0, offset);
  if (size <= maxBytes) return tail;
  const boundary = tail.indexOf(NEWLINE);
  return boundary === -1 ? Buffer.alloc(0) : tail.subarray(boundary + 1);
}

/** Bounded JSON Lines, mode 0600. Like the account store, one process owns the files. */
export function createFileAuditLog(path: string, clock: Clock, { maxBytes = DEFAULT_MAX_BYTES } = {}): AuditLog {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX_BYTES) {
    throw new RangeError(`Audit retention must be between 1 and ${DEFAULT_MAX_BYTES} bytes`);
  }
  const logPath = resolve(path);

  async function withLog<T>(task: (file: FileHandle, size: number) => Promise<T>): Promise<T> {
    const operation = (pending.get(logPath) ?? Promise.resolve()).then(async () => {
      await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
      const file = await open(logPath, "a+", 0o600);
      try {
        const { mode, size } = await file.stat();
        if ((mode & 0o777) !== 0o600) await file.chmod(0o600);
        return await task(file, size);
      } finally {
        await file.close();
      }
    });
    const done = operation.then(() => {}, () => {});
    pending.set(logPath, done);
    try {
      return await operation;
    } finally {
      if (pending.get(logPath) === done) pending.delete(logPath);
    }
  }

  return {
    async record(type, fields = {}) {
      const event = AuditEventSchema.parse({
        at: clock.now().toISOString(),
        type,
        actorId: fields.actorId ?? null,
        targetId: fields.targetId ?? null,
        detail: fields.detail ?? {},
      });
      const line = `${JSON.stringify(event)}\n`;
      const bytes = Buffer.byteLength(line);
      if (bytes > maxBytes) throw new RangeError("Audit record exceeds the retention limit");

      await withLog(async (file, size) => {
        const last = Buffer.alloc(1);
        if (size > 0) await file.read(last, 0, 1, size - 1);
        const separator = size > 0 && last[0] !== NEWLINE ? "\n" : "";
        if (size + separator.length + bytes <= maxBytes) {
          await file.appendFile(separator + line);
          return;
        }

        // Retain the newest complete lines and leave room for future appends.
        const available = Math.max(0, maxBytes - bytes - separator.length);
        const tail = await readTail(file, size, Math.min(Math.floor(maxBytes / 2), available));
        const staging = `${logPath}.compact.tmp`;
        await rm(staging, { force: true });
        const replacement = await open(staging, "wx", 0o600);
        try {
          try {
            const entry = Buffer.from((tail.length ? separator : "") + line);
            await replacement.writeFile(Buffer.concat([tail, entry]));
            await replacement.sync();
          } finally {
            await replacement.close();
          }
          await rename(staging, logPath);
        } catch (error) {
          await rm(staging, { force: true }).catch(() => {});
          throw error;
        }
      });
    },
    async list(options = {}) {
      const text = (await withLog((file, size) => readTail(file, size, maxBytes))).toString("utf8");
      const events: AuditEvent[] = [];
      for (const line of text.split("\n")) {
        if (!line) continue;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          continue;
        }
        const parsed = AuditEventSchema.safeParse(value);
        if (parsed.success && (!options.type || parsed.data.type === options.type)) events.push(parsed.data);
      }
      return events.slice(-(options.limit ?? 200)).reverse();
    },
  };
}

export function createMemoryAuditLog(clock: Clock): AuditLog & { events: AuditEvent[] } {
  const events: AuditEvent[] = [];
  return {
    events,
    async record(type, fields = {}) {
      events.push(
        AuditEventSchema.parse({
          at: clock.now().toISOString(),
          type,
          actorId: fields.actorId ?? null,
          targetId: fields.targetId ?? null,
          detail: fields.detail ?? {},
        }),
      );
    },
    async list(options = {}) {
      const filtered = options.type ? events.filter((e) => e.type === options.type) : events;
      return filtered.slice(-(options.limit ?? 200)).reverse();
    },
  };
}
