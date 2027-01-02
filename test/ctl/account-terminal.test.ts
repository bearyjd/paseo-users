import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { relayOutput, spawnAccount, type SignalHost } from "../../tools/ctl/account-process.js";
import { createSpawnRunner } from "../../tools/ctl/cli.js";
import { streamArchive } from "../../tools/ctl/migration-home.js";
import { planHost } from "../../tools/ctl/plan.js";
import { renderApplyScript } from "../../tools/ctl/render.js";
import { rawCfg, tmp } from "./helpers.js";

/**
 * A fake `runuser` that reports what a command run as another account would get. Nothing here changes an account.
 * It prints its pid and session id, then what each standard stream is.
 */
const REPORT = `#!/bin/sh
read -r pid comm state ppid pgrp sid rest </proc/$$/stat
echo "pid=$pid sid=$sid"
echo "stdin=$(readlink /proc/$$/fd/0)"
`;

const script = async (dir: string, name: string, body: string) => {
  const path = join(dir, name);
  await writeFile(path, body);
  await chmod(path, 0o755);
  return path;
};

const runner = async (body: string) => {
  const dir = await tmp();
  await script(dir, "runuser", body);
  return { dir, runner: createSpawnRunner(`${dir}:/usr/bin:/bin`) };
};

const ownSession = async () => (await readFile("/proc/self/stat", "utf8")).split(") ")[1]!.split(" ")[3]!;

const capture = () => {
  const out = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"] as const) {
    vi.spyOn(process[name], "write").mockImplementation((text) => {
      out[name] += String(text);
      return true;
    });
  }
  return out;
};

afterEach(() => vi.restoreAllMocks());

const expectOwnSession = async (report: string) => {
  const match = /pid=(\d+) sid=(\d+)/.exec(report);
  expect(match, report).not.toBeNull();
  expect(match![2]).toBe(match![1]);
  expect(match![2]).not.toBe(await ownSession());
};

describe("a command that runs as another account gets no terminal", () => {
  it("starts in its own session, reads /dev/null and writes through a pipe that is relayed", async () => {
    const { runner: r } = await runner(`${REPORT}echo "stdout=$(readlink /proc/$$/fd/1)" >&2\necho "stderr=$(readlink /proc/$$/fd/2)" >&2\nexit 7\n`);
    const out = capture();
    expect(await r.run(["runuser", "-u", "acct-ann"], { cwd: "/" })).toEqual({ code: 7 });
    await expectOwnSession(out.stdout);
    expect(out.stdout).toContain("stdin=/dev/null");
    // Node's pipes are socket pairs; a terminal would be /dev/pts/N or /dev/ttyN.
    expect(out.stderr).toMatch(/stderr=(pipe|socket):/);
  });

  it("still delivers input on stdin, in a session of its own", async () => {
    const { dir, runner: r } = await runner(`${REPORT.replace('echo "stdin', 'cat >"$1"\necho "stdin')}`);
    const target = join(dir, "got");
    expect(await r.run(["runuser", target], { cwd: "/", input: Buffer.from("synthetic bytes\n") })).toEqual({ code: 0 });
    expect(await readFile(target, "utf8")).toBe("synthetic bytes\n");
  });

  it("drops control characters from relayed output", async () => {
    const { runner: r } = await runner("#!/bin/sh\nprintf 'a\\033[6nb\\234c\\ttab\\n'\nprintf '\\033]0;x\\007\\n' >&2\n");
    const out = capture();
    await r.run(["runuser"], { cwd: "/" });
    expect(out.stdout).toMatch(/^a\[6nb.?c\ttab\n$/);
    expect(out.stderr).toBe("]0;x\n");
  });

  it("does not wait for a background process that keeps the output open", async () => {
    const { runner: r } = await runner("#!/bin/sh\nsleep 8 &\nexit 0\n");
    capture();
    const started = Date.now();
    expect(await r.run(["runuser"], { cwd: "/" })).toEqual({ code: 0 });
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it("passes Ctrl-C on to the command's process group, then raises it again", async () => {
    const events = new EventEmitter();
    const raised: string[] = [];
    const host: SignalHost = {
      on: (s, l) => events.on(s, l), off: (s, l) => events.off(s, l), raise: (s) => void raised.push(s),
    };
    const child = spawnAccount("/bin/sh", ["-c", "sleep 30 & echo ready; wait"], { cwd: "/", env: {}, stdio: ["ignore", "pipe", "ignore"] }, host);
    await new Promise<void>((resolve) => relayOutput(child.stdout, () => resolve()));
    const closed = new Promise<NodeJS.Signals | null>((resolve) => child.once("close", (_code, signal) => resolve(signal)));
    events.emit("SIGINT");
    expect(await closed).toBe("SIGINT");
    expect(raised).toEqual(["SIGINT"]);
    expect(events.listenerCount("SIGINT")).toBe(0);
  });

  it("removes its signal handlers when the command ends", async () => {
    const events = new EventEmitter();
    const host: SignalHost = { on: (s, l) => events.on(s, l), off: (s, l) => events.off(s, l), raise: () => undefined };
    const child = spawnAccount("/bin/true", [], { cwd: "/", env: {}, stdio: "ignore" }, host);
    expect(events.listenerCount("SIGINT")).toBe(1);
    await new Promise((resolve) => child.once("close", resolve));
    expect(events.listenerCount("SIGINT")).toBe(0);
  });

  it("copies a migrated home between two commands that each have their own session", async () => {
    const dir = await tmp();
    const report = 'read -r pid c s pp pg sid rest </proc/$$/stat\n[ "$pid" = "$sid" ] || exit 9\n';
    const source = await script(dir, "source", `#!/bin/sh\n${report}echo data\n`);
    const destination = await script(dir, "destination", `#!/bin/sh\n${report}cat >${join(dir, "copy")}\n`);
    await streamArchive([source], [destination], 0);
    expect(await readFile(join(dir, "copy"), "utf8")).toBe("data\n");
  });
});

describe("apply.sh shows account commands detached from the terminal", () => {
  const plan = () => planHost(parseConfig(rawCfg({
    paseoVersion: "0.18.0",
    people: [{ name: "bob", isolation: "unix-account", unixAccount: "acct-bob", install: "separate", providers: ["claude"] }],
  })));

  it("wraps every runuser line, including the checks to run by hand", () => {
    const lines = renderApplyScript(plan()).split("\n").filter((l) => l.includes("runuser -u"));
    expect(lines.length).toBeGreaterThan(5);
    for (const line of lines) expect(line).toMatch(/setsid --wait runuser -u .* <\/dev\/null 2>&1 \| cat -v\)$/);
  });

  it("the shown form runs in another session and keeps the exit code", async () => {
    const line = renderApplyScript(plan()).split("\n").find((l) => l.startsWith("# [root] (cd / "))!;
    const dir = await tmp();
    await script(dir, "runuser", `${REPORT}exit 5\n`);
    const result = spawnSync("bash", ["-c", line.replace("# [root] ", "")], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf8" });
    expect(result.status).toBe(5);
    await expectOwnSession(result.stdout);
  });
});
