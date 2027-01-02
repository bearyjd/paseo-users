import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import type { Readable } from "node:stream";

/**
 * Processes that run as another account, started away from the operator's terminal.
 *
 * `runuser -u` keeps the caller's session and controlling terminal. Code the account controls (an npm lifecycle script,
 * a replaced binary) could then push input into the operator's shell with TIOCSTI where the kernel allows it, or read
 * what the operator types from an inherited descriptor. So each such command gets a session of its own (`detached` is
 * setsid() on Linux), which has no controlling terminal, and only /dev/null or pipes as its standard streams.
 */

/** Where terminal signals come from, and how to pass one on to this process again. Tests replace it. */
export interface SignalHost {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
  raise(signal: NodeJS.Signals): void;
}

const processSignals: SignalHost = {
  on: (signal, listener) => process.on(signal, listener),
  off: (signal, listener) => process.off(signal, listener),
  raise: (signal) => void process.kill(process.pid, signal),
};

const FORWARDED: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

/** How long a command's leftover background processes may keep its output pipes open after it has exited. */
const DRAIN_MS = 2000;

/**
 * A new session does not get the terminal's Ctrl-C or hangup, so they are passed to every running command's process
 * group, and then to this process again with its own handlers removed.
 */
function forwarder(host: SignalHost) {
  const groups = new Set<number>();
  const listeners = FORWARDED.map((signal) => {
    const listener = () => {
      for (const group of groups) {
        try {
          process.kill(-group, signal);
        } catch {
          // The group has already ended.
        }
      }
      stop();
      host.raise(signal);
    };
    return [signal, listener] as const;
  });
  const stop = () => {
    groups.clear();
    for (const [signal, listener] of listeners) host.off(signal, listener);
  };
  return {
    add(group: number) {
      if (groups.size === 0) for (const [signal, listener] of listeners) host.on(signal, listener);
      groups.add(group);
    },
    remove(group: number) {
      if (groups.delete(group) && groups.size === 0) stop();
    },
  };
}

const forwarders = new Map<SignalHost, ReturnType<typeof forwarder>>();

export function spawnAccount(
  command: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; stdio: StdioOptions },
  host: SignalHost = processSignals,
): ChildProcess {
  const child = spawn(command, args, { ...opts, detached: true, shell: false });
  const group = child.pid;
  if (group !== undefined) {
    const signals = forwarders.get(host) ?? forwarder(host);
    forwarders.set(host, signals);
    signals.add(group);
    let drain: NodeJS.Timeout | undefined;
    child.once("exit", () => {
      drain = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, DRAIN_MS);
    });
    child.once("close", () => {
      clearTimeout(drain);
      signals.remove(group);
    });
  }
  return child;
}

/** Control characters other than tab, newline and carriage return, C1 included. */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/**
 * Copy an account command's output to the operator. Control characters are dropped: some escape sequences make a
 * terminal send a reply, which would arrive as input to the operator's shell.
 */
export function relayOutput(from: Readable | null | undefined, to: (text: string) => void): void {
  from?.setEncoding("utf8");
  from?.on("data", (text: string) => to(text.replace(CONTROL, "")));
}
