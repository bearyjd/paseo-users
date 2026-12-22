import { posix } from "node:path";
import { z } from "zod";
import { DEFAULT_ISOLATION, SANDBOX_ISOLATION, defaultRegistry } from "./isolation/registry.js";
import type { IsolationRegistry } from "./isolation/index.js";
import { PROVIDER_IDS } from "./providers.js";

/** Paseo's default daemon port. A person's daemon there would collide with, or be mistaken for, the existing daemon. */
export const DEFAULT_PASEO_PORT = 6767;

const SAFE_PATH = /^\/[A-Za-z0-9._+@/-]*$/;
const RESERVED_NAMES: ReadonlySet<string> = new Set(["same-user", "unix-account"]);
export const PERSON_NAME = /^[a-z][a-z0-9_-]{1,31}$/;
export const UNIX_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
// IPv4, hostname, or bracketed IPv6. No whitespace, no systemd specifiers.
const LISTEN = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)$/;
const ALL_INTERFACES = new Set(["0.0.0.0", "::", "[::]"]);

const absPath = (what: string) =>
  z
    .string()
    .refine(
      (p) => SAFE_PATH.test(p) && p.length > 1 && posix.normalize(p) === p && !p.endsWith("/"),
      `${what} must be a normalized absolute path using only [A-Za-z0-9._+@/-], not "/"`,
    );

/**
 * Exact version: x.y.z with an optional -prerelease suffix. No ranges, tags, build metadata or whitespace.
 * Prerelease identifiers follow SemVer 2.0 section 9: a numeric identifier has no leading zero.
 */
const PRERELEASE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
export const EXACT_VERSION = new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(-${PRERELEASE_ID}(\\.${PRERELEASE_ID})*)?$`);

const port = z.number().int().min(1024, "port must be >= 1024").max(65535);

/** Trade-offs a person can be explicitly accepted for. Unknown values are an error. */
export const ACKNOWLEDGEMENTS = ["shared-provider-history"] as const;
export type Acknowledgement = (typeof ACKNOWLEDGEMENTS)[number];

/** One DNS label: lower case letters, digits and inner hyphens. */
const HOSTNAME_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** An exact hostname, or the same with one leading dot (Paseo's suffix pattern). No port, scheme, path, wildcard or specifier. */
export const HOSTNAME_ENTRY = new RegExp(`^\\.?${HOSTNAME_LABEL}(?:\\.${HOSTNAME_LABEL})*$`);
export const MAX_HOSTNAMES = 16;

/** Problems with one person's hostnames list, as messages that start with the person's name. */
export function hostnameIssues(name: string, hostnames: readonly string[]): string[] {
  const issues: string[] = [];
  if (hostnames.length > MAX_HOSTNAMES) issues.push(`${name}: at most ${MAX_HOSTNAMES} hostnames, got ${hostnames.length}`);
  for (const h of hostnames) {
    // "true" is a valid-looking label, but Paseo reads PASEO_HOSTNAMES=true as "allow every Host header".
    if (h === "true" || h.length > 253 || !HOSTNAME_ENTRY.test(h)) {
      issues.push(
        `${name}: hostname ${JSON.stringify(h)} must be an exact lower-case hostname or a suffix with one leading dot ` +
          `(for example "app.example.test" or ".example.test"): no port, scheme, path, wildcard, space or "true"`,
      );
    }
  }
  for (const h of dupes([...hostnames])) issues.push(`${name}: duplicate hostname ${JSON.stringify(h)}`);
  return issues;
}

/** Where a project folder never belongs. Not all of /run or /var: mounted drives and some homes live there. */
const SYSTEM_DIRS = ["/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run/lock", "/run/user", "/sbin", "/sys", "/tmp", "/usr", "/var/tmp"];

const PersonSchema = z
  .object({
    name: z
      .string()
      .regex(PERSON_NAME, "name must match ^[a-z][a-z0-9_-]{1,31}$")
      // Step ids are `<name>.<step>`; these prefixes also name the shared prerequisite steps, so a person with one of
      // these names would be pulled into every other person's per-person apply.
      .refine((n) => !RESERVED_NAMES.has(n), "name is reserved"),
    isolation: z.string().default(DEFAULT_ISOLATION),
    port: port.optional(),
    unixAccount: z.string().regex(UNIX_NAME, "unixAccount must be a portable POSIX user name").optional(),
    /**
     * Trade-offs the operator has accepted for this person. A same-user person who has a neighbour (another daemon in
     * `people`, or any `existingDaemons`) must list "shared-provider-history".
     */
    acknowledge: z.array(z.string()).optional(),
    /**
     * Opt-in install mode. "separate" (unix-account only) gives the account its own paseo and provider CLIs, see
     * docs/12-separate-installs-plan.md. "shared" (same-user only) is today's behaviour. Absent keeps today's behaviour.
     */
    install: z.enum(["shared", "separate"]).optional(),
    /** Provider CLIs to install for a separate person. Ids from the provider catalog. */
    providers: z.array(z.string()).optional(),
    /**
     * Public hostnames this person's daemon is reached by through a reverse proxy or tunnel. Paseo rejects a request whose
     * Host header is not on its allowlist ("Invalid Host header"); these are added to it as PASEO_HOSTNAMES. Exact hostnames,
     * or a leading-dot suffix such as ".example.test". Never `true` or a wildcard: that turns the check off.
     */
    hostnames: z.array(z.string()).optional(),
    /**
     * Same-user only. A folder set aside for this person's projects: created 0700 and used as the daemon's working
     * directory. Keeps people's files apart by layout. It is NOT access control: every daemon runs as the same Linux user.
     */
    workspaceRoot: absPath("workspaceRoot").optional(),
    /**
     * "same-user-sandbox" only. Extra directories under your home that this person's daemon and agents may READ (never
     * write): where the paseo install and provider CLIs live. Everything else in your home is hidden from them.
     * Whatever you list here is readable by their agents.
     */
    readOnlyPaths: z.array(absPath("readOnlyPaths")).optional(),
  })
  .strict();

// One PATH entry: absolute directory, or %h (systemd's specifier for the user's home) followed by
// an optional sub-path. No other specifier, no spaces, quotes or empty entries. "." and ".." segments are allowed here
// (a same-user config that used them before keeps working); parseConfig refuses them when a person is separate, where
// they would let an entry dodge the account-home overlap check.
const PATH_SEGMENT = "[A-Za-z0-9_.+@-]+";
const PATH_ENTRY = `(?:%h(?:/${PATH_SEGMENT})*|(?:/${PATH_SEGMENT})+|/)`;
const ENV_PATH = new RegExp(`^${PATH_ENTRY}(?::${PATH_ENTRY})*$`);

export const ConfigSchema = z
  .object({
    userHome: absPath("userHome"),
    listenAddress: z.string().regex(LISTEN, "listenAddress must be an IPv4 address, hostname or bracketed IPv6 address"),
    basePort: port,
    paseoBinary: absPath("paseoBinary"),
    homeBase: absPath("homeBase").optional(),
    /** Exact paseo version installed for every separate person. Required when one exists, an error otherwise. */
    paseoVersion: z.string().optional(),
    /**
     * PATH for same-user daemons, as a colon-separated list of absolute directories. systemd user
     * units start with a minimal PATH, so without this the daemon may not find provider CLIs
     * (claude, codex, git). Copy it from your existing daemon's unit. Not applied to unix-account units.
     */
    environmentPath: z.string().regex(ENV_PATH, "environmentPath must be absolute directories separated by ':' (or start with %h), with no spaces, quotes, other '%' or empty entries").optional(),
    /** The Linux account your daemons run as. Needed only for "same-user-sandbox" people, whose unit is installed by root. */
    operatorAccount: z.string().regex(UNIX_NAME, "operatorAccount must be a portable POSIX user name").optional(),
    /** Parent of unix-account homes. */
    unixAccountHomeBase: absPath("unixAccountHomeBase").default("/home"),
    /** Serve the bundled web UI from each daemon (PASEO_WEB_UI_ENABLED). The page is public to whoever reaches the port; the API still needs the daemon password. */
    webUi: z.boolean().default(false),
    allowAllInterfaces: z.boolean().default(false),
    allowDefaultPort: z.boolean().default(false),
    /** Informational: daemons that already run. Used only for port collision checks. Never managed. */
    existingDaemons: z.array(z.object({ name: z.string().min(1), port }).strict()).default([]),
    /**
     * The operator's Ed25519 public key (32 bytes, lower-case hex). When set, the People screen can apply a change that
     * carries a signature from the matching private key, which must be kept off this host. The key is only ever set or
     * replaced from the terminal (`paseo-users operator-key`).
     */
    operatorKey: z.string().regex(/^[0-9a-f]{64}$/, "operatorKey must be an Ed25519 public key: 32 bytes as 64 lower-case hex characters").optional(),
    people: z.array(PersonSchema).min(1),
  })
  .strict();

export type RawConfig = z.input<typeof ConfigSchema>;

export interface Person {
  name: string;
  isolation: string;
  /** Resolved: explicit or assigned from basePort. */
  port: number;
  unixAccount?: string;
  /** Set only for a separate install. Absent means today's behaviour (host paseoBinary, or shared). */
  install?: "separate";
  /** Provider ids to install; always empty unless `install` is "separate". */
  providers: string[];
  /** Extra Host header names the daemon accepts (PASEO_HOSTNAMES). Empty means Paseo's defaults only. */
  hostnames: string[];
  /** Same-user only: this person's own project folder (layout, not access control; in the sandbox it is the one writable folder). */
  workspaceRoot?: string;
  /** "same-user-sandbox" only: directories under your home their daemon may read. Empty otherwise. */
  readOnlyPaths: string[];
}

export interface ResolvedConfig {
  userHome: string;
  listenAddress: string;
  paseoBinary: string;
  homeBase: string;
  environmentPath?: string;
  /** The account the sandboxed daemons run as. Present only when set. */
  operatorAccount?: string;
  /** Present only when at least one person is separate. */
  paseoVersion?: string;
  unixAccountHomeBase: string;
  webUi: boolean;
  allowAllInterfaces: boolean;
  allowDefaultPort: boolean;
  existingDaemons: { name: string; port: number }[];
  people: Person[];
}

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`invalid config:\n- ${issues.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

const schemaError = (error: z.ZodError) =>
  new ConfigError(error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));

const isInside = (parent: string, child: string) => {
  const rel = posix.relative(parent, child);
  // Whole segments: a child directory named "..x" is inside, only ".." and "../..." are outside.
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !posix.isAbsolute(rel));
};

function dupes<T>(items: T[]): T[] {
  const seen = new Set<T>();
  const out = new Set<T>();
  for (const i of items) (seen.has(i) ? out : seen).add(i);
  return [...out];
}

type ParsedConfig = z.output<typeof ConfigSchema>;
type ParsedPerson = ParsedConfig["people"][number];

/**
 * Who makes `p` need the shared-history acknowledgement: nobody unless `p` is same-user. A separate or sandboxed person
 * keeps provider history out of the shared home, so they share none with anyone. Others count, as do existing daemons.
 */
function historyNeighbours(c: ParsedConfig, p: ParsedPerson): { people: ParsedPerson[]; daemons: string[] } {
  if (p.isolation !== DEFAULT_ISOLATION) return { people: [], daemons: [] };
  return {
    people: c.people.filter((o) => o !== p && o.install !== "separate" && o.isolation !== SANDBOX_ISOLATION),
    daemons: c.existingDaemons.map((d) => d.name),
  };
}

export interface SharedHistoryEntry {
  name: string;
  /** The other people who make the acknowledgement necessary. `ownAccount`: a unix-account person, counted by the rule. */
  people: { name: string; ownAccount: boolean }[];
  daemons: string[];
  /** True when "shared-provider-history" is already stored for this person. */
  recorded: boolean;
}

/**
 * Every person the shared-history rule applies to, recorded or not. Only the schema is checked here: a config that fails it
 * throws ConfigError. Every other rule is parseConfig's job.
 */
export function sharedHistory(raw: unknown): SharedHistoryEntry[] {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw schemaError(parsed.error);
  const c = parsed.data;
  return c.people.flatMap((p) => {
    const n = historyNeighbours(c, p);
    if (n.people.length === 0 && n.daemons.length === 0) return [];
    return [{
      name: p.name,
      people: n.people.map((o) => ({ name: o.name, ownAccount: o.isolation === "unix-account" })),
      daemons: n.daemons,
      recorded: (p.acknowledge ?? []).includes("shared-provider-history"),
    }];
  });
}

/** Parse, validate and resolve (assign ports). Throws ConfigError listing every problem. Fails closed. */
export function parseConfig(raw: unknown, registry: IsolationRegistry = defaultRegistry): ResolvedConfig {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw schemaError(parsed.error);
  const c = parsed.data;
  const issues: string[] = [];

  if (ALL_INTERFACES.has(c.listenAddress) && !c.allowAllInterfaces) {
    issues.push(`listenAddress ${c.listenAddress} listens on every interface; set allowAllInterfaces: true to accept that`);
  }

  const homeBase = c.homeBase ?? posix.join(c.userHome, ".paseo-people");
  const defaultHome = posix.join(c.userHome, ".paseo");
  if (isInside(defaultHome, homeBase)) {
    issues.push(`homeBase ${homeBase} is the default ~/.paseo or inside it; that belongs to the existing daemon`);
  }

  for (const n of dupes(c.people.map((p) => p.name))) issues.push(`duplicate person name: ${n}`);
  for (const a of dupes(c.people.flatMap((p) => (p.unixAccount ? [p.unixAccount] : [])))) {
    issues.push(`duplicate unixAccount: ${a}`);
  }
  for (const p of c.people) {
    if (p.unixAccount === "root") issues.push(`${p.name}: unixAccount must not be root`);
    if (p.port === DEFAULT_PASEO_PORT && !c.allowDefaultPort) {
      issues.push(`${p.name}: port ${DEFAULT_PASEO_PORT} is Paseo's default daemon port; set allowDefaultPort: true to use it`);
    }
  }

  const explicit = c.people.flatMap((p) => (p.port === undefined ? [] : [p.port]));
  for (const pt of dupes(explicit)) issues.push(`duplicate port: ${pt}`);
  const existingPorts = new Set(c.existingDaemons.map((d) => d.port));
  for (const p of c.people) {
    if (p.port !== undefined && existingPorts.has(p.port)) {
      const d = c.existingDaemons.find((e) => e.port === p.port);
      issues.push(`${p.name}: port ${p.port} collides with existing daemon "${d?.name}"`);
    }
  }
  for (const d of dupes(c.existingDaemons.map((e) => e.port))) issues.push(`existingDaemons: duplicate port ${d}`);

  // Assign ports deterministically, in input order, skipping everything already taken.
  const taken = new Set<number>([...explicit, ...existingPorts]);
  if (!c.allowDefaultPort) taken.add(DEFAULT_PASEO_PORT);
  let next = c.basePort;
  const people: Person[] = c.people.map((p) => {
    let assigned = p.port;
    if (assigned === undefined) {
      while (taken.has(next)) next++;
      assigned = next;
      taken.add(next);
    }
    const separate = p.install === "separate";
    return {
      name: p.name,
      isolation: p.isolation,
      port: assigned,
      ...(p.unixAccount ? { unixAccount: p.unixAccount } : {}),
      ...(separate ? { install: "separate" as const } : {}),
      providers: separate ? [...(p.providers ?? [])] : [],
      hostnames: [...(p.hostnames ?? [])],
      ...(p.workspaceRoot !== undefined ? { workspaceRoot: p.workspaceRoot } : {}),
      readOnlyPaths: [...(p.readOnlyPaths ?? [])],
    };
  });
  for (const p of people) {
    if (p.port > 65535) issues.push(`${p.name}: no free port left at or above basePort`);
  }

  const ctx: ResolvedConfig = {
    userHome: c.userHome,
    listenAddress: c.listenAddress,
    paseoBinary: c.paseoBinary,
    homeBase,
    ...(c.environmentPath ? { environmentPath: c.environmentPath } : {}),
    ...(c.operatorAccount !== undefined ? { operatorAccount: c.operatorAccount } : {}),
    ...(c.paseoVersion !== undefined && c.people.some((p) => p.install === "separate") ? { paseoVersion: c.paseoVersion } : {}),
    unixAccountHomeBase: c.unixAccountHomeBase,
    webUi: c.webUi,
    allowAllInterfaces: c.allowAllInterfaces,
    allowDefaultPort: c.allowDefaultPort,
    existingDaemons: c.existingDaemons,
    people,
  };

  for (const p of c.people) {
    issues.push(...hostnameIssues(p.name, p.hostnames ?? []));
    for (const a of p.acknowledge ?? []) {
      if (!(ACKNOWLEDGEMENTS as readonly string[]).includes(a)) {
        issues.push(`${p.name}: unknown acknowledge value "${a}" (known: ${ACKNOWLEDGEMENTS.join(", ")})`);
      }
    }
    const n = historyNeighbours(c, p);
    if ((n.people.length > 0 || n.daemons.length > 0) && !(p.acknowledge ?? []).includes("shared-provider-history")) {
      issues.push(
        `${p.name}: same-user people share the Linux user's provider session history and project directories with the other ` +
          `daemons on this machine. To record "shared-provider-history" for stored people: paseo-users acknowledge-shared-history ` +
          `(when adding someone: paseo-users add ${p.name} --shared --acknowledge-shared-history)`,
      );
    }
  }

  // Install mode. Everything given for a person who is not separate is an error, never silently ignored.
  for (const p of c.people) {
    if (p.install === "separate") {
      if (p.isolation !== "unix-account") issues.push(`${p.name}: install "separate" requires isolation "unix-account"`);
      if (p.providers === undefined || p.providers.length === 0) {
        issues.push(`${p.name}: install "separate" requires providers, a non-empty list (known: ${PROVIDER_IDS.join(", ")})`);
      }
      for (const id of p.providers ?? []) {
        if (!PROVIDER_IDS.includes(id)) issues.push(`${p.name}: unknown provider "${id}" (known: ${PROVIDER_IDS.join(", ")})`);
      }
      for (const id of dupes(p.providers ?? [])) issues.push(`${p.name}: duplicate provider "${id}"`);
      if (c.paseoVersion === undefined) {
        issues.push(`${p.name}: top-level paseoVersion is required for install "separate" (exact x.y.z)`);
      }
    } else {
      if (p.install === "shared" && p.isolation !== DEFAULT_ISOLATION) {
        issues.push(`${p.name}: install "shared" requires isolation "${DEFAULT_ISOLATION}"`);
      }
      if (p.providers !== undefined) issues.push(`${p.name}: providers is only valid with install "separate"`);
    }
  }
  if (c.paseoVersion !== undefined) {
    if (!EXACT_VERSION.test(c.paseoVersion)) {
      issues.push(`paseoVersion must be an exact version (x.y.z, optional -prerelease), not a range or tag: "${c.paseoVersion}"`);
    }
    if (!c.people.some((p) => p.install === "separate")) {
      issues.push(`paseoVersion is only used by separate installs, but no person has install "separate"`);
    }
  }

  // "." and ".." segments are fine for a same-user daemon's PATH. With a separate person they could dodge the
  // account-home overlap check below, which compares the entries as written, so they are refused.
  if (c.people.some((p) => p.install === "separate")) {
    for (const entry of (c.environmentPath ?? "").split(":")) {
      if (entry.split("/").some((seg) => seg === "." || seg === "..")) {
        issues.push(`environmentPath entry "${entry}" has a "." or ".." segment; this is not allowed while a person is separate`);
      }
    }
  }

  const homes: string[] = [];
  for (const p of people) {
    if (!registry.has(p.isolation)) {
      issues.push(`${p.name}: unknown isolation "${p.isolation}" (known: ${registry.ids().join(", ")})`);
      continue;
    }
    const strategy = registry.get(p.isolation);
    issues.push(...strategy.validate(p, ctx));
    const home = strategy.paseoHome(p, ctx);
    homes.push(home);
    if (isInside(defaultHome, home)) issues.push(`${p.name}: PASEO_HOME ${home} is the default ~/.paseo or inside it`);
    if (p.isolation === "unix-account" && p.unixAccount) {
      // A separate install gets its own npm prefix in a chowned account home. It must not be, contain or sit inside the
      // operator's home, homeBase, the host paseo binary or a PATH entry. A legacy unix-account person (no install field)
      // is not checked: it never uses those, and these rules would reject configs that worked before.
      const accountHome = posix.join(c.unixAccountHomeBase, p.unixAccount);
      const others: (readonly [string, string])[] = [];
      if (p.install === "separate") {
        others.push(["userHome", c.userHome], ["homeBase", homeBase], ["paseoBinary", c.paseoBinary]);
        // %h entries are relative to the operator's home, which is already covered by userHome (no ".." segment is allowed).
        for (const entry of (c.environmentPath ?? "").split(":")) {
          if (entry.startsWith("/")) others.push(["environmentPath entry", entry]);
        }
      }
      for (const [label, other] of others) {
        if (isInside(accountHome, other) || isInside(other, accountHome)) {
          issues.push(`${p.name}: account home ${accountHome} equals, contains or is inside ${label} ${other}; choose another unixAccount or unixAccountHomeBase`);
        }
      }
    }
  }
  for (const h of dupes(homes)) issues.push(`duplicate PASEO_HOME: ${h}`);

  // Workspace roots. Everything wrong is an error, never silently ignored or "fixed".
  const pathEntries = (c.environmentPath ?? "")
    .split(":")
    .filter(Boolean)
    .map((e) => posix.normalize(e.replace(/^%h(?=\/|$)/, c.userHome)));
  const rooted = people.filter((p) => p.workspaceRoot !== undefined);
  for (const p of rooted) {
    const root = p.workspaceRoot as string;
    if (p.isolation !== DEFAULT_ISOLATION && p.isolation !== SANDBOX_ISOLATION) {
      issues.push(`${p.name}: workspaceRoot is only valid with isolation "${DEFAULT_ISOLATION}" or "${SANDBOX_ISOLATION}" (a unix-account person has a home of their own)`);
      continue;
    }
    if (isInside(root, c.userHome)) issues.push(`${p.name}: workspaceRoot ${root} is, or contains, your home ${c.userHome}`);
    if (isInside(c.userHome, root) && posix.relative(c.userHome, root).split("/")[0]?.startsWith(".")) {
      issues.push(`${p.name}: workspaceRoot ${root} is inside a hidden directory of your home; logins and keys live there`);
    }
    for (const [label, other] of [["the default ~/.paseo", defaultHome], ["homeBase", homeBase], ...homes.map((h) => ["a PASEO_HOME", h] as const)] as const) {
      if (isInside(root, other) || isInside(other, root)) {
        issues.push(`${p.name}: workspaceRoot ${root} equals, contains or is inside ${label} ${other}`);
      }
    }
    if (isInside(root, c.paseoBinary) || isInside(c.paseoBinary, root)) {
      issues.push(`${p.name}: workspaceRoot ${root} equals, contains or is inside paseoBinary ${c.paseoBinary}`);
    }
    // Your own home wins, wherever it is: the home rules above already cover it.
    if (!isInside(c.userHome, root) && SYSTEM_DIRS.some((dir) => isInside(dir, root) || isInside(root, dir))) {
      issues.push(`${p.name}: workspaceRoot ${root} is, or contains, a temporary or system directory; choose another folder (if it is already stored, edit workspaceRoot in the config file)`);
    }
    for (const entry of pathEntries) {
      // PATH lookup is not recursive: a folder inside an entry puts nothing on the PATH.
      if (isInside(root, entry)) {
        issues.push(`${p.name}: workspaceRoot ${root} is, or contains, environmentPath entry ${entry}: every daemon would run programs from a person's folder; choose another folder (if it is already stored, edit workspaceRoot in the config file)`);
      }
    }
  }
  for (let i = 0; i < rooted.length; i++) {
    for (let j = i + 1; j < rooted.length; j++) {
      const a = rooted[i]!;
      const b = rooted[j]!;
      if (isInside(a.workspaceRoot as string, b.workspaceRoot as string) || isInside(b.workspaceRoot as string, a.workspaceRoot as string)) {
        issues.push(`${a.name} and ${b.name}: workspaceRoot ${a.workspaceRoot} and ${b.workspaceRoot} overlap; each person needs a folder of their own`);
      }
    }
  }

  issues.push(...sandboxIssues(ctx, { defaultHome, homeBase, homes }));

  if (issues.length > 0) throw new ConfigError(issues);
  return ctx;
}

/**
 * Paths under your home that a sandboxed person's agents may never be handed, even read-only. The list is a best effort: it
 * names the usual places for keys and provider logins. Whatever you do list in readOnlyPaths is readable by their agents.
 */
const NEVER_READABLE = [".ssh", ".gnupg", ".claude", ".claude.json", ".codex", ".config", ".aws", ".kube", ".docker", ".netrc", ".npmrc", ".paseo", ".bash_history", ".local/share/opencode"];
/** Directories that hold many things, some of them logins: a read-only path may be inside them but must not be, or contain, them. */
const NEVER_WHOLE = [".local/share"];

/** Rules for "same-user-sandbox" people. Everything wrong is an error: the sandbox is only worth having if it is whole. */
function sandboxIssues(ctx: ResolvedConfig, layout: { defaultHome: string; homeBase: string; homes: string[] }): string[] {
  const issues: string[] = [];
  const boxed = ctx.people.filter((p) => p.isolation === SANDBOX_ISOLATION);
  for (const p of ctx.people) {
    if (p.isolation !== SANDBOX_ISOLATION && p.readOnlyPaths.length > 0) {
      issues.push(`${p.name}: readOnlyPaths is only valid with isolation "${SANDBOX_ISOLATION}"`);
    }
  }
  if (boxed.length === 0) {
    if (ctx.operatorAccount !== undefined) issues.push(`operatorAccount is only used by "${SANDBOX_ISOLATION}" people, but nobody has that isolation`);
    return issues;
  }
  if (ctx.operatorAccount === undefined) {
    issues.push(`operatorAccount is required for "${SANDBOX_ISOLATION}" people (the Linux account your daemons run as)`);
  } else if (ctx.operatorAccount === "root") {
    issues.push("operatorAccount must not be root");
  }
  // systemd hides /home, /root and /run/user (ProtectHome=tmpfs). A home anywhere else would stay visible.
  if (!isInside("/home", ctx.userHome) || ctx.userHome === "/home") {
    issues.push(`userHome ${ctx.userHome} must be a directory under /home for "${SANDBOX_ISOLATION}": the sandbox hides /home, and a home elsewhere would stay readable`);
  }
  for (const p of boxed) {
    const root = p.workspaceRoot;
    if (root === undefined) {
      issues.push(`${p.name}: "${SANDBOX_ISOLATION}" requires workspaceRoot: it is the one folder their agents may write`);
    } else if (root === ctx.userHome || !isInside(ctx.userHome, root)) {
      issues.push(`${p.name}: workspaceRoot ${root} must be inside your home ${ctx.userHome} for "${SANDBOX_ISOLATION}": a folder elsewhere is not hidden from the other people's sandboxes`);
    }
    for (const ro of p.readOnlyPaths) {
      if (ro === ctx.userHome || !isInside(ctx.userHome, ro)) {
        issues.push(`${p.name}: readOnlyPaths entry ${ro} must be inside your home ${ctx.userHome} (anything outside it is already readable)`);
        continue;
      }
      for (const never of NEVER_READABLE) {
        const full = posix.join(ctx.userHome, never);
        if (isInside(full, ro) || isInside(ro, full)) issues.push(`${p.name}: readOnlyPaths entry ${ro} is, contains or is inside ${full}, where keys or provider logins live; list a narrower path`);
      }
      for (const whole of NEVER_WHOLE) {
        const full = posix.join(ctx.userHome, whole);
        if (isInside(ro, full)) issues.push(`${p.name}: readOnlyPaths entry ${ro} is or contains ${full}, which holds provider logins; list a narrower path`);
      }
      for (const [label, other] of [["the default ~/.paseo", layout.defaultHome], ["homeBase", layout.homeBase], ...layout.homes.map((h) => ["a PASEO_HOME", h] as const), ...ctx.people.flatMap((o) => (o.workspaceRoot ? [["a project folder", o.workspaceRoot] as const] : []))] as const) {
        if (isInside(ro, other) || isInside(other, ro)) issues.push(`${p.name}: readOnlyPaths entry ${ro} equals, contains or is inside ${label} ${other}`);
      }
    }
    const bin = ctx.paseoBinary;
    if (isInside(ctx.userHome, bin) && !p.readOnlyPaths.some((ro) => isInside(ro, bin))) {
      issues.push(`${p.name}: paseoBinary ${bin} is in your home, which the sandbox hides: add the directory that holds the paseo install to readOnlyPaths (for example its npm prefix)`);
    }
  }
  return issues;
}

/**
 * Checks a ResolvedConfig that may not have come from parseConfig (a library caller can build one by hand) with every rule
 * parseConfig applies: names, paths, ports, the account-home overlaps, install mode. Throws ConfigError listing every problem.
 * Returns nothing: it validates, it does not rewrite. Acknowledgements are not part of a resolved config, so each same-user
 * person is given the shared-history acknowledgement here; that rule is about the host plan, not about the data checked.
 */
export function revalidateResolved(ctx: ResolvedConfig, registry: IsolationRegistry = defaultRegistry): void {
  // The raw schema lets a port be left out (parseConfig then assigns one); a resolved person must already have one.
  const noPort = ctx.people.filter((p) => !Number.isInteger(p.port)).map((p) => `${p.name}: port must be a whole number, got ${String(p.port)}`);
  if (noPort.length > 0) throw new ConfigError(noPort);
  parseConfig(
    {
      userHome: ctx.userHome,
      listenAddress: ctx.listenAddress,
      // Every port is explicit below, so the base is only there to satisfy the schema.
      basePort: 1024,
      paseoBinary: ctx.paseoBinary,
      homeBase: ctx.homeBase,
      ...(ctx.paseoVersion !== undefined ? { paseoVersion: ctx.paseoVersion } : {}),
      ...(ctx.environmentPath !== undefined ? { environmentPath: ctx.environmentPath } : {}),
      ...(ctx.operatorAccount !== undefined ? { operatorAccount: ctx.operatorAccount } : {}),
      unixAccountHomeBase: ctx.unixAccountHomeBase,
      webUi: ctx.webUi,
      allowAllInterfaces: ctx.allowAllInterfaces,
      allowDefaultPort: ctx.allowDefaultPort,
      existingDaemons: ctx.existingDaemons,
      people: ctx.people.map((p) => ({
        name: p.name,
        isolation: p.isolation,
        port: p.port,
        ...(p.unixAccount !== undefined ? { unixAccount: p.unixAccount } : {}),
        ...(p.install !== undefined ? { install: p.install } : {}),
        ...(p.workspaceRoot !== undefined ? { workspaceRoot: p.workspaceRoot } : {}),
        ...((p.readOnlyPaths ?? []).length > 0 ? { readOnlyPaths: p.readOnlyPaths } : {}),
        // A resolved person always has a list; a non-separate one with entries is the error parseConfig reports.
        ...(p.install === "separate" || p.providers.length > 0 ? { providers: p.providers } : {}),
        // A hand-built person may lack the list; validate what is there, as parseConfig would.
        ...((p.hostnames ?? []).length > 0 ? { hostnames: p.hostnames } : {}),
        acknowledge: ["shared-provider-history"],
      })),
    },
    registry,
  );
}
