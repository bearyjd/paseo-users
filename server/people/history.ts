import { constants } from "node:fs";
import { chmod, open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { defaultConfigPath, withConfigLock, type HostEnv } from "./store.js";

/**
 * A short log of the changes the People screen was asked to make with an operator signature: what, for whom, and whether
 * it was applied or refused. It never holds a signature, nonce, revision, password or any file content.
 *
 * It is written by this plugin, in the configuration folder (mode 0600), so a process running as the same Linux user can
 * edit or delete it. It is a record for the operator, not an audit trail that holds up against that user. Changes made
 * from the terminal are not in it. Writing is best effort: a failure here never changes the outcome of the change.
 */
export const HISTORY_FILE = "history.jsonl";
const MAX_ENTRIES = 200;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_COUNT = 999;

export const historyEntrySchema = z.object({
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  action: z.enum(["hostnames", "add-shared", "password-rotate", "password-rollback", "password-keep", "restart", "revoke"]),
  person: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  outcome: z.enum(["applied", "refused", "queued"]),
  reason: z.enum(["no-key", "expired", "bad-signature", "malformed", "stale", "invalid"]).optional(),
  /** How many identical refusals in a row this entry stands for. */
  count: z.number().int().min(2).max(MAX_COUNT).optional(),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;
export type HistoryInput = Pick<HistoryEntry, "action" | "outcome" | "reason"> & { person: string };

export const historyPath = (configPath: string): string => join(dirname(resolve(configPath)), HISTORY_FILE);

/** A person name the log may hold: the same shape the configuration allows, else a fixed placeholder. */
const safePerson = (name: string): string => (/^[a-z][a-z0-9_-]{0,31}$/.test(name) ? name : "unknown");

async function readEntries(file: string): Promise<HistoryEntry[]> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("not a plain, small file");
    const text = (await handle.readFile({ encoding: "utf8" }));
    const entries: HistoryEntry[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const parsed = historyEntrySchema.safeParse(JSON.parse(line));
        if (parsed.success) entries.push(parsed.data);
      } catch { /* skip a damaged line */ }
    }
    return entries.slice(-MAX_ENTRIES);
  } finally {
    await handle.close();
  }
}

/** Append one entry, folding a repeat of the last refusal into it. Best effort: never throws. `now` is unix milliseconds. */
export async function recordHistory(configPath: string, input: HistoryInput, now: number = Date.now()): Promise<void> {
  try {
    await withConfigLock(configPath, async () => {
      const file = historyPath(configPath);
      let entries: HistoryEntry[] = [];
      try {
        entries = await readEntries(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") entries = []; // an unreadable or oversized file is replaced
      }
      const person = safePerson(input.person);
      const at = new Date(now).toISOString();
      const last = entries[entries.length - 1];
      if (last && input.outcome === "refused" && last.outcome === "refused" && last.action === input.action && last.person === person && last.reason === input.reason) {
        entries[entries.length - 1] = { ...last, at, count: Math.min((last.count ?? 1) + 1, MAX_COUNT) };
      } else {
        entries.push({ at, action: input.action, person, outcome: input.outcome, ...(input.reason ? { reason: input.reason } : {}) });
      }
      const body = entries.slice(-MAX_ENTRIES).map((e) => JSON.stringify(e)).join("\n") + "\n";
      const tmp = join(dirname(file), `.${basename(file)}-${randomUUID()}.tmp`);
      const out = await open(tmp, "wx", 0o600);
      try {
        try {
          await out.writeFile(body);
          await out.chmod(0o600);
        } finally {
          await out.close();
        }
        await rename(tmp, file);
        await chmod(file, 0o600);
      } catch (error) {
        await unlink(tmp).catch(() => undefined);
        throw error;
      }
    });
  } catch {
    /* the log is best effort */
  }
}

export type HistoryRead = { state: "ready"; entries: HistoryEntry[] } | { state: "unavailable" };

/** The most recent entries, newest first. A missing file is an empty history; a symlink, a non-file or an oversized file is unavailable. */
export async function readHistory(env: HostEnv, limit = 20): Promise<HistoryRead> {
  try {
    const configPath = resolve(defaultConfigPath(env));
    if (configPath.split("/").includes(".paseo")) return { state: "unavailable" };
    try {
      return { state: "ready", entries: (await readEntries(historyPath(configPath))).slice(-limit).reverse() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "ready", entries: [] };
      return { state: "unavailable" };
    }
  } catch {
    return { state: "unavailable" };
  }
}
