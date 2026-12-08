import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";

export const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/** Walk a normalized path relative to held Linux directory handles without following symlinks. */
export async function openWithoutLinks(path: string, flags: number): Promise<FileHandle> {
  if (!isAbsolute(path) || resolve(path) !== path || path === sep) throw new Error("invalid absolute path");
  const names = path.split(sep).filter(Boolean);
  const leaf = names.pop();
  let directory = await open(sep, DIRECTORY_FLAGS);
  try {
    for (const name of names) {
      const next = await open(`/proc/self/fd/${directory.fd}/${name}`, DIRECTORY_FLAGS);
      await directory.close();
      directory = next;
    }
    return await open(`/proc/self/fd/${directory.fd}/${leaf}`, flags | constants.O_NOFOLLOW);
  } finally {
    await directory.close();
  }
}
