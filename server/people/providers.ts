/**
 * Provider catalog for separate installs. npm-only: every provider CLI is installed into the account's own npm prefix
 * (`<acctHome>/.local/npm`, binaries in `<prefix>/bin`). Adding a provider is one entry here, not new strategy code.
 *
 * Each provider is installed at the exact npm version reviewed in this catalog.
 * The paseo CLI itself (`@getpaseo/cli`, bin `paseo`) is not a provider; it is installed from `paseoVersion`.
 */
export interface Provider {
  /** Id used in a person's `providers` list. */
  id: string;
  /** npm package that installs the CLI. */
  npmPackage: string;
  /** Exact npm version used for new plans and migrations. */
  version: string;
  /** Public registry tarball and independently recorded npm SHA-512 integrity. */
  tarball: string;
  integrity: string;
  /** Binary name in `<prefix>/bin`. */
  bin: string;
  /** What the person runs themselves, in a shell as their account. The plan never logs in for them. */
  loginHint: string;
}

export const PROVIDERS: readonly Provider[] = [
  {
    id: "claude", npmPackage: "@anthropic-ai/claude-code", version: "2.1.332",
    tarball: "https://registry.npmjs.org/@anthropic-ai/claude-code/-/claude-code-2.1.332.tgz",
    integrity: "sha512-tvSh6bLvEbd97APD31AnojOrRC3AmcRj5R8sF8QIQitu3x2ucOb1kKmTkGDw41kjva+CGJfpkt+wYouk6yv56Q==",
    bin: "claude", loginHint: "run `claude`, then `/login`",
  },
  {
    id: "codex", npmPackage: "@openai/codex", version: "0.174.0",
    tarball: "https://registry.npmjs.org/@openai/codex/-/codex-0.174.0.tgz",
    integrity: "sha512-lPOTUPn9688OtXstkfYbllzTrvOjdQQO5n6Z9k6+H6R4G8Yn6ZIJULBlDoDCEmZkQkRhJB0eohT2i7PjjYjxTQ==",
    bin: "codex", loginHint: "run `codex login`",
  },
  {
    id: "opencode", npmPackage: "opencode-ai", version: "1.19.6",
    tarball: "https://registry.npmjs.org/opencode-ai/-/opencode-ai-1.19.6.tgz",
    integrity: "sha512-x0yTvlq3Cyhp3z1IhsNlktLa9M/FSbpMWiDlcGljKMTlBKdHM/um/03JedJa71N2yNlHkOvOPI0H4tbyXuuGwA==",
    bin: "opencode", loginHint: "run `opencode auth login`",
  },
];

export const PROVIDER_IDS: readonly string[] = PROVIDERS.map((p) => p.id);

/** Fail closed: an unknown id throws, there is no default provider. */
export function getProvider(id: string): Provider {
  const found = PROVIDERS.find((p) => p.id === id);
  if (!found) throw new Error(`unknown provider "${id}" (known: ${PROVIDER_IDS.join(", ")})`);
  return found;
}
