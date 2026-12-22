import { appendFileSync, readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import type { HostEnv } from "../../server/people/store.js";
import type { HostFiles } from "./request-host.js";
import type { Signed } from "./request-fixture.js";

/**
 * Runs one real operation and kills this process with SIGKILL at a named point. It is compiled and started only by
 * `request-crash.test.ts`. The product code has no hook for this: here, in the test process, the `node:fs/promises`
 * functions the state write uses are wrapped before the product modules are loaded.
 */
export interface CrashSpec {
  op: { kind: "cli"; argv: string[] } | { kind: "ensure" } | ({ kind: "queue" } & Signed);
  configFile: string;
  env: HostEnv;
  host: HostFiles;
  trace: string;
  /** The point to die at, or undefined to run to the end. */
  killAt?: string;
}

const spec = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as CrashSpec;
const configDir = dirname(spec.configFile);
const STATE = "request-state.json";

function die(): never {
  process.kill(process.pid, "SIGKILL");
  // The signal is already pending. Never run another line, whatever thread it is delivered to.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
/** Appended synchronously, so the trace is complete up to the moment of death. */
function reached(point: string): void {
  appendFileSync(spec.trace, `${point}\n`);
  if (point === spec.killAt) die();
}

const real = { open: fsp.open, rename: fsp.rename, chmod: fsp.chmod };
let writes = 0;
let renamed = false;
const at = (step: string) => reached(`write${writes}:${step}`);

fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
  const path = String(args[0]);
  if (dirname(path) === configDir && basename(path).startsWith(`.${STATE}-`)) {
    writes++;
    at("start");
    const handle = await real.open(...args);
    at("opened");
    const { writeFile, chmod, sync, close } = handle;
    handle.writeFile = (async (data: string) => {
      if (spec.killAt === `write${writes}:half-written`) {
        await handle.write(data.slice(0, Math.floor(data.length / 2)));
        at("half-written");
      }
      await writeFile.call(handle, data);
      at("written");
    }) as typeof handle.writeFile;
    handle.chmod = async (mode) => { await chmod.call(handle, mode); at("mode-set"); };
    handle.sync = async () => { await sync.call(handle); at("synced"); };
    handle.close = async () => { await close.call(handle); at("closed"); };
    return handle;
  }
  const handle = await real.open(...args);
  // The lock opens the same directory, but never between the rename and the end of the write.
  if (path === configDir && renamed) {
    renamed = false;
    at("directory-opened");
    const { sync, close } = handle;
    handle.sync = async () => { await sync.call(handle); at("directory-synced"); };
    handle.close = async () => { await close.call(handle); at("directory-closed"); };
  }
  return handle;
}) as typeof fsp.open;
fsp.rename = async (from, to) => {
  await real.rename(from, to);
  if (basename(String(to)) === STATE) { renamed = true; at("renamed"); }
};
fsp.chmod = async (path, mode) => {
  await real.chmod(path, mode);
  if (basename(String(path)) === STATE) at("final-mode-set");
};
syncBuiltinESMExports();

const { HostRunner, hostQuery, showUnit } = await import("./request-host.js");
const { op } = spec;
if (op.kind === "ensure") {
  const { ensureRequestState } = await import("../../server/people/request-state.js");
  await ensureRequestState(spec.configFile);
} else if (op.kind === "queue") {
  const { queueServiceRequest } = await import("../../server/people/service-queue.js");
  const { targetReader } = await import("../../server/people/service-target.js");
  await queueServiceRequest(spec.configFile, op.request, op.signature, Math.floor(Date.now() / 1000), (name, generation, config) =>
    targetReader(config, op.request.action, async () => showUnit(spec.host))(name, generation));
} else {
  const { main } = await import("../../tools/ctl/cli.js");
  process.exitCode = await main(op.argv, {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: spec.env,
    query: hostQuery(spec.host),
    runner: new HostRunner(spec.host, reached),
    isRoot: () => false,
  });
}
