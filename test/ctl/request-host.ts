import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeRunner } from "./helpers.js";

/**
 * A synthetic systemd user manager for one unit. Its state is in files, so it outlives a killed process like the real one
 * does. Each command that changes it is one line in `effects`. Nothing here can reach a real service manager.
 */
export interface HostFiles {
  live: string;
  effects: string;
  unit: string;
  fragment: string;
  passwordFile: string;
}
interface Live { ActiveState: string; InvocationID: string; UnitFileState: string }

export const initHost = (host: HostFiles): void =>
  writeFileSync(host.live, JSON.stringify({ ActiveState: "active", InvocationID: "1".repeat(32), UnitFileState: "enabled" } satisfies Live));

const readLive = (host: HostFiles) => JSON.parse(readFileSync(host.live, "utf8")) as Live;
export const effectsOf = (host: HostFiles): string[] =>
  existsSync(host.effects) ? readFileSync(host.effects, "utf8").split("\n").filter(Boolean) : [];

export function showUnit(host: HostFiles): string {
  const fixed = { Id: host.unit, LoadState: "loaded", NeedDaemonReload: "no", DropInPaths: "", FragmentPath: host.fragment };
  return Object.entries({ ...fixed, ...readLive(host) }).map(([name, value]) => `${name}=${value}`).join("\n");
}

export const hostQuery = (host: HostFiles) => ({ query: async () => ({ code: 0, stdout: showUnit(host) }) });

/** `reached` is called right before and right after each command takes effect. */
export class HostRunner extends FakeRunner {
  private count = 0;
  constructor(private host: HostFiles, private reached: (point: string) => void = () => {}) {
    super();
  }
  override async run(argv: string[], opts?: { cwd: string }) {
    const n = ++this.count;
    this.reached(`run${n}:before`);
    const live = readLive(this.host);
    let effect: string;
    if (argv.includes("restart")) {
      effect = "restart";
      live.InvocationID = (BigInt(`0x${live.InvocationID}`) + 1n).toString(16).padStart(32, "0");
    } else if (argv.includes("disable")) {
      effect = "disable";
      live.ActiveState = "inactive";
      live.UnitFileState = "disabled";
    } else if (argv[0] === "install" && argv.at(-1) === this.host.passwordFile) {
      effect = "install-password";
      copyFileSync(join(opts!.cwd, argv.at(-2)!), this.host.passwordFile);
    } else {
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    }
    writeFileSync(this.host.live, JSON.stringify(live));
    appendFileSync(this.host.effects, `${effect}\n`);
    this.reached(`run${n}:after`);
    return { code: 0 };
  }
}
