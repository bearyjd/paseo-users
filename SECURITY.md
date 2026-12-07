# Security policy

## Status

Pre-release and **not a security boundary for a running Paseo daemon** (see README and `docs/04-threat-model.md`).
Do not rely on it to separate mutually untrusting users.

## Supported versions

Security reports are reviewed for the [latest pre-release](https://github.com/bearyjd/paseo-users/releases).
v0.3.0 provides a read-only People screen and reports `enforcement: "none"` on stock Paseo.

## Reporting a vulnerability

Please report privately. If the repository's **Security** tab offers **Report a vulnerability**, use it. If it does not,
contact the maintainer through the GitHub profile of the repository owner (`bearyjd`). Do not open public issues for
exploitable findings, and do not put details in a public issue asking for a contact. Include affected version, a
reproduction against a disposable instance with synthetic credentials, and impact. We aim to acknowledge within
7 days.

## Scope

In scope are the plugin and People configuration reader, the CLI and its provisioning and migration flows,
the experimental admission provider, the identity kernel, shared contracts, and stored data. Report Paseo core
issues to [getpaseo/paseo](https://github.com/getpaseo/paseo). Local root and trusted plugin code are outside
the project’s isolation boundary.

## Rules for contributors and test authors

- Never commit passwords, tokens, SSH keys, `.env` files or production config. Tests use synthetic values only.
- Never run security or destructive tests against a production Paseo. Use a temp `PASEO_HOME`, loopback, an
  ephemeral port (never 6767) and a synthetic password. `probes/daemon-harness.ts` enforces this.
- No stub authentication that could be mistaken for a boundary: unenforced features must report `enforcement: "none"`.
