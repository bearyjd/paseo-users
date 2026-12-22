import { execFile } from "node:child_process";
import { z } from "zod";
import { EXACT_VERSION } from "../../server/people/config.js";

/** Limits on `paseo --version`: it prints one short line. */
export const VERSION_TIMEOUT_MS = 10_000;
export const VERSION_MAX_BYTES = 4096;

export type VersionProbe =
  | { kind: "output"; stdout: string }
  | { kind: "not-found" }
  | { kind: "failed"; reason: string };

/** Runs `<binary> --version`, without a shell, killed after `timeoutMs` or `maxBytes` of output. */
export function probeVersion(binary: string, limits: { timeoutMs?: number; maxBytes?: number } = {}): Promise<VersionProbe> {
  const timeout = limits.timeoutMs ?? VERSION_TIMEOUT_MS;
  const maxBuffer = limits.maxBytes ?? VERSION_MAX_BYTES;
  return new Promise((resolve) => {
    execFile(binary, ["--version"], { timeout, maxBuffer, killSignal: "SIGKILL", encoding: "utf8" }, (err, stdout) => {
      if (!err) return resolve({ kind: "output", stdout });
      const e = err as { code?: number | string; killed?: boolean };
      // ENOENT also covers a script whose interpreter is missing: either way there is no paseo to run.
      if (e.code === "ENOENT") return resolve({ kind: "not-found" });
      const reason =
        e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `it printed more than ${maxBuffer} bytes`
          : e.killed ? `it did not finish within ${timeout} ms`
            : typeof e.code === "number" ? `it exited with status ${e.code}`
              : `it could not be run (${e.code ?? "error"})`;
      resolve({ kind: "failed", reason });
    });
  });
}

interface Version {
  core: [number, number, number];
  prerelease: boolean;
}

/** An exact x.y.z or x.y.z-pre. Anything else, including a "v" prefix or build metadata, is undefined. */
export function parseVersion(text: string): Version | undefined {
  const m = EXACT_VERSION.exec(text);
  if (!m) return undefined;
  const core: Version["core"] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return core.every(Number.isSafeInteger) ? { core, prerelease: m[4] !== undefined } : undefined;
}

const compare = (a: Version["core"], b: Version["core"]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

const OPERATORS = {
  ">=": (c: number) => c >= 0,
  ">": (c: number) => c > 0,
  "<=": (c: number) => c <= 0,
  "<": (c: number) => c < 0,
} as const;

/**
 * The subset of npm ranges the manifest uses: space-separated >=, >, <= or < with a full x.y.z. Anything else (^, ~, ||,
 * wildcards, prerelease bounds) is undefined, so an unreadable range never counts as supporting a version.
 */
export function parseRange(range: string): ((core: Version["core"]) => boolean) | undefined {
  const tests: ((core: Version["core"]) => boolean)[] = [];
  for (const part of range.trim().split(/\s+/)) {
    const m = /^(>=|<=|>|<)(.+)$/.exec(part);
    const bound = m ? parseVersion(m[2] as string) : undefined;
    if (!m || !bound || bound.prerelease) return undefined;
    const holds = OPERATORS[m[1] as keyof typeof OPERATORS];
    tests.push((core) => holds(compare(core, bound.core)));
  }
  return (core) => tests.every((t) => t(core));
}

const Manifest = z.object({ requirements: z.object({ paseo: z.string().max(200) }) });

/** `requirements.paseo` from the text of paseo-plugin.json, or undefined. */
export function manifestRange(text: string): string | undefined {
  try {
    const parsed = Manifest.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.requirements.paseo : undefined;
  } catch {
    return undefined;
  }
}

export type Verdict =
  | { status: "in-range"; version: string }
  | { status: "out-of-range"; version: string }
  | { status: "prerelease"; version: string; loads: boolean }
  | { status: "unparseable" }
  | { status: "not-found" }
  | { status: "unknown"; reason: string };

/**
 * A prerelease is never "in-range". `loads` follows Paseo's own plugin loader (@getpaseo/protocol plugin-requirements,
 * read in 0.19.1 and 0.22.1): for a range with no prerelease bound, it goes by the x.y.z part.
 */
export function judge(probe: VersionProbe, range: string | undefined): Verdict {
  if (probe.kind === "not-found") return { status: "not-found" };
  if (probe.kind === "failed") return { status: "unknown", reason: probe.reason };
  const version = probe.stdout.trim();
  const parsed = parseVersion(version);
  if (!parsed) return { status: "unparseable" };
  const inRange = range === undefined ? undefined : parseRange(range);
  if (!inRange) return { status: "unknown", reason: `the version is ${version}, but the supported range could not be read` };
  if (parsed.prerelease) return { status: "prerelease", version, loads: inRange(parsed.core) };
  return { status: inRange(parsed.core) ? "in-range" : "out-of-range", version };
}

export function describeVerdict(v: Verdict): string {
  switch (v.status) {
    case "in-range": return `${v.version}  in range`;
    case "out-of-range": return `${v.version}  OUT OF RANGE`;
    case "prerelease":
      return `${v.version}  PRERELEASE, not claimed as supported (by its x.y.z part, Paseo ${v.loads ? "would" : "would not"} load the plugin)`;
    case "unparseable": return "UNPARSEABLE: --version did not print one x.y.z version";
    case "not-found": return "NOT FOUND";
    case "unknown": return `unknown: ${v.reason}`;
  }
}
