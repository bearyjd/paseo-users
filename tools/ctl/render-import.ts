import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, opendir, readdir, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { PERSON_NAME, type ResolvedConfig } from "../../server/people/config.js";
import { DIRECTORY_FLAGS } from "../../server/people/linux-path.js";
import { ensurePrivateDir, UsageError } from "../../server/people/store.js";
import { MAX_PASSPHRASE_LENGTH, passphraseProblem } from "./passphrase.js";
import { personKind } from "./plan.js";
import { fileSourceRel, secretSourceRel } from "./shell.js";

/** Largest file taken over, and the largest sum of all files. A real render is a few kilobytes per person. */
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SECRET_BYTES = MAX_PASSPHRASE_LENGTH + "PASEO_PASSWORD=\n".length;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const passwordRel = (name: string) => `secrets/${name}.password`;

/** The parts of an old plan.json that say which files the render wrote and for whom. Other keys may differ by version. */
const OldPlan = z.object({
  people: z.array(z.object({
    name: z.string().regex(PERSON_NAME),
    isolation: z.string(),
    unixAccount: z.string().optional(),
    install: z.string().optional(),
  })).min(1),
  steps: z.array(z.object({
    file: z.object({
      path: z.string().refine((p) => isAbsolute(p) && resolve(p) === p),
      content: z.string().optional(),
    }).optional(),
  })),
  rotate: z.array(z.string()).default([]),
});

export interface RenderImport {
  /** People whose staged password was taken over. */
  kept: string[];
  /** People in the config for whom the old directory holds no password: the next render makes a new one. */
  missing: string[];
}

export interface ImportOptions {
  /** Runs once the directory is in place. If it fails, the directory is taken away again. */
  commit: () => Promise<void>;
  /** The only accepted owner. Default: the current user. */
  uid?: number | undefined;
}

/** Reads the old directory through held handles. Nothing is followed, and no error carries file contents. */
class Source {
  readonly files = new Map<string, Buffer>();
  private total = 0;

  constructor(private readonly root: string, private readonly uid: number) {}

  refuse(rel: string, why: string): UsageError {
    const shown = rel === "" ? "the directory itself" : rel.replace(/[^\x20-\x7e]/g, "?");
    return new UsageError(`refusing to import ${this.root}: ${shown} ${why}. Nothing was imported and nothing there was changed`);
  }

  private async open(path: string, rel: string, flags: number): Promise<FileHandle> {
    try {
      return await open(path, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw this.refuse(rel, code === "ELOOP" || code === "ENOTDIR" ? "is a symbolic link or not a directory" : `cannot be opened (${code ?? "error"})`);
    }
  }

  async openDirectory(path: string, rel: string): Promise<FileHandle> {
    const directory = await this.open(path, rel, DIRECTORY_FLAGS);
    try {
      await this.checkAccess(directory, rel);
      return directory;
    } catch (error) {
      await directory.close();
      throw error;
    }
  }

  private async checkAccess(handle: FileHandle, rel: string) {
    const info = await handle.stat();
    if (info.uid !== this.uid) throw this.refuse(rel, "belongs to another user");
    const secret = rel === "secrets" || rel.startsWith("secrets/");
    if (secret && (info.mode & 0o077) !== 0) throw this.refuse(rel, "can be accessed by other users (secrets/ must be 0700 and its files 0600)");
    if ((info.mode & 0o022) !== 0) throw this.refuse(rel, "can be changed by other users (remove group and other write permission first, chmod go-w)");
    return info;
  }

  async readFile(parent: FileHandle, name: string, rel: string): Promise<Buffer> {
    const file = await this.open(`/proc/self/fd/${parent.fd}/${name}`, rel, READ_FLAGS);
    try {
      const info = await this.checkAccess(file, rel);
      if (!info.isFile()) throw this.refuse(rel, "is not a regular file");
      if (info.nlink !== 1) throw this.refuse(rel, "has more than one hard link");
      this.total += info.size;
      if (info.size > (rel.startsWith("secrets/") ? MAX_SECRET_BYTES : MAX_FILE_BYTES) || this.total > MAX_TOTAL_BYTES) {
        throw this.refuse(rel, "is too large for a rendered file");
      }
      const bytes = Buffer.alloc(info.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      if (size !== info.size) throw this.refuse(rel, "changed while it was read");
      return bytes.subarray(0, size);
    } finally {
      await file.close();
    }
  }

  /** Reads every entry, and stops at the first one that the old plan does not explain. */
  async walk(directory: FileHandle, prefix: string, expected: { files: Set<string>; dirs: Set<string> }): Promise<void> {
    for await (const entry of await opendir(`/proc/self/fd/${directory.fd}`)) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isSymbolicLink()) throw this.refuse(rel, "is a symbolic link");
      if (entry.isDirectory() && expected.dirs.has(rel)) {
        const child = await this.openDirectory(`/proc/self/fd/${directory.fd}/${entry.name}`, rel);
        try {
          await this.walk(child, `${rel}/`, expected);
        } finally {
          await child.close();
        }
      } else if (entry.isFile() && expected.files.has(rel)) {
        if (!this.files.has(rel)) this.files.set(rel, await this.readFile(directory, entry.name, rel));
      } else {
        throw this.refuse(rel, "is not something the render in plan.json wrote for these people (move it elsewhere first)");
      }
    }
  }
}

function expectedEntries(plan: z.infer<typeof OldPlan>): { files: Set<string>; dirs: Set<string> } {
  const files = new Set(["plan.json", "apply.sh"]);
  for (const { name } of plan.people) for (const rel of [`notice-${name}.md`, passwordRel(name), secretSourceRel(name)]) files.add(rel);
  for (const { file } of plan.steps) if (file?.content !== undefined) files.add(fileSourceRel(file.path));
  const dirs = new Set(["files", "secrets"]);
  for (const rel of files) for (let d = dirname(rel); d !== "."; d = dirname(d)) dirs.add(d);
  return { files, dirs };
}

/** The whole old render directory in memory, checked against its own plan and the config being adopted. */
async function readRenderDir(root: string, config: ResolvedConfig, uid: number): Promise<{ files: Map<string, Buffer> } & RenderImport> {
  const source = new Source(root, uid);
  const directory = await source.openDirectory(root, "");
  try {
    const planBytes = await source.readFile(directory, "plan.json", "plan.json");
    let plan: z.infer<typeof OldPlan>;
    try {
      plan = OldPlan.parse(JSON.parse(planBytes.toString("utf8")));
    } catch {
      throw source.refuse("plan.json", "is not a plan written by render");
    }
    if (plan.rotate.length > 0) throw source.refuse("plan.json", "is a revoke plan, whose password is a replacement and not the one in use");
    // The same rule as init --force: a password never moves to someone who only shares the name.
    const wanted = new Map(config.people.map((p) => [p.name, personKind(p)]));
    for (const person of plan.people) {
      if (!wanted.has(person.name)) {
        throw source.refuse("plan.json", `names ${person.name}, who is not in the config (render there again with this config, then remove secrets/${person.name}.* and notice-${person.name}.md)`);
      }
      if (wanted.get(person.name) !== personKind(person)) {
        throw source.refuse("plan.json", `describes ${person.name} with another mode or account than the config (render there again with this config if it is the same person)`);
      }
    }
    source.files.set("plan.json", planBytes);
    await source.walk(directory, "", expectedEntries(plan));
  } finally {
    await directory.close();
  }

  const kept: string[] = [];
  const missing: string[] = [];
  for (const { name } of config.people) {
    const password = source.files.get(passwordRel(name))?.toString("utf8").trim();
    const env = source.files.get(secretSourceRel(name))?.toString("utf8");
    if (password === undefined && env === undefined) {
      missing.push(name);
      continue;
    }
    // render keeps <name>.password and rewrites <name>.env from it, and apply installs the .env. Anything but a matching
    // pair would change the password without saying so.
    if (password === undefined || env === undefined) throw source.refuse(password === undefined ? passwordRel(name) : secretSourceRel(name), "is missing, but its counterpart is there");
    if (passphraseProblem(password, name) !== undefined) throw source.refuse(passwordRel(name), "does not hold a valid password");
    if (env !== `PASEO_PASSWORD=${password}\n`) throw source.refuse(secretSourceRel(name), `does not hold the same password as ${passwordRel(name)}`);
    kept.push(name);
  }
  if (kept.length === 0) throw source.refuse("secrets", "holds no password to keep");
  return { files: source.files, kept, missing };
}

const occupied = (dest: string) =>
  new UsageError(`refusing: ${dest} already exists and is not an empty directory of yours. Nothing was imported. Move it away first if the old directory should replace it`);

async function requireFreeDestination(dest: string, uid: number): Promise<void> {
  const info = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info && (!info.isDirectory() || info.uid !== uid || (await readdir(dest)).length > 0)) throw occupied(dest);
}

/**
 * Copies an old render directory, `secrets/` included, to `dest`. The source is only read. Everything is checked before
 * anything is written; the copy is built in a private sibling directory and renamed into place, so `dest` is either
 * complete or untouched. rename(2) replaces an empty directory only, so content that appears meanwhile is refused too.
 */
export async function importRenderDir(sourceInput: string, dest: string, config: ResolvedConfig, opts: ImportOptions): Promise<RenderImport> {
  const uid = opts.uid ?? process.geteuid?.();
  if (uid === undefined) throw new UsageError("cannot tell which user you are: refusing to import passwords");
  await requireFreeDestination(dest, uid);
  const { files, kept, missing } = await readRenderDir(resolve(sourceInput), config, uid);

  await ensurePrivateDir(dirname(dest));
  const staging = join(dirname(dest), `.render-import-${randomUUID()}`);
  let done = false;
  try {
    await mkdir(staging, { mode: 0o700 });
    for (const [rel, bytes] of files) {
      const target = join(staging, rel);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const file = await open(target, "wx", 0o600);
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
    }
    await chmod(staging, 0o700);
    await rename(staging, dest).catch((error: NodeJS.ErrnoException) => {
      throw ["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(error.code ?? "") ? occupied(dest) : error;
    });
    try {
      await opts.commit();
    } catch (error) {
      await rename(dest, staging);
      throw error;
    }
    done = true;
  } finally {
    if (!done) await rm(staging, { recursive: true, force: true });
  }
  return { kept, missing };
}
