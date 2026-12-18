<p align="center"><img src="assets/banner.png" alt="Paseo Users: share one machine running Paseo, without sharing everything on it" width="100%"></p>

[![CI](https://github.com/bearyjd/paseo-users/actions/workflows/ci.yml/badge.svg)](https://github.com/bearyjd/paseo-users/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/bearyjd/paseo-users?include_prereleases)](https://github.com/bearyjd/paseo-users/releases)
[![Paseo](https://img.shields.io/badge/Paseo-0.17.4%20to%200.21-informational)](paseo-plugin.json)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

Share one machine running [Paseo](https://paseo.sh) without sharing everything in it. Self-hosted, with no cloud or
external identity provider.

> [!WARNING]
> **Pre-release. This is not secure multi-tenancy.** The plugin enforces nothing on a stock Paseo daemon. What you can
> use today is the `paseo-users` command, and its shared mode is not a security boundary.

## Screenshots

Sample people on a disposable daemon, from the Paseo 0.20.2 web app. The host name is cropped out.

<p align="center">
  <img src="assets/people-settings.png" alt="The People screen listing ann, bob and cy with service status and a hostnames preview" width="49%">
  <img src="assets/password-rotation.png" alt="A pending password rotation with rollback and keep buttons" width="49%">
</p>
<p align="center">
  <img src="assets/people-phone.png" alt="The People screen on a phone" width="30%">
</p>

## The problem

Paseo has one owner. Everyone who holds the daemon password is that owner, with every permission. There are no accounts,
so one person can see another's projects and sessions, open files in any directory the daemon can read, and change the
daemon's settings. [`probes/blockers.probe.ts`](probes/blockers.probe.ts) reproduces this on a throwaway daemon.

## How this project solves it

| Approach | How | Paseo changes | State |
| --- | --- | --- | --- |
| **One daemon per person** | The `paseo-users` command plans a daemon for each person | None | Usable. Limited real-host use |
| **One daemon with accounts** | An identity kernel plus changes to Paseo core | Required, not published | Administrators only |

The **plugin** reports `enforcement: "none"` and what is still missing. It can also list people in the default CLI configuration.

## How it works

Each person gets their own `PASEO_HOME`, port and password, and adds their daemon as a host in the Paseo app.

```mermaid
flowchart LR
  subgraph host["One Linux host"]
    A["Daemon for ann<br/>own data, port, password"]
    B["Daemon for bob<br/>own data, port, password"]
  end
  AnnApp["ann's Paseo app"] --> A
  BobApp["bob's Paseo app"] --> B
```

1. You describe the people with `paseo-users add`.
2. `plan` shows every step and warns about the tradeoffs.
3. `render` writes systemd units, passwords, a review-only `apply.sh` and a plain-language notice for each person.
4. `apply`, with two explicit flags, runs one person's steps.

## Shared mode or separate mode

You choose for each person.

| | `--shared` | `--separate` |
| --- | --- | --- |
| Runs as | Your Linux user | Their own Linux user |
| Projects, sessions and password in Paseo | Own | Own |
| Their agents can read your files | **Yes** | No, if your file permissions deny it |
| Past conversations saved by provider tools | **Visible to each other** | Private |
| LLM logins | Yours, shared | Their own for each provider |
| Setup | Mostly without root | Root, a new account and its own installs |
| Tried on a real host | Limited | With test accounts only |

A daemon used roughly 270 MB once running, with a peak of 1.7 GB while starting (one measurement,
[runbook](docs/11-daemon-per-person-runbook.md)).

Pick **shared** for people you would trust with your Linux account, when you want to share logins and keep things tidy.
Pick **separate** when one person must not be able to read another's files and each can sign in to their own providers.
Check that on your host before you rely on it.

## What is secure, and what is not

| Claim | Shared | Separate | Evidence |
| --- | --- | --- | --- |
| One person's password does not open another's daemon | Yes, until an agent reads the password file | Yes | [probe](probes/two-daemons.probe.ts), same-user daemons only |
| Each daemon has its own project list | Yes | Yes | [probe](probes/two-daemons.probe.ts), same-user daemons only |
| Files are protected from other people's agents | **No** | By Linux file permissions | One [test run](docs/12-separate-installs-plan.md#6-verification): neither account could read the other's home |
| Provider history is private | **No** | Yes | Shared: [measured](docs/11-daemon-per-person-runbook.md). Separate: follows from the file permissions; not tested on its own |

- **Shared mode keeps people out of each other's way. It is not a lock.** An agent can read another daemon's password
  file, your keys, your provider logins and your own `~/.paseo`.
- **Separate mode** depends on your home not being readable by their account. The plan lists checks; you run them. It
  does not protect against root, kernel bugs or network access between daemons. See T20 in the
  [threat model](docs/04-threat-model.md) for current provisioning safeguards and residual risks.
- **Both modes:** daemon passwords are stored in plain text in owner-only files, encrypting the connection (VPN or TLS
  proxy) is up to you, and removing a person cannot undo what was already read.

### Quick start

You need Linux with systemd, Node.js 22 or later, and `paseo` and `flock` (from util-linux) on your `PATH`.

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

Applying provisioning, migration, revocation or a staged password requires two explicit flags. Earlier separate
account, migration and revocation trials used throwaway accounts. The current CLI also passed provisioning,
migration, restart and revocation with [systemd in disposable Ubuntu](docs/12-separate-installs-plan.md#current-cli-with-systemd-in-disposable-ubuntu).
Moving someone can leave their projects out of reach. See the [runbook](docs/11-daemon-per-person-runbook.md) and
[command reference](docs/13-cli.md).

## The plugin

The [Paseo registry listing](https://paseo.sh/plugins/bearyjd/users) publishes v0.3.0.

```bash
paseo plugin add bearyjd/users
```

It registers `users.status.get`, which reports the version, `enforcement: "none"` and the daemon capabilities that are
still missing. Open Settings → Plugins → Paseo Users to view configured names, modes and ports and refresh after CLI changes. The People screen in 0.4.0 (prepared, not yet tagged or listed) also shows shared service states, systemd warnings, and installed unit differences. It does not add users to your daemon. Plugins are
trusted, unsandboxed code. See [OVERVIEW.md](OVERVIEW.md).

## One daemon with accounts

This is the longer-term answer: one daemon, one sign-in each, and everyone sees only their own work. A plugin cannot
build it alone, because Paseo passes plugins no caller identity and its handlers check no ownership. See the
[core changes](docs/05-core-extension-requirements.md) it needs.

On a local core branch (`feat/users-admission`, not published), administrators sign in as distinct principals and the
shared-password bypass is closed. Developer accounts are refused until core can limit what each account sees. Even there,
an agent running as the daemon's user can still read the local operator credential.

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

## Roadmap

Planned, in this order within each track. No dates.

**Daemon per person (current priority)**

1. Verify what is left on a real host: OpenCode login, a proxy sign-in after a reboot and migration of real-use
   data. A reboot, Claude and Codex logins and agent turns and a native app connection passed on 2026-12-16.
2. Prepare operator-only configuration edits with a shared CLI and plugin lock and previews tied to the
   configuration revision. Root steps stay in the terminal. See the [People screen plan](docs/16-admin-ui-plan.md).

**One daemon with accounts**

1. Sign-in step in the app and account screens.
2. Per-user limits in Paseo core on projects, sessions, terminals and files, plus separate agent tokens. This is the
   largest piece, and developer accounts depend on it.
3. Run each workspace under its own account or container.
4. Later: single sign-on, passkeys and device pairing tied to a user.

Details are in the [roadmap](docs/07-roadmap.md).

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
