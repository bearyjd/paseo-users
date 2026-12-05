# paseo-users

[![CI](https://github.com/bearyjd/paseo-users/actions/workflows/ci.yml/badge.svg)](https://github.com/bearyjd/paseo-users/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/bearyjd/paseo-users?include_prereleases)](https://github.com/bearyjd/paseo-users/releases)
[![Paseo](https://img.shields.io/badge/Paseo-0.17.4%20to%200.19-informational)](paseo-plugin.json)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Run [Paseo](https://paseo.sh) for more than one person. Self-hosted, with no cloud or external identity provider.

> [!WARNING]
> **Pre-release. This is not secure multi-tenancy.** Installed on a stock Paseo daemon, the plugin enforces nothing and
> says so (`users.status.get` returns `enforcement: "none"`). Agents that run under the same Unix account can read each
> other's files. Real isolation needs separate accounts, containers or virtual machines.

## What you can use

| Part | What you get | Paseo core changes | State |
| --- | --- | --- | --- |
| **`paseo-users` command** | Plans one Paseo daemon per person on one Linux host | None | Unit tested. Limited real-host use |
| **Plugin** | One read-only status call. No screen, accounts or access control | None | Loads on 0.17.4, 0.18.2 and 0.19.1 |
| **Identity kernel** | Accounts, sessions, roles and sharing for one daemon with many users | Required, not published | Administrators only |

## One daemon per person

Each person gets their own `PASEO_HOME`, port and password, and adds their daemon as a host in the Paseo app.

```mermaid
flowchart LR
  subgraph host["One Linux host"]
    A["Daemon for ann<br/>own home, port, password"]
    B["Daemon for bob<br/>own home, port, password"]
  end
  AnnApp["ann's Paseo app"] --> A
  BobApp["bob's Paseo app"] --> B
```

You choose a mode for each person:

| Mode | Runs as | LLM logins | What separates people |
| --- | --- | --- | --- |
| `--shared` | Your Linux user | Yours, shared | Data layout only. Agents can read each other's files |
| `--separate` | Their own Linux user | Their own | Operating system file permissions. Unverified on a real host |

### Quick start

You need Linux with systemd, Node.js 22 or later, and `paseo` on your `PATH`.

```bash
git clone https://github.com/bearyjd/paseo-users.git
cd paseo-users
npm ci
npm run ctl:build && npm link

paseo-users init --listen 127.0.0.1
paseo-users add ann --shared
paseo-users add bob --shared --acknowledge-shared-history
paseo-users plan
paseo-users render
```

None of these commands changes your services or accounts. `render` writes the unit files, passwords and a review-only
`apply.sh` for you to read. Use another `--listen` address if people connect from other devices.

`apply` is the step that changes the host, and it needs two explicit flags. Treat `apply`, `migrate`, separate accounts
and revocation as unverified. Read the [runbook](docs/11-daemon-per-person-runbook.md) and the
[command reference](docs/13-cli.md) first.

## The plugin

```bash
paseo plugin install git:bearyjd/paseo-users --ref v0.2.0
```

It registers `users.status.get`, which reports the version, `enforcement: "none"` and the daemon capabilities that are
still missing. Install it to review the design or follow the work. It does not add users to your daemon. Plugins are
trusted, unsandboxed code. See [OVERVIEW.md](OVERVIEW.md).

## One daemon for many users

Paseo admits one shared principal (`owner`) with every permission, gives plugin handlers no caller identity and checks
no resource ownership. A plugin cannot fix that. This repository holds the identity kernel and a verified list of the
[core changes](docs/05-core-extension-requirements.md) needed first.

On a local core branch (`feat/users-admission`, not published), administrators sign in as distinct principals and the
shared-password bypass is closed. Developer accounts are refused until core can limit what each account sees.

<details>
<summary>What the kernel does today (unit tested, not connected to a stock daemon)</summary>

- Accounts with scrypt password hashes, invitations and admin-assisted resets.
- Login sessions with 256-bit tokens (hash stored), idle and absolute expiry, and revocation.
- Brute-force protection, equal-work failures and an audit log.
- `administrator` and `developer` roles, a delegation bound and a last-admin guard.
- Project ownership and sharing, and coding-session ownership decisions.
- Allowances for profiles, sandboxes, providers, credential references and hosts.
- Fail-closed mapping to Paseo daemon permissions, and a read-only context for a Profiles plugin.
- JSON store with atomic writes, owner-only files, and migration with backup and rollback.

</details>

Not built: login and admin screens, per-user listings, events, terminals and files, and a link between device pairing
and users.

## Develop

```bash
npm ci
npm run check                       # typecheck and unit tests
PASEO_PROBE=1 npm run test:probes   # needs `paseo` on PATH
```

Probes start a disposable daemon with a temporary home, loopback address and random port. They never touch `~/.paseo`,
port 6767 or a running daemon. [Testing and acceptance](docs/10-testing-and-acceptance.md) lists what has and has not
been verified.

## Documentation

| Topic | Read |
| --- | --- |
| Where to start | [Architecture and layout](docs/ARCHITECTURE.md) |
| Daemon per person | [Runbook](docs/11-daemon-per-person-runbook.md), [separate installs](docs/12-separate-installs-plan.md), [commands](docs/13-cli.md) |
| Security | [Threat model](docs/04-threat-model.md), [security architecture](docs/03-security-architecture.md) |
| What Paseo allows today | [Auth architecture](docs/01-current-paseo-auth-architecture.md), [capability matrix](docs/02-sdk-capability-matrix.md), [core changes](docs/05-core-extension-requirements.md) |
| Design | [Data model](docs/06-data-model.md), [Profiles contract](docs/08-profiles-integration-contract.md), [roadmap](docs/07-roadmap.md) |
| Maintaining | [Testing](docs/10-testing-and-acceptance.md), [releasing](docs/14-releasing.md), [changelog](CHANGELOG.md) |

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

Licensed under [Apache-2.0](LICENSE).
