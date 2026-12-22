import { copyFile, open, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONSENT, requestFixture, type RequestFixture } from "./request-fixture.js";

/**
 * What happens when an older copy of the request state, the configuration or both is put back. The queue is part of
 * `request-state.json`, so there is no separate queue file to restore.
 */
const saved = (f: RequestFixture, name: string) => join(f.s.root, `backup-${name}`);
const save = async (f: RequestFixture) => {
  await copyFile(f.stateFile, saved(f, "state"));
  await copyFile(f.s.configFile, saved(f, "config"));
};

/** The two ways a backup tool puts a file back. Both keep the old modification time, as `cp -p`, `tar` and `rsync -t` do. */
const RESTORE = {
  "over the existing file": async (from: string, to: string) => {
    const { atime, mtime } = await stat(from);
    await copyFile(from, to);
    await utimes(to, atime, mtime);
  },
  "as a new file": async (from: string, to: string) => {
    const { atime, mtime } = await stat(from);
    await copyFile(from, `${to}.new`);
    await utimes(`${to}.new`, atime, mtime);
    await rename(`${to}.new`, to);
  },
};
const ways = Object.entries(RESTORE);

/** Overwrite the file in place with older content and a record that matches it, as a process running as the same user can. */
async function forge(file: string, content: Record<string, unknown>) {
  const handle = await open(file, "r+");
  try {
    const { ino, birthtimeNs } = await handle.stat({ bigint: true });
    await handle.truncate(0);
    await handle.write(JSON.stringify({ ...content, file: `${ino}:${birthtimeNs}` }), 0);
  } finally {
    await handle.close();
  }
}

/** A restart that was queued, saved, then executed and verified. */
async function executedAfterBackup() {
  const f = await requestFixture();
  const signed = await f.sign();
  expect(await f.submit(signed)).toBe("queued");
  await save(f);
  expect((await f.execute()).code).toBe(0);
  expect(f.effects()).toEqual(["restart"]);
  return { f, signed };
}

describe.each(ways)("an older request-state.json put back %s", (_label, restore) => {
  it("does not run a queued request again", async () => {
    const { f, signed } = await executedAfterBackup();
    await restore(saved(f, "state"), f.stateFile);
    const listed = await f.cli("service-request", "list");
    expect(listed.out).toContain("restored copy");
    expect(listed.out).not.toContain("queued  restart");
    const first = await f.execute();
    expect(first.code).toBe(2);
    expect(first.err).toContain("restored copy");
    expect((await f.execute()).code).toBe(2);
    expect(await f.submit(signed)).toBe("stale");
    expect(f.effects()).toEqual(["restart"]);
    const state = await f.state();
    expect(state.installationId).not.toBe(signed.request.installationId);
    expect(state.pending).toEqual({});
  });

  it("does not accept a used signature again, and a new one works", async () => {
    const f = await requestFixture();
    const signed = await f.sign();
    await save(f); // before anything was queued: generation 0, empty queue
    expect(await f.submit(signed)).toBe("queued");
    expect((await f.execute()).code).toBe(0);
    await restore(saved(f, "state"), f.stateFile);
    expect(await f.submit(signed)).toBe("stale"); // before the state is taken over
    const next = await f.sign();
    expect(await f.submit(signed)).toBe("stale"); // and after
    // The number is used again, under an installation ID no earlier signature names.
    expect(next.request.generation).toBe(signed.request.generation);
    expect(next.request.installationId).not.toBe(signed.request.installationId);
    expect(await f.submit(next)).toBe("queued");
    expect((await f.execute()).code).toBe(0);
    expect(f.effects()).toEqual(["restart", "restart"]);
  });

  it("does not bring back a discarded request", async () => {
    const f = await requestFixture();
    const signed = await f.sign();
    expect(await f.submit(signed)).toBe("queued");
    await save(f);
    expect((await f.cli("service-request", "discard", "ann")).code).toBe(0);
    await restore(saved(f, "state"), f.stateFile);
    expect((await f.execute()).code).toBe(2);
    expect(await f.submit(signed)).toBe("stale");
    expect(f.effects()).toEqual([]);
  });

  it("together with the older configuration: the same", async () => {
    const { f, signed } = await executedAfterBackup();
    const raw = JSON.parse(await readFile(f.s.configFile, "utf8"));
    await writeFile(f.s.configFile, JSON.stringify({ ...raw, listenAddress: "127.0.0.2" }));
    await restore(saved(f, "config"), f.s.configFile);
    await restore(saved(f, "state"), f.stateFile);
    expect((await f.execute()).code).toBe(2);
    expect(await f.submit(signed)).toBe("stale");
    expect(f.effects()).toEqual(["restart"]);
  });
});

it("an older configuration alone changes no generation: the used signature is refused", async () => {
  const { f, signed } = await executedAfterBackup();
  await writeFile(f.s.configFile, `${await readFile(f.s.configFile, "utf8")}\n`);
  await RESTORE["as a new file"](saved(f, "config"), f.s.configFile);
  expect(await f.submit(signed)).toBe("stale");
  expect((await f.state()).generations.ann).toBe(1);
});

it("a backup without request-state.json starts a new installation, which refuses the used signature", async () => {
  const { f, signed } = await executedAfterBackup();
  await rm(f.stateFile);
  expect(await f.submit(signed)).toBe("invalid");
  await f.sign();
  expect(await f.submit(signed)).toBe("stale");
});

it("keeps an in-progress request from the copy until you clear it, and never blocks a direct revoke for good", async () => {
  const f = await requestFixture();
  expect(await f.submit(await f.sign())).toBe("queued");
  await f.executeUnknown();
  await save(f);
  expect((await f.cli("service-request", "clear", "ann", "--yes")).code).toBe(0);
  await RESTORE["as a new file"](saved(f, "state"), f.stateFile);
  expect((await f.cli("service-request", "list")).out).toContain("in-progress  restart  ann  outcome unknown");
  const direct = ["revoke", "ann", "--apply", ...CONSENT];
  expect((await f.cli(...direct)).code).toBe(2);
  expect((await f.cli("service-request", "clear", "ann", "--yes")).code).toBe(0);
  expect((await f.cli(...direct)).code).toBe(0);
});

it("a direct revoke works at once on a restored state, and voids what it held", async () => {
  const { f, signed } = await executedAfterBackup();
  await RESTORE["as a new file"](saved(f, "state"), f.stateFile);
  expect((await f.cli("revoke", "ann", "--apply", ...CONSENT)).code).toBe(0);
  expect((await f.state()).pending).toEqual({});
  expect((await f.state()).installationId).not.toBe(signed.request.installationId);
});

it("LIMIT: a copy from before a request started has no trace of it, so its unknown outcome is lost", async () => {
  const f = await requestFixture();
  const signed = await f.sign();
  await save(f);
  expect(await f.submit(signed)).toBe("queued");
  await f.executeUnknown();
  await RESTORE["as a new file"](saved(f, "state"), f.stateFile);
  // The list can only warn that something may be missing. A new signature is accepted; the used one is not.
  expect((await f.cli("service-request", "list")).out).toContain("may be missing here");
  expect(await f.submit(await f.sign())).toBe("queued");
  expect(await f.submit(signed)).toBe("stale");
});

it("LIMIT: a process running as your user can rewrite the file record and replay, until the signature expires", async () => {
  const { f, signed } = await executedAfterBackup();
  await RESTORE["as a new file"](saved(f, "state"), f.stateFile);
  const old = JSON.parse(await f.stateText()) as Record<string, unknown>;
  await forge(f.stateFile, old);
  expect((await f.execute()).code).toBe(0);
  expect(f.effects()).toEqual(["restart", "restart"]);
  // An undetected rollback (a filesystem snapshot looks like this too) still ends at the signed expiry.
  await forge(f.stateFile, { ...old, pending: {} });
  expect(await f.submit(signed, signed.request.expires)).toBe("expired");
  expect(await f.submit(signed)).toBe("queued");
});

it("treats a file written by 0.8.0, which has no file record, as a restored copy", async () => {
  const f = await requestFixture();
  const signed = await f.sign();
  expect(await f.submit(signed)).toBe("queued");
  const { file: _record, ...old } = JSON.parse(await f.stateText());
  await writeFile(f.stateFile, JSON.stringify(old));
  expect((await f.execute()).code).toBe(2);
  expect(await f.submit(signed)).toBe("stale");
  expect(f.effects()).toEqual([]);
  expect(await f.submit(await f.sign())).toBe("queued");
});

it("moving the file away and back is not a rollback: it is the same file with the same counters", async () => {
  const { f, signed } = await executedAfterBackup();
  await rename(f.stateFile, saved(f, "aside"));
  await f.sign();
  await rename(saved(f, "aside"), f.stateFile);
  expect((await f.state()).generations.ann).toBe(1);
  expect(await f.submit(signed)).toBe("stale");
});
